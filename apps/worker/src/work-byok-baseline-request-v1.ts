import { digestJson } from "@noitra/admission";
import { ExecutionNodeJobClaimV1, ExecutionNodeJobInputsV1 } from "@noitra/contracts/v1";
import { ExecutionTokenFitEvidenceV2, TokenCounterProfileV2, WorkByokBaselineCostEnvelopeV1 } from "@noitra/contracts/v2";
import {
  buildProviderRequestPayloadV1, buildVerifiedProviderEndpointConfigV1, classifyProviderTextPromptV1,
  estimateProviderInputTokensLocallyV1, PROVIDER_REQUEST_MAX_BYTES_V1, verifyExecutionTokenFitEvidenceV2,
  verifyTokenCounterProfileV2, verifyWorkByokBaselineCostEnvelopeV1,
  providerAdapterRevisionForSurfaceV1,
} from "@noitra/execution";
import { EffectiveRouteBindingV1 } from "@noitra/contracts/v1";
import { buildWorkByokBaselinePromptV1, verifyWorkByokBaselineContractV1 } from "@noitra/planning";
import { z } from "zod";

const Digest = z.string().regex(/^[0-9a-f]{64}$/);
const ModelIdentityV1 = z.strictObject({
  deploymentRevisionId: z.uuid(), providerId: z.uuid(), modelIdentityId: z.uuid(), requestedModelId: z.string().min(1).max(512),
});

