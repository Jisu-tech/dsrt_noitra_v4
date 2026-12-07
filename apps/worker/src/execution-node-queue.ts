import { randomUUID, createHash } from "node:crypto";
import { canonicalJson } from "@noitra/admission";
import {
  ExecutionNodeArtifactV1,
  ExecutionAttemptPreparationReceiptV1,
  ExecutionNodeJobClaimV1,
  ExecutionNodeJobInputsV1,
  ExecutionNodeJobRenewalV1,
  ExecutionRequestProofV1,
  ExecutionProviderEndpointSourceV1,
  ExecutionTokenCountEvidenceV1,
  PlanCandidateV1,
} from "@noitra/contracts/v1";
import { buildVerifiedProviderEndpointConfigV1, classifyProviderRequestPayloadV1,
  verifyDataClassificationDispatchProofV1, verifyExactRequestPayloadV1, verifyRequestFitEvidenceV1 } from "@noitra/execution";
import { verifyExecutionNodeArtifactLineageScopeV1, verifyExecutionNodeArtifactLineageV1 } from "@noitra/execution";
import { verifyRouteBindingV1, verifyWorkByokBaselineContractV1 } from "@noitra/planning";
import { z } from "zod";

export type ExecutionNodeQueueQueryV1 = (
  sql: string,
  values: readonly unknown[],
) => Promise<{ rows: Array<{ job?: unknown; inputs?: unknown; lease?: unknown; attempt?: unknown; progress?: unknown; artifact?: unknown; artifacts?: unknown; candidate?: unknown; recovered?: unknown; cancellation?: unknown; cancellationAck?: unknown; identity?: unknown }> }>;

export const ExecutionNodeRouteJobClaimV1 = z.strictObject({
  schemaVersion: z.literal(1), routeJobId: z.uuid(), planExecutionId: z.uuid(), executionJobId: z.uuid(),
  routeBindingId: z.uuid(), routeDecisionId: z.uuid(), workspaceId: z.uuid(), runId: z.uuid(), laneId: z.uuid(),
  stageGeneration: z.number().int().min(1).max(2_147_483_647),
  nodeId: z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/),
  nodeOrdinal: z.number().int().min(0).max(15),
  dependsOn: z.array(z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/)).min(1).max(15),
  leaseFence: z.string().regex(/^[1-9][0-9]{0,18}$/), leaseUntilUtc: z.iso.datetime(),
  attempt: z.number().int().min(1).max(5),
}).superRefine((claim, ctx) => {
  if (new Set(claim.dependsOn).size !== claim.dependsOn.length || claim.dependsOn.includes(claim.nodeId)) {
    ctx.addIssue({ code: "custom", message: "A route claim must have unique, non-self predecessor nodes." });
  }
});
export type ExecutionNodeRouteJobClaimV1 = z.infer<typeof ExecutionNodeRouteJobClaimV1>;

const ExecutionNodeRouteInputsV1 = z.strictObject({
  schemaVersion: z.literal(1), routeJobId: z.uuid(), planExecutionId: z.uuid(), executionJobId: z.uuid(),
  workspaceId: z.uuid(), routeBindingId: z.uuid(), routeDecisionId: z.uuid(), runId: z.uuid(), laneId: z.uuid(),
  stageGeneration: z.number().int().min(1).max(2_147_483_647),
  nodeId: z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/),
  plan: PlanCandidateV1,
  dependsOn: z.array(z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/)).min(1).max(15),
  predecessorArtifacts: z.array(ExecutionNodeArtifactV1).min(1).max(15),
  leaseFence: z.string().regex(/^[1-9][0-9]{0,18}$/),
});

/** Claim a model route job only after SQL has observed every predecessor artifact. */
export async function claimExecutionNodeRouteJobV1(input: {
  query: ExecutionNodeQueueQueryV1;
  workerId: string;
  leaseSeconds: number;
}) {
  if (!z.uuid().safeParse(input.workerId).success || !Number.isInteger(input.leaseSeconds)
    || input.leaseSeconds < 10 || input.leaseSeconds > 300) throw new Error("EXECUTION_NODE_ROUTE_CLAIM_REQUEST_INVALID");
  const result = await input.query(
    "select private.claim_execution_node_route_job_v1($1::uuid,$2::integer) as job",
    [input.workerId, input.leaseSeconds],
  );
  const raw = result.rows[0]?.job;
  if (raw === null || raw === undefined) return null;
  const claim = ExecutionNodeRouteJobClaimV1.safeParse(raw);
  if (!claim.success) throw new Error("EXECUTION_NODE_ROUTE_CLAIM_INVALID");
  return claim.data;
}

