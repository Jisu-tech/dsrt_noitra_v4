import { createHash } from "node:crypto";
import { digestJson } from "@noitra/admission";
import {
  ExecutionMeteredQuantityV1,
  ExecutionProviderObservationV1,
  ExecutionRequestProofBodyV1,
  ExecutionRequestProofV1,
  ExecutionLiveAuthorizationProjectionV1,
  ExecutionSendPermitV1,
  ExecutionTokenCountEvidenceBodyV1,
  ExecutionTokenCountEvidenceV1,
  ExecutionStreamLimitsV1,
  ProviderInputTokenUsageV1,
  type ProviderInputTokenUsage as ProviderInputTokenUsageType,
  type ExecutionMeteredQuantity,
  type ExecutionProviderFrame,
  type ExecutionProviderObservation,
  type ExecutionRequestProof,
  type ExecutionRequestProofBody,
  type ExecutionSendPermit,
  type ExecutionTokenCountEvidence,
  type ExecutionStreamLimits,
} from "@noitra/contracts/v1";
import { RouteBindingV1 } from "@noitra/contracts/v1";
import {
  ExecutionTokenFitEvidenceV2,
  ExecutionTokenFitEvidenceV2Body,
  ExecutionRequestProofV2,
  ExecutionRequestProofV2Body,
  RouteTokenFitEvidenceV2,
  RouteTokenFitEvidenceV2Body,
  RouteCostEnvelopeV2,
  RouteCostEnvelopeV2Body,
  WorkByokBaselineCostEnvelopeV1,
  TokenCounterProfileV2,
} from "@noitra/contracts/v2";
import { z } from "zod";

export * from "./sse.js";
export * from "./openai-chat-completions-sse.js";
export * from "./mistral-chat-completions-sse.js";
export * from "./anthropic-messages-sse.js";
export * from "./xai-responses-sse.js";
export * from "./cohere-chat-v2-sse.js";
export * from "./openai-chat-completions-http.js";
export * from "./provider-http.js";
export * from "./plan-frontier.js";
export * from "./fixture-adapter.js";
export * from "./candidate-artifact.js";
export * from "./node-artifact.js";
export * from "./local-operation.js";
export * from "./provider-observation-metadata.js";
export * from "./provider-token-usage.js";
export * from "./local-token-estimator.js";
export * from "./request-payload.js";
export * from "./prompt-renderer.js";
export * from "./registry-endpoint-config.js";
export * from "./provider-surface-adapter.js";
export * from "@noitra/contracts/v2";

export function sealExecutionRequestProofV1(value: unknown): ExecutionRequestProof | null {
  const parsed = ExecutionRequestProofBodyV1.safeParse(value);
  if (!parsed.success) return null;
  return { ...parsed.data, digest: digestJson(parsed.data) };
}

export function verifyExecutionRequestProofV1(value: unknown): ExecutionRequestProof | null {
  const parsed = ExecutionRequestProofV1.safeParse(value);
  if (!parsed.success) return null;
  const { digest, ...body } = parsed.data;
  return digestJson(body) === digest ? parsed.data : null;
}

export function sealExecutionRequestProofV2(value: unknown) {
  const parsed = ExecutionRequestProofV2Body.safeParse(value);
  if (!parsed.success) return null;
  return { ...parsed.data, digest: digestJson(parsed.data) };
}

export function verifyExecutionRequestProofV2(value: unknown) {
  const parsed = ExecutionRequestProofV2.safeParse(value);
  if (!parsed.success) return null;
  const { digest, ...body } = parsed.data;
  return digestJson(body) === digest ? parsed.data : null;
}

export function sealExecutionTokenCountEvidenceV1(value: unknown): ExecutionTokenCountEvidence | null {
  const parsed = ExecutionTokenCountEvidenceBodyV1.safeParse(value);
  if (!parsed.success) return null;
  return { ...parsed.data, digest: digestJson(parsed.data) };
}

export function verifyExecutionTokenCountEvidenceV1(value: unknown): ExecutionTokenCountEvidence | null {
  const parsed = ExecutionTokenCountEvidenceV1.safeParse(value);
  if (!parsed.success) return null;
  const { digest, ...body } = parsed.data;
  return digestJson(body) === digest ? parsed.data : null;
}

/** Seal a V2 empirical local-estimate receipt without implying exact provider counts. */
export function sealExecutionTokenFitEvidenceV2(value: unknown) {
  const parsed = ExecutionTokenFitEvidenceV2Body.safeParse(value);
  if (!parsed.success) return null;
  return { ...parsed.data, digest: digestJson(parsed.data) };
}

/** Verify both the V2 receipt shape and its canonical content digest. */
export function verifyExecutionTokenFitEvidenceV2(value: unknown) {
  const parsed = ExecutionTokenFitEvidenceV2.safeParse(value);
  if (!parsed.success) return null;
  const { digest, ...body } = parsed.data;
  return digestJson(body) === digest ? parsed.data : null;
}

export type ExecutionTokenFitBindingV2Result =
  | { ok: true; proof: NonNullable<ReturnType<typeof verifyExecutionRequestProofV2>>;
      evidence: NonNullable<ReturnType<typeof verifyExecutionTokenFitEvidenceV2>> }
  | { ok: false; reason: "REQUEST_PROOF_INVALID" | "TOKEN_FIT_EVIDENCE_INVALID" | "TOKEN_FIT_EVIDENCE_MISMATCH" | "TOKEN_FIT_EVIDENCE_EXPIRED" };

