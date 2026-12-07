import { performance } from "node:perf_hooks";
import type { Pool } from "pg";
import { ExecutionNodeJobClaimV1, ExecutionNodeJobInputsV1, ExecutionRequestProofV1, ExecutionStreamLimitsV1, PlanCandidateV1 } from "@noitra/contracts/v1";
import { sealExecutionNodeArtifactFromModelCandidateV1 } from "@noitra/execution";
import { deriveExecutionNodeArtifactIdsV1 } from "./execution-node-artifact-identity.js";
import { acknowledgeExecutionNodeCancellationV1, appendExecutionNodeProgressV1, claimExecutionNodeJobV1,
  completeExecutionNodeJobV1, finishExecutionNodeOutcomeV1, readExecutionNodeCancellationV1,
  readExecutionNodeJobV1, recoverExpiredExecutionNodeJobsV1, renewExecutionNodeJobV1 } from "./execution-node-queue.js";
import type { ExecutionNodeQueueQueryV1 } from "./execution-node-queue.js";
import { persistExecutionNodeArtifactV1, readExecutionNodeArtifactIdentityV1, readExecutionNodeCandidateV1, readExecutionNodePredecessorArtifactsV1,
  selectExecutionNodeDirectPredecessorsV1 } from "./execution-node-artifact-persistence.js";
import { executePreparedProviderAttemptOnceV1 } from "./execution-provider-dispatch.js";
import { settleKnownNotSentExecutionAttemptV1 } from "./execution-known-not-sent-settlement.js";
import { retainUnknownExecutionAttemptExposureV1 } from "./execution-retain-unknown-exposure.js";
import { settleByokExecutionAttemptResourcesV1 } from "./execution-attempt-resource-settlement.js";
import { persistExecutionNodeLocalOperationV1 } from "./execution-node-local-operation.js";
import { prepareExecutionAttemptFromRouteV2 } from "./execution-attempt-preparation-v2.js";
import { prepareWorkByokBaselineAttemptV1 } from "./work-byok-baseline-attempt-preparation-v1.js";
import { readExecutionProviderEndpointConfigV1 } from "./execution-endpoint-config.js";
import { readExecutionModelIdentitySourceV1 } from "./execution-model-identity.js";
import { publishWorkByokRawAnswerV1, workByokRawCandidateRejectionCodeV1 } from "./work-byok-raw-answer-publisher.js";
import { readExecutionCandidateObjectV1, stageAndVerifyExecutionNodeArtifactObjectsV1 } from "./storage-broker.js";
import { EXECUTION_OUTPUT_SCHEMA_VALIDATOR_REVISION_V2, readExecutionOutputSchemaV1 } from "./execution-output-schema.js";
import { z } from "zod";