/** Read immutable plan and predecessor manifests under the current route-job fence. */
export async function readExecutionNodeRouteJobV1(input: {
  query: ExecutionNodeQueueQueryV1;
  workerId: string;
  claim: unknown;
}) {
  const claim = ExecutionNodeRouteJobClaimV1.safeParse(input.claim);
  if (!claim.success || !z.uuid().safeParse(input.workerId).success) {
    throw new Error("EXECUTION_NODE_ROUTE_READ_REQUEST_INVALID");
  }
  const result = await input.query(
    "select private.read_execution_node_route_job_v1($1::uuid,$2::uuid,$3::uuid,$4::bigint) as inputs",
    [input.workerId, claim.data.workspaceId, claim.data.routeJobId, claim.data.leaseFence],
  );
  const inputs = ExecutionNodeRouteInputsV1.safeParse(result.rows[0]?.inputs);
  if (!inputs.success || inputs.data.routeJobId !== claim.data.routeJobId
    || inputs.data.planExecutionId !== claim.data.planExecutionId
    || inputs.data.executionJobId !== claim.data.executionJobId
    || inputs.data.workspaceId !== claim.data.workspaceId
    || inputs.data.routeBindingId !== claim.data.routeBindingId
    || inputs.data.routeDecisionId !== claim.data.routeDecisionId
    || inputs.data.runId !== claim.data.runId || inputs.data.laneId !== claim.data.laneId
    || inputs.data.stageGeneration !== claim.data.stageGeneration || inputs.data.nodeId !== claim.data.nodeId
    || inputs.data.leaseFence !== claim.data.leaseFence
    || JSON.stringify(inputs.data.dependsOn) !== JSON.stringify(claim.data.dependsOn)) {
    throw new Error("EXECUTION_NODE_ROUTE_CLAIM_INPUT_MISMATCH");
  }
  const target = inputs.data.plan.body.nodes.find((node) => node.id === claim.data.nodeId);
  const expectedDependencies = target?.inputs.filter((item) => item.kind === "edge")
    .map((item) => item.producerId).filter((id, index, all) => all.indexOf(id) === index).sort();
  const verifiedLineage = verifyExecutionNodeArtifactLineageV1({
    plan: inputs.data.plan, nodeId: claim.data.nodeId, artifacts: inputs.data.predecessorArtifacts,
  });
  if (!target || target.kind !== "generate" || !expectedDependencies || expectedDependencies.length === 0
    || JSON.stringify(expectedDependencies) !== JSON.stringify(claim.data.dependsOn)
    || !verifiedLineage || verifiedLineage.length !== inputs.data.predecessorArtifacts.length
    || !verifyExecutionNodeArtifactLineageScopeV1({ artifacts: verifiedLineage ?? [],
      workspaceId: claim.data.workspaceId, runId: claim.data.runId, laneId: claim.data.laneId,
      planDigest: inputs.data.plan.digest })) {
    throw new Error("EXECUTION_NODE_ROUTE_PREDECESSOR_LINEAGE_INVALID");
  }
  return inputs.data;
}

/** Recover only expired route leases; SQL decides retry versus terminal recovery. */
export async function recoverExpiredExecutionNodeRouteJobsV1(input: {
  query: ExecutionNodeQueueQueryV1;
  batchSize: number;
}): Promise<number> {
  if (!Number.isInteger(input.batchSize) || input.batchSize < 1 || input.batchSize > 100) {
    throw new Error("EXECUTION_NODE_ROUTE_RECOVERY_REQUEST_INVALID");
  }
  const result = await input.query(
    "select private.recover_expired_execution_node_route_jobs_v1($1::integer) as recovered",
    [input.batchSize],
  );
  const recovered = result.rows[0]?.recovered;
  if (typeof recovered !== "number" || !Number.isInteger(recovered) || recovered < 0 || recovered > input.batchSize) {
    throw new Error("EXECUTION_NODE_ROUTE_RECOVERY_RECEIPT_INVALID");
  }
  return recovered;
}