/** Bind empirical evidence to the exact V2 request proof and dispatch time. */
export function verifyExecutionTokenFitBindingV2(
  proofValue: unknown,
  evidenceValue: unknown,
  nowUtc: string,
): ExecutionTokenFitBindingV2Result {
  const proof = verifyExecutionRequestProofV2(proofValue);
  if (!proof) return { ok: false, reason: "REQUEST_PROOF_INVALID" };
  const evidence = verifyExecutionTokenFitEvidenceV2(evidenceValue);
  if (!evidence) return { ok: false, reason: "TOKEN_FIT_EVIDENCE_INVALID" };
  const now = Date.parse(nowUtc);
  const measuredAt = Date.parse(evidence.measuredAtUtc);
  const createdAt = Date.parse(proof.createdAtUtc);
  const deadline = Date.parse(proof.deadlineUtc);
  if (!Number.isFinite(now) || now < measuredAt || measuredAt > createdAt
    || now < createdAt || now >= Date.parse(evidence.validUntilUtc) || now >= deadline) {
    return { ok: false, reason: "TOKEN_FIT_EVIDENCE_EXPIRED" };
  }
  if (proof.tokenFitEvidenceDigest !== evidence.digest
    || proof.requestPayloadDigest !== evidence.requestPayloadDigest
    || proof.tokenCounterProfileDigest !== evidence.profileDigest
    || proof.calibrationPolicyDigest !== evidence.policyDigest
    || proof.calibrationDigest !== evidence.calibrationDigest
    || proof.localInputTokenEstimate !== evidence.localInputTokenEstimate
    || proof.inputTokenUpperBound !== evidence.inputTokenUpperBound
    || proof.maxInputTokens !== evidence.maxInputTokens
    || proof.reservedOutputTokens !== evidence.reservedOutputTokens
    || proof.maxOutputTokens !== evidence.maxOutputTokens
    || proof.contextWindowTokens !== evidence.contextWindowTokens) {
    return { ok: false, reason: "TOKEN_FIT_EVIDENCE_MISMATCH" };
  }
  return { ok: true, proof, evidence };
}

/** Verify that a V2 counter profile and its modality scope match the pinned digest. */
export function verifyTokenCounterProfileV2(value: unknown, expectedProfileDigest: string) {
  const parsed = TokenCounterProfileV2.safeParse(value);
  if (!parsed.success || !/^[0-9a-f]{64}$/.test(expectedProfileDigest)) return null;
  const modalityProfileDigest = digestJson({ schemaVersion: 1, modalityKinds: parsed.data.modalityKinds });
  if (parsed.data.modalityProfileDigest !== modalityProfileDigest
    || digestJson(parsed.data) !== expectedProfileDigest) return null;
  return parsed.data;
}

export function sealRouteTokenFitEvidenceV2(value: unknown) {
  const parsed = RouteTokenFitEvidenceV2Body.safeParse(value);
  if (!parsed.success) return null;
  return { ...parsed.data, digest: digestJson(parsed.data) };
}

export function verifyRouteTokenFitEvidenceV2(value: unknown) {
  const parsed = RouteTokenFitEvidenceV2.safeParse(value);
  if (!parsed.success) return null;
  const { digest, ...body } = parsed.data;
  return digestJson(body) === digest ? parsed.data : null;
}

export type RouteTokenFitBindingV2Expected = {
  planDigest: string;
  nodeId: string;
  routeRevision: string;
  adapterRevision: string;
  deploymentRevisionId: string;
  requestPayloadDigest: string;
  profileDigest: string;
  tokenizerRevision: string;
  inputTokenUpper: number;
  outputTokenUpper: number;
  contextTokenLimit: number;
  maxOutputTokens: number;
};

/** Verify route evidence against the exact route candidate and require freshness through dispatch. */
export function verifyRouteTokenFitBindingV2(
  value: unknown,
  expected: RouteTokenFitBindingV2Expected,
  nowUtc: string,
  dispatchDeadlineUtc: string,
) {
  const evidence = verifyRouteTokenFitEvidenceV2(value);
  if (!evidence) return { ok: false as const, reason: "ROUTE_TOKEN_FIT_EVIDENCE_INVALID" as const };
  const now = Date.parse(nowUtc);
  const deadline = Date.parse(dispatchDeadlineUtc);
  if (!Number.isFinite(now) || !Number.isFinite(deadline) || now < Date.parse(evidence.measuredAtUtc)
    || now >= Date.parse(evidence.validUntilUtc) || deadline < now || deadline >= Date.parse(evidence.validUntilUtc)) {
    return { ok: false as const, reason: "ROUTE_TOKEN_FIT_EVIDENCE_EXPIRED" as const };
  }
  if (evidence.planDigest !== expected.planDigest || evidence.nodeId !== expected.nodeId
    || evidence.routeRevision !== expected.routeRevision || evidence.adapterRevision !== expected.adapterRevision
    || evidence.deploymentRevisionId !== expected.deploymentRevisionId
    || evidence.requestPayloadDigest !== expected.requestPayloadDigest
    || evidence.profileDigest !== expected.profileDigest || evidence.tokenizerRevision !== expected.tokenizerRevision
    || evidence.inputTokenUpper !== expected.inputTokenUpper || evidence.outputTokenUpper !== expected.outputTokenUpper
    || evidence.contextTokenLimit !== expected.contextTokenLimit || evidence.maxOutputTokens !== expected.maxOutputTokens) {
    return { ok: false as const, reason: "ROUTE_TOKEN_FIT_EVIDENCE_MISMATCH" as const };
  }
  return { ok: true as const, evidence };
}

