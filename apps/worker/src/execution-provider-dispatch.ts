import type { Pool } from "pg";
import { digestJson } from "@noitra/admission";
import type { ProviderTokenUsageObservation, TokenCounterProfile } from "@noitra/planning";
import {
  ExecutionNodeJobClaimV1,
  OPENAI_CHAT_COMPLETIONS_ADAPTER_REVISION_V1,
  FIREWORKS_CHAT_COMPLETIONS_ADAPTER_REVISION_V1,
  ANTHROPIC_MESSAGES_ADAPTER_REVISION_V1,
  XAI_RESPONSES_ADAPTER_REVISION_V1,
  COHERE_CHAT_V2_ADAPTER_REVISION_V1,
  MISTRAL_CHAT_COMPLETIONS_ADAPTER_REVISION_V1,
  OPENROUTER_CHAT_COMPLETIONS_ADAPTER_REVISION_V1,
  GROQ_CHAT_COMPLETIONS_JSON_ADAPTER_REVISION_V1,
  ExecutionRequestProofV1,
  ExecutionStreamLimitsV1,
  ExecutionTokenCountEvidenceV1,
  EffectiveRouteBindingV1,
} from "@noitra/contracts/v1";
import type { ExecutionAttemptStatus, ExecutionCandidateArtifact } from "@noitra/contracts/v1";
import { ExecutionTokenFitEvidenceV2, RouteCostEnvelopeV2, TokenCounterProfileV2,
  WorkByokBaselineCostEnvelopeV1 } from "@noitra/contracts/v2";
import { estimateProviderUsageAgainstRouteCostEnvelopeV2 } from "@noitra/evaluation";
import { deriveExactProviderCostReceiptV1 } from "@noitra/evaluation";
import type { ExactProviderCostReceipt, ProviderUsageRouteCostEstimateV1 } from "@noitra/evaluation";
import {
  classifyProviderRequestPayloadV1,
  executeRegisteredProviderOnceV1,
  estimateProviderInputTokensLocallyV1,
  verifyDataClassificationDispatchProofV1,
  verifyExactRequestPayloadV1,
  verifyRequestFitEvidenceV1,
  verifyRouteCostEnvelopeV2,
  verifyWorkByokBaselineCostEnvelopeV1,
} from "@noitra/execution";
import { readExecutionNodeJobV1 } from "./execution-node-queue.js";
import { readExecutionCalibratedRouteSourceV2 } from "./execution-calibrated-route-source-v2.js";
import { readExecutionLiveAuthorizationProjectionV1 } from "./execution-live-authorization.js";
import { createExecutionSendPermitConsumerV1 } from "./execution-send-permit.js";
import { createSupabaseVaultExecutionCredentialResolverV1 } from "./execution-vault-credential.js";
import { createExecutionAttemptObservationWriterV1 } from "./execution-attempt-observations.js";
import { finishExecutionAttemptV1 } from "./execution-attempt-finish.js";
import { readExecutionProviderUsageSourceV1 } from "./execution-provider-usage-source.js";
import { readExecutionTariffSourceV2 } from "./execution-tariff-source-v2.js";
import { persistExecutionUsageCostEstimateV1 } from "./execution-cost-estimate-persistence-v1.js";
import { persistExecutionExactProviderCostReceiptV1 } from "./execution-exact-provider-cost-persistence-v1.js";
import { readExecutionTokenFitCalibrationSourceV2 } from "./execution-token-calibration-source.js";
import { deriveExecutionTokenFitProofV2 } from "./execution-token-fit-proof-v2.js";
import { persistExecutionTokenFitProofV2 } from "./execution-token-fit-proof-persistence-v2.js";
import { deriveExecutionTokenCalibrationObservationV1 } from "./execution-token-calibration-observation.js";
import { persistExecutionTokenCalibrationObservationV1 } from "./execution-token-calibration-persistence.js";
import { stageExecutionCandidateObjectV1 } from "./storage-broker.js";
import { z } from "zod";

