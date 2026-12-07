import { digestJson } from "@noitra/admission";
import {
  FutureInputTokenFitEvidenceV1,
  RouteCostEnvelopeV2,
  RouteTokenFitEvidenceV2,
} from "@noitra/contracts/v2";
import { verifyRouteCostEnvelopeV2, verifyRouteTokenFitBindingV2 } from "@noitra/execution";
import { z } from "zod";
import { RouteSearchDecisionV1, RouteSearchInputV1, searchRouteAssignmentsV1 } from "./route-search.js";

const Digest = z.string().regex(/^[0-9a-f]{64}$/);
const Identifier = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);

/** Route request identity is either exact payload-bound or future-input-bound. */
const RouteRequestBindingIdentityV2 = {
  optionId: Identifier,
  nodeId: Identifier,
  routeRevision: Identifier,
  adapterRevision: Identifier,
  deploymentRevisionId: z.uuid(),
  profileDigest: Digest,
  tokenizerRevision: Identifier,
  routeBindingDigest: Digest,
};
const RouteRequestBindingV2 = z.union([
  z.strictObject({ ...RouteRequestBindingIdentityV2, requestPayloadDigest: Digest }),
  z.strictObject({ ...RouteRequestBindingIdentityV2, futureInputBoundDigest: Digest }),
]);
const RouteFitEvidenceV2 = z.union([RouteTokenFitEvidenceV2, FutureInputTokenFitEvidenceV1]);

export const CalibratedRouteSearchInputV2 = z.strictObject({
  schemaVersion: z.literal(2),
  routeInput: RouteSearchInputV1,
  requestBindings: z.array(RouteRequestBindingV2).max(1024),
  tokenFitEvidence: z.array(RouteFitEvidenceV2).max(1024),
  costEnvelopes: z.array(RouteCostEnvelopeV2).max(1024),
  evaluatedAtUtc: z.iso.datetime(),
  dispatchDeadlineUtc: z.iso.datetime(),
}).superRefine((input, ctx) => {
  if (input.routeInput.policy.maxTariffAgeMs === undefined
    || input.costEnvelopes.some((envelope) => envelope.maxTariffAgeMs !== input.routeInput.policy.maxTariffAgeMs)) {
    ctx.addIssue({ code: "custom", path: ["routeInput", "policy", "maxTariffAgeMs"],
      message: "Calibrated V2 routing requires one digest-pinned tariff freshness limit shared by every cost envelope." });
  }
});
const CalibratedRouteSearchDecisionV2Body = z.strictObject({
  schemaVersion: z.literal(2),
  inputDigest: Digest,
  routeInput: RouteSearchInputV1,
  routeDecision: RouteSearchDecisionV1,
  tokenFitEvidenceDigests: z.array(Digest).max(1024).refine((items) =>
    new Set(items).size === items.length && items.every((item, index) => index === 0 || items[index - 1]! < item)),
  costEnvelopeDigests: z.array(Digest).max(1024).refine((items) =>
    new Set(items).size === items.length && items.every((item, index) => index === 0 || items[index - 1]! < item)),
});
export const CalibratedRouteSearchDecisionV2 = z.strictObject({
  ...CalibratedRouteSearchDecisionV2Body.shape,
  digest: Digest,
});

export type CalibratedRouteSearchResultV2 =
  | { ok: false; reason: "INPUT_INVALID" | "REQUEST_BINDING_SET_INVALID" | "TOKEN_FIT_EVIDENCE_SET_INVALID" | "ROUTE_SEARCH_REJECTED" }
  | {
      ok: true;
      inputDigest: string;
      routeInput: z.infer<typeof RouteSearchInputV1>;
      routeDecision: z.infer<typeof RouteSearchDecisionV1>;
      tokenFitEvidenceDigests: string[];
      costEnvelopeDigests: string[];
      digest: string;
    };

/**
 * Run assignment optimization only after every model candidate has a current
 * empirical fit receipt bound to an exact request or a sealed future-input bound.
 * Future-input receipts authorize planning eligibility only; execution remains
 * gated on exact request reconstruction and parity.
 */