/** Seal an independently checked V2 cost envelope body. */
export function sealRouteCostEnvelopeV2(value: unknown) {
  const parsed = RouteCostEnvelopeV2Body.safeParse(value);
  if (!parsed.success) return null;
  return { ...parsed.data, digest: digestJson(parsed.data) };
}

/** Verify schema invariants and canonical digest for a V2 cost envelope. */
export function verifyRouteCostEnvelopeV2(value: unknown) {
  const parsed = RouteCostEnvelopeV2.safeParse(value);
  if (!parsed.success) return null;
  const { digest, ...body } = parsed.data;
  return digestJson(body) === digest ? parsed.data : null;
}

/** Seal a Work/raw single-dispatch tariff estimate; this is not an invoice cap. */
export function sealWorkByokBaselineCostEnvelopeV1(value: unknown) {
  const parsed = WorkByokBaselineCostEnvelopeV1.omit({ digest: true }).safeParse(value);
  if (!parsed.success) return null;
  return { ...parsed.data, digest: digestJson(parsed.data) };
}

/** Verify the baseline estimate schema and canonical digest before admission/binding. */
export function verifyWorkByokBaselineCostEnvelopeV1(value: unknown) {
  const parsed = WorkByokBaselineCostEnvelopeV1.safeParse(value);
  if (!parsed.success) return null;
  const { digest, ...body } = parsed.data;
  return digestJson(body) === digest ? parsed.data : null;
}

export type RequestFitEvidenceResultV1 =
  | { ok: true; proof: ExecutionRequestProof; evidence: ExecutionTokenCountEvidence }
  | { ok: false; reason: "REQUEST_PROOF_INVALID" | "TOKEN_COUNT_EVIDENCE_INVALID" | "TOKEN_COUNT_EVIDENCE_MISMATCH" | "TOKEN_COUNT_EVIDENCE_EXPIRED" };

/** Verify that the live fit evidence is digest-bound to this exact request proof and remains current. */
export function verifyRequestFitEvidenceV1(proofValue: unknown, evidenceValue: unknown, nowUtc: string): RequestFitEvidenceResultV1 {
  const proof = verifyExecutionRequestProofV1(proofValue);
  if (!proof) return { ok: false, reason: "REQUEST_PROOF_INVALID" };
  const evidence = verifyExecutionTokenCountEvidenceV1(evidenceValue);
  if (!evidence) return { ok: false, reason: "TOKEN_COUNT_EVIDENCE_INVALID" };
  const now = Date.parse(nowUtc);
  const createdAt = Date.parse(proof.createdAtUtc);
  const deadline = Date.parse(proof.deadlineUtc);
  const measuredAt = Date.parse(evidence.measuredAtUtc);
  if (!Number.isFinite(now) || now < measuredAt || measuredAt > createdAt
    || now < createdAt || now >= Date.parse(evidence.validUntilUtc) || now >= deadline) {
    return { ok: false, reason: "TOKEN_COUNT_EVIDENCE_EXPIRED" };
  }
  if (proof.tokenCountEvidenceDigest !== evidence.digest
    || proof.requestPayloadDigest !== evidence.requestPayloadDigest
    || proof.tokenCountMethod !== evidence.method
    || proof.tokenCountMethodRevision !== evidence.methodRevision
    || proof.tokenizerRevision !== evidence.tokenizerRevision
    || proof.inputTokenUpperBound !== evidence.inputTokenUpperBound
    || proof.maxInputTokens !== evidence.maxInputTokens
    || proof.reservedOutputTokens !== evidence.reservedOutputTokens
    || proof.maxOutputTokens !== evidence.maxOutputTokens
    || proof.contextWindowTokens !== evidence.contextWindowTokens) {
    return { ok: false, reason: "TOKEN_COUNT_EVIDENCE_MISMATCH" };
  }
  return { ok: true, proof, evidence };
}

export type ExactRequestVerificationV1 =
  | { ok: true; proof: ExecutionRequestProof }
  | { ok: false; reason: "REQUEST_PROOF_INVALID" | "REQUEST_BYTE_COUNT_MISMATCH" | "REQUEST_DIGEST_MISMATCH" };

/** Check the exact serialized bytes immediately before a send permit can be consumed. */
export function verifyExactRequestPayloadV1(proofValue: unknown, payload: Uint8Array): ExactRequestVerificationV1 {
  const proof = verifyExecutionRequestProofV1(proofValue);
  if (!proof) return { ok: false, reason: "REQUEST_PROOF_INVALID" };
  if (payload.byteLength !== proof.requestPayloadBytes || payload.byteLength > proof.maxRequestPayloadBytes) {
    return { ok: false, reason: "REQUEST_BYTE_COUNT_MISMATCH" };
  }
  const digest = createHash("sha256").update(payload).digest("hex");
  if (digest !== proof.requestPayloadDigest) return { ok: false, reason: "REQUEST_DIGEST_MISMATCH" };
  return { ok: true, proof };
}

export type SendPermitAuthorizationResultV1 =
  | { ok: true; permit: ExecutionSendPermit; proof: ExecutionRequestProof; routeNodeId: string; authorizationRef: string; credentialSourceKind: "byok_entitlement" | "managed_pool_grant" }
  | { ok: false; reason: "PERMIT_INVALID" | "PROOF_INVALID" | "TOKEN_EVIDENCE_INVALID" | "ROUTE_BINDING_INVALID"
      | "AUTHORIZATION_INVALID" | "PERMIT_IDENTITY_MISMATCH" | "PERMIT_EXPIRED" | "CURRENT_AUTHORIZATION_DENIED"
      | "ROUTE_BINDING_MISMATCH" | "CURRENT_ROUTE_MISMATCH" | "REQUEST_INVALID" };