/** One lease-fenced DAG node claim, either deterministic local work or one model send. */
export async function processOneExecutionNodeV2(input: {
  pool: Pool;
  workerId: string;
  leaseSeconds: number;
  streamLimits: unknown;
  signal?: AbortSignal;
}): Promise<null | {
  executionJobId: string;
  nodeId: string;
  status: "succeeded" | "retry_queued" | "failed" | "recovery_required" | "cancelled";
  reasonCode?: string;
}> {
  const streamLimits = ExecutionStreamLimitsV1.safeParse(input.streamLimits);
  if (!streamLimits.success || !Number.isInteger(input.leaseSeconds)
    || input.leaseSeconds < 10 || input.leaseSeconds > 300) {
    throw new Error("EXECUTION_NODE_CONSUMER_CONFIGURATION_INVALID");
  }
  const signal = input.signal ?? new AbortController().signal;
  const query: ExecutionNodeQueueQueryV1 = async (sql, values) => {
    const result = await input.pool.query(sql, [...values]);
    return { rows: result.rows as Array<{ job?: unknown; inputs?: unknown; lease?: unknown; attempt?: unknown;
      progress?: unknown; artifact?: unknown; artifacts?: unknown; candidate?: unknown; recovered?: unknown;
      cancellation?: unknown; cancellationAck?: unknown }> };
  };
  await recoverExpiredExecutionNodeJobsV1({ query, batchSize: 20 });
  const claim = await claimExecutionNodeJobV1({ query, workerId: input.workerId, leaseSeconds: input.leaseSeconds });
  if (!claim) return null;
  const nodeClaimedAt = performance.now();
  if (claim.executionKind === "model") {
    try {
      await appendExecutionNodeProgressV1({ query, workerId: input.workerId, claim, phase: "started" });
    } catch (error) {
      const reasonCode = error instanceof Error && /^[A-Z][A-Z0-9_]{0,63}$/.test(error.message)
        ? error.message : "EXECUTION_PROGRESS_EVENT_WRITE_FAILED";
      console.error(JSON.stringify({ level: "error", event: "execution_progress_projection_failed",
        phase: "started", reasonCode }));
    }
  }
  const leaseController = new AbortController();
  let laneCancellationRequested = false;
  const abortFromParent = () => leaseController.abort(signal.reason ?? new Error("EXECUTION_NODE_CONSUMER_ABORTED"));
  if (signal.aborted) abortFromParent();
  else signal.addEventListener("abort", abortFromParent, { once: true });
  let renewalPending = false;
  const renewalTimer = setInterval(() => {
    if (renewalPending || leaseController.signal.aborted) return;
    renewalPending = true;
    void renewExecutionNodeJobV1({ query, workerId: input.workerId, claim, leaseSeconds: input.leaseSeconds })
      .then(async () => {
        const cancellation = await readExecutionNodeCancellationV1({ query, workerId: input.workerId, claim });
        if (cancellation.cancellationRequested) {
          laneCancellationRequested = true;
          leaseController.abort(new Error("EXECUTION_NODE_LANE_CANCELLED"));
        }
      })
      .catch(async () => {
        try {
          const cancellation = await readExecutionNodeCancellationV1({ query, workerId: input.workerId, claim });
          if (cancellation.cancellationRequested) laneCancellationRequested = true;
        } catch { /* the lease reaper owns recovery when the worker cannot verify cancellation */ }
        leaseController.abort(new Error(laneCancellationRequested
          ? "EXECUTION_NODE_LANE_CANCELLED" : "EXECUTION_NODE_LEASE_RENEWAL_FAILED"));
      })
      .finally(() => { renewalPending = false; });
  }, Math.max(1_000, Math.floor(input.leaseSeconds * 1_000 / 3)));
  const acknowledgeIfCancellationRequested = async () => {
    const cancellation = await readExecutionNodeCancellationV1({ query, workerId: input.workerId, claim });
    if (!cancellation.cancellationRequested) return null;
    laneCancellationRequested = true;
    return acknowledgeExecutionNodeCancellationV1({ query, workerId: input.workerId, claim });
  };
  const cancellationResult = (ack: Awaited<ReturnType<typeof acknowledgeExecutionNodeCancellationV1>>) => ({
    executionJobId: claim.executionJobId, nodeId: claim.nodeId,
    status: ack.state === "recovery_required" ? "recovery_required" as const : "cancelled" as const,
    reasonCode: "LANE_TERMINALIZED",
  });
  try {
    if (leaseController.signal.aborted) {
      const cancellation = await acknowledgeIfCancellationRequested();
      if (cancellation) return cancellationResult(cancellation);
      throw new Error("EXECUTION_NODE_CONSUMER_ABORTED");
    }
    if (claim.executionKind === "local") {
      try {
        const nodeInputs = await readExecutionNodeJobV1({ query, workerId: input.workerId, claim });
        if (!nodeInputs.planNode) throw new Error("EXECUTION_LOCAL_OPERATION_PLAN_INVALID");
        const remainingWallMs = nodeInputs.planNode.limits.maxWallMs - (performance.now() - nodeClaimedAt);
        if (remainingWallMs <= 0) throw new Error("EXECUTION_LOCAL_OPERATION_WALL_LIMIT_EXCEEDED");
        const localNodeSignal = AbortSignal.any([
          leaseController.signal,
          AbortSignal.timeout(remainingWallMs),
        ]);
        await persistExecutionNodeLocalOperationV1({ pool: input.pool, query,
          workerId: input.workerId, claim, nodeInputs, signal: localNodeSignal });
      } catch (error) {
        const cancellation = await acknowledgeIfCancellationRequested();
        if (cancellation) return cancellationResult(cancellation);
        const reasonCode = error instanceof Error && /^[A-Z][A-Z0-9_]{0,63}$/.test(error.message)
          ? error.message : "EXECUTION_LOCAL_OPERATION_FAILED";
        const receipt = await finishExecutionNodeOutcomeV1({ query, workerId: input.workerId,
          claim, outcome: "preparation_failed", reasonCode });
        return { executionJobId: claim.executionJobId, nodeId: claim.nodeId,
          status: receipt.state === "ready" ? "retry_queued" : receipt.state, reasonCode };
      }
      const cancellation = await acknowledgeIfCancellationRequested();
      if (cancellation) return cancellationResult(cancellation);
      await completeExecutionNodeJobV1({ query, workerId: input.workerId, claim });
      return { executionJobId: claim.executionJobId, nodeId: claim.nodeId, status: "succeeded" };
    }
    let prepared: Awaited<ReturnType<typeof prepareExecutionAttemptFromRouteV2>>
      | Awaited<ReturnType<typeof prepareWorkByokBaselineAttemptV1>>;
    try {
      const nodeInputs = await readExecutionNodeJobV1({ query, workerId: input.workerId, claim });
      if ((nodeInputs.routeBinding.mode === "work" || nodeInputs.routeBinding.mode === "war_soul")
        && nodeInputs.routeBinding.lane === "raw") {
        const decisionInput = z.object({
          effectiveRouteBinding: z.unknown(), tokenFitEvidence: z.unknown(),
          tokenCounterProfile: z.unknown(), costEnvelope: z.unknown(),
        }).passthrough().safeParse(nodeInputs.routeDecisionInput);
        if (!decisionInput.success || typeof nodeInputs.baselineTaskText !== "string") {
          throw new Error("WORK_BYOK_BASELINE_EXECUTION_EVIDENCE_MISSING");
        }
        const [endpoint, modelIdentity] = await Promise.all([
          readExecutionProviderEndpointConfigV1({ pool: input.pool, workerId: input.workerId, claim, nodeInputs }),
          readExecutionModelIdentitySourceV1({ pool: input.pool, workerId: input.workerId, claim, nodeInputs }),
        ]);
        prepared = await prepareWorkByokBaselineAttemptV1({
          pool: input.pool, workerId: input.workerId, claim, nodeInputs,
          endpointSource: endpoint.source, modelIdentity,
          effectiveRouteBinding: decisionInput.data.effectiveRouteBinding,
          tokenFitEvidence: decisionInput.data.tokenFitEvidence,
          tokenCounterProfile: decisionInput.data.tokenCounterProfile,
          costEnvelope: decisionInput.data.costEnvelope,
          originalTaskText: nodeInputs.baselineTaskText, signal: leaseController.signal,
        });
      } else {
        prepared = await prepareExecutionAttemptFromRouteV2({
          pool: input.pool, workerId: input.workerId, claim, nodeInputs, signal: leaseController.signal,
        });
      }
    } catch (error) {
      const cancellation = await acknowledgeIfCancellationRequested();
      if (cancellation) return cancellationResult(cancellation);
      const errorReason = error instanceof Error && /^[A-Z][A-Z0-9_]{0,63}$/.test(error.message)
        ? error.message : "EXECUTION_PREPARATION_FAILED";
      const receipt = await finishExecutionNodeOutcomeV1({
        query, workerId: input.workerId, claim, outcome: "preparation_failed",
        reasonCode: errorReason,
      });
      return { executionJobId: claim.executionJobId, nodeId: claim.nodeId,
        status: receipt.state === "ready" ? "retry_queued" : receipt.state, reasonCode: errorReason };
    }
    try {
      await appendExecutionNodeProgressV1({ query, workerId: input.workerId, claim, phase: "request_prepared" });
    } catch (error) {
      const reasonCode = error instanceof Error && /^[A-Z][A-Z0-9_]{0,63}$/.test(error.message)
        ? error.message : "EXECUTION_PROGRESS_EVENT_WRITE_FAILED";
      console.error(JSON.stringify({ level: "error", event: "execution_progress_projection_failed",
        phase: "request_prepared", reasonCode }));
    }
    if (leaseController.signal.aborted) {
      const cancellation = await acknowledgeIfCancellationRequested();
      if (cancellation) return cancellationResult(cancellation);
      throw new Error("EXECUTION_NODE_CONSUMER_ABORTED");
    }
    let result: Awaited<ReturnType<typeof executePreparedProviderAttemptOnceV1>>;
    try {
      result = await executePreparedProviderAttemptOnceV1({
        pool: input.pool,
        workerId: input.workerId,
        claim,
        attemptId: prepared.attemptId,
        requestProof: prepared.requestProof,
        tokenCountEvidence: prepared.tokenCountEvidence,
        costEnvelope: prepared.rebuilt.routeCostEnvelope,
        requestPayload: prepared.rebuilt.requestPayload,
        streamLimits: streamLimits.data,
        validateOutputSchema: prepared.validateOutputSchema,
        signal: leaseController.signal,
      });
    } catch (error) {
      const cancellation = await acknowledgeIfCancellationRequested();
      if (cancellation) return cancellationResult(cancellation);
      throw error;
    }
    const dispatch = result.dispatch;
    if (dispatch.status === "known_not_sent") {
      await settleKnownNotSentExecutionAttemptV1({
        pool: input.pool, workerId: input.workerId, claim, attemptId: prepared.attemptId,
      });
    } else if (dispatch.status === "finished" || dispatch.status === "output_withheld") {
      const requestProof = ExecutionRequestProofV1.safeParse(prepared.requestProof);
      if (!requestProof.success) throw new Error("EXECUTION_SETTLEMENT_REQUEST_PROOF_INVALID");
      if (requestProof.data.credentialSourceKind === "byok_entitlement") {
        const settlement = await settleByokExecutionAttemptResourcesV1({
          pool: input.pool, workerId: input.workerId, claim, attemptId: prepared.attemptId,
        });
        if (settlement.status === "pending") {
          await retainUnknownExecutionAttemptExposureV1({
            pool: input.pool, workerId: input.workerId, claim, attemptId: prepared.attemptId,
          });
        }
      } else {
        await retainUnknownExecutionAttemptExposureV1({
          pool: input.pool, workerId: input.workerId, claim, attemptId: prepared.attemptId,
        });
      }
    } else if (dispatch.status === "unknown") {
      await retainUnknownExecutionAttemptExposureV1({
        pool: input.pool, workerId: input.workerId, claim, attemptId: prepared.attemptId,
      });
    }
    const cancellation = await acknowledgeIfCancellationRequested();
    if (cancellation) return cancellationResult(cancellation);
    // The provider attempt may already be durably finished and its candidate staged
    // when shutdown or lease loss aborts this consumer. Do not mislabel that
    // candidate as rejected; leave the leased node for the database reaper, which
    // moves expired work to recovery_required without replaying the provider send.
    if (leaseController.signal.aborted && dispatch.status === "finished"
      && dispatch.state.content === "candidate_ready") {
      throw new Error("EXECUTION_NODE_ABORTED_AFTER_CANDIDATE_CAPTURE");
    }
    if (dispatch.status === "finished" && dispatch.state.content === "candidate_ready"
      && dispatch.identityDrift === false && !leaseController.signal.aborted) {
      try {
        const nodeInputs = await readExecutionNodeJobV1({ query, workerId: input.workerId, claim });
        const verifiedInputs = ExecutionNodeJobInputsV1.parse(nodeInputs);
        if ((verifiedInputs.routeBinding.mode === "work" || verifiedInputs.routeBinding.mode === "war_soul")
          && verifiedInputs.routeBinding.lane === "raw") {
          await publishWorkByokRawAnswerV1({ pool: input.pool, query, workerId: input.workerId,
            claim, nodeInputs: verifiedInputs, requestProof: prepared.requestProof, signal: leaseController.signal });
        } else {
          await persistModelCandidateAsNodeArtifactV1({
            pool: input.pool, query, workerId: input.workerId, claim,
            nodeInputs: verifiedInputs, requestProof: prepared.requestProof, signal: leaseController.signal,
          });
          if (leaseController.signal.aborted) throw leaseController.signal.reason instanceof Error
            ? leaseController.signal.reason : new Error("EXECUTION_NODE_CONSUMER_ABORTED");
          await completeExecutionNodeJobV1({ query, workerId: input.workerId, claim });
        }
      } catch (error) {
        const cancellation = await acknowledgeIfCancellationRequested();
        if (cancellation) return cancellationResult(cancellation);
        const candidateRejectionCode = workByokRawCandidateRejectionCodeV1(error);
        if (candidateRejectionCode) {
          const receipt = await finishExecutionNodeOutcomeV1({ query, workerId: input.workerId, claim,
            outcome: "candidate_rejected", reasonCode: candidateRejectionCode });
          return { executionJobId: claim.executionJobId, nodeId: claim.nodeId,
            status: receipt.state === "ready" ? "retry_queued" : receipt.state,
            reasonCode: candidateRejectionCode };
        }
        throw error;
      }
      try {
        await appendExecutionNodeProgressV1({ query, workerId: input.workerId, claim, phase: "response_captured" });
      } catch (error) {
        const reasonCode = error instanceof Error && /^[A-Z][A-Z0-9_]{0,63}$/.test(error.message)
          ? error.message : "EXECUTION_PROGRESS_EVENT_WRITE_FAILED";
        console.error(JSON.stringify({ level: "error", event: "execution_progress_projection_failed",
          phase: "response_captured", reasonCode }));
      }
      return { executionJobId: claim.executionJobId, nodeId: claim.nodeId, status: "succeeded" };
    }
    const outcome = dispatch.status === "known_not_sent" ? "known_not_sent"
      : dispatch.status === "output_withheld" ? "output_withheld"
      : dispatch.status === "authorization_denied" ? "authorization_denied"
      : dispatch.status === "finished" && dispatch.state.content === "candidate_ready"
        ? "candidate_rejected" : "unknown";
    const reasonCode = "reasonCode" in dispatch && typeof dispatch.reasonCode === "string"
      && /^[A-Z][A-Z0-9_]{0,63}$/.test(dispatch.reasonCode) ? dispatch.reasonCode
      : outcome === "candidate_rejected" ? "EXECUTION_CANDIDATE_NOT_ACCEPTED" : "EXECUTION_OUTCOME_UNAVAILABLE";
    const receipt = await finishExecutionNodeOutcomeV1({ query, workerId: input.workerId, claim, outcome, reasonCode });
    return { executionJobId: claim.executionJobId, nodeId: claim.nodeId,
      status: receipt.state === "ready" ? "retry_queued" : receipt.state, reasonCode };
  } finally {
    clearInterval(renewalTimer);
    signal.removeEventListener("abort", abortFromParent);
  }
}

