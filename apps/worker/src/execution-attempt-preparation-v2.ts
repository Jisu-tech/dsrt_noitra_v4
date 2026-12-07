import { randomUUID } from "node:crypto";
import { digestJson } from "@noitra/admission";
import {
  ExecutionNodeJobClaimV1,
  ExecutionNodeJobInputsV1,
  ExecutionTokenCountEvidenceBodyV1,
} from "@noitra/contracts/v1";
import { sealExecutionRequestProofV1, sealExecutionTokenCountEvidenceV1,
  sealDataClassificationDispatchProofV1, verifyFutureInputClassificationAtDispatchV1 } from "@noitra/execution";
import { PROVIDER_REQUEST_MAX_BYTES_V1 } from "@noitra/execution";
import type { Pool } from "pg";
import { z } from "zod";
import { prepareExecutionAttemptV1 } from "./execution-node-queue.js";
import { readExecutionNodePredecessorArtifactsV1, selectExecutionNodeDirectPredecessorsV1 } from "./execution-node-artifact-persistence.js";
import { rebuildExecutionRequestWithRouteParityV2 } from "./execution-request-parity-v2.js";
import {
  createExecutionOutputSchemaValidatorV2,
  EXECUTION_OUTPUT_SCHEMA_VALIDATOR_REVISION_V2,
  readExecutionOutputSchemaV1,
} from "./execution-output-schema.js";