/**
 * Cross-check database-issued permit, current authorization, sealed route binding,
 * token evidence and exact request bytes immediately before dispatch. The caller must
 * authenticate the projection's source and atomically consume the permit before any effect.
 */
export function validateExecutionSendPermitV1(inputValue: unknown, payload: Uint8Array): SendPermitAuthorizationResultV1 {
  if (!inputValue || typeof inputValue !== "object") return { ok: false, reason: "PERMIT_INVALID" };
  const raw = inputValue as Record<string, unknown>;
  const permit = ExecutionSendPermitV1.safeParse(raw.permit);
  if (!permit.success) return { ok: false, reason: "PERMIT_INVALID" };
  const proof = ExecutionRequestProofV1.safeParse(raw.requestProof);
  if (!proof.success) return { ok: false, reason: "PROOF_INVALID" };
  const tokenCountEvidence = ExecutionTokenCountEvidenceV1.safeParse(raw.tokenCountEvidence);
  if (!tokenCountEvidence.success) return { ok: false, reason: "TOKEN_EVIDENCE_INVALID" };
  const routeBinding = RouteBindingV1.safeParse(raw.routeBinding);
  if (!routeBinding.success) return { ok: false, reason: "ROUTE_BINDING_INVALID" };
  const authorization = ExecutionLiveAuthorizationProjectionV1.safeParse(raw.authorization);
  if (!authorization.success) return { ok: false, reason: "AUTHORIZATION_INVALID" };

  const p = permit.data;
  const r = proof.data;
  const b = routeBinding.data;
  const a = authorization.data;
  const { digest: proofDigest, ...proofBody } = r;
  const { digest: bindingDigest, ...bindingBody } = b;
  if (digestJson(proofBody) !== proofDigest || digestJson(bindingBody) !== bindingDigest) {
    return { ok: false, reason: "REQUEST_INVALID" };
  }
  if (p.workerId !== a.workerId || p.leaseFence !== a.claimFence || p.attemptId !== r.attemptId
    || p.workspaceId !== r.workspaceId || p.runId !== r.runId || p.laneId !== r.laneId || p.nodeId !== r.nodeId
    || p.bindingGeneration !== r.bindingGeneration || p.attemptOrdinal !== r.attemptOrdinal
    || p.requestProofDigest !== proofDigest || p.routeBindingDigest !== bindingDigest
    || b.dataPolicyDigest !== r.dataPolicyDigest) {
    return { ok: false, reason: "PERMIT_IDENTITY_MISMATCH" };
  }
  const now = Date.parse(a.checkedAtUtc);
  if (!Number.isFinite(now) || now < Date.parse(p.issuedAtUtc) || now >= Date.parse(p.expiresAtUtc)
    || now >= Date.parse(r.deadlineUtc) || Date.parse(p.expiresAtUtc) > Date.parse(r.deadlineUtc)) {
    return { ok: false, reason: "PERMIT_EXPIRED" };
  }
  if (!a.runActive || !a.laneActive || a.cancellationRequested || !a.leaseCurrent || !a.attemptCurrent
    || !a.allocationHeld || !a.policyAllows || !a.routeCurrent || !a.endpointAllowed) {
    return { ok: false, reason: "CURRENT_AUTHORIZATION_DENIED" };
  }
  const boundNode = b.nodes.find((node) => node.nodeId === r.nodeId);
  if (!boundNode || boundNode.executionKind !== "model" || !boundNode.dataClassificationDigest || !boundNode.requiredDataClasses
    || b.stageGeneration !== r.bindingGeneration || boundNode.attemptMax < r.attemptOrdinal
    || boundNode.adapterRevision !== r.adapterRevision || boundNode.operation !== r.operation
    || boundNode.dataPolicyDigest !== r.dataPolicyDigest || boundNode.dataClassificationDigest !== r.dataClassificationDigest
    || JSON.stringify(boundNode.requiredDataClasses) !== JSON.stringify(r.requiredDataClasses)
    || r.requiredDataClasses.some((classId) => !boundNode.allowedDataClasses.includes(classId))
    || boundNode.deploymentRevisionId !== r.deploymentRevisionId
    || !boundNode.grantRef || !a.grantCurrent || boundNode.credentialSourceKind !== r.credentialSourceKind
    || boundNode.credentialSourceKind !== a.credentialSourceKind || boundNode.credentialEpoch !== r.credentialEpoch
    || boundNode.inputUpper !== undefined && BigInt(r.inputTokenUpperBound) > BigInt(boundNode.inputUpper)
    || boundNode.outputUpper !== undefined && BigInt(r.maxOutputTokens) > BigInt(boundNode.outputUpper)
    || Date.parse(r.deadlineUtc) > Date.parse(boundNode.deadlineUtc)) {
    return { ok: false, reason: "ROUTE_BINDING_MISMATCH" };
  }
  if (a.adapterRevision !== r.adapterRevision || a.providerId !== r.providerId || a.modelIdentityId !== r.modelIdentityId
    || a.endpointConfigDigest !== r.endpointConfigDigest || a.deploymentRevisionId !== r.deploymentRevisionId
    || a.operation !== r.operation || a.credentialEpoch !== r.credentialEpoch
    || a.dataPolicyDigest !== r.dataPolicyDigest || a.dataClassificationDigest !== r.dataClassificationDigest
    || JSON.stringify(a.requiredDataClasses) !== JSON.stringify(r.requiredDataClasses)
    || JSON.stringify(a.allowedDataClasses) !== JSON.stringify(boundNode.allowedDataClasses)
    || r.requiredDataClasses.some((classId) => !a.allowedDataClasses.includes(classId))) {
    return { ok: false, reason: "CURRENT_ROUTE_MISMATCH" };
  }
  const tokenCheck = verifyRequestFitEvidenceV1(r, tokenCountEvidence.data, a.checkedAtUtc);
  const exactRequest = payload instanceof Uint8Array ? verifyExactRequestPayloadV1(r, payload) : null;
  if (!tokenCheck.ok || !exactRequest?.ok) return { ok: false, reason: "REQUEST_INVALID" };
  return { ok: true, permit: p, proof: r, routeNodeId: boundNode.nodeId, authorizationRef: boundNode.grantRef,
    credentialSourceKind: boundNode.credentialSourceKind };
}