export type ExecutionOutputSchemaValidatorV1 = (input: {
  schemaDigest: string;
  validatorRevision: string;
  bytes: Uint8Array;
  signal: AbortSignal;
}) => Promise<{
  schemaDigest: string;
  validatorRevision: string;
  status: "valid" | "invalid" | "unavailable";
  declaredMediaType: "text/plain" | "application/json";
}>;

/**
 * Join one already prepared attempt to the authenticated one-send transport ports.
 * Request rendering, token evidence, and one freshly issued permit remain explicit
 * inputs from their own authority boundaries. Live authorization is read here.
 */
export async function executePreparedProviderAttemptOnceV1(input: {
  pool: Pool;
  workerId: string;
  claim: unknown;
  attemptId: string;
  requestProof: unknown;
  tokenCountEvidence: unknown;
  costEnvelope: unknown;
  requestPayload: Uint8Array;
  streamLimits: unknown;
  signal?: AbortSignal;
  validateOutputSchema: ExecutionOutputSchemaValidatorV1;
}): Promise<{
  dispatch: Awaited<ReturnType<typeof executeRegisteredProviderOnceV1>>;
  providerInputUsage:
    | { status: "not_applicable" }
    | { status: "available"; source: Awaited<ReturnType<typeof readExecutionProviderUsageSourceV1>> }
    | { status: "unavailable"; reasonCode: string };
  calibrationObservation:
    | { status: "not_applicable" }
    | { status: "available"; profile: TokenCounterProfile; observation: ProviderTokenUsageObservation;
        persistence: "persisted" | "unavailable"; persistenceReasonCode?: string }
    | { status: "unavailable"; reasonCode: string };
  costEstimate:
    | { status: "not_applicable" }
    | { status: "available"; estimate: ProviderUsageRouteCostEstimateV1;
        persistence: "persisted" | "unavailable"; persistenceReasonCode?: string }
    | { status: "unavailable"; reasonCode: string };
  exactProviderCost:
    | { status: "not_applicable" }
    | { status: "available"; receipt: ExactProviderCostReceipt;
        persistence: "persisted" | "unavailable"; persistenceReasonCode?: string }
    | { status: "unavailable"; reasonCode: string };
}> {
  const claim = ExecutionNodeJobClaimV1.safeParse(input.claim);
  const proof = ExecutionRequestProofV1.safeParse(input.requestProof);
  const evidence = ExecutionTokenCountEvidenceV1.safeParse(input.tokenCountEvidence);
  const routeCostEnvelope = RouteCostEnvelopeV2.safeParse(input.costEnvelope);
  const baselineCostEnvelope = WorkByokBaselineCostEnvelopeV1.safeParse(input.costEnvelope);
  const verifiedRouteCost = verifyRouteCostEnvelopeV2(input.costEnvelope);
  const verifiedBaselineCost = verifyWorkByokBaselineCostEnvelopeV1(input.costEnvelope);
  const costEnvelope = verifiedRouteCost && routeCostEnvelope.success
    ? { kind: "route" as const, data: routeCostEnvelope.data }
    : verifiedBaselineCost && baselineCostEnvelope.success
      ? { kind: "baseline" as const, data: baselineCostEnvelope.data } : null;
  if (!claim.success || !proof.success || !evidence.success || !costEnvelope
    || !z.uuid().safeParse(input.workerId).success || !z.uuid().safeParse(input.attemptId).success
    || claim.data.executionKind !== "model" || !(input.requestPayload instanceof Uint8Array)
    || typeof input.validateOutputSchema !== "function") {
    throw new Error("EXECUTION_PROVIDER_DISPATCH_INPUT_INVALID");
  }

  const job = claim.data;
  if (input.signal?.aborted) throw new Error("EXECUTION_PROVIDER_DISPATCH_ABORTED");
  const request = proof.data;
  const query = async (sql: string, values: readonly unknown[]) => {
    const result = await input.pool.query(sql, [...values]);
    return { rows: result.rows as Array<Record<string, unknown>> };
  };
  const node = await readExecutionNodeJobV1({ query, workerId: input.workerId, claim: job });
  const boundNode = node.routeBinding.nodes.find((candidate) => candidate.nodeId === job.nodeId);
  const baselineDecision = z.object({
    costEnvelope: WorkByokBaselineCostEnvelopeV1,
    effectiveRouteBinding: EffectiveRouteBindingV1,
    tokenFitEvidence: ExecutionTokenFitEvidenceV2,
    tokenCounterProfile: TokenCounterProfileV2,
  }).passthrough().safeParse(node.routeDecisionInput);
  const exactPayload = verifyExactRequestPayloadV1(request, input.requestPayload);
  const requestFit = verifyRequestFitEvidenceV1(request, evidence.data, new Date().toISOString());
  const classification = classifyProviderRequestPayloadV1({
    payload: input.requestPayload,
    requestedModelId: request.requestedModelId,
    reservedOutputTokens: request.reservedOutputTokens,
  });
  let classificationRouteParity = false;
  if (classification.ok && classification.apiSurface !== null && boundNode?.executionKind === "model") {
    if (request.dataClassificationDispatchProof === undefined) {
      classificationRouteParity = boundNode.dataClassificationDigest === request.dataClassificationDigest
        && JSON.stringify(boundNode.requiredDataClasses) === JSON.stringify(request.requiredDataClasses)
        && classification.receipt.dataClassificationDigest === request.dataClassificationDigest
        && JSON.stringify(classification.receipt.requiredDataClasses) === JSON.stringify(request.requiredDataClasses);
    } else if (request.dataClassificationDispatchProof.routeAuthority.kind === "future_upper_set") {
      const routeAuthority = request.dataClassificationDispatchProof.routeAuthority;
      const selectedRoute = await readExecutionCalibratedRouteSourceV2({
        pool: input.pool, workerId: input.workerId, claim: job, nodeInputs: node,
      });
      const selectedReceipt = selectedRoute.searchInput.routeInput.classificationReceipts
        .find((item) => item.nodeId === job.nodeId)?.receipt;
      const selectedFutureBound = selectedRoute.searchInput.routeInput.futureInputBounds
        ?.find((item) => item.nodeId === job.nodeId)?.bound;
      classificationRouteParity = selectedReceipt !== undefined && selectedFutureBound !== undefined
        && "futureInputBoundDigest" in selectedReceipt
        && "futureInputBoundDigest" in selectedRoute.requestBinding
        && selectedReceipt.digest === routeAuthority.envelope.digest
        && selectedFutureBound.digest === routeAuthority.futureInputBoundDigest
        && selectedFutureBound.digest === selectedRoute.requestBinding.futureInputBoundDigest
        && boundNode.dataClassificationDigest === routeAuthority.envelope.digest
        && JSON.stringify(boundNode.requiredDataClasses) === JSON.stringify(routeAuthority.envelope.requiredDataClasses)
        && classification.receipt.dataClassificationDigest === request.dataClassificationDigest
        && JSON.stringify(classification.receipt.requiredDataClasses) === JSON.stringify(request.requiredDataClasses)
        && verifyDataClassificationDispatchProofV1({
          proof: request.dataClassificationDispatchProof,
          requestPayloadDigest: request.requestPayloadDigest,
          routeBindingDigest: request.routeBindingDigest,
          exactClassification: classification.receipt,
          expectedFutureInputBoundDigest: selectedFutureBound.digest,
          expectedEnvelopeDigest: selectedReceipt.digest,
        });
    }
  }
  const streamLimits = ExecutionStreamLimitsV1.safeParse(input.streamLimits);
  if (!boundNode || boundNode.executionKind !== "model" || !boundNode.grantRef
    || node.leaseOwner !== input.workerId || request.attemptId !== input.attemptId
    || request.workspaceId !== job.workspaceId || request.runId !== job.runId
    || request.laneId !== job.laneId || request.nodeId !== job.nodeId
    || request.bindingGeneration !== job.stageGeneration || request.attemptOrdinal !== job.attempt
    || request.routeBindingDigest !== node.routeBindingDigest
    || costEnvelope.data.nodeId !== job.nodeId
    || costEnvelope.data.deploymentRevisionId !== request.deploymentRevisionId
    || (costEnvelope.kind === "route" && costEnvelope.data.routeBindingDigest !== request.routeBindingDigest)
    || (costEnvelope.kind === "baseline" && (!baselineDecision.success
      || costEnvelope.data.digest !== baselineDecision.data.costEnvelope.digest
      || costEnvelope.data.effectiveRouteBindingDigest !== digestJson(baselineDecision.data.effectiveRouteBinding)
      || costEnvelope.data.tokenFitEvidenceDigest !== baselineDecision.data.tokenFitEvidence.digest
      || baselineDecision.data.tokenFitEvidence.profileDigest !== digestJson(baselineDecision.data.tokenCounterProfile)
      || baselineDecision.data.tokenFitEvidence.requestPayloadDigest !== request.requestPayloadDigest
      || baselineDecision.data.originalTaskDigest !== costEnvelope.data.originalTaskDigest
      || costEnvelope.data.digest !== (node.routeDecisionInput as Record<string, unknown>).routeCostEnvelopeDigest))
    || boundNode.adapterRevision !== request.adapterRevision || boundNode.operation !== request.operation
    || boundNode.dataPolicyDigest !== request.dataPolicyDigest
    || !exactPayload.ok || !requestFit.ok || !classification.ok
    || classification.apiSurface === null
    || !classificationRouteParity
    || !streamLimits.success) {
    throw new Error("EXECUTION_PROVIDER_DISPATCH_SCOPE_MISMATCH");
  }

  const localEstimateResult = estimateProviderInputTokensLocallyV1({
    apiSurface: classification.apiSurface,
    requestedModelId: request.requestedModelId,
    requestPayloadBytes: input.requestPayload,
  });
  if (!localEstimateResult.ok) throw new Error("EXECUTION_LOCAL_TOKEN_ESTIMATE_UNAVAILABLE");
  const calibrationSource = await readExecutionTokenFitCalibrationSourceV2({
    pool: input.pool,
    workerId: input.workerId,
    claim: job,
    profile: {
      schemaVersion: 1,
      providerId: request.providerId,
      requestedModelId: request.requestedModelId,
      modelRevision: request.deploymentRevisionId,
      apiSurface: classification.apiSurface,
      routeRevision: boundNode.routeRevision,
      adapterRevision: request.adapterRevision,
      serializerRevision: localEstimateResult.estimate.serializerRevision,
      tokenizerRevision: localEstimateResult.estimate.tokenizerRevision,
      modalityKinds: ["text"],
      modalityProfileDigest: digestJson({ schemaVersion: 1, modalityKinds: ["text"] }),
    },
  });
  const evaluationTime = new Date().toISOString();
  const tokenFitV2 = deriveExecutionTokenFitProofV2({
    requestProof: request,
    estimate: localEstimateResult.estimate,
    routeRevision: boundNode.routeRevision,
    calibration: calibrationSource,
    evaluatedAtUtc: evaluationTime,
  });
  if (!tokenFitV2.ok) throw new Error(`EXECUTION_TOKEN_FIT_V2_UNAVAILABLE_${tokenFitV2.reason}`);
  await persistExecutionTokenFitProofV2({
    pool: input.pool,
    workerId: input.workerId,
    claim: job,
    attemptId: input.attemptId,
    legacyRequestProof: request,
    requestProofV2: tokenFitV2.requestProof,
    evidenceV2: tokenFitV2.evidence,
    profile: tokenFitV2.profile,
    calibrationBody: tokenFitV2.calibrationBody,
    canonicalCalibrationBody: tokenFitV2.canonicalCalibrationBody,
  });

  const authority = await readExecutionLiveAuthorizationProjectionV1({
    pool: input.pool,
    workerId: input.workerId,
    claim: job,
    nodeInputs: node,
    attemptId: input.attemptId,
    requestProof: request,
  });
  const live = authority.projection;
  const preparedPermit = authority.permit;
  const endpoint = { endpointConfig: authority.endpointConfig, source: authority.endpointSource };
  if (endpoint.source.registryConfig.configDigest !== request.endpointConfigDigest
    || endpoint.source.registryConfig.providerId !== request.providerId
    || endpoint.source.deploymentRevisionId !== request.deploymentRevisionId
    || endpoint.endpointConfig.apiSurface !== liveEndpointSurface(request.adapterRevision, endpoint.endpointConfig.apiSurface)) {
    throw new Error("EXECUTION_PROVIDER_ENDPOINT_SCOPE_MISMATCH");
  }
  const observations = createExecutionAttemptObservationWriterV1({
    query,
    workerId: input.workerId,
    claim: job,
    attemptId: input.attemptId,
  });
  const consumer = createExecutionSendPermitConsumerV1({
    query,
    workerId: input.workerId,
    workspaceId: job.workspaceId,
    executionJobId: job.executionJobId,
    leaseFence: job.leaseFence,
    attemptId: input.attemptId,
  });
  const credentialResolver = createSupabaseVaultExecutionCredentialResolverV1({
    pool: input.pool,
    workerId: input.workerId,
    workspaceId: job.workspaceId,
    executionJobId: job.executionJobId,
    leaseFence: job.leaseFence,
    attemptId: input.attemptId,
  });

  let providerInputUsage:
    | { status: "not_applicable" }
    | { status: "available"; source: Awaited<ReturnType<typeof readExecutionProviderUsageSourceV1>> }
    | { status: "unavailable"; reasonCode: string } = { status: "not_applicable" };
  let calibrationObservation:
    | { status: "not_applicable" }
    | { status: "available"; profile: TokenCounterProfile; observation: ProviderTokenUsageObservation;
        persistence: "persisted" | "unavailable"; persistenceReasonCode?: string }
    | { status: "unavailable"; reasonCode: string } = { status: "not_applicable" };
  let costEstimate:
    | { status: "not_applicable" }
    | { status: "available"; estimate: ProviderUsageRouteCostEstimateV1;
        persistence: "persisted" | "unavailable"; persistenceReasonCode?: string }
    | { status: "unavailable"; reasonCode: string } = { status: "not_applicable" };
  let exactProviderCost:
    | { status: "not_applicable" }
    | { status: "available"; receipt: ExactProviderCostReceipt;
        persistence: "persisted" | "unavailable"; persistenceReasonCode?: string }
    | { status: "unavailable"; reasonCode: string } = { status: "not_applicable" };
  const dispatch = await executeRegisteredProviderOnceV1({
    apiSurface: endpoint.endpointConfig.apiSurface,
    permit: preparedPermit,
    requestProof: request,
    tokenCountEvidence: evidence.data,
    routeBinding: node.routeBinding,
    authorization: live,
    registryConfig: endpoint.source.registryConfig,
    requestPayload: input.requestPayload,
    streamLimits: streamLimits.data,
    ...(input.signal === undefined ? {} : { signal: input.signal }),
    ports: {
      consumePermit: consumer,
      resolveCredential: (credentialRequest) => credentialResolver.resolveCredential(credentialRequest),
      appendObservation: (observation) => observations.append(observation),
      stageCandidate: async (candidate) => stageExecutionCandidateObjectV1({
        pool: input.pool,
        requestProof: request,
        manifest: candidate.manifest,
        bytes: candidate.bytes,
      }),
      validateOutputSchema: input.validateOutputSchema,
      finishAttempt: async (finish: {
        status: ExecutionAttemptStatus;
        outcome: "finished" | "known_not_sent" | "unknown";
        candidate: ExecutionCandidateArtifact | null;
        reasonCode?: string;
        identityDrift?: boolean | null;
      }) => {
        await finishExecutionAttemptV1({
          query: async (sql, values) => {
            const result = await input.pool.query<{ attempt?: unknown }>(sql, [...values]);
            return { rows: result.rows };
          },
          workerId: input.workerId,
          claim: job,
          attemptId: input.attemptId,
          status: finish.status,
          outcome: finish.outcome,
          candidate: finish.candidate,
          observations,
          ...(finish.reasonCode === undefined ? {} : { reasonCode: finish.reasonCode }),
          ...(finish.identityDrift === undefined ? {} : { identityDrift: finish.identityDrift }),
        });
        if (finish.outcome === "finished" && finish.status.dispatch === "finished") {
          try {
            const source = await readExecutionProviderUsageSourceV1({
              pool: input.pool,
              workerId: input.workerId,
              claim: job,
              attemptId: input.attemptId,
            });
            providerInputUsage = { status: "available", source };
            if (request.adapterRevision === XAI_RESPONSES_ADAPTER_REVISION_V1) {
              const exact = deriveExactProviderCostReceiptV1({ requestProof: request,
                providerUsage: source.meteredUsage, observations: source.observations, costEnvelope: costEnvelope?.data });
              if (!exact.ok) {
                exactProviderCost = { status: "unavailable", reasonCode: `EXECUTION_EXACT_COST_${exact.reason}` };
              } else {
                try {
                  await persistExecutionExactProviderCostReceiptV1({ pool: input.pool, workerId: input.workerId,
                    claim: job, attemptId: input.attemptId, receipt: exact.receipt, costEnvelope: costEnvelope?.data });
                  exactProviderCost = { status: "available", receipt: exact.receipt, persistence: "persisted" };
                } catch (error) {
                  const reasonCode = error instanceof Error && /^[A-Z][A-Z0-9_]{0,63}$/.test(error.message)
                    ? error.message : "EXECUTION_EXACT_COST_PERSIST_FAILED";
                  exactProviderCost = { status: "available", receipt: exact.receipt,
                    persistence: "unavailable", persistenceReasonCode: reasonCode };
                }
              }
            }
            if (costEnvelope.kind === "baseline") {
              // Keep usage calibration independent from invoice reconciliation.
              if (exactProviderCost.status !== "available" || exactProviderCost.persistence !== "persisted") {
                costEstimate = { status: "unavailable", reasonCode: "WORK_BYOK_BASELINE_USAGE_COST_RECONCILIATION_UNAVAILABLE" };
              }
            } else if (exactProviderCost.status !== "available") {
              try {
              const tariffSource = await readExecutionTariffSourceV2({
                pool: input.pool,
                workerId: input.workerId,
                claim: job,
                attemptId: input.attemptId,
                requestProof: request,
                costEnvelope: costEnvelope.data,
              });
              const priced = estimateProviderUsageAgainstRouteCostEnvelopeV2({
                requestProof: request,
                providerUsage: source.meteredUsage,
                costEnvelope: tariffSource.costEnvelope,
                tariff: tariffSource.tariff,
                chargeRules: tariffSource.chargeRules,
                measuredAtUtc: source.meteredUsage.measuredAtUtc,
              });
              if (!priced.ok) {
                costEstimate = { status: "unavailable", reasonCode: `EXECUTION_USAGE_PRICE_${priced.reason}` };
              } else {
                try {
                  await persistExecutionUsageCostEstimateV1({ pool: input.pool, workerId: input.workerId,
                    claim: job, attemptId: input.attemptId, estimate: priced.estimate });
                  costEstimate = { status: "available", estimate: priced.estimate, persistence: "persisted" };
                } catch (error) {
                  const reasonCode = error instanceof Error && /^[A-Z][A-Z0-9_]{0,63}$/.test(error.message)
                    ? error.message : "EXECUTION_COST_ESTIMATE_PERSIST_FAILED";
                  costEstimate = { status: "available", estimate: priced.estimate,
                    persistence: "unavailable", persistenceReasonCode: reasonCode };
                }
              }
            } catch (error) {
              const reasonCode = error instanceof Error && /^[A-Z][A-Z0-9_]{0,63}$/.test(error.message)
                ? error.message : "EXECUTION_TARIFF_SOURCE_READ_FAILED";
              costEstimate = { status: "unavailable", reasonCode };
            }
            }
            if (localEstimateResult.ok) {
              const calibration = deriveExecutionTokenCalibrationObservationV1({
                requestProof: request,
                routeRevision: boundNode.routeRevision,
                apiSurface: endpoint.endpointConfig.apiSurface,
                estimate: localEstimateResult.estimate,
                providerUsage: source.usage,
                observedModelMatchesRequest: source.observedModelMatchesRequest,
                observedAtUtc: new Date().toISOString(),
              });
              if (!calibration.ok) {
                calibrationObservation = { status: "unavailable", reasonCode: calibration.reason };
              } else {
                try {
                  await persistExecutionTokenCalibrationObservationV1({
                    pool: input.pool,
                    workerId: input.workerId,
                    claim: job,
                    attemptId: input.attemptId,
                    profile: calibration.profile,
                    observation: calibration.observation,
                  });
                  calibrationObservation = { status: "available", profile: calibration.profile,
                    observation: calibration.observation, persistence: "persisted" };
                } catch (error) {
                  const reasonCode = error instanceof Error && /^[A-Z][A-Z0-9_]{0,63}$/.test(error.message)
                    ? error.message : "EXECUTION_TOKEN_FIT_SAMPLE_PERSIST_FAILED";
                  calibrationObservation = { status: "available", profile: calibration.profile,
                    observation: calibration.observation, persistence: "unavailable", persistenceReasonCode: reasonCode };
                }
              }
            }
          } catch (error) {
            const reasonCode = error instanceof Error && /^[A-Z][A-Z0-9_]{0,63}$/.test(error.message)
              ? error.message : "EXECUTION_USAGE_SOURCE_READ_FAILED";
            providerInputUsage = { status: "unavailable", reasonCode };
            calibrationObservation = { status: "unavailable", reasonCode };
            costEstimate = { status: "unavailable", reasonCode };
          }
        }
      },
    },
  });
  return { dispatch, providerInputUsage, calibrationObservation, costEstimate, exactProviderCost };
}