export function searchCalibratedRouteAssignmentsV2(value: unknown): CalibratedRouteSearchResultV2 {
  const parsed = CalibratedRouteSearchInputV2.safeParse(value);
  if (!parsed.success) return { ok: false, reason: "INPUT_INVALID" };
  const input = parsed.data;
  const profileKey = (item: { nodeId?: string; routeRevision: string; adapterRevision: string; deploymentRevisionId: string }) =>
    `${item.nodeId}\u0000${item.routeRevision}\u0000${item.adapterRevision}\u0000${item.deploymentRevisionId}`;
  const requestByOption = new Map(input.requestBindings.map((item) => [item.optionId, item]));
  const evidenceMap = new Map(input.tokenFitEvidence.map((item) => {
    const nodeId = "nodeId" in item ? item.nodeId
      : input.routeInput.futureInputBounds?.find((entry) => entry.bound.digest === item.futureInputBoundDigest)?.nodeId;
    return [profileKey({ ...item, ...(nodeId ? { nodeId } : {}) }), item] as const;
  }));
  const envelopeByOption = new Map(input.costEnvelopes.map((item) => [item.optionId, item]));
  if (requestByOption.size !== input.requestBindings.length || evidenceMap.size !== input.tokenFitEvidence.length
    || envelopeByOption.size !== input.costEnvelopes.length) {
    return { ok: false, reason: "REQUEST_BINDING_SET_INVALID" };
  }

  const modelOptions = input.routeInput.routes.filter((option) => option.executionKind === "model");
  const requiredOptionIds = new Set(modelOptions.map((option) => option.optionId));
  const requiredProfiles = new Set(modelOptions.map((option) => profileKey({
    nodeId: option.nodeId,
    routeRevision: option.routeRevision,
    adapterRevision: option.adapterRevision,
    deploymentRevisionId: option.deploymentRevision!,
  })));
  if (requiredOptionIds.size !== requestByOption.size || requiredOptionIds.size !== envelopeByOption.size
    || requiredProfiles.size !== evidenceMap.size
    || [...requiredOptionIds].some((optionId) => !requestByOption.has(optionId) || !envelopeByOption.has(optionId))
    || [...requiredProfiles].some((key) => !evidenceMap.has(key))) {
    return { ok: false, reason: "TOKEN_FIT_EVIDENCE_SET_INVALID" };
  }

  const repricedRoutes = [...input.routeInput.routes];
  for (const option of modelOptions) {
    const key = profileKey({
      nodeId: option.nodeId,
      routeRevision: option.routeRevision,
      adapterRevision: option.adapterRevision,
      deploymentRevisionId: option.deploymentRevision!,
    });
    const request = requestByOption.get(option.optionId);
    const evidence = evidenceMap.get(key);
    const envelopeValue = envelopeByOption.get(option.optionId);
    if (!request || !evidence || !envelopeValue
      || request.nodeId !== option.nodeId || request.routeRevision !== option.routeRevision
      || request.adapterRevision !== option.adapterRevision || request.deploymentRevisionId !== option.deploymentRevision) {
      return { ok: false, reason: "TOKEN_FIT_EVIDENCE_SET_INVALID" };
    }
    let inputTokenUpper: number;
    let outputTokenUpper: number;
    if ("futureInputBoundDigest" in request) {
      const futureFit = FutureInputTokenFitEvidenceV1.safeParse(evidence);
      const futureBound = input.routeInput.futureInputBounds?.find((item) => item.nodeId === option.nodeId)?.bound;
      const { digest: futureFitDigest, ...futureFitBody } = futureFit.success ? futureFit.data : {};
      if (!futureFit.success || !futureBound || futureBound.digest !== request.futureInputBoundDigest
        || digestJson(futureFitBody) !== futureFitDigest
        || futureFit.data.futureInputBoundDigest !== futureBound.digest
        || futureFit.data.profileDigest !== request.profileDigest
        || futureFit.data.tokenizerRevision !== request.tokenizerRevision
        || futureFit.data.routeRevision !== request.routeRevision
        || futureFit.data.adapterRevision !== request.adapterRevision
        || futureFit.data.deploymentRevisionId !== request.deploymentRevisionId
        || futureBound.candidateDigest !== input.routeInput.plan.digest
        || futureBound.nodeId !== option.nodeId
        || futureFit.data.reservedOutputTokens !== option.outputTokenUpper
        || futureFit.data.maxOutputTokens !== option.maxOutputTokens
        || futureFit.data.contextWindowTokens !== option.contextTokenLimit
        || futureFit.data.inputTokenUpperBound > futureFit.data.maxInputTokens
        || Date.parse(input.evaluatedAtUtc) < Date.parse(futureFit.data.measuredAtUtc)
        || Date.parse(input.evaluatedAtUtc) >= Date.parse(futureFit.data.validUntilUtc)
        || Date.parse(input.dispatchDeadlineUtc) >= Date.parse(futureFit.data.validUntilUtc)) {
        return { ok: false, reason: "TOKEN_FIT_EVIDENCE_SET_INVALID" };
      }
      inputTokenUpper = futureFit.data.inputTokenUpperBound;
      outputTokenUpper = futureFit.data.reservedOutputTokens;
    } else {
      const exactFit = RouteTokenFitEvidenceV2.safeParse(evidence);
      if (!exactFit.success || !request.requestPayloadDigest) {
        return { ok: false, reason: "TOKEN_FIT_EVIDENCE_SET_INVALID" };
      }
      const bound = verifyRouteTokenFitBindingV2(exactFit.data, {
        planDigest: input.routeInput.plan.digest,
        nodeId: option.nodeId,
        routeRevision: option.routeRevision,
        adapterRevision: option.adapterRevision,
        deploymentRevisionId: option.deploymentRevision!,
        requestPayloadDigest: request.requestPayloadDigest,
        profileDigest: request.profileDigest,
        tokenizerRevision: request.tokenizerRevision,
        inputTokenUpper: exactFit.data.inputTokenUpper,
        outputTokenUpper: option.outputTokenUpper,
        contextTokenLimit: option.contextTokenLimit,
        maxOutputTokens: option.maxOutputTokens,
      }, input.evaluatedAtUtc, input.dispatchDeadlineUtc);
      if (!bound.ok) return { ok: false, reason: "TOKEN_FIT_EVIDENCE_SET_INVALID" };
      inputTokenUpper = exactFit.data.inputTokenUpper;
      outputTokenUpper = exactFit.data.outputTokenUpper;
    }
    const envelope = verifyRouteCostEnvelopeV2(envelopeValue);
    if (!envelope || envelope.planDigest !== input.routeInput.plan.digest || envelope.optionId !== option.optionId
      || envelope.nodeId !== option.nodeId
      || envelope.routeRevision !== option.routeRevision || envelope.adapterRevision !== option.adapterRevision
      || envelope.deploymentRevisionId !== option.deploymentRevision
      || envelope.routeBindingDigest !== request.routeBindingDigest
      || envelope.tokenFitEvidenceDigest !== evidence.digest
      || envelope.costModelRevision !== option.costModelRevision
      || envelope.tariffRevisionId !== option.tariffRevision
      || envelope.attemptMax !== option.attemptMax || envelope.dispatchesPerAttempt !== option.dispatchesPerAttempt
      || Date.parse(input.evaluatedAtUtc) < Date.parse(envelope.evaluatedAtUtc)
      || Date.parse(envelope.dispatchMustFinishByUtc) < Date.parse(input.dispatchDeadlineUtc)
      || Date.parse(input.dispatchDeadlineUtc) >= Date.parse(envelope.validUntilUtc)) {
      return { ok: false, reason: "TOKEN_FIT_EVIDENCE_SET_INVALID" };
    }
    const costLines = repriceModelCostLines(option.costLines, envelope, option.credentialSourceKind === "byok_entitlement");
    if (!costLines) return { ok: false, reason: "TOKEN_FIT_EVIDENCE_SET_INVALID" };
    const routeIndex = repricedRoutes.findIndex((candidate) => candidate.optionId === option.optionId);
    if (routeIndex < 0) return { ok: false, reason: "TOKEN_FIT_EVIDENCE_SET_INVALID" };
    repricedRoutes[routeIndex] = {
      ...option,
      inputTokenUpper,
      outputTokenUpper,
      costLines,
      upperBoundUsdMicros: envelope.upperBoundUsdMicros,
      // No expected-cost claim is made by a conservative tariff ceiling.
      expectedCostUsdMicros: null,
    };
  }

  const routeInputResult = RouteSearchInputV1.safeParse({ ...input.routeInput, routes: repricedRoutes });
  if (!routeInputResult.success) return { ok: false, reason: "TOKEN_FIT_EVIDENCE_SET_INVALID" };
  const routeInput = routeInputResult.data;
  const routeDecision = searchRouteAssignmentsV1(routeInput);
  if (!routeDecision) return { ok: false, reason: "ROUTE_SEARCH_REJECTED" };
  const tokenFitEvidenceDigests = input.tokenFitEvidence.map((item) => item.digest).sort();
  const costEnvelopeDigests = input.costEnvelopes.map((item) => item.digest).sort();
  const inputDigest = digestJson(input);
  const body = { schemaVersion: 2 as const, inputDigest, routeInput, routeDecision, tokenFitEvidenceDigests, costEnvelopeDigests };
  const decision = CalibratedRouteSearchDecisionV2.safeParse({ ...body, digest: digestJson(body) });
  if (!decision.success) return { ok: false, reason: "ROUTE_SEARCH_REJECTED" };
  return { ...decision.data, ok: true };
}