export type ExecutionContentState = "none" | "buffering" | "candidate_ready" | "truncated" | "refused" | "invalid" | "withheld";
export type ExecutionDispatchState = "send_permitted" | "acceptance_observed" | "known_not_sent" | "definitive_rejected" | "unknown" | "finished";
type UsageMode = "delta" | "counter";

export type ExecutionStreamStateV1 = {
  schemaVersion: 1;
  attemptId: string;
  dispatch: ExecutionDispatchState;
  content: ExecutionContentState;
  settlement: "reserved" | "estimated" | "pending";
  lastSequence: number;
  frameCount: number;
  opened: boolean;
  remoteRequestId?: string;
  observedModels: string[];
  finish?: "complete" | "length" | "refusal" | "tool_request" | "cancelled" | "error";
  outputParts: Array<{ itemId: string; index: number; text: string }>;
  outputBytes: number;
  usageModes: Record<string, UsageMode>;
  usageObservationCount: number;
  usageDeltas: ExecutionMeteredQuantity[];
  usageCounters: ExecutionMeteredQuantity[];
};

const StreamStateSchema = z.strictObject({
  schemaVersion: z.literal(1),
  attemptId: z.uuid(),
  dispatch: z.enum(["send_permitted", "acceptance_observed", "known_not_sent", "definitive_rejected", "unknown", "finished"]),
  content: z.enum(["none", "buffering", "candidate_ready", "truncated", "refused", "invalid", "withheld"]),
  settlement: z.enum(["reserved", "estimated", "pending"]),
  lastSequence: z.number().int().min(0).max(2_147_483_647),
  frameCount: z.number().int().min(0).max(20_000),
  opened: z.boolean(),
  remoteRequestId: z.string().min(1).max(512).optional(),
  observedModels: z.array(z.string().min(1).max(512)).max(2),
  finish: z.enum(["complete", "length", "refusal", "tool_request", "cancelled", "error"]).optional(),
  outputParts: z.array(z.strictObject({ itemId: z.string().min(1).max(128), index: z.number().int().min(0).max(1023), text: z.string() })).max(1024),
  outputBytes: z.number().int().min(0).max(2_097_152),
  usageModes: z.record(z.string(), z.enum(["delta", "counter"])),
  usageObservationCount: z.number().int().min(0).max(256),
  usageDeltas: z.array(ExecutionMeteredQuantityV1).max(256),
  usageCounters: z.array(ExecutionMeteredQuantityV1).max(256),
}).superRefine((state, context) => {
  const issue = (path: (string | number)[], message: string) => context.addIssue({ code: "custom", path, message });
  if (state.frameCount !== state.lastSequence) issue(["frameCount"], "Accepted frame count must match its sequence cursor.");

  const outputCodeUnits = state.outputParts.reduce((total, part) => total + part.text.length, 0);
  if (outputCodeUnits > 2_097_152) issue(["outputParts"], "Buffered output must stay within the admitted response bound.");
  let measuredOutputBytes = 0;
  const outputIds = new Set<string>();
  const outputIndexes = new Set<number>();
  for (let index = 0; index < state.outputParts.length && outputCodeUnits <= 2_097_152; index += 1) {
    const part = state.outputParts[index]!;
    measuredOutputBytes += new TextEncoder().encode(part.text).byteLength;
    if (outputIds.has(part.itemId) || outputIndexes.has(part.index)) issue(["outputParts", index], "Output item identities and indexes must be unique.");
    if (index > 0 && state.outputParts[index - 1]!.index >= part.index) issue(["outputParts", index], "Output items must remain in canonical index order.");
    outputIds.add(part.itemId);
    outputIndexes.add(part.index);
  }
  if (measuredOutputBytes !== state.outputBytes) issue(["outputBytes"], "Output byte count must match the buffered UTF-8 content.");

  const usageKeys = new Set<string>();
  const deltaObservationIds = new Set<string>();
  for (let index = 0; index < state.usageDeltas.length; index += 1) {
    const quantity = state.usageDeltas[index]!;
    const key = usageKey(quantity);
    usageKeys.add(key);
    if (state.usageModes[key] !== "delta" || deltaObservationIds.has(quantity.observationKey)) {
      issue(["usageDeltas", index], "Usage deltas must match their aggregation mode and use unique observation identities.");
    }
    deltaObservationIds.add(quantity.observationKey);
  }
  const counterKeys = new Set<string>();
  for (let index = 0; index < state.usageCounters.length; index += 1) {
    const quantity = state.usageCounters[index]!;
    const key = usageKey(quantity);
    usageKeys.add(key);
    if (state.usageModes[key] !== "counter" || counterKeys.has(key)) {
      issue(["usageCounters", index], "Usage counters must match their aggregation mode and be unique by category scope.");
    }
    counterKeys.add(key);
  }
  if ([...counterKeys].some((key) => state.usageDeltas.some((item) => usageKey(item) === key))) {
    issue(["usageModes"], "A usage category cannot mix delta and counter aggregation.");
  }
  const modeKeys = Object.keys(state.usageModes);
  if (modeKeys.length !== usageKeys.size || modeKeys.some((key) => !usageKeys.has(key))) {
    issue(["usageModes"], "Every usage aggregation mode must have matching accepted quantities.");
  }
  if (state.usageObservationCount < state.usageDeltas.length + state.usageCounters.length) {
    issue(["usageObservationCount"], "Cumulative usage observations cannot be below the retained quantities.");
  }
  if ((state.dispatch === "finished") !== (state.finish !== undefined)) {
    issue(["finish"], "A finish reason exists exactly when dispatch is terminally finished.");
  }
  if (new Set(state.observedModels).size !== state.observedModels.length) {
    issue(["observedModels"], "Observed model identities must be unique.");
  }
});