async function persistModelCandidateAsNodeArtifactV1(input: {
  pool: Pool;
  query: ExecutionNodeQueueQueryV1;
  workerId: string;
  claim: unknown;
  nodeInputs: unknown;
  requestProof: unknown;
  signal?: AbortSignal;
}): Promise<void> {
  const assertActive = () => {
    if (input.signal?.aborted) throw input.signal.reason instanceof Error
      ? input.signal.reason : new Error("EXECUTION_NODE_CONSUMER_ABORTED");
  };
  assertActive();
  const claim = ExecutionNodeJobClaimV1.safeParse(input.claim);
  const nodeInputs = ExecutionNodeJobInputsV1.safeParse(input.nodeInputs);
  const expectedProof = ExecutionRequestProofV1.safeParse(input.requestProof);
  const planValue = nodeInputs.success && nodeInputs.data.routeDecisionInput
    && typeof nodeInputs.data.routeDecisionInput === "object" && !Array.isArray(nodeInputs.data.routeDecisionInput)
    ? (nodeInputs.data.routeDecisionInput as Record<string, unknown>).plan : null;
  const plan = PlanCandidateV1.safeParse(planValue);
  if (!claim.success || !nodeInputs.success || !expectedProof.success || !plan.success
    || claim.data.executionKind !== "model" || nodeInputs.data.executionKind !== "model"
    || nodeInputs.data.executionJobId !== claim.data.executionJobId
    || nodeInputs.data.leaseFence !== claim.data.leaseFence
    || nodeInputs.data.routeBindingId !== claim.data.routeBindingId
    || plan.data.digest !== nodeInputs.data.routeBinding.planDigest) {
    throw new Error("EXECUTION_NODE_MODEL_ARTIFACT_SCOPE_INVALID");
  }
  const candidate = await readExecutionNodeCandidateV1(input);
  const lineage = await readExecutionNodePredecessorArtifactsV1(input);
  const predecessors = selectExecutionNodeDirectPredecessorsV1({ plan: plan.data,
    nodeId: claim.data.nodeId, lineage });
  if (candidate.requestProof.digest !== expectedProof.data.digest) {
    throw new Error("EXECUTION_NODE_CANDIDATE_REQUEST_PROOF_MISMATCH");
  }
  const candidateBytes = await readExecutionCandidateObjectV1({ pool: input.pool,
    requestProof: candidate.requestProof, manifest: candidate.candidateManifest,
    ...(input.signal ? { signal: input.signal } : {}) });
  assertActive();
  const schema = await readExecutionOutputSchemaV1(input);
  assertActive();
  if (candidate.candidateManifest.body.schemaValidation === null
    || candidate.candidateManifest.body.schemaValidation.schemaDigest !== schema.schemaDigest
    || candidate.candidateManifest.body.schemaValidation.validatorRevision !== EXECUTION_OUTPUT_SCHEMA_VALIDATOR_REVISION_V2
    || schema.schemaBody["x-noitra-output-media-type"] !== candidate.candidateManifest.body.declaredMediaType) {
    throw new Error("EXECUTION_NODE_CANDIDATE_SCHEMA_RECEIPT_MISMATCH");
  }
  const identity = await readExecutionNodeArtifactIdentityV1({ query: input.query,
    workerId: input.workerId, claim: input.claim });
  assertActive();
  const node = plan.data.body.nodes.find((item) => item.id === claim.data.nodeId);
  if (!node) throw new Error("EXECUTION_NODE_CANDIDATE_PLAN_NODE_MISSING");
  const ids = deriveExecutionNodeArtifactIdsV1({ executionJobId: identity.executionJobId,
    nodeId: identity.nodeId, outputPorts: node.outputs.map((output) => output.port) });
  const artifact = sealExecutionNodeArtifactFromModelCandidateV1({
    scope: {
      artifactId: ids.artifactId, workspaceId: candidate.requestProof.workspaceId,
      runId: candidate.requestProof.runId, laneId: candidate.requestProof.laneId,
      routeBindingId: nodeInputs.data.routeBindingId,
      stageGeneration: candidate.requestProof.bindingGeneration,
      executionJobId: claim.data.executionJobId,
      nodeId: candidate.requestProof.nodeId, createdAtUtc: identity.createdAtUtc,
    },
    plan: plan.data, predecessorArtifacts: predecessors, requestProof: candidate.requestProof,
    candidateManifest: candidate.candidateManifest, candidateBytes,
    outputObjectRef: ids.outputObjectRefs.get(node.outputs[0]!.port)!,
  });
  if (!artifact) throw new Error("EXECUTION_NODE_CANDIDATE_ARTIFACT_SEAL_FAILED");
  assertActive();
  // Commit the exact object references before writing Storage so a crash can
  // reconcile every object from its durable manifest. The job is not marked
  // succeeded until Storage is reread and verified below.
  await persistExecutionNodeArtifactV1({ query: input.query, workerId: input.workerId,
    claim: input.claim, nodeInputs: input.nodeInputs, artifact, predecessorArtifacts: predecessors });
  assertActive();
  await stageAndVerifyExecutionNodeArtifactObjectsV1({ pool: input.pool, artifact, plan: plan.data,
    predecessorArtifacts: predecessors,
    outputs: artifact.body.outputs.map((output) => ({ port: output.port, bytes: candidateBytes })),
    ...(input.signal ? { signal: input.signal } : {}),
  });
  assertActive();
}