/** Persist an immutable attempt only after current-evidence request parity is proven. */
export async function prepareExecutionAttemptFromRouteV2(input: {
  pool: Pool;
  workerId: string;
  claim: unknown;
  nodeInputs: unknown;
  signal: AbortSignal;
}) {
  const claim = ExecutionNodeJobClaimV1.safeParse(input.claim);
  const nodeInputs = ExecutionNodeJobInputsV1.safeParse(input.nodeInputs);
  if (!claim.success || !nodeInputs.success || claim.data.executionKind !== "model"
    || nodeInputs.data.executionKind !== "model" || input.signal.aborted) {
    throw new Error("EXECUTION_ATTEMPT_BUILDER_SCOPE_INVALID");
  }
  const rebuilt = await rebuildExecutionRequestWithRouteParityV2(input);
  const outputSchema = await readExecutionOutputSchemaV1(input);
  const attemptId = randomUUID();
  const createdAtUtc = new Date().toISOString();
  const ordinalResult = await input.pool.query<{ ordinal: unknown }>(
    "select private.next_execution_attempt_ordinal($1::uuid,$2::uuid,$3::uuid,$4::bigint) as ordinal",
    [input.workerId, claim.data.workspaceId, claim.data.executionJobId, claim.data.leaseFence],
  );
  const attemptOrdinal = z.number().int().min(1).max(5).safeParse(ordinalResult.rows[0]?.ordinal);
  if (!attemptOrdinal.success) throw new Error("EXECUTION_ATTEMPT_ORDINAL_UNAVAILABLE");
  const validUntilUtc = [rebuilt.routeFitEvidence.validUntilUtc, rebuilt.routeCostEnvelope.validUntilUtc,
    rebuilt.routeCostEnvelope.dispatchMustFinishByUtc].sort((a, b) => Date.parse(a) - Date.parse(b))[0]!;
  const boundNode = nodeInputs.data.routeBinding.nodes.find((item) => item.nodeId === claim.data.nodeId);
  const planNode = rebuilt.plan.body.nodes.find((item) => item.id === claim.data.nodeId);
  const routeClassification = rebuilt.routeSelection.searchInput.routeInput.classificationReceipts
    .find((item) => item.nodeId === claim.data.nodeId)?.receipt;
  const futureInputBound = rebuilt.routeSelection.searchInput.routeInput.futureInputBounds
    ?.find((item) => item.nodeId === claim.data.nodeId)?.bound;
  const classificationMatchesBinding = !!routeClassification && !!boundNode
    && ("dataClassificationDigest" in routeClassification
      ? routeClassification.dataClassificationDigest === rebuilt.classification.dataClassificationDigest
        && digestJson(routeClassification.requiredDataClasses) === digestJson(rebuilt.classification.requiredDataClasses)
      : futureInputBound !== undefined
        && routeClassification.digest === boundNode.dataClassificationDigest
        && verifyFutureInputClassificationAtDispatchV1({ envelope: routeClassification,
          futureInputBound, exactClassification: rebuilt.classification }));
  if (!boundNode || boundNode.executionKind !== "model" || !planNode || planNode.kind !== "generate"
    || !boundNode.operation || !boundNode.credentialSourceKind || !boundNode.grantRef || !boundNode.credentialEpoch
    || boundNode.dataPolicyDigest !== rebuilt.routeSelection.searchInput.routeInput.dataPolicyDigest
    || !classificationMatchesBinding
    || digestJson(boundNode.requiredDataClasses) !== digestJson(routeClassification.requiredDataClasses)
    || Date.parse(validUntilUtc) <= Date.parse(createdAtUtc)) {
    throw new Error("EXECUTION_ATTEMPT_AUTHORITY_BINDING_INVALID");
  }
  const futureClassificationAuthority = routeClassification && !("dataClassificationDigest" in routeClassification)
    && futureInputBound ? {
      kind: "future_upper_set" as const,
      futureInputBoundDigest: futureInputBound.digest,
      envelope: routeClassification,
    } : null;
  const dataClassificationDispatchProof = futureClassificationAuthority
    ? sealDataClassificationDispatchProofV1({
      requestPayloadDigest: rebuilt.requestPayloadDigest,
      routeBindingDigest: nodeInputs.data.routeBindingDigest,
      exactClassification: rebuilt.classification,
      routeAuthority: futureClassificationAuthority,
    }) : null;
  if (futureClassificationAuthority && !dataClassificationDispatchProof) {
    throw new Error("EXECUTION_ATTEMPT_CLASSIFICATION_PROOF_INVALID");
  }
  const predecessorQuery = async (sql: string, values: readonly unknown[]) => {
    const result = await input.pool.query(sql, [...values]);
    return { rows: result.rows as Array<{ artifacts?: unknown }> };
  };
  const predecessorLineage = await readExecutionNodePredecessorArtifactsV1({
    query: predecessorQuery, workerId: input.workerId, claim: claim.data,
    nodeInputs: nodeInputs.data,
  });
  const directPredecessors = selectExecutionNodeDirectPredecessorsV1({
    plan: rebuilt.plan, nodeId: claim.data.nodeId, lineage: predecessorLineage,
  });
  const inputArtifacts = directPredecessors.map((artifact) => ({
    nodeId: artifact.body.nodeId,
    artifactDigest: artifact.digest,
  })).sort((left, right) => left.nodeId < right.nodeId ? -1 : left.nodeId > right.nodeId ? 1 : 0);
  const tokenEvidenceBody = ExecutionTokenCountEvidenceBodyV1.safeParse({
    schemaVersion: 1,
    requestPayloadDigest: rebuilt.requestPayloadDigest,
    method: "empirical_calibrated_upper_bound",
    methodRevision: "noitra.route-token-fit-v2.empirical-margin-v1",
    tokenizerRevision: rebuilt.localEstimate.tokenizerRevision,
    inputTokenUpperBound: rebuilt.routeFitEvidence.inputTokenUpper,
    maxInputTokens: rebuilt.routeFitEvidence.maxInputTokens,
    reservedOutputTokens: rebuilt.routeFitEvidence.reservedOutputTokens,
    maxOutputTokens: rebuilt.routeFitEvidence.maxOutputTokens,
    contextWindowTokens: rebuilt.routeFitEvidence.contextTokenLimit,
    measuredAtUtc: createdAtUtc,
    validUntilUtc,
  });
  if (!tokenEvidenceBody.success) throw new Error("EXECUTION_ATTEMPT_TOKEN_EVIDENCE_INVALID");
  const tokenCountEvidence = sealExecutionTokenCountEvidenceV1(tokenEvidenceBody.data);
  if (!tokenCountEvidence) throw new Error("EXECUTION_ATTEMPT_TOKEN_EVIDENCE_SEAL_FAILED");
  const requestProof = sealExecutionRequestProofV1({
    schemaVersion: 1,
    workspaceId: claim.data.workspaceId,
    runId: claim.data.runId,
    laneId: claim.data.laneId,
    attemptId,
    nodeId: claim.data.nodeId,
    bindingGeneration: claim.data.stageGeneration,
    attemptOrdinal: attemptOrdinal.data,
    adapterRevision: boundNode.adapterRevision,
    providerId: rebuilt.providerId,
    modelIdentityId: rebuilt.modelIdentityId,
    requestedModelId: rebuilt.requestedModelId,
    operation: boundNode.operation,
    dataPolicyDigest: boundNode.dataPolicyDigest,
    dataClassificationDigest: rebuilt.classification.dataClassificationDigest,
    requiredDataClasses: rebuilt.classification.requiredDataClasses,
    ...(dataClassificationDispatchProof ? { dataClassificationDispatchProof } : {}),
    endpointConfigDigest: rebuilt.endpointConfigDigest,
    deploymentRevisionId: rebuilt.routeSelection.requestBinding.deploymentRevisionId,
    routeBindingDigest: nodeInputs.data.routeBindingDigest,
    credentialSourceKind: boundNode.credentialSourceKind,
    credentialEpoch: boundNode.credentialEpoch,
    requestPayloadDigest: rebuilt.requestPayloadDigest,
    requestPayloadBytes: rebuilt.requestPayloadBytes,
    inputArtifacts,
    maxRequestPayloadBytes: PROVIDER_REQUEST_MAX_BYTES_V1,
    inputTokenUpperBound: rebuilt.routeFitEvidence.inputTokenUpper,
    maxInputTokens: rebuilt.routeFitEvidence.maxInputTokens,
    reservedOutputTokens: rebuilt.routeFitEvidence.reservedOutputTokens,
    maxOutputTokens: rebuilt.routeFitEvidence.maxOutputTokens,
    contextWindowTokens: rebuilt.routeFitEvidence.contextTokenLimit,
    tokenCountMethod: "empirical_calibrated_upper_bound",
    tokenCountMethodRevision: "noitra.route-token-fit-v2.empirical-margin-v1",
    tokenizerRevision: rebuilt.localEstimate.tokenizerRevision,
    tokenCountEvidenceDigest: tokenCountEvidence.digest,
    outputSchemaDigest: outputSchema.schemaDigest,
    outputSchemaValidatorRevision: EXECUTION_OUTPUT_SCHEMA_VALIDATOR_REVISION_V2,
    allowedOutputBytes: Math.min(planNode.limits.maxMaterializedBytes,
      rebuilt.plan.resourceUpperBound.maxMaterializedBytes, 2_097_152),
    allowedOutputTokens: rebuilt.routeFitEvidence.reservedOutputTokens,
    deadlineUtc: rebuilt.routeCostEnvelope.dispatchMustFinishByUtc,
    createdAtUtc,
  });
  if (!requestProof) throw new Error("EXECUTION_ATTEMPT_REQUEST_PROOF_INVALID");
  const query = async (sql: string, values: readonly unknown[]) => {
    const result = await input.pool.query(sql, [...values]);
    return { rows: result.rows as Array<{ attempt?: unknown }> };
  };
  const preparation = await prepareExecutionAttemptV1({
    query, workerId: input.workerId, claim: claim.data, nodeInputs: nodeInputs.data,
    attemptId, requestProof, tokenCountEvidence,
    endpointSource: rebuilt.endpointSource,
    requestPayload: rebuilt.requestPayload,
    ...(futureClassificationAuthority ? { futureClassificationAuthority: {
      futureInputBoundDigest: futureClassificationAuthority.futureInputBoundDigest,
      envelopeDigest: futureClassificationAuthority.envelope.digest,
    } } : {}),
  });
  return { attemptId, requestProof, tokenCountEvidence, preparation, rebuilt,
    validateOutputSchema: createExecutionOutputSchemaValidatorV2(input) };
}