export type ExecutionStreamError =
  | "INVALID_STREAM_STATE" | "INVALID_OBSERVATION" | "ATTEMPT_MISMATCH" | "OBSERVATION_SEQUENCE_INVALID"
  | "FRAME_LIMIT_EXCEEDED" | "FRAME_AFTER_TERMINAL" | "OPEN_EVENT_INVALID" | "DELTA_BEFORE_OPEN"
  | "DUPLICATE_OUTPUT_ITEM" | "OUTPUT_LIMIT_EXCEEDED" | "USAGE_BEFORE_OPEN" | "USAGE_LIMIT_EXCEEDED"
  | "USAGE_DUPLICATE" | "USAGE_AGGREGATION_CHANGED" | "USAGE_SEQUENCE_CONFLICT" | "TERMINAL_BEFORE_OPEN"
  | "FAULT_CLASSIFICATION_CONFLICT";

export type ReduceProviderObservationResult =
  | { ok: true; state: ExecutionStreamStateV1; action: "continue" | "stop" | "abort"; ignoredStaleUsage: boolean }
  | { ok: false; error: ExecutionStreamError };

export function createExecutionStreamStateV1(attemptId: string): ExecutionStreamStateV1 | null {
  if (!z.uuid().safeParse(attemptId).success) return null;
  return {
    schemaVersion: 1, attemptId, dispatch: "send_permitted", content: "none", settlement: "reserved",
    lastSequence: 0, frameCount: 0, opened: false, observedModels: [], outputParts: [], outputBytes: 0,
    usageModes: {}, usageObservationCount: 0, usageDeltas: [], usageCounters: [],
  };
}

/**
 * Reconstruct the provider-reported input total from the reducer's final usage
 * state. Cached-input categories are included because provider totals may split
 * them out of the uncached input category. The source digest binds every exact
 * categorized amount used in the sum; callers still need authenticated
 * persistence before using this result for calibration.
 */
export function deriveProviderInputTokenUsageV1(stateValue: unknown): ProviderInputTokenUsageType | null {
  const state = StreamStateSchema.safeParse(stateValue);
  if (!state.success || state.data.dispatch !== "finished" || state.data.finish === undefined) return null;
  const quantities = [...state.data.usageDeltas, ...state.data.usageCounters]
    .filter((item) => item.scope === "request_input" && item.unit === "token")
    .sort((left, right) => left.sequence - right.sequence
      || compareText(left.canonicalCategory, right.canonicalCategory)
      || compareText(left.observationKey, right.observationKey));
  if (quantities.length === 0) return null;
  const supportedInputCategories = new Set(["input_tokens", "cached_input_tokens", "cache_creation_input_tokens"]);
  if (quantities.some((item) => !supportedInputCategories.has(item.canonicalCategory))) return null;

  let total = 0n;
  const components = quantities.map((item) => {
    total += BigInt(item.amount);
    return {
      observationKey: item.observationKey,
      providerCategory: item.providerCategory,
      canonicalCategory: item.canonicalCategory,
      amount: item.amount,
      sequence: item.sequence,
    };
  });
  if (total > 2_147_483_647n) return null;
  const inputTokens = Number(total);
  const body = {
    schemaVersion: 1 as const,
    attemptId: state.data.attemptId,
    inputTokens,
    sourceObservationDigests: [],
    sourceDigest: digestJson({ schemaVersion: 1, attemptId: state.data.attemptId, sourceObservationDigests: [], components }),
    components,
  };
  const receipt = ProviderInputTokenUsageV1.safeParse({ ...body, digest: digestJson(body) });
  return receipt.success ? receipt.data : null;
}