/** Extend a route lease without changing its fencing token. */
export async function renewExecutionNodeRouteJobV1(input: {
  query: ExecutionNodeQueueQueryV1;
  workerId: string;
  claim: unknown;
  leaseSeconds: number;
}) {
  const claim = ExecutionNodeRouteJobClaimV1.safeParse(input.claim);
  if (!claim.success || !z.uuid().safeParse(input.workerId).success || !Number.isInteger(input.leaseSeconds)
    || input.leaseSeconds < 10 || input.leaseSeconds > 300) {
    throw new Error("EXECUTION_NODE_ROUTE_RENEW_REQUEST_INVALID");
  }
  const result = await input.query(
    "select private.renew_execution_node_route_job_v1($1::uuid,$2::uuid,$3::uuid,$4::bigint,$5::integer) as lease",
    [input.workerId, claim.data.workspaceId, claim.data.routeJobId, claim.data.leaseFence, input.leaseSeconds],
  );
  const lease = z.strictObject({ schemaVersion: z.literal(1), routeJobId: z.uuid(),
    leaseFence: z.string().regex(/^[1-9][0-9]{0,18}$/), leaseUntilUtc: z.iso.datetime() })
    .safeParse(result.rows[0]?.lease);
  if (!lease.success || lease.data.routeJobId !== claim.data.routeJobId
    || lease.data.leaseFence !== claim.data.leaseFence
    || Date.parse(lease.data.leaseUntilUtc) <= Date.now()) {
    throw new Error("EXECUTION_NODE_ROUTE_RENEW_RECEIPT_INVALID");
  }
  return lease.data;
}

/** Close expired execution leases and their public lane/run state before claiming new work. */
export async function recoverExpiredExecutionNodeJobsV1(input: {
  query: ExecutionNodeQueueQueryV1;
  batchSize: number;
}): Promise<number> {
  if (!Number.isInteger(input.batchSize) || input.batchSize < 1 || input.batchSize > 100) {
    throw new Error("EXECUTION_NODE_RECOVERY_REQUEST_INVALID");
  }
  const result = await input.query(
    "select private.recover_expired_execution_node_job($1::integer) as recovered",
    [input.batchSize],
  );
  const recovered = result.rows[0]?.recovered;
  if (typeof recovered !== "number" || !Number.isInteger(recovered) || recovered < 0 || recovered > input.batchSize) {
    throw new Error("EXECUTION_NODE_RECOVERY_RECEIPT_INVALID");
  }
  return recovered;
}

/** Read the durable lane-cancellation request under the current worker fence. */
export async function readExecutionNodeCancellationV1(input: {
  query: ExecutionNodeQueueQueryV1;
  workerId: string;
  claim: unknown;
}) {
  const claim = ExecutionNodeJobClaimV1.safeParse(input.claim);
  if (!claim.success || !z.uuid().safeParse(input.workerId).success
    || !["model", "local"].includes(claim.data.executionKind)) throw new Error("EXECUTION_NODE_CANCELLATION_READ_INVALID");
  const result = await input.query(
    "select private.read_execution_node_cancellation_v1($1::uuid,$2::uuid,$3::uuid,$4::bigint) as cancellation",
    [input.workerId, claim.data.workspaceId, claim.data.executionJobId, claim.data.leaseFence],
  );
  const receipt = z.strictObject({ schemaVersion: z.literal(1), executionJobId: z.uuid(),
    leaseFence: z.string().regex(/^[1-9][0-9]{0,18}$/), cancellationRequested: z.boolean(),
    reasonCode: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/).nullable() })
    .safeParse(result.rows[0]?.cancellation);
  if (!receipt.success || receipt.data.executionJobId !== claim.data.executionJobId
    || receipt.data.leaseFence !== claim.data.leaseFence
    || receipt.data.cancellationRequested !== (receipt.data.reasonCode !== null)) {
    throw new Error("EXECUTION_NODE_CANCELLATION_RECEIPT_INVALID");
  }
  return receipt.data;
}