function liveEndpointSurface(
  adapterRevision: string,
  endpointSurface: "openai_chat_completions_sse_v1" | "fireworks_chat_completions_sse_v1" | "anthropic_messages_sse_v1" | "xai_responses_sse_v1" | "cohere_chat_v2_sse_v1" | "mistral_chat_completions_sse_v1" | "openrouter_chat_completions_sse_v1" | "groq_chat_completions_json_v1",
): "openai_chat_completions_sse_v1" | "fireworks_chat_completions_sse_v1" | "anthropic_messages_sse_v1" | "xai_responses_sse_v1" | "cohere_chat_v2_sse_v1" | "mistral_chat_completions_sse_v1" | "openrouter_chat_completions_sse_v1" | "groq_chat_completions_json_v1" {
  if ((adapterRevision === OPENAI_CHAT_COMPLETIONS_ADAPTER_REVISION_V1 && endpointSurface === "openai_chat_completions_sse_v1")
    || (adapterRevision === FIREWORKS_CHAT_COMPLETIONS_ADAPTER_REVISION_V1 && endpointSurface === "fireworks_chat_completions_sse_v1")
    || (adapterRevision === ANTHROPIC_MESSAGES_ADAPTER_REVISION_V1 && endpointSurface === "anthropic_messages_sse_v1")
    || (adapterRevision === XAI_RESPONSES_ADAPTER_REVISION_V1 && endpointSurface === "xai_responses_sse_v1")
    || (adapterRevision === COHERE_CHAT_V2_ADAPTER_REVISION_V1 && endpointSurface === "cohere_chat_v2_sse_v1")
    || (adapterRevision === MISTRAL_CHAT_COMPLETIONS_ADAPTER_REVISION_V1 && endpointSurface === "mistral_chat_completions_sse_v1")
    || (adapterRevision === OPENROUTER_CHAT_COMPLETIONS_ADAPTER_REVISION_V1 && endpointSurface === "openrouter_chat_completions_sse_v1")
    || (adapterRevision === GROQ_CHAT_COMPLETIONS_JSON_ADAPTER_REVISION_V1 && endpointSurface === "groq_chat_completions_json_v1")) {
    return endpointSurface;
  }
  throw new Error("EXECUTION_PROVIDER_ADAPTER_SURFACE_MISMATCH");
}