/** Verify the component and envelope digests of a provider usage source receipt. */
export function verifyProviderInputTokenUsageV1(value: unknown): ProviderInputTokenUsageType | null {
  const parsed = ProviderInputTokenUsageV1.safeParse(value);
  if (!parsed.success) return null;
  const { digest, ...body } = parsed.data;
  if (digestJson({ schemaVersion: 1, attemptId: body.attemptId,
    sourceObservationDigests: body.sourceObservationDigests, components: body.components }) !== body.sourceDigest
    || digestJson(body) !== digest) return null;
  const inputTokens = body.components.reduce((total, component) => total + BigInt(component.amount), 0n);
  if (inputTokens !== BigInt(body.inputTokens)) return null;
  return parsed.data;
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function usageKey(quantity: ExecutionMeteredQuantity): string {
  return `${quantity.canonicalCategory}\u0000${quantity.scope}\u0000${quantity.unit}`;
}

function sameQuantity(left: ExecutionMeteredQuantity, right: ExecutionMeteredQuantity): boolean {
  return left.observationKey === right.observationKey && left.providerCategory === right.providerCategory
    && left.canonicalCategory === right.canonicalCategory && left.unit === right.unit
    && left.scope === right.scope && left.amount === right.amount && left.sequence === right.sequence;
}

/** Reduce one already-adapted provider observation. No provider text is suitable for public progress. */
export function reduceProviderObservationV1(
  stateValue: unknown,
  observationValue: unknown,
  limitsValue: unknown,
): ReduceProviderObservationResult {
  const stateParsed = StreamStateSchema.safeParse(stateValue);
  const observationParsed = ExecutionProviderObservationV1.safeParse(observationValue);
  const limitsParsed = ExecutionStreamLimitsV1.safeParse(limitsValue);
  if (!stateParsed.success || !observationParsed.success || !limitsParsed.success) {
    return { ok: false, error: !stateParsed.success ? "INVALID_STREAM_STATE" : !observationParsed.success ? "INVALID_OBSERVATION" : "INVALID_STREAM_STATE" };
  }
  const state = structuredClone(stateParsed.data) as ExecutionStreamStateV1;
  const observation: ExecutionProviderObservation = observationParsed.data;
  const limits: ExecutionStreamLimits = limitsParsed.data;
  const frame: ExecutionProviderFrame = observation.frame;
  if (observation.attemptId !== state.attemptId) return { ok: false, error: "ATTEMPT_MISMATCH" };
  if (observation.sequence !== state.lastSequence + 1) return { ok: false, error: "OBSERVATION_SEQUENCE_INVALID" };
  if (state.frameCount >= limits.maxFrames) return { ok: false, error: "FRAME_LIMIT_EXCEEDED" };
  if (state.finish || state.dispatch === "finished" || state.dispatch === "unknown" || state.dispatch === "known_not_sent" || state.dispatch === "definitive_rejected") {
    return { ok: false, error: "FRAME_AFTER_TERMINAL" };
  }
  const nextBase = { ...state, lastSequence: observation.sequence, frameCount: state.frameCount + 1 };

  if (frame.kind === "fault") {
    const knownNotSent = frame.retryClass === "known_not_sent";
    if (knownNotSent && state.opened) return { ok: false, error: "FAULT_CLASSIFICATION_CONFLICT" };
    const next: ExecutionStreamStateV1 = {
      ...nextBase,
      dispatch: knownNotSent ? "known_not_sent" : "unknown",
      content: knownNotSent ? "none" : state.content === "truncated" ? "truncated" : "withheld",
      settlement: knownNotSent ? state.settlement : state.usageDeltas.length + state.usageCounters.length > 0 ? "estimated" : "pending",
    };
    return { ok: true, state: next, action: "abort", ignoredStaleUsage: false };
  }

  if (frame.kind === "opened") {
    if (state.opened || state.frameCount !== 0) return { ok: false, error: "OPEN_EVENT_INVALID" };
    return {
      ok: true,
      state: {
        ...nextBase, opened: true, dispatch: "acceptance_observed",
        ...(frame.remoteRequestId === undefined ? {} : { remoteRequestId: frame.remoteRequestId }),
        ...(frame.observedModel === undefined ? {} : { observedModels: [...state.observedModels, frame.observedModel] }),
      },
      action: "continue", ignoredStaleUsage: false,
    };
  }

  if (frame.kind === "delta") {
    if (!state.opened) return { ok: false, error: "DELTA_BEFORE_OPEN" };
    if (state.content === "truncated") return { ok: true, state: nextBase, action: "abort", ignoredStaleUsage: false };
    const previous = state.outputParts.find((part) => part.itemId === frame.itemId);
    if (previous && previous.index !== frame.index) return { ok: false, error: "DUPLICATE_OUTPUT_ITEM" };
    if (!previous && state.outputParts.some((part) => part.index === frame.index)) return { ok: false, error: "DUPLICATE_OUTPUT_ITEM" };
    const bytes = new TextEncoder().encode(frame.text).byteLength;
    const totalBytes = state.outputBytes + bytes;
    if (totalBytes > limits.maxResponseBytes) {
      return { ok: true, state: { ...nextBase, content: "truncated", dispatch: "acceptance_observed", settlement: state.usageDeltas.length + state.usageCounters.length > 0 ? "estimated" : "pending" }, action: "abort", ignoredStaleUsage: false };
    }
    const outputParts = previous
      ? state.outputParts.map((part) => part.itemId === frame.itemId ? { ...part, text: part.text + frame.text } : part)
      : [...state.outputParts, { itemId: frame.itemId, index: frame.index, text: frame.text }];
    outputParts.sort((a, b) => a.index - b.index);
    return { ok: true, state: { ...nextBase, content: "buffering", outputParts, outputBytes: totalBytes }, action: "continue", ignoredStaleUsage: false };
  }

  if (frame.kind === "usage") {
    if (!state.opened) return { ok: false, error: "USAGE_BEFORE_OPEN" };
    const usageObservationCount = state.usageObservationCount + frame.categories.length;
    if (usageObservationCount > limits.maxUsageObservations) return { ok: false, error: "USAGE_LIMIT_EXCEEDED" };
    let usageModes = { ...state.usageModes };
    let usageDeltas = [...state.usageDeltas];
    let usageCounters = [...state.usageCounters];
    let ignoredStaleUsage = false;
    for (const quantity of frame.categories) {
      const key = usageKey(quantity);
      const mode = usageModes[key];
      if (frame.aggregation === "delta") {
        if (mode === "counter") return { ok: false, error: "USAGE_AGGREGATION_CHANGED" };
        if (usageDeltas.some((item) => item.observationKey === quantity.observationKey)) return { ok: false, error: "USAGE_DUPLICATE" };
        usageModes[key] = "delta";
        usageDeltas.push(quantity);
      } else {
        const existing = usageCounters.find((item) => usageKey(item) === key);
        if (existing && quantity.sequence < existing.sequence) { ignoredStaleUsage = true; continue; }
        if (existing && quantity.sequence === existing.sequence) {
          if (!sameQuantity(existing, quantity)) return { ok: false, error: "USAGE_SEQUENCE_CONFLICT" };
          continue;
        }
        usageModes[key] = "counter";
        usageDeltas = usageDeltas.filter((item) => usageKey(item) !== key);
        usageCounters = [...usageCounters.filter((item) => usageKey(item) !== key), quantity];
      }
    }
    return {
      ok: true,
      state: {
        ...nextBase, usageModes, usageObservationCount, usageDeltas, usageCounters,
        settlement: usageDeltas.length + usageCounters.length > 0 ? "estimated" : state.settlement,
      },
      action: "continue", ignoredStaleUsage,
    };
  }

  if (frame.kind === "terminal") {
    if (!state.opened) return { ok: false, error: "TERMINAL_BEFORE_OPEN" };
    const hasUsage = state.usageDeltas.length + state.usageCounters.length > 0;
    let content: ExecutionContentState;
    if (state.content === "truncated") content = "truncated";
    else if (frame.finish === "complete") content = state.outputBytes > 0 ? "candidate_ready" : "invalid";
    else if (frame.finish === "refusal") content = "refused";
    else if (frame.finish === "length") content = "truncated";
    else if (frame.finish === "tool_request" || frame.finish === "error") content = "invalid";
    else content = "withheld";
    return {
      ok: true,
      state: {
        ...nextBase, dispatch: "finished", content, finish: frame.finish,
        settlement: hasUsage ? "estimated" : "pending",
        ...(frame.observedModel === undefined ? {} : { observedModels: state.observedModels.includes(frame.observedModel) ? state.observedModels : [...state.observedModels, frame.observedModel] }),
      },
      action: "stop", ignoredStaleUsage: false,
    };
  }

  return { ok: false, error: "INVALID_OBSERVATION" };
}

/** null means identity was not observed; true means at least one observed revision drifted. */
export function observedModelDriftV1(stateValue: unknown, requestedModelId: string): boolean | null {
  const parsed = StreamStateSchema.safeParse(stateValue);
  if (!parsed.success || requestedModelId.length === 0) return null;
  if (parsed.data.observedModels.length === 0) return null;
  return parsed.data.observedModels.some((model) => model !== requestedModelId);
}

export type AggregatedUsageV1 = { canonicalCategory: string; unit: ExecutionMeteredQuantity["unit"]; scope: string; amount: string };

/** Aggregate only accepted observations; counter/final values replace prior deltas for their category scope. */
export function aggregateUsageV1(stateValue: unknown): AggregatedUsageV1[] | null {
  const parsed = StreamStateSchema.safeParse(stateValue);
  if (!parsed.success) return null;
  const totals = new Map<string, { canonicalCategory: string; unit: ExecutionMeteredQuantity["unit"]; scope: string; amount: bigint }>();
  for (const quantity of [...parsed.data.usageDeltas as ExecutionMeteredQuantity[], ...parsed.data.usageCounters as ExecutionMeteredQuantity[]]) {
    const key = usageKey(quantity);
    const current = totals.get(key) ?? { canonicalCategory: quantity.canonicalCategory, unit: quantity.unit, scope: quantity.scope, amount: 0n };
    current.amount += BigInt(quantity.amount);
    totals.set(key, current);
  }
  return [...totals.values()].sort((a, b) => {
    const left = `${a.canonicalCategory}\u0000${a.scope}\u0000${a.unit}`;
    const right = `${b.canonicalCategory}\u0000${b.scope}\u0000${b.unit}`;
    return left < right ? -1 : left > right ? 1 : 0;
  }).map((item) => ({ ...item, amount: item.amount.toString() }));
}
export {
  DataClassificationReceiptV1,
  NOITRA_DATA_CLASSIFIER_REVISION_V1,
  NOITRA_DATA_TAXONOMY_REVISION_V1,
  NOITRA_DATA_TAXONOMY_V1,
  classifyProviderRequestPayloadV1,
  classifyProviderTextPromptV1,
  buildFutureInputClassificationEnvelopeV1,
  verifyFutureInputClassificationAtDispatchV1,
  sealDataClassificationDispatchProofV1,
  verifyDataClassificationDispatchProofV1,
} from "./data-classification.js";
export type { DataClassificationReceipt, DataClassificationResultV1, ProviderApiSurfaceV1 } from "./data-classification.js";
export { parseGroqChatCompletionsJsonV1 } from "./groq-chat-completions-json.js";
export type { GroqChatCompletionsJsonAdapterResultV1 } from "./groq-chat-completions-json.js";