/** Acknowledge cancellation only after the provider adapter has stopped and persisted its outcome. */
export async function acknowledgeExecutionNodeCancellationV1(input: {
  query: ExecutionNodeQueueQueryV1;
  workerId: string;
  claim: unknown;
}) {
  const claim = ExecutionNodeJobClaimV1.safeParse(input.claim);
  if (!claim.success || !z.uuid().safeParse(input.workerId).success
    || !["model", "local"].includes(claim.data.executionKind)) throw new Error("EXECUTION_NODE_CANCELLATION_ACK_INVALID");
  const result = await input.query(
    'select private.acknowledge_execution_node_cancellation_v1($1::uuid,$2::uuid,$3::uuid,$4::bigint) as "cancellationAck"',
    [input.workerId, claim.data.workspaceId, claim.data.executionJobId, claim.data.leaseFence],
  );
  const receipt = z.strictObject({ schemaVersion: z.literal(1), executionJobId: z.uuid(),
    state: z.enum(["cancelled", "recovery_required"]),
    dispatchState: z.enum(["prepared", "send_permitted", "acceptance_observed", "known_not_sent",
      "definitive_rejected", "unknown", "finished"]).nullable(), budgetHoldPreserved: z.literal(true) })
    .safeParse(result.rows[0]?.cancellationAck);
  if (!receipt.success || receipt.data.executionJobId !== claim.data.executionJobId) {
    throw new Error("EXECUTION_NODE_CANCELLATION_ACK_RECEIPT_INVALID");
  }
  return receipt.data;
}

/** Claim one currently eligible DAG node. Expired claims are recovered, never replayed. */
export async function claimExecutionNodeJobV1(input: {
  query: ExecutionNodeQueueQueryV1;
  workerId: string;
  leaseSeconds: number;
}) {
  if (!z.uuid().safeParse(input.workerId).success || !Number.isInteger(input.leaseSeconds)
    || input.leaseSeconds < 10 || input.leaseSeconds > 300) throw new Error("EXECUTION_NODE_CLAIM_REQUEST_INVALID");
  const result = await input.query(
    "select private.claim_execution_node_job($1::uuid,$2::integer) as job",
    [input.workerId, input.leaseSeconds],
  );
  const raw = result.rows[0]?.job;
  if (raw === null || raw === undefined) return null;
  const claim = ExecutionNodeJobClaimV1.safeParse(raw);
  if (!claim.success) throw new Error("EXECUTION_NODE_CLAIM_INVALID");
  return claim.data;
}

/** Read the exact immutable route and node only while the worker's fence is current. */
export async function readExecutionNodeJobV1(input: {
  query: ExecutionNodeQueueQueryV1;
  workerId: string;
  claim: unknown;
}) {
  if (!z.uuid().safeParse(input.workerId).success) throw new Error("EXECUTION_NODE_READ_REQUEST_INVALID");
  const claim = ExecutionNodeJobClaimV1.safeParse(input.claim);
  if (!claim.success) throw new Error("EXECUTION_NODE_CLAIM_INVALID");
  const result = await input.query(
    "select private.read_execution_node_job($1::uuid,$2::uuid,$3::uuid,$4::bigint) as inputs",
    [input.workerId, claim.data.workspaceId, claim.data.executionJobId, claim.data.leaseFence],
  );
  const parsed = ExecutionNodeJobInputsV1.safeParse(result.rows[0]?.inputs);
  if (!parsed.success) throw new Error("EXECUTION_NODE_INPUTS_INVALID");
  const value = parsed.data;
  if (value.executionJobId !== claim.data.executionJobId || value.workspaceId !== claim.data.workspaceId
    || value.routeOutboxId !== claim.data.routeOutboxId
    || value.routeBindingId !== claim.data.routeBindingId
    || value.routeDecisionId !== claim.data.routeDecisionId
    || value.runId !== claim.data.runId || value.laneId !== claim.data.laneId
    || value.stageGeneration !== claim.data.stageGeneration || value.nodeId !== claim.data.nodeId
    || value.executionKind !== claim.data.executionKind || value.leaseFence !== claim.data.leaseFence
    || JSON.stringify(value.dependsOn) !== JSON.stringify(claim.data.dependsOn)) {
    throw new Error("EXECUTION_NODE_CLAIM_INPUT_MISMATCH");
  }
  const binding = verifyRouteBindingV1(value.routeBinding);
  if (!binding || binding.digest !== value.routeBindingDigest) throw new Error("EXECUTION_ROUTE_BINDING_INVALID");
  if ((binding.mode === "work" || binding.mode === "war_soul") && binding.lane === "raw") {
    const baseline = verifyWorkByokBaselineContractV1(value.baselineContract, value.baselineTaskText);
    if (!baseline || baseline.digest !== binding.baselineContractDigest
      || baseline.workspaceId !== value.workspaceId || baseline.runId !== value.runId
      || baseline.laneId !== value.laneId || baseline.stageGeneration !== value.stageGeneration
      || baseline.boundNode.nodeId !== value.nodeId) {
      throw new Error("EXECUTION_WORK_BYOK_BASELINE_INVALID");
    }
    return { ...value, routeBinding: binding, baselineContract: baseline };
  }
  return { ...value, routeBinding: binding };
}