/** Rebuild the exact one-message raw request and bind it to admitted BYOK, fit, and tariff evidence. */
export function rebuildWorkByokBaselineRequestV1(input: {
  workerId: string; claim: unknown; nodeInputs: unknown; endpointSource: unknown; modelIdentity: unknown;
  effectiveRouteBinding: unknown; tokenFitEvidence: unknown; tokenCounterProfile: unknown;
  costEnvelope: unknown; originalTaskText: unknown; nowUtc: string;
}) {
  const claim = ExecutionNodeJobClaimV1.safeParse(input.claim);
  const nodeInputs = ExecutionNodeJobInputsV1.safeParse(input.nodeInputs);
  const model = ModelIdentityV1.safeParse(input.modelIdentity);
  const fitEvidence = ExecutionTokenFitEvidenceV2.safeParse(input.tokenFitEvidence);
  const profile = TokenCounterProfileV2.safeParse(input.tokenCounterProfile);
  const costEnvelope = WorkByokBaselineCostEnvelopeV1.safeParse(input.costEnvelope);
  const route = EffectiveRouteBindingV1.safeParse(input.effectiveRouteBinding);
  if (!claim.success || !nodeInputs.success || !model.success || !fitEvidence.success
    || !profile.success || !costEnvelope.success || !route.success || claim.data.executionKind !== "model"
    || (nodeInputs.data.routeBinding.mode !== "work" && nodeInputs.data.routeBinding.mode !== "war_soul")
    || nodeInputs.data.routeBinding.lane !== "raw"
    || !nodeInputs.data.baselineContract || typeof input.originalTaskText !== "string"
    || input.nowUtc === "" || !z.iso.datetime().safeParse(input.nowUtc).success
    || claim.data.workspaceId !== nodeInputs.data.workspaceId || claim.data.executionJobId !== nodeInputs.data.executionJobId
    || claim.data.routeBindingId !== nodeInputs.data.routeBindingId || claim.data.routeDecisionId !== nodeInputs.data.routeDecisionId
    || claim.data.runId !== nodeInputs.data.runId || claim.data.laneId !== nodeInputs.data.laneId
    || claim.data.stageGeneration !== nodeInputs.data.stageGeneration || claim.data.nodeId !== nodeInputs.data.nodeId
    || claim.data.leaseFence !== nodeInputs.data.leaseFence || !z.uuid().safeParse(input.workerId).success) {
    throw new Error("WORK_BYOK_BASELINE_REQUEST_INPUT_INVALID");
  }
  const boundNode = nodeInputs.data.routeBinding.nodes.find((item) => item.nodeId === claim.data.nodeId);
  const baseline = verifyWorkByokBaselineContractV1(nodeInputs.data.baselineContract, input.originalTaskText);
  if (!baseline || !boundNode || boundNode.executionKind !== "model"
    || baseline.digest !== nodeInputs.data.routeBinding.baselineContractDigest) {
    throw new Error("WORK_BYOK_BASELINE_CONTRACT_INVALID");
  }
  const effective = route.data;
  const effectiveDigest = digestJson(effective);
  const authority = baseline.routeAuthority;
  const selected = baseline.routeAdmissionPins.workRouteSelection;
  const modeSelectionMatches = baseline.mode === "work"
    ? selected?.kind === "byok_model" : baseline.mode === "war_soul" && selected === undefined;
  if (!modeSelectionMatches || nodeInputs.data.routeBinding.nodes.length !== 1
    || nodeInputs.data.routeBinding.stageGeneration !== claim.data.stageGeneration
    || nodeInputs.data.routeBinding.digest !== nodeInputs.data.routeBindingDigest
    || nodeInputs.data.routeBinding.routeDecisionDigest !== nodeInputs.data.routeDecisionDigest
    || effective.id !== authority.bindingId
    || model.data.providerId !== authority.providerId || model.data.modelIdentityId !== authority.modelIdentityId
    || model.data.requestedModelId !== authority.requestedModelId || model.data.deploymentRevisionId !== boundNode.deploymentRevisionId
    || effective.deploymentRevisionId !== boundNode.deploymentRevisionId
    || effective.endpointConfigId !== authority.routeBinding.endpointConfigId
    || effective.upstreamRouteId !== authority.routeBinding.upstreamRouteId
    || effective.effectiveRegionScope !== authority.routeBinding.effectiveRegionScope
    || effective.payerRef !== authority.routeBinding.payerRef
    || effective.tariffRevisionId !== authority.routeBinding.tariffRevisionId
    || effective.credentialHandleId !== authority.credentialHandle.id
    || effective.credentialEpoch !== authority.credentialHandle.epoch
    || effective.configDigest !== authority.routeBinding.configDigest
    || effective.policyRevisionId !== authority.routeBinding.policyRevisionId
    || effective.dataPolicyDigest !== boundNode.dataPolicyDigest) {
    throw new Error("WORK_BYOK_BASELINE_ROUTE_AUTHORITY_MISMATCH");
  }
  const endpointSource = z.object({
    workerId: z.uuid(), workspaceId: z.uuid(), executionJobId: z.uuid(), routeBindingId: z.uuid(),
    runId: z.uuid(), laneId: z.uuid(), stageGeneration: z.number().int(), nodeId: z.string().min(1),
    leaseFence: z.string(),
    routeBindingDigest: Digest, deploymentRevisionId: z.uuid(), catalogSnapshotId: z.uuid(), registryConfig: z.unknown(),
  }).passthrough().safeParse(input.endpointSource);
  if (!endpointSource.success || endpointSource.data.workerId !== input.workerId
    || input.workerId !== nodeInputs.data.leaseOwner
    || endpointSource.data.workspaceId !== claim.data.workspaceId
    || endpointSource.data.executionJobId !== claim.data.executionJobId
    || endpointSource.data.routeBindingId !== claim.data.routeBindingId || endpointSource.data.nodeId !== claim.data.nodeId
    || endpointSource.data.leaseFence !== claim.data.leaseFence
    || endpointSource.data.runId !== claim.data.runId || endpointSource.data.laneId !== claim.data.laneId
    || endpointSource.data.stageGeneration !== claim.data.stageGeneration
    || endpointSource.data.routeBindingDigest !== nodeInputs.data.routeBindingDigest
    || endpointSource.data.deploymentRevisionId !== model.data.deploymentRevisionId
    || endpointSource.data.catalogSnapshotId !== baseline.routeAdmissionPins.catalogSnapshotId) {
    throw new Error("WORK_BYOK_BASELINE_ENDPOINT_SCOPE_MISMATCH");
  }
  const registryConfig = endpointSource.data.registryConfig as Record<string, unknown>;
  const endpoint = buildVerifiedProviderEndpointConfigV1({ registryConfig,
    expectedProviderId: model.data.providerId, expectedConfigKey: String(registryConfig.configKey),
    expectedConfigDigest: authority.routeBinding.configDigest });
  if (!endpoint.ok) throw new Error(`WORK_BYOK_BASELINE_ENDPOINT_REJECTED_${endpoint.reason}`);
  if (endpoint.endpointConfig.adapterRevision !== boundNode.adapterRevision
    || String(registryConfig.configKey) !== authority.routeBinding.endpointConfigId) {
    throw new Error("WORK_BYOK_BASELINE_ENDPOINT_ROUTE_MISMATCH");
  }
  const surface = endpoint.endpointConfig.apiSurface;
  const expectedAdapter = providerAdapterRevisionForSurfaceV1(surface);
  if (!expectedAdapter) throw new Error("WORK_BYOK_BASELINE_API_SURFACE_UNSUPPORTED");
  const prompt = buildWorkByokBaselinePromptV1({ contract: baseline, originalTaskText: input.originalTaskText });
  if (!prompt) throw new Error("WORK_BYOK_BASELINE_PROMPT_INVALID");
  const classification = classifyProviderTextPromptV1(prompt);
  if (!classification.ok || classification.apiSurface !== null
    || digestJson(classification.receipt) !== digestJson(baseline.classificationReceipt)) {
    throw new Error("WORK_BYOK_BASELINE_CLASSIFICATION_MISMATCH");
  }
  const outputTokens = Number(boundNode.outputUpper);
  if (!Number.isSafeInteger(outputTokens) || outputTokens < 1) throw new Error("WORK_BYOK_BASELINE_OUTPUT_LIMIT_INVALID");
  const payload = buildProviderRequestPayloadV1({ schemaVersion: 1, apiSurface: surface,
    requestedModelId: model.data.requestedModelId, reservedOutputTokens: outputTokens,
    maxOutputTokens: outputTokens, maxRequestPayloadBytes: PROVIDER_REQUEST_MAX_BYTES_V1, prompt });
  if (!payload.ok) throw new Error(`WORK_BYOK_BASELINE_SERIALIZATION_${payload.reason}`);
  const estimate = estimateProviderInputTokensLocallyV1({ apiSurface: surface,
    requestedModelId: model.data.requestedModelId, requestPayloadBytes: payload.bytes });
  if (!estimate.ok) throw new Error(`WORK_BYOK_BASELINE_LOCAL_ESTIMATE_${estimate.reason}`);

  const verifiedFit = verifyExecutionTokenFitEvidenceV2(fitEvidence.data);
  const verifiedCost = verifyWorkByokBaselineCostEnvelopeV1(costEnvelope.data);
  const profileDigest = digestJson(profile.data);
  if (!verifiedFit || !verifiedCost || !verifyTokenCounterProfileV2(profile.data, profileDigest)
    || boundNode.adapterRevision !== expectedAdapter
    || fitEvidence.data.digest !== baseline.tokenFitEvidenceDigest
    || fitEvidence.data.requestPayloadDigest !== payload.sha256
    || fitEvidence.data.localInputTokenEstimate !== estimate.estimate.inputTokenEstimate
    || fitEvidence.data.inputTokenUpperBound !== Number(boundNode.inputUpper)
    || fitEvidence.data.reservedOutputTokens !== outputTokens
    || profile.data.providerId !== model.data.providerId || profile.data.requestedModelId !== model.data.requestedModelId
    || profile.data.modelRevision !== model.data.deploymentRevisionId || profile.data.apiSurface !== surface
    || profile.data.routeRevision !== boundNode.routeRevision || profile.data.adapterRevision !== expectedAdapter
    || verifiedCost.digest !== baseline.routeCostEvidenceDigest
    || verifiedCost.tokenFitEvidenceDigest !== fitEvidence.data.digest
    || verifiedCost.originalTaskDigest !== baseline.originalTaskDigest
    || verifiedCost.optionId !== boundNode.routeOptionId || verifiedCost.nodeId !== boundNode.nodeId
    || verifiedCost.deploymentRevisionId !== model.data.deploymentRevisionId
    || verifiedCost.routeRevision !== boundNode.routeRevision || verifiedCost.adapterRevision !== expectedAdapter
    || verifiedCost.effectiveRouteBindingDigest !== effectiveDigest
    || verifiedCost.dispatchMustFinishByUtc !== baseline.dispatchMustFinishByUtc
    || Date.parse(fitEvidence.data.measuredAtUtc) > Date.parse(input.nowUtc)
    || Date.parse(fitEvidence.data.validUntilUtc) <= Date.parse(baseline.dispatchMustFinishByUtc)
    || Date.parse(input.nowUtc) >= Date.parse(baseline.dispatchMustFinishByUtc)
    || Date.parse(verifiedCost.validUntilUtc) <= Date.parse(baseline.dispatchMustFinishByUtc)
    || Date.parse(fitEvidence.data.validUntilUtc) <= Date.parse(input.nowUtc)) {
    throw new Error("WORK_BYOK_BASELINE_REQUEST_PARITY_FAILED");
  }
  return { prompt, classification: classification.receipt, requestPayload: payload.bytes,
    requestPayloadDigest: payload.sha256, requestPayloadBytes: payload.byteLength, localEstimate: estimate.estimate,
    fitEvidence: fitEvidence.data, tokenCounterProfile: profile.data, costEnvelope: verifiedCost,
    effectiveRouteBindingDigest: effectiveDigest, endpointConfig: endpoint.endpointConfig,
    endpointConfigDigest: authority.routeBinding.configDigest, requestedModelId: model.data.requestedModelId,
    providerId: model.data.providerId, modelIdentityId: model.data.modelIdentityId };
}
