import { digestJson } from "@noitra/admission";
import { ExecutionNodeJobClaimV1, ExecutionNodeJobInputsV1, PlanCandidateV1 } from "@noitra/contracts/v1";
import { FutureInputTokenFitEvidenceV1, FutureInputPromptByteBoundV1, RouteTokenFitEvidenceV2 } from "@noitra/contracts/v2";
import {
  buildProviderRequestPayloadV1,
  classifyProviderTextPromptV1,
  estimateProviderInputTokensLocallyV1,
  PROVIDER_REQUEST_MAX_BYTES_V1,
  renderExecutionTextPromptV1,
  providerAdapterRevisionForSurfaceV1,
  verifyFutureInputClassificationAtDispatchV1,
} from "@noitra/execution";
import type { Pool } from "pg";
import { readExecutionCalibratedRouteSourceV2 } from "./execution-calibrated-route-source-v2.js";
import { readExecutionModelIdentitySourceV1 } from "./execution-model-identity.js";
import { readExecutionProviderEndpointConfigV1 } from "./execution-endpoint-config.js";
import { readExecutionTaskEvidenceV1 } from "./execution-task-evidence.js";
import { readExecutionNodePredecessorArtifactsV1, selectExecutionNodeDirectPredecessorsV1 } from "./execution-node-artifact-persistence.js";
import { readExecutionNodePredecessorOutputBytesV1 } from "./storage-broker.js";
import { readRoutingNodeFragmentsV1 } from "./routing-fragments.js";