export async function renewExecutionNodeJobV1(input: {
  query: ExecutionNodeQueueQueryV1;
  workerId: string;
  claim: unknown;
  leaseSeconds: number;
}) {
  const claim = ExecutionNodeJobClaimV1.safeParse(input.claim);
  if (!claim.success || !z.uuid().safeParse(input.workerId).success
    || !Number.isInteger(input.leaseSeconds) || input.leaseSeconds < 10 || input.leaseSeconds > 300) {
    throw new Error("EXECUTION_NODE_RENEW_REQUEST_INVALID");
  }
  const result = await input.query(
    "select private.renew_execution_node_job($1::uuid,$2::uuid,$3::uuid,$4::bigint,$5::integer) as lease",
    [input.workerId, claim.data.workspaceId, claim.data.executionJobId, claim.data.leaseFence, input.leaseSeconds],
  );
  const renewal = ExecutionNodeJobRenewalV1.safeParse(result.rows[0]?.lease);
  if (!renewal.success || renewal.data.executionJobId !== claim.data.executionJobId
    || renewal.data.leaseFence !== claim.data.leaseFence) throw new Error("EXECUTION_NODE_RENEWAL_INVALID");
  return renewal.data;
}

export async function completeExecutionNodeJobV1(input: {
  query: ExecutionNodeQueueQueryV1;
  workerId: string;
  claim: unknown;
}): Promise<void> {
  const claim = ExecutionNodeJobClaimV1.safeParse(input.claim);
  if (!claim.success || !z.uuid().safeParse(input.workerId).success) throw new Error("EXECUTION_NODE_COMPLETE_REQUEST_INVALID");
  const result = await input.query(
    "select private.complete_execution_node_job($1::uuid,$2::uuid,$3::uuid,$4::bigint) as job",
    [input.workerId, claim.data.workspaceId, claim.data.executionJobId, claim.data.leaseFence],
  );
  const acknowledgement = z.strictObject({ schemaVersion: z.literal(1), executionJobId: z.uuid(), state: z.literal("succeeded") })
    .safeParse(result.rows[0]?.job);
  if (!acknowledgement.success || acknowledgement.data.executionJobId !== claim.data.executionJobId) {
    throw new Error("EXECUTION_NODE_COMPLETION_INVALID");
  }
}