/** Recompute all calibrated costs and route selection before accepting a V2 decision. */
export function verifyCalibratedRouteSearchDecisionV2(value: unknown, inputValue: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)
    || (value as Record<string, unknown>).ok !== true) return null;
  const { ok: _resultOk, ...decisionValue } = value as Record<string, unknown>;
  const parsedDecision = CalibratedRouteSearchDecisionV2.safeParse(decisionValue);
  if (!parsedDecision.success) return null;
  const { digest, ...body } = parsedDecision.data;
  if (digestJson(body) !== digest) return null;
  const expected = searchCalibratedRouteAssignmentsV2(inputValue);
  if (!expected.ok) return null;
  const { ok: _expectedOk, ...expectedDecision } = expected;
  return expectedDecision.digest === digest ? parsedDecision.data : null;
}

function repriceModelCostLines(
  sourceLines: Array<{ accountRef: string; resource: string; windowRef: string; upper: string; evidenceIds: string[] }>,
  envelope: z.infer<typeof RouteCostEnvelopeV2>,
  byok: boolean,
): Array<{ accountRef: string; resource: "usd_micros" | "provider_exposure_micros" | "token" | "request" | "compute_ms"; windowRef: string; upper: string; evidenceIds: string[] }> | null {
  const exposureResource = byok ? "provider_exposure_micros" : "usd_micros";
  const byResource = new Map<string, typeof sourceLines>();
  for (const line of sourceLines) byResource.set(line.resource, [...(byResource.get(line.resource) ?? []), line]);
  if ([...byResource.values()].some((lines) => lines.length !== 1)
    || [...byResource.keys()].some((resource) => !["usd_micros", "provider_exposure_micros", "token", "request", "compute_ms"].includes(resource))
    || (envelope.upperBoundUsdMicros !== "0" && !byResource.has(exposureResource))
    || byResource.has(byok ? "usd_micros" : "provider_exposure_micros")) return null;

  const evidenceByResource = new Map<string, Set<string>>();
  for (const component of envelope.components) {
    const set = evidenceByResource.get(exposureResource) ?? new Set<string>();
    component.evidenceObservationIds.forEach((id) => set.add(id));
    evidenceByResource.set(exposureResource, set);
  }
  for (const item of envelope.usageEvidence) {
    const resource = item.unit === "token" ? "token"
      : item.unit === "request" ? "request"
        : item.unit === "millisecond" || item.unit === "accelerator_millisecond" ? "compute_ms" : null;
    if (!resource) continue;
    const set = evidenceByResource.get(resource) ?? new Set<string>();
    item.evidenceObservationIds.forEach((id) => set.add(id));
    evidenceByResource.set(resource, set);
  }
  for (const set of evidenceByResource.values()) set.add(envelope.digest);

  const upperByResource = new Map<string, bigint>();
  upperByResource.set(exposureResource, BigInt(envelope.upperBoundUsdMicros));
  for (const bound of envelope.usageBoundsPerDispatch) {
    const resource = bound.unit === "token" ? "token"
      : bound.unit === "request" ? "request"
        : bound.unit === "millisecond" || bound.unit === "accelerator_millisecond" ? "compute_ms" : null;
    if (!resource) continue;
    upperByResource.set(resource, (upperByResource.get(resource) ?? 0n)
      + BigInt(bound.unitsPerDispatchUpper) * BigInt(envelope.maximumChargedDispatches));
  }

  const result: Array<{ accountRef: string; resource: "usd_micros" | "provider_exposure_micros" | "token" | "request" | "compute_ms"; windowRef: string; upper: string; evidenceIds: string[] }> = [];
  for (const [resource, lines] of byResource) {
    const upper = upperByResource.get(resource);
    if (upper === undefined) return null;
    if (upper === 0n) continue;
    const evidenceIds = [...(evidenceByResource.get(resource) ?? [])].sort();
    if (evidenceIds.length === 0 || upper.toString().length > 24) return null;
    result.push({
      accountRef: lines[0]!.accountRef,
      resource: resource as "usd_micros" | "provider_exposure_micros" | "token" | "request" | "compute_ms",
      windowRef: lines[0]!.windowRef,
      upper: upper.toString(),
      evidenceIds,
    });
  }
  if (envelope.upperBoundUsdMicros !== "0" && !byResource.has(exposureResource)) return null;
  return result.sort((left, right) => {
    const a = `${left.accountRef}\u0000${left.resource}\u0000${left.windowRef}`;
    const b = `${right.accountRef}\u0000${right.resource}\u0000${right.windowRef}`;
    return a < b ? -1 : a > b ? 1 : 0;
  });
}
