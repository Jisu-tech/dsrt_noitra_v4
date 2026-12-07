import { randomUUID } from "node:crypto";
import { ExecutionNodeJobClaimV1, ExecutionNodeJobInputsV1, ExecutionTokenCountEvidenceBodyV1 } from "@noitra/contracts/v1";
import { sealExecutionRequestProofV1, sealExecutionTokenCountEvidenceV1 } from "@noitra/execution";
import { PROVIDER_REQUEST_MAX_BYTES_V1 } from "@noitra/execution";
import type { Pool } from "pg";
import { z } from "zod";
import { prepareExecutionAttemptV1 } from "./execution-node-queue.js";
import { rebuildWorkByokBaselineRequestV1 } from "./work-byok-baseline-request-v1.js";

/** Prepare one exact raw BYOK attempt using the normal fenced attempt store and a plan-free proof. */
export async function prepareWorkByokBaselineAttemptV1(input: {
  pool: Pool;
  workerId: string;
  claim: unknown;
  nodeInputs: unknown;
  endpointSource: unknown;
  modelIdentity: unknown;
  effectiveRouteBinding: unknown;
  tokenFitEvidence: unknown;
  tokenCounterProfile: unknown;
  costEnvelope: unknown;
  originalTaskText: unknown;
  signal: AbortSignal;
}) {
  const claim = ExecutionNodeJobClaimV1.safeParse(input.claim);
  const nodeInputs = ExecutionNodeJobInputsV1.safeParse(input.nodeInputs);
  if (!claim.success || !nodeInputs.success || input.signal.aborted
    || claim.data.executionKind !== "model"
    || (nodeInputs.data.routeBinding.mode !== "work" && nodeInputs.data.routeBinding.mode !== "war_soul")
    || nodeInputs.data.routeBinding.lane !== "raw" || input.workerId !== nodeInputs.data.leaseOwner) {
    throw new Error("WORK_BYOK_BASELINE_ATTEMPT_SCOPE_INVALID");
  }
  const rebuilt = rebuildWorkByokBaselineRequestV1({
    workerId: input.workerId, claim: claim.data, nodeInputs: nodeInputs.data,
    endpointSource: input.endpointSource, modelIdentity: input.modelIdentity,
    effectiveRouteBinding: input.effectiveRouteBinding, tokenFitEvidence: input.tokenFitEvidence,
    tokenCounterProfile: input.tokenCounterProfile, costEnvelope: input.costEnvelope,
    originalTaskText: input.originalTaskText, nowUtc: new Date().toISOString(),
  });
  const baseline = nodeInputs.data.baselineContract as Record<string, unknown>;
  const boundNode = nodeInputs.data.routeBinding.nodes.find((node) => node.nodeId === claim.data.nodeId);
  if (!boundNode || boundNode.executionKind !== "model" || !boundNode.operation || !boundNode.credentialSourceKind
    || !boundNode.credentialEpoch || !boundNode.grantRef
    || boundNode.dataClassificationDigest !== rebuilt.classification.dataClassificationDigest
    || JSON.stringify(boundNode.requiredDataClasses) !== JSON.stringify(rebuilt.classification.requiredDataClasses)
    || boundNode.inputUpper !== String(rebuilt.fitEvidence.inputTokenUpperBound)
    || boundNode.outputUpper !== String(rebuilt.fitEvidence.reservedOutputTokens)
    || input.signal.aborted) {
    throw new Error("WORK_BYOK_BASELINE_ATTEMPT_ROUTE_MISMATCH");
  }
  const attemptId = randomUUID();
  const createdAtUtc = new Date().toISOString();
  const ordinalResult = await input.pool.query<{ ordinal: unknown }>(
    "select private.next_execution_attempt_ordinal($1::uuid,$2::uuid,$3::uuid,$4::bigint) as ordinal",
    [input.workerId, claim.data.workspaceId, claim.data.executionJobId, claim.data.leaseFence],
  );
  const ordinal = z.number().int().min(1).max(1).safeParse(ordinalResult.rows[0]?.ordinal);
  const validUntilUtc = [rebuilt.fitEvidence.validUntilUtc, rebuilt.costEnvelope.validUntilUtc]
    .sort((a, b) => Date.parse(a) - Date.parse(b))[0]!;
  if (!ordinal.success || Date.parse(createdAtUtc) >= Date.parse(validUntilUtc)
    || Date.parse(validUntilUtc) <= Date.parse(rebuilt.costEnvelope.dispatchMustFinishByUtc)) {
    throw new Error("WORK_BYOK_BASELINE_ATTEMPT_EVIDENCE_EXPIRED");
  }
  const tokenEvidenceBody = ExecutionTokenCountEvidenceBodyV1.safeParse({
    schemaVersion: 1, requestPayloadDigest: rebuilt.requestPayloadDigest,
    method: "empirical_calibrated_upper_bound", methodRevision: "noitra.route-token-fit-v2.empirical-margin-v1",
    tokenizerRevision: rebuilt.tokenCounterProfile.tokenizerRevision,
    inputTokenUpperBound: rebuilt.fitEvidence.inputTokenUpperBound,
    maxInputTokens: Number(boundNode.inputUpper),
    reservedOutputTokens: rebuilt.fitEvidence.reservedOutputTokens,
    maxOutputTokens: Number(boundNode.outputUpper),
    contextWindowTokens: rebuilt.fitEvidence.contextWindowTokens,
    measuredAtUtc: createdAtUtc, validUntilUtc,
  });
  if (!tokenEvidenceBody.success) throw new Error("WORK_BYOK_BASELINE_TOKEN_EVIDENCE_INVALID");
  const tokenCountEvidence = sealExecutionTokenCountEvidenceV1(tokenEvidenceBody.data);
  if (!tokenCountEvidence) throw new Error("WORK_BYOK_BASELINE_TOKEN_EVIDENCE_SEAL_FAILED");
  const requestProof = sealExecutionRequestProofV1({
    schemaVersion: 1, workspaceId: claim.data.workspaceId, runId: claim.data.runId, laneId: claim.data.laneId,
    attemptId, nodeId: claim.data.nodeId, bindingGeneration: claim.data.stageGeneration,
    attemptOrdinal: ordinal.data, adapterRevision: boundNode.adapterRevision,
    providerId: rebuilt.providerId, modelIdentityId: rebuilt.modelIdentityId,
    requestedModelId: rebuilt.requestedModelId, operation: boundNode.operation,
    dataPolicyDigest: boundNode.dataPolicyDigest,
    dataClassificationDigest: rebuilt.classification.dataClassificationDigest,
    requiredDataClasses: rebuilt.classification.requiredDataClasses,
    endpointConfigDigest: rebuilt.endpointConfigDigest,
    deploymentRevisionId: boundNode.deploymentRevisionId,
    routeBindingDigest: nodeInputs.data.routeBindingDigest,
    credentialSourceKind: "byok_entitlement", credentialEpoch: boundNode.credentialEpoch,
    requestPayloadDigest: rebuilt.requestPayloadDigest, requestPayloadBytes: rebuilt.requestPayloadBytes,
    inputArtifacts: [],
    maxRequestPayloadBytes: PROVIDER_REQUEST_MAX_BYTES_V1,
    inputTokenUpperBound: rebuilt.fitEvidence.inputTokenUpperBound,
    maxInputTokens: Number(boundNode.inputUpper),
    reservedOutputTokens: rebuilt.fitEvidence.reservedOutputTokens,
    maxOutputTokens: Number(boundNode.outputUpper),
    contextWindowTokens: rebuilt.fitEvidence.contextWindowTokens,
    tokenCountMethod: "empirical_calibrated_upper_bound",
    tokenCountMethodRevision: "noitra.route-token-fit-v2.empirical-margin-v1",
    tokenizerRevision: rebuilt.tokenCounterProfile.tokenizerRevision,
    tokenCountEvidenceDigest: tokenCountEvidence.digest,
    outputSchemaDigest: null, outputSchemaValidatorRevision: null,
    allowedOutputBytes: 2_097_152, allowedOutputTokens: rebuilt.fitEvidence.reservedOutputTokens,
    deadlineUtc: baseline.dispatchMustFinishByUtc as string, createdAtUtc,
  });
  if (!requestProof) throw new Error("WORK_BYOK_BASELINE_REQUEST_PROOF_INVALID");
  const preparation = await prepareExecutionAttemptV1({
    query: async (sql, values) => {
      const result = await input.pool.query(sql, [...values]);
      return { rows: result.rows as Array<{ attempt?: unknown }> };
    },
    workerId: input.workerId, claim: claim.data, nodeInputs: nodeInputs.data, attemptId,
    requestProof, tokenCountEvidence, endpointSource: input.endpointSource,
    requestPayload: rebuilt.requestPayload,
  });
  return {
    attemptId, requestProof, tokenCountEvidence, preparation,
    rebuilt: { ...rebuilt, routeCostEnvelope: rebuilt.costEnvelope },
    // Raw Work answers are plain text; they have no DAG output-schema pin.
    // The dispatcher calls this only when a proof has a schema digest, which
    // this plan-free proof explicitly does not.
    validateOutputSchema: async (request: { schemaDigest: string; validatorRevision: string }) => ({
      schemaDigest: request.schemaDigest, validatorRevision: request.validatorRevision,
      status: "unavailable" as const, declaredMediaType: "text/plain" as const,
    }),
  };
}