/** Publish a minimal public lifecycle marker after its private queue transition commits. */
export async function appendExecutionNodeProgressV1(input: {
  query: ExecutionNodeQueueQueryV1;
  workerId: string;
  claim: unknown;
  phase: "started" | "request_prepared" | "provider_opened" | "response_captured";
}) {
  const claim = ExecutionNodeJobClaimV1.safeParse(input.claim);
  if (!claim.success || !z.uuid().safeParse(input.workerId).success || claim.data.executionKind !== "model") {
    throw new Error("EXECUTION_NODE_PROGRESS_REQUEST_INVALID");
  }
  const functionName = input.phase === "request_prepared"
    ? "private.append_execution_request_prepared"
    : "private.append_execution_node_progress";
  const result = await input.query(
    `select ${functionName}($1::uuid,$2::uuid,$3::uuid,$4::bigint${input.phase === "request_prepared" ? "" : ",$5::text"}) as progress`,
    input.phase === "request_prepared"
      ? [input.workerId, claim.data.workspaceId, claim.data.executionJobId, claim.data.leaseFence]
      : [input.workerId, claim.data.workspaceId, claim.data.executionJobId, claim.data.leaseFence, input.phase],
  );
  const receipt = z.strictObject({ schemaVersion: z.literal(1), executionJobId: z.uuid(),
    phase: z.enum(["started", "request_prepared", "provider_opened", "output_progress", "response_captured"]),
    eventSequence: z.string().regex(/^[1-9][0-9]{0,18}$/).nullable(),
    replayed: z.boolean(), published: z.boolean() }).superRefine((value, context) => {
      if (value.published !== (value.eventSequence !== null)
        || (value.phase !== "output_progress" && !value.published)
        || (value.replayed && !value.published)) {
        context.addIssue({ code: "custom", path: ["published"], message: "Progress receipt publication state is inconsistent." });
      }
    }).safeParse(result.rows[0]?.progress);
  if (!receipt.success || receipt.data.executionJobId !== claim.data.executionJobId
    || receipt.data.phase !== input.phase) throw new Error("EXECUTION_NODE_PROGRESS_RECEIPT_INVALID");
  return receipt.data;
}

/** Persist one terminal, retryable, or recovery-required execution-node outcome under its current fence. */
export async function finishExecutionNodeOutcomeV1(input: {
  query: ExecutionNodeQueueQueryV1;
  workerId: string;
  claim: unknown;
  outcome: "known_not_sent" | "unknown" | "output_withheld" | "candidate_rejected" | "authorization_denied" | "preparation_failed";
  reasonCode: string;
}) {
  const claim = ExecutionNodeJobClaimV1.safeParse(input.claim);
  if (!claim.success || !z.uuid().safeParse(input.workerId).success
    || !["model", "local"].includes(claim.data.executionKind)
    || (claim.data.executionKind === "local" && input.outcome !== "preparation_failed")
    || !/^[A-Z][A-Z0-9_]{0,63}$/.test(input.reasonCode)) {
    throw new Error("EXECUTION_NODE_OUTCOME_REQUEST_INVALID");
  }
  const result = await input.query(
    "select private.finish_execution_node_outcome($1::uuid,$2::uuid,$3::uuid,$4::bigint,$5::text,$6::text) as job",
    [input.workerId, claim.data.workspaceId, claim.data.executionJobId, claim.data.leaseFence,
      input.outcome, input.reasonCode],
  );
  const receipt = z.strictObject({ schemaVersion: z.literal(1), executionJobId: z.uuid(),
    state: z.enum(["ready", "failed", "recovery_required"]), replayed: z.boolean() })
    .safeParse(result.rows[0]?.job);
  if (!receipt.success || receipt.data.executionJobId !== claim.data.executionJobId) {
    throw new Error("EXECUTION_NODE_OUTCOME_RECEIPT_INVALID");
  }
  return receipt.data;
}