/** Rebuild a model request from current task evidence and prove exact route-time parity. */
export async function rebuildExecutionRequestWithRouteParityV2(input: {
  pool: Pool;
  workerId: string;
  claim: unknown;
  nodeInputs: unknown;
  signal: AbortSignal;
}) {
  const evidence = await readExecutionTaskEvidenceV1(input);
  const nodeInputs = ExecutionNodeJobInputsV1.safeParse(input.nodeInputs);
  const claim = ExecutionNodeJobClaimV1.safeParse(input.claim);
  const planValue = nodeInputs.success && nodeInputs.data.routeDecisionInput
    && typeof nodeInputs.data.routeDecisionInput === "object" && !Array.isArray(nodeInputs.data.routeDecisionInput)
    ? (nodeInputs.data.routeDecisionInput as Record<string, unknown>).plan : null;
  const plan = PlanCandidateV1.safeParse(planValue);
  if (!claim.success || !nodeInputs.success || !plan.success) throw new Error("EXECUTION_REQUEST_PLAN_UNAVAILABLE");
  if (plan.data.digest !== nodeInputs.data.routeBinding.planDigest) {
    throw new Error("EXECUTION_REQUEST_PLAN_BINDING_MISMATCH");
  }
  const node = plan.data.body.nodes.find((item) => item.id === claim.data.nodeId);
  if (!node || node.kind !== "generate") throw new Error("EXECUTION_REQUEST_PLAN_NODE_UNAVAILABLE");
  if (input.signal.aborted) throw new Error("EXECUTION_REQUEST_REBUILD_ABORTED");

  const [route, endpoint, model] = await Promise.all([
    readExecutionCalibratedRouteSourceV2(input),
    readExecutionProviderEndpointConfigV1(input),
    readExecutionModelIdentitySourceV1(input),
  ]);
  if (route.requestBinding.deploymentRevisionId !== model.deploymentRevisionId
    || endpoint.source.deploymentRevisionId !== model.deploymentRevisionId
    || endpoint.source.registryConfig.providerId !== model.providerId
    || endpoint.source.catalogSnapshotId !== route.searchInput.routeInput.catalogSnapshotId) {
    throw new Error("EXECUTION_REQUEST_MODEL_BINDING_MISMATCH");
  }
  const surface = endpoint.endpointConfig.apiSurface;
  const adapterRevision = providerAdapterRevisionForSurfaceV1(surface);
  if (!adapterRevision) throw new Error("EXECUTION_REQUEST_API_SURFACE_UNSUPPORTED");
  if (route.requestBinding.adapterRevision !== adapterRevision || route.route.adapterRevision !== adapterRevision
    || route.requestBinding.routeRevision !== route.route.routeRevision) {
    throw new Error("EXECUTION_REQUEST_ADAPTER_BINDING_MISMATCH");
  }
  const fragments = await readRoutingNodeFragmentsV1({ pool: input.pool, workerId: input.workerId,
    evidence, plan: plan.data, nodeId: claim.data.nodeId, signal: input.signal });
  const predecessorQuery = async (sql: string, values: readonly unknown[]) => {
    const result = await input.pool.query(sql, [...values]);
    return { rows: result.rows as Array<{ artifacts?: unknown }> };
  };
  const predecessorLineage = await readExecutionNodePredecessorArtifactsV1({
    query: predecessorQuery, workerId: input.workerId, claim: claim.data, nodeInputs: nodeInputs.data,
  });
  const predecessorArtifacts = selectExecutionNodeDirectPredecessorsV1({
    plan: plan.data, nodeId: claim.data.nodeId, lineage: predecessorLineage,
  });
  const predecessorOutputs = [] as Array<{ nodeId: string; port: string; schemaRef: string; sha256: string; text: string }>;
  for (const edge of node.inputs.filter((item) => item.kind === "edge")) {
    if (input.signal.aborted) throw new Error("EXECUTION_REQUEST_REBUILD_ABORTED");
    const artifact = predecessorArtifacts.find((candidate) => candidate.body.nodeId === edge.producerId);
    if (!artifact) throw new Error("EXECUTION_REQUEST_PREDECESSOR_ARTIFACT_UNAVAILABLE");
    const bytes = await readExecutionNodePredecessorOutputBytesV1({ pool: input.pool, artifact,
      plan: plan.data, consumerNodeId: claim.data.nodeId, port: edge.port });
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new Error("EXECUTION_REQUEST_PREDECESSOR_OUTPUT_NOT_UTF8");
    }
    const output = artifact.body.outputs.find((candidate) => candidate.port === edge.port);
    if (!output) throw new Error("EXECUTION_REQUEST_PREDECESSOR_PORT_UNAVAILABLE");
    predecessorOutputs.push({ nodeId: artifact.body.nodeId, port: edge.port,
      schemaRef: output.schemaRef, sha256: output.contentSha256, text });
  }
  const rendered = renderExecutionTextPromptV1({ schemaVersion: 1, intake: evidence.intake,
    assessment: evidence.assessment, scope: evidence.scope, contextPack: evidence.contextPack,
    plan: plan.data, nodeId: claim.data.nodeId, verifiedFragments: fragments, predecessorOutputs });
  if (!rendered.ok) throw new Error(`EXECUTION_REQUEST_PROMPT_REBUILD_${rendered.reason}`);

  const classification = classifyProviderTextPromptV1(rendered.prompt);
  const routeClassReceipt = route.searchInput.routeInput.classificationReceipts.find((item) => item.nodeId === claim.data.nodeId);
  const futureInputBound = route.searchInput.routeInput.futureInputBounds
    ?.find((item) => item.nodeId === claim.data.nodeId)?.bound;
  const boundNode = nodeInputs.data.routeBinding.nodes.find((item) => item.nodeId === claim.data.nodeId);
  const classificationMatchesRoute = classification.ok && routeClassReceipt !== undefined && boundNode !== undefined
    && ("dataClassificationDigest" in routeClassReceipt.receipt
      ? classification.receipt.dataClassificationDigest === routeClassReceipt.receipt.dataClassificationDigest
        && digestJson(classification.receipt.requiredDataClasses) === digestJson(routeClassReceipt.receipt.requiredDataClasses)
      : futureInputBound !== undefined
        && verifyFutureInputClassificationAtDispatchV1({ envelope: routeClassReceipt.receipt,
          futureInputBound, exactClassification: classification.receipt })
        && routeClassReceipt.receipt.digest === boundNode.dataClassificationDigest);
  if (!classification.ok || classification.apiSurface !== null || !routeClassReceipt
    || !boundNode || boundNode.executionKind !== "model"
    || !classificationMatchesRoute
    || digestJson(routeClassReceipt.receipt.requiredDataClasses) !== digestJson(boundNode.requiredDataClasses)) {
    throw new Error("EXECUTION_REQUEST_CLASSIFICATION_PARITY_FAILED");
  }
  const exactRouteFit = RouteTokenFitEvidenceV2.safeParse(route.fitEvidence);
  const futureRouteFit = FutureInputTokenFitEvidenceV1.safeParse(route.fitEvidence);
  const routeFitOutputTokens = exactRouteFit.success ? exactRouteFit.data.reservedOutputTokens
    : futureRouteFit.success ? futureRouteFit.data.reservedOutputTokens : Number.NaN;
  const routeFitMaxOutputTokens = exactRouteFit.success ? exactRouteFit.data.maxOutputTokens
    : futureRouteFit.success ? futureRouteFit.data.maxOutputTokens : Number.NaN;
  const routeFitContextTokens = exactRouteFit.success ? exactRouteFit.data.contextTokenLimit
    : futureRouteFit.success ? futureRouteFit.data.contextWindowTokens : Number.NaN;
  const reservedOutputTokens = Number(routeFitOutputTokens);
  if (!Number.isSafeInteger(reservedOutputTokens) || reservedOutputTokens < 1
    || routeFitMaxOutputTokens !== route.route.maxOutputTokens
    || routeFitContextTokens !== route.route.contextTokenLimit
    || route.route.outputTokenUpper !== reservedOutputTokens) {
    throw new Error("EXECUTION_REQUEST_OUTPUT_LIMIT_PARITY_FAILED");
  }
  const payload = buildProviderRequestPayloadV1({ schemaVersion: 1, apiSurface: surface,
    requestedModelId: model.requestedModelId, reservedOutputTokens,
    maxOutputTokens: route.route.maxOutputTokens,
    maxRequestPayloadBytes: PROVIDER_REQUEST_MAX_BYTES_V1, prompt: rendered.prompt });
  if (!payload.ok) throw new Error(`EXECUTION_REQUEST_SERIALIZATION_${payload.reason}`);
  const estimate = estimateProviderInputTokensLocallyV1({ apiSurface: surface,
    requestedModelId: model.requestedModelId, requestPayloadBytes: payload.bytes });
  if (!estimate.ok) throw new Error(`EXECUTION_REQUEST_LOCAL_ESTIMATE_${estimate.reason}`);
  const checkedAt = Date.now();
  if (Date.parse(route.fitEvidence.validUntilUtc) <= checkedAt
    || Date.parse(route.costEnvelope.validUntilUtc) <= checkedAt
    || Date.parse(route.costEnvelope.dispatchMustFinishByUtc) <= checkedAt) {
    throw new Error("EXECUTION_REQUEST_ROUTE_EVIDENCE_EXPIRED");
  }
  const modalityKinds = ["text"] as const;
  const profileBody = {
    schemaVersion: 1 as const, providerId: model.providerId, requestedModelId: model.requestedModelId,
    modelRevision: model.deploymentRevisionId, apiSurface: surface,
    routeRevision: route.requestBinding.routeRevision,
    adapterRevision: route.requestBinding.adapterRevision,
    serializerRevision: estimate.estimate.serializerRevision,
    tokenizerRevision: estimate.estimate.tokenizerRevision,
    modalityKinds: ["text"] as ["text"],
    modalityProfileDigest: digestJson({ schemaVersion: 1, modalityKinds }),
  };
  const profileDigest = digestJson(profileBody);
  let dispatchFit: {
    digest: string; validUntilUtc: string; inputTokenUpper: number; maxInputTokens: number;
    reservedOutputTokens: number; maxOutputTokens: number; contextTokenLimit: number;
  };
  if ("requestPayloadDigest" in route.requestBinding) {
    const exactFit = RouteTokenFitEvidenceV2.safeParse(route.fitEvidence);
    if (!exactFit.success || payload.sha256 !== route.requestBinding.requestPayloadDigest
      || estimate.estimate.requestPayloadDigest !== route.requestBinding.requestPayloadDigest
      || profileDigest !== route.requestBinding.profileDigest
      || profileBody.tokenizerRevision !== route.requestBinding.tokenizerRevision
      || exactFit.data.requestPayloadDigest !== payload.sha256
      || exactFit.data.profileDigest !== route.requestBinding.profileDigest
      || exactFit.data.localInputTokenEstimate !== estimate.estimate.inputTokenEstimate) {
      throw new Error("EXECUTION_REQUEST_ROUTE_PARITY_FAILED");
    }
    dispatchFit = { digest: exactFit.data.digest, validUntilUtc: exactFit.data.validUntilUtc,
      inputTokenUpper: exactFit.data.inputTokenUpper, maxInputTokens: exactFit.data.maxInputTokens,
      reservedOutputTokens: exactFit.data.reservedOutputTokens, maxOutputTokens: exactFit.data.maxOutputTokens,
      contextTokenLimit: exactFit.data.contextTokenLimit };
  } else {
    const futureFit = FutureInputTokenFitEvidenceV1.safeParse(route.fitEvidence);
    const futureBoundValue = route.searchInput.routeInput.futureInputBounds
      ?.find((item) => item.nodeId === claim.data.nodeId)?.bound;
    const futureBound = FutureInputPromptByteBoundV1.safeParse(futureBoundValue);
    if (!futureFit.success || !futureBound.success
      || futureBound.data.digest !== route.requestBinding.futureInputBoundDigest
      || futureFit.data.futureInputBoundDigest !== route.requestBinding.futureInputBoundDigest
      || payload.byteLength > futureBound.data.maximumProviderRequestUtf8Bytes
      || payload.byteLength > futureFit.data.providerRequestByteCeiling
      || estimate.estimate.inputTokenEstimate > futureFit.data.localInputTokenCeiling
      || profileDigest !== route.requestBinding.profileDigest
      || profileDigest !== futureFit.data.profileDigest
      || profileBody.tokenizerRevision !== route.requestBinding.tokenizerRevision
      || futureFit.data.requestedModelId !== model.requestedModelId
      || futureFit.data.deploymentRevisionId !== model.deploymentRevisionId
      || futureFit.data.apiSurface !== surface
      || futureFit.data.routeRevision !== route.requestBinding.routeRevision
      || futureFit.data.adapterRevision !== route.requestBinding.adapterRevision
      || futureFit.data.serializerRevision !== estimate.estimate.serializerRevision
      || futureFit.data.tokenizerRevision !== estimate.estimate.tokenizerRevision
      || futureFit.data.reservedOutputTokens !== reservedOutputTokens
      || futureFit.data.maxOutputTokens !== route.route.maxOutputTokens
      || futureFit.data.contextWindowTokens !== route.route.contextTokenLimit
      || futureFit.data.inputTokenUpperBound !== route.route.inputTokenUpper
      || futureFit.data.inputTokenUpperBound < estimate.estimate.inputTokenEstimate) {
      throw new Error("EXECUTION_REQUEST_FUTURE_BOUND_PARITY_FAILED");
    }
    dispatchFit = { digest: futureFit.data.digest, validUntilUtc: futureFit.data.validUntilUtc,
      inputTokenUpper: futureFit.data.inputTokenUpperBound, maxInputTokens: futureFit.data.maxInputTokens,
      reservedOutputTokens: futureFit.data.reservedOutputTokens, maxOutputTokens: futureFit.data.maxOutputTokens,
      contextTokenLimit: futureFit.data.contextWindowTokens };
  }
  if (!classificationMatchesRoute) {
    throw new Error("EXECUTION_REQUEST_CLASSIFICATION_DISPATCH_MISMATCH");
  }
  if (dispatchFit.reservedOutputTokens !== reservedOutputTokens
    || dispatchFit.maxOutputTokens !== route.route.maxOutputTokens
    || dispatchFit.contextTokenLimit !== route.route.contextTokenLimit
    || dispatchFit.inputTokenUpper > dispatchFit.maxInputTokens
    || dispatchFit.inputTokenUpper + reservedOutputTokens > dispatchFit.contextTokenLimit) {
    throw new Error("EXECUTION_REQUEST_DISPATCH_FIT_INVALID");
  }
  return { evidence, plan: plan.data, prompt: rendered.prompt, promptDigest: rendered.promptDigest,
    route: route.route, routeSelection: route,
    requestPayload: payload.bytes, requestPayloadDigest: payload.sha256, requestPayloadBytes: payload.byteLength,
    requestedModelId: model.requestedModelId, modelIdentityId: model.modelIdentityId, providerId: model.providerId,
    apiSurface: surface, endpointConfig: endpoint.endpointConfig, endpointSource: endpoint.source,
    endpointConfigDigest: endpoint.source.registryConfig.configDigest, localEstimate: estimate.estimate,
    tokenCounterProfile: profileBody, routeFitEvidence: dispatchFit,
    routeCostEnvelope: route.costEnvelope, classification: classification.receipt };
}