/** Persist a digest-bound request and tokenizer/upper-bound evidence under the current node lease. */
export async function prepareExecutionAttemptV1(input: {
  query: ExecutionNodeQueueQueryV1;
  workerId: string;
  claim: unknown;
  nodeInputs: unknown;
  attemptId?: string;
  requestProof: unknown;
  tokenCountEvidence: unknown;
  endpointSource: unknown;
  requestPayload: Uint8Array;
  futureClassificationAuthority?: { futureInputBoundDigest: string; envelopeDigest: string };
}) {
  const claim = ExecutionNodeJobClaimV1.safeParse(input.claim);
  const nodeInputs = ExecutionNodeJobInputsV1.safeParse(input.nodeInputs);
  const proof = ExecutionRequestProofV1.safeParse(input.requestProof);
  const evidence = ExecutionTokenCountEvidenceV1.safeParse(input.tokenCountEvidence);
  const endpointSource = ExecutionProviderEndpointSourceV1.safeParse(input.endpointSource);
  const attemptId = input.attemptId ?? randomUUID();
  if (!claim.success || !nodeInputs.success || !proof.success || !evidence.success || !endpointSource.success
    || !z.uuid().safeParse(input.workerId).success || !z.uuid().safeParse(attemptId).success
    || !(input.requestPayload instanceof Uint8Array)) throw new Error("EXECUTION_ATTEMPT_PREPARATION_INVALID");

  const job = claim.data;
  const current = nodeInputs.data;
  const request = proof.data;
  const tokenEvidence = evidence.data;
  const endpointAuthority = endpointSource.data;
  const binding = verifyRouteBindingV1(current.routeBinding);
  if (!binding || binding.digest !== current.routeBindingDigest || input.workerId !== current.leaseOwner
    || current.executionJobId !== job.executionJobId || current.workspaceId !== job.workspaceId
    || current.routeBindingId !== job.routeBindingId || current.routeDecisionId !== job.routeDecisionId
    || current.runId !== job.runId || current.laneId !== job.laneId || current.stageGeneration !== job.stageGeneration
    || current.nodeId !== job.nodeId || current.executionKind !== "model" || job.executionKind !== "model"
    || current.leaseFence !== job.leaseFence || Date.parse(current.leaseUntilUtc) <= Date.now()
    || request.attemptId !== attemptId || request.workspaceId !== job.workspaceId
    || current.routeBinding.dataPolicyDigest !== request.dataPolicyDigest
    || request.runId !== job.runId || request.laneId !== job.laneId || request.nodeId !== job.nodeId
    || request.bindingGeneration !== job.stageGeneration || request.routeBindingDigest !== binding.digest
    || request.attemptOrdinal < 1 || request.attemptOrdinal > 5
    || !Array.isArray(request.inputArtifacts)) {
    throw new Error("EXECUTION_ATTEMPT_SCOPE_MISMATCH");
  }

  if (endpointAuthority.workerId !== input.workerId || endpointAuthority.workspaceId !== job.workspaceId
    || endpointAuthority.executionJobId !== job.executionJobId || endpointAuthority.routeBindingId !== job.routeBindingId
    || endpointAuthority.routeBindingDigest !== binding.digest || endpointAuthority.runId !== job.runId
    || endpointAuthority.laneId !== job.laneId || endpointAuthority.stageGeneration !== job.stageGeneration
    || endpointAuthority.nodeId !== job.nodeId || endpointAuthority.leaseFence !== job.leaseFence
    || endpointAuthority.deploymentRevisionId !== request.deploymentRevisionId
    || endpointAuthority.registryConfig.providerId !== request.providerId
    || endpointAuthority.registryConfig.configDigest !== request.endpointConfigDigest) {
    throw new Error("EXECUTION_ENDPOINT_SOURCE_SCOPE_MISMATCH");
  }
  const endpointConfig = buildVerifiedProviderEndpointConfigV1({
    registryConfig: endpointAuthority.registryConfig,
    expectedProviderId: request.providerId,
    expectedConfigKey: endpointAuthority.registryConfig.configKey,
    expectedConfigDigest: request.endpointConfigDigest,
  });
  if (!endpointConfig.ok) throw new Error("EXECUTION_ENDPOINT_SOURCE_INTEGRITY_FAILED");

  const boundNode = binding.nodes.find((node) => node.nodeId === job.nodeId);
  const exactPayload = verifyExactRequestPayloadV1(request, input.requestPayload);
  const fitEvidence = verifyRequestFitEvidenceV1(request, tokenEvidence, new Date().toISOString());
  if (!exactPayload.ok || !fitEvidence.ok) throw new Error("EXECUTION_ATTEMPT_REQUEST_EVIDENCE_INVALID");
  const dataClassification = classifyProviderRequestPayloadV1({
    payload: input.requestPayload,
    requestedModelId: request.requestedModelId,
    reservedOutputTokens: request.reservedOutputTokens,
  });
  if (!dataClassification.ok || dataClassification.apiSurface === null
    || dataClassification.receipt.dataClassificationDigest !== request.dataClassificationDigest
    || dataClassification.apiSurface !== endpointConfig.endpointConfig.apiSurface
    || canonicalJson(dataClassification.receipt.requiredDataClasses) !== canonicalJson(request.requiredDataClasses)) {
    throw new Error("EXECUTION_ATTEMPT_DATA_CLASSIFICATION_MISMATCH");
  }
  const exactRouteClassification = !!boundNode
    && boundNode.dataClassificationDigest === request.dataClassificationDigest
    && canonicalJson(boundNode.requiredDataClasses) === canonicalJson(dataClassification.receipt.requiredDataClasses)
    && request.dataClassificationDispatchProof === undefined
    && input.futureClassificationAuthority === undefined;
  const futureRouteClassification = !!boundNode && !!input.futureClassificationAuthority
    && request.dataClassificationDispatchProof !== undefined
    && boundNode.dataClassificationDigest === input.futureClassificationAuthority.envelopeDigest
    && request.dataClassificationDispatchProof.routeAuthority.kind === "future_upper_set"
    && canonicalJson(boundNode.requiredDataClasses)
      === canonicalJson(request.dataClassificationDispatchProof.routeAuthority.envelope.requiredDataClasses)
    && verifyDataClassificationDispatchProofV1({
      proof: request.dataClassificationDispatchProof,
      requestPayloadDigest: request.requestPayloadDigest,
      routeBindingDigest: binding.digest,
      exactClassification: dataClassification.receipt,
      expectedFutureInputBoundDigest: input.futureClassificationAuthority.futureInputBoundDigest,
      expectedEnvelopeDigest: input.futureClassificationAuthority.envelopeDigest,
    });
  if (!boundNode || boundNode.executionKind !== "model" || !boundNode.dataClassificationDigest || !boundNode.requiredDataClasses
    || boundNode.adapterRevision !== request.adapterRevision
    || boundNode.operation !== request.operation
    || boundNode.dataPolicyDigest !== request.dataPolicyDigest
    || (!exactRouteClassification && !futureRouteClassification)
    || request.requiredDataClasses.some((classId) => !boundNode.allowedDataClasses.includes(classId))
    || boundNode.deploymentRevisionId !== request.deploymentRevisionId
    || boundNode.credentialSourceKind !== request.credentialSourceKind
    || boundNode.credentialEpoch !== request.credentialEpoch
    || !boundNode.grantRef || request.attemptOrdinal > boundNode.attemptMax
    || request.maxInputTokens > Number(boundNode.inputUpper)
    || request.maxOutputTokens > Number(boundNode.outputUpper)
    || Date.parse(request.deadlineUtc) > Date.parse(boundNode.deadlineUtc)) {
    throw new Error("EXECUTION_ATTEMPT_ROUTE_MISMATCH");
  }

  const { digest: requestProofDigest, ...requestProofBody } = request;
  const { digest: tokenCountEvidenceDigest, ...tokenCountEvidenceBody } = tokenEvidence;
  const canonicalRequestProof = canonicalJson(requestProofBody);
  const canonicalTokenCountEvidence = canonicalJson(tokenCountEvidenceBody);
  if (createHash("sha256").update(canonicalRequestProof, "utf8").digest("hex") !== requestProofDigest
    || createHash("sha256").update(canonicalTokenCountEvidence, "utf8").digest("hex") !== tokenCountEvidenceDigest) {
    throw new Error("EXECUTION_ATTEMPT_CANONICAL_DIGEST_MISMATCH");
  }

  const result = await input.query(
    "select private.prepare_execution_attempt($1::uuid,$2::uuid,$3::uuid,$4::bigint,$5::uuid,$6::smallint,$7::jsonb,$8::text,$9::bytea,$10::integer,$11::jsonb,$12::text,$13::bytea) as attempt",
    [input.workerId, job.workspaceId, job.executionJobId, job.leaseFence, attemptId,
      request.attemptOrdinal, JSON.stringify(requestProofBody), requestProofDigest,
      Buffer.from(canonicalRequestProof, "utf8"), input.requestPayload.byteLength,
      JSON.stringify(tokenCountEvidenceBody), tokenCountEvidenceDigest,
      Buffer.from(canonicalTokenCountEvidence, "utf8")],
  );
  const receipt = ExecutionAttemptPreparationReceiptV1.safeParse(result.rows[0]?.attempt);
  if (!receipt.success || receipt.data.attemptId !== attemptId
    || receipt.data.attemptOrdinal !== request.attemptOrdinal || receipt.data.leaseFence !== job.leaseFence) {
    throw new Error("EXECUTION_ATTEMPT_PREPARATION_RECEIPT_INVALID");
  }
  return receipt.data;
}
