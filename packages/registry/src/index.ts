import { canonicalJson, digestJson } from "@noitra/admission";
import {
  CapabilityRevisionBodyV1, CapabilityRevisionV1, DeploymentRevisionBodyV1, DeploymentRevisionV1,
  EffectiveRouteBindingV1, RegistryEndpointConfigBodyV1, RegistryEndpointConfigV1, RegistryObservationBodyV1, RegistryObservationV1, RegistryRouteDecisionV1,
  PositivePostgresBigintTextV1, RegistryRouteReasonV1, RouteCostModelBodyV1, RouteCostModelV1, TariffChargeRulesBodyV1, TariffChargeRulesV1, TariffRevisionBodyV1, TariffRevisionV1,
  type CapabilityRevision, type DeploymentRevision, type EffectiveRouteBinding, type EffectiveTime, type RegistryObservation, type RouteCostModel, type TariffChargeRules, type TariffRevision,
} from "@noitra/contracts/v1";
import { z } from "zod";

export { ManagedPoolGrantCurrentSourceV1 } from "@noitra/contracts/v1";
export { verifyManagedPoolGrantScopeV1 } from "./managed-grant.js";
export type { ManagedPoolGrantScopeFailureV1, ManagedPoolGrantScopeResultV1 } from "./managed-grant.js";
export { verifyByokExecutionAuthorizationV1 } from "./byok-execution-auth.js";
export type { ByokExecutionAuthorizationFailureV1, ByokExecutionAuthorizationResultV1 } from "./byok-execution-auth.js";
export { compileOwnerSelectedGroqRouteCandidateV1 } from "./groq-route-candidate.js";
export type { GroqRouteCandidateV1, GroqRouteCandidateResultV1 } from "./groq-route-candidate.js";
export { captureRegistrySourcePagesV1, RegistryCapturedSourcePageMetadataV1, RegistrySourceCaptureErrorV1 } from "./source-capture.js";
export type { RegistryCapturedSourcePageV1, RegistrySourceCaptureFailureV1 } from "./source-capture.js";
export { parseRegistryModelInventoryCaptureV1, supportsRegistryModelInventoryParserV1, RegistryModelInventoryCandidateV1, RegistryModelInventoryParseErrorV1 } from "./source-model-inventory.js";
export type { RegistryModelInventoryCandidate, RegistryModelLifecycleCandidateV1, RegistryModelInventoryParseErrorCodeV1 } from "./source-model-inventory.js";
export { parseRegistryOpenRouterRouteFactsCaptureV1, RegistryOpenRouterRouteFactCandidateV1, RegistryOpenRouterRouteFactParseErrorV1 } from "./source-model-inventory.js";
export type { RegistryOpenRouterRouteFactCandidate, RegistryOpenRouterRouteFactParseErrorCodeV1 } from "./source-model-inventory.js";
export { preflightOwnerSelectedOpenRouterRouteV1 } from "./openrouter-route-preflight.js";
export type { OpenRouterRoutePreflightReasonV1, OpenRouterRoutePreflightV1 } from "./openrouter-route-preflight.js";
export { preflightOwnerSelectedGroqRouteV1 } from "./groq-route-preflight.js";
export type { GroqRoutePreflightReasonV1, GroqRoutePreflightV1 } from "./groq-route-preflight.js";
export { RegistryGroqEndpointFactsCandidateV1 } from "./groq-endpoint-facts.js";
export type { RegistryGroqEndpointFactsCandidate } from "./groq-endpoint-facts.js";
export { parseRegistryGroqEndpointFactsCaptureV1, RegistryGroqEndpointFactsParseErrorV1 } from "./groq-endpoint-facts.js";
export type { RegistryGroqEndpointFactsParseErrorCodeV1 } from "./groq-endpoint-facts.js";
export { parseRegistryGroqModelFactsCaptureV1, supportsRegistryGroqModelFactsParserV1,
  RegistryGroqModelFactsCandidateV1, RegistryGroqModelFactsParseErrorV1 } from "./source-model-inventory.js";
export type { RegistryGroqModelFactsCandidate, RegistryGroqModelFactsParseErrorCodeV1 } from "./source-model-inventory.js";
export { createRegistryProviderPartitionCandidateBundleV1 } from "./provider-partition-candidate-bundle.js";
export { createReviewedOpenRouterProviderPartitionCandidateBundleV1 } from "./provider-partition-candidate-bundle.js";
export type {
  RegistryProviderPartitionCandidateBundleFailureCodeV1,
  RegistryProviderPartitionCandidateBundleResultV1,
  ReviewedOpenRouterCandidateBundleResultV1,
} from "./provider-partition-candidate-bundle.js";

function seal<T extends object>(schema: z.ZodType<T>, value: unknown): (T & { digest: string }) | null {
  const parsed = schema.safeParse(value);
  return parsed.success ? { ...parsed.data, digest: digestJson(parsed.data) } : null;
}

function verified<T extends { digest: string }>(schema: z.ZodType<T>, value: unknown): T | null {
  const parsed = schema.safeParse(value);
  if (!parsed.success) return null;
  const { digest, ...body } = parsed.data;
  return digestJson(body) === digest ? parsed.data : null;
}

export function sealRegistryObservationV1(value: unknown): RegistryObservation | null {
  return seal(RegistryObservationBodyV1, value) as RegistryObservation | null;
}
export function sealCapabilityRevisionV1(value: unknown): CapabilityRevision | null {
  return seal(CapabilityRevisionBodyV1, value) as CapabilityRevision | null;
}
export function sealDeploymentRevisionV1(value: unknown): DeploymentRevision | null {
  return seal(DeploymentRevisionBodyV1, value) as DeploymentRevision | null;
}
export function sealTariffRevisionV1(value: unknown): TariffRevision | null {
  return seal(TariffRevisionBodyV1, value) as TariffRevision | null;
}

/** Hashes the canonical approved registry endpoint record, excluding only its digest field. */
export function sealRegistryEndpointConfigV1(value: unknown) {
  const parsed = RegistryEndpointConfigBodyV1.safeParse(value);
  if (!parsed.success || parsed.data.endpointPath === undefined) return null;
  return { ...parsed.data, configDigest: digestJson(parsed.data) };
}

export function verifyRegistryEndpointConfigV1(value: unknown) {
  const parsed = RegistryEndpointConfigV1.safeParse(value);
  if (!parsed.success) return null;
  const { configDigest, ...body } = parsed.data;
  return digestJson(body) === configDigest ? parsed.data : null;
}

/** Seal canonical, explicit charge classification for one tariff; the tariff revision pins this digest. */
export function sealTariffChargeRulesV1(value: unknown): TariffChargeRules | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const input = value as Record<string, unknown>;
  if (!Array.isArray(input.rules)) return null;
  const rules = input.rules.map((value) => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
    const rule = value as Record<string, unknown>;
    return Array.isArray(rule.evidenceObservationIds)
      ? { ...rule, evidenceObservationIds: [...rule.evidenceObservationIds].sort() }
      : rule;
  }).sort((left, right) => {
    if (left === null || typeof left !== "object" || right === null || typeof right !== "object") return 0;
    const a = left as Record<string, unknown>;
    const b = right as Record<string, unknown>;
    const ak = `${String(a.canonicalCategory)}\u0000${String(a.scope)}\u0000${String(a.unit)}`;
    const bk = `${String(b.canonicalCategory)}\u0000${String(b.scope)}\u0000${String(b.unit)}`;
    return ak < bk ? -1 : ak > bk ? 1 : 0;
  });
  const parsed = TariffChargeRulesBodyV1.safeParse({ schemaVersion: input.schemaVersion, tariffId: input.tariffId, rules });
  return parsed.success ? { ...parsed.data, digest: digestJson(parsed.data) } : null;
}

export type TariffChargeRuleSetPublicationV1 = {
  tariffRevisionId: string;
  sealedRules: TariffChargeRules;
  canonicalBody: string;
};

/** Build the exact digest and canonical body accepted by the registry publication RPC. */
export function buildTariffChargeRuleSetPublicationV1(value: unknown): TariffChargeRuleSetPublicationV1 | null {
  const sealedRules = sealTariffChargeRulesV1(value);
  if (!sealedRules) return null;
  const { digest, ...body } = sealedRules;
  const canonicalBody = canonicalJson(body);
  if (digestJson(body) !== digest || new TextEncoder().encode(canonicalBody).byteLength > 32_768) return null;
  return { tariffRevisionId: sealedRules.tariffId, sealedRules, canonicalBody };
}

/** Seal the immutable route cost model with canonical evidence and usage-class ordering. */
export function sealRouteCostModelV1(value: unknown): RouteCostModel | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const input = value as Record<string, unknown>;
  if (!Array.isArray(input.usageClasses) || !Array.isArray(input.sourceObservationIds)) return null;
  const usageClasses = input.usageClasses.map((value) => {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
    const item = value as Record<string, unknown>;
    return Array.isArray(item.evidenceObservationIds)
      ? { ...item, evidenceObservationIds: [...item.evidenceObservationIds].sort() }
      : item;
  }).sort((left, right) => {
    if (left === null || typeof left !== "object" || right === null || typeof right !== "object") return 0;
    const a = left as Record<string, unknown>;
    const b = right as Record<string, unknown>;
    const ak = `${String(a.canonicalCategory)}\u0000${String(a.scope)}\u0000${String(a.unit)}`;
    const bk = `${String(b.canonicalCategory)}\u0000${String(b.scope)}\u0000${String(b.unit)}`;
    return ak < bk ? -1 : ak > bk ? 1 : 0;
  });
  const sourceObservationIds = [...input.sourceObservationIds].sort();
  const parsed = RouteCostModelBodyV1.safeParse({ ...input, sourceObservationIds, usageClasses });
  return parsed.success ? { ...parsed.data, digest: digestJson(parsed.data) } : null;
}

export type RegistryReasonCode = z.infer<typeof RegistryRouteReasonV1>;
export type RouteAssessment = z.infer<typeof RegistryRouteDecisionV1>;

export type RouteAssessmentInput = {
  authorized: boolean;
  pinsVerified: boolean;
  managedGrantVerified: boolean;
  policyAllows: boolean;
  previewAllowed: boolean;
  temporarilyUnavailable: boolean;
  deployment: unknown;
  capability: unknown;
  tariff: unknown;
  chargeRules: unknown;
  routeBinding: unknown;
  entitlement: unknown;
  requiredCapabilityIds: readonly string[];
  workspaceId: string;
  ownerId: string;
  operation: string;
  nowUtc: string;
  dispatchMustFinishByUtc: string;
  currentControlEpoch: number;
  scopedGrantId: string;
  maxCapabilityAgeMs: number;
  maxDeploymentAgeMs: number;
  maxTariffAgeMs: number;
};

export function assessRouteV1(input: RouteAssessmentInput): RouteAssessment {
  const deployment = verified<DeploymentRevision>(DeploymentRevisionV1, input.deployment);
  const capability = verified<CapabilityRevision>(CapabilityRevisionV1, input.capability);
  const tariff = verified<TariffRevision>(TariffRevisionV1, input.tariff);
  const chargeRules = verified<TariffChargeRules>(TariffChargeRulesV1, input.chargeRules);
  const binding = EffectiveRouteBindingV1.safeParse(input.routeBinding);
  const entitlement = z.unknown().safeParse(input.entitlement);
  const reasons: RegistryReasonCode[] = [];

  if (!input.authorized) reasons.push("ACCESS_DENIED");
  const relationshipsMatch = deployment !== null && capability !== null && tariff !== null && binding.success &&
    binding.data.deploymentRevisionId === deployment.id && binding.data.tariffRevisionId === tariff.id &&
    deployment.capabilityRevisionId === capability.id && capability.deploymentRevisionId === deployment.id;
  if (!input.pinsVerified || !deployment || !capability || !tariff || !binding.success || !relationshipsMatch) reasons.push("PIN_UNVERIFIED");
  const chargeRulesPinned = tariff !== null && chargeRules !== null && chargeRules.tariffId === tariff.id
    && chargeRules.digest === tariff.chargeRulesDigest
    && chargeRules.rules.every((rule) => rule.evidenceObservationIds.every((id) => tariff.sourceObservationIds.includes(id)));
  if (!chargeRulesPinned) reasons.push("PIN_UNVERIFIED");
  if (deployment && (deployment.lifecycleState === "revoked" || deployment.lifecycleState === "retired" || deployment.lifecycleState === "stale" || deployment.lifecycleState === "candidate")) reasons.push("ROUTE_DISABLED");
  if (deployment && deployment.lifecycleState === "preview" && !input.previewAllowed) reasons.push("ROUTE_DISABLED");
  if (deployment && deployment.lifecycleState === "sunset_scheduled" && !hasEffectiveEnd(deployment.effectiveTime)) reasons.push("ROUTE_DISABLED");
  if (deployment && (!fresh(deployment.observedAtUtc, deployment.validUntilUtc, input.nowUtc, input.maxDeploymentAgeMs) ||
    !withinEffectiveTime(deployment.effectiveTime, input.nowUtc, input.dispatchMustFinishByUtc))) reasons.push("ROUTE_DISABLED");
  if (!input.policyAllows) reasons.push("POLICY_INELIGIBLE");
  const entitlementOk = binding.success && binding.data.credentialHandleId === null
    ? input.managedGrantVerified
    : entitlement.success && validEntitlement(entitlement.data, input, binding.success ? binding.data.credentialHandleId : null);
  if (!entitlementOk) reasons.push("ENTITLEMENT_UNVERIFIED");

  if (!capability || !deployment || !binding.success || capability.id !== deployment.capabilityRevisionId || capability.deploymentRevisionId !== deployment.id || capability.state !== "active") {
    reasons.push("CAPABILITY_UNVERIFIED");
  } else {
    const assertions = new Map(capability.assertions.map((claim) => [claim.capabilityId, claim]));
    for (const id of [...new Set(input.requiredCapabilityIds)].sort()) {
      const claim = assertions.get(id);
      if (!claim || claim.status === "unknown") reasons.push("CAPABILITY_UNVERIFIED");
      else if (claim.status === "unsupported") reasons.push("CAPABILITY_UNSUPPORTED");
      else if (!claim.testedAtUtc || Date.parse(claim.testedAtUtc) > Date.parse(input.nowUtc)
        || !claim.validUntilUtc || Date.parse(claim.validUntilUtc) <= Date.parse(input.nowUtc)) reasons.push("CAPABILITY_UNVERIFIED");
    }
    if (!fresh(capability.observedAtUtc, capability.validUntilUtc, input.nowUtc, input.maxCapabilityAgeMs)) reasons.push("CAPABILITY_UNVERIFIED");
  }

  if (!tariff || (tariff.state !== "active" && tariff.state !== "sunset_scheduled") || tariff.certainty === "unknown" || tariff.rates.length === 0
    || !chargeRules || !chargeRulesPriceable(tariff, chargeRules)) reasons.push("EXPOSURE_UNBOUNDED");
  else if (!fresh(tariff.observedAtUtc, tariff.validUntilUtc, input.nowUtc, input.maxTariffAgeMs) || !withinEffectiveTime(tariff.effectiveTime, input.nowUtc, input.dispatchMustFinishByUtc) ||
    (tariff.state === "sunset_scheduled" && !hasEffectiveEnd(tariff.effectiveTime))) reasons.push("EXPOSURE_UNBOUNDED");
  if (input.temporarilyUnavailable) reasons.push("ROUTE_TEMPORARILY_UNAVAILABLE");

  const stableOrder: RegistryReasonCode[] = ["ACCESS_DENIED", "PIN_UNVERIFIED", "ROUTE_DISABLED", "POLICY_INELIGIBLE", "ENTITLEMENT_UNVERIFIED", "CAPABILITY_UNVERIFIED", "CAPABILITY_UNSUPPORTED", "EXPOSURE_UNBOUNDED", "ROUTE_TEMPORARILY_UNAVAILABLE"];
  const normalized = stableOrder.filter((code) => reasons.includes(code));
  if (normalized.length) return { schemaVersion: 1, kind: "ineligible", reasons: normalized, publicReason: normalized[0]! };
  if (!deployment || !capability || !tariff || !binding.success) return { schemaVersion: 1, kind: "ineligible", reasons: ["PIN_UNVERIFIED"], publicReason: "PIN_UNVERIFIED" };
  const controlEpoch = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).safeParse(input.currentControlEpoch);
  const grantId = z.uuid().safeParse(input.scopedGrantId);
  if (!controlEpoch.success || !grantId.success) return { schemaVersion: 1, kind: "ineligible", reasons: ["PIN_UNVERIFIED"], publicReason: "PIN_UNVERIFIED" };
  return { schemaVersion: 1, kind: "eligible", deploymentRevisionId: deployment.id, capabilityRevisionId: capability.id, tariffRevisionId: tariff.id, currentControlEpoch: controlEpoch.data, scopedGrantId: grantId.data, routeBindingDigest: digestJson(binding.data) };
}

function validEntitlement(value: unknown, input: RouteAssessmentInput, credentialHandleId: string | null): boolean {
  const parsed = z.object({
    schemaVersion: z.literal(1), workspaceId: z.uuid(), ownerId: z.uuid(), credentialHandleId: z.uuid(), credentialEpoch: PositivePostgresBigintTextV1,
    deploymentRevisionId: z.uuid(), operation: z.string(), policyRevisionId: z.uuid(), result: z.literal("verified"),
    observedAtUtc: z.iso.datetime(), validUntilUtc: z.iso.datetime(), evidenceDigest: z.string().regex(/^[0-9a-f]{64}$/),
  }).strict().safeParse(value);
  const binding = EffectiveRouteBindingV1.safeParse(input.routeBinding);
  if (!parsed.success || !binding.success || !credentialHandleId) return false;
  const entitlement = parsed.data;
  const now = Date.parse(input.nowUtc);
  return entitlement.workspaceId === input.workspaceId && entitlement.ownerId === input.ownerId &&
    entitlement.credentialHandleId === credentialHandleId && entitlement.credentialEpoch === binding.data.credentialEpoch &&
    entitlement.deploymentRevisionId === binding.data.deploymentRevisionId && entitlement.operation === input.operation &&
    entitlement.policyRevisionId === binding.data.policyRevisionId && Date.parse(entitlement.observedAtUtc) <= now && Date.parse(entitlement.validUntilUtc) > now;
}

function chargeRulesPriceable(tariff: TariffRevision, chargeRules: TariffChargeRules): boolean {
  if (chargeRules.rules.some((rule) => rule.treatment.kind === "unknown")) return false;
  return chargeRules.rules.every((rule) => {
    const treatment = rule.treatment;
    if (treatment.kind !== "independently_charged") return true;
    const rates = tariff.rates.filter((rate) => rate.sku === treatment.sku && rate.usageUnit === treatment.usageUnit);
    return rates.length === 1 && rates[0]?.currency === "USD";
  });
}

function fresh(observedAtUtc: string, validUntilUtc: string, nowUtc: string, maxAgeMs: number): boolean {
  const observed = Date.parse(observedAtUtc);
  const now = Date.parse(nowUtc);
  return Number.isFinite(observed) && Number.isFinite(now) && Number.isFinite(maxAgeMs) && maxAgeMs >= 0 && observed <= now && now < Date.parse(validUntilUtc) && now - observed <= maxAgeMs;
}

function withinEffectiveTime(value: EffectiveTime, nowUtc: string, dispatchMustFinishByUtc: string): boolean {
  const now = Date.parse(nowUtc);
  const deadline = Date.parse(dispatchMustFinishByUtc);
  if (!Number.isFinite(now) || !Number.isFinite(deadline) || deadline < now) return false;
  if (value.precision === "instant") return (value.fromUtc === null || Date.parse(value.fromUtc) <= now) && (value.toUtc === null || deadline < Date.parse(value.toUtc));
  if (value.precision === "day") {
    const nowDate = new Date(now).toISOString().slice(0, 10);
    const deadlineDate = new Date(deadline).toISOString().slice(0, 10);
    return (value.fromDate === null || nowDate >= value.fromDate) && (value.toDate === null || deadlineDate < value.toDate);
  }
  return false;
}

function hasEffectiveEnd(value: EffectiveTime): boolean {
  return value.precision === "instant" ? value.toUtc !== null : value.precision === "day" ? value.toDate !== null : false;
}

export type StrictPairReasonCode = "PAIR_PIN_MISMATCH" | "PAIR_IDENTITY_UNVERIFIED" | "PAIR_ROUTE_REVOKED" | "PAIR_TARIFF_UNVERIFIED";
export type StrictPairResult = { eligible: true; deploymentRevisionId: string; routeBindingDigest: string } | { eligible: false; reasonCodes: StrictPairReasonCode[] };

/** Strict War Soul is controlled only when both lanes use the identical verified route and charge basis. */
export function verifyStrictPairV1(input: {
  baselineDeployment: unknown; candidateDeployment: unknown; baselineBinding: unknown; candidateBinding: unknown;
  baselineTariff: unknown; candidateTariff: unknown; pins: unknown; nowUtc: string; dispatchMustFinishByUtc: string; maxDeploymentAgeMs: number; maxTariffAgeMs: number;
}): StrictPairResult {
  const baseline = verified<DeploymentRevision>(DeploymentRevisionV1, input.baselineDeployment);
  const candidate = verified<DeploymentRevision>(DeploymentRevisionV1, input.candidateDeployment);
  const baselineBinding = EffectiveRouteBindingV1.safeParse(input.baselineBinding);
  const candidateBinding = EffectiveRouteBindingV1.safeParse(input.candidateBinding);
  const baselineTariff = verified<TariffRevision>(TariffRevisionV1, input.baselineTariff);
  const candidateTariff = verified<TariffRevision>(TariffRevisionV1, input.candidateTariff);
  const pins = z.object({
    deploymentRevisionId: z.uuid(), endpointConfigId: z.string(), upstreamRouteId: z.string().nullable(), revisionProofDigest: z.string().regex(/^[0-9a-f]{64}$/),
    effectiveRegionScope: z.string(), payerRef: z.string(), tariffRevisionId: z.uuid(), credentialHandleId: z.uuid(), credentialEpoch: PositivePostgresBigintTextV1, configDigest: z.string().regex(/^[0-9a-f]{64}$/),
  }).strict().safeParse(input.pins);
  const reasons: StrictPairReasonCode[] = [];
  if (!baseline || !candidate || !baselineBinding.success || !candidateBinding.success || !pins.success) return { eligible: false, reasonCodes: ["PAIR_IDENTITY_UNVERIFIED"] };
  if (baseline.lifecycleState !== "active" || candidate.lifecycleState !== "active" || baseline.revisionProof.kind !== "versioned_identity" || candidate.revisionProof.kind !== "versioned_identity" ||
      !fresh(baseline.observedAtUtc, baseline.validUntilUtc, input.nowUtc, input.maxDeploymentAgeMs) || !fresh(candidate.observedAtUtc, candidate.validUntilUtc, input.nowUtc, input.maxDeploymentAgeMs) ||
      Date.parse(baseline.validUntilUtc) <= Date.parse(input.dispatchMustFinishByUtc) || Date.parse(candidate.validUntilUtc) <= Date.parse(input.dispatchMustFinishByUtc) ||
      !withinEffectiveTime(baseline.effectiveTime, input.nowUtc, input.dispatchMustFinishByUtc) || !withinEffectiveTime(candidate.effectiveTime, input.nowUtc, input.dispatchMustFinishByUtc)) reasons.push("PAIR_IDENTITY_UNVERIFIED");
  const a = baselineBinding.data;
  const b = candidateBinding.data;
  const sameRoute = baseline.id === candidate.id && a.deploymentRevisionId === b.deploymentRevisionId &&
    a.endpointConfigId === b.endpointConfigId && a.upstreamRouteId === b.upstreamRouteId &&
    a.effectiveRegionScope === b.effectiveRegionScope && a.payerRef === b.payerRef &&
    a.tariffRevisionId === b.tariffRevisionId && a.credentialHandleId === b.credentialHandleId &&
    a.credentialEpoch === b.credentialEpoch && a.configDigest === b.configDigest && a.policyRevisionId === b.policyRevisionId && a.dataPolicyDigest === b.dataPolicyDigest;
  const pin = pins.data;
  const revisionProofDigest = digestJson(baseline.revisionProof);
  if (!sameRoute || a.deploymentRevisionId !== pin.deploymentRevisionId || a.endpointConfigId !== pin.endpointConfigId ||
      a.upstreamRouteId !== pin.upstreamRouteId || revisionProofDigest !== pin.revisionProofDigest ||
      a.effectiveRegionScope !== pin.effectiveRegionScope || a.payerRef !== pin.payerRef || a.tariffRevisionId !== pin.tariffRevisionId ||
      a.credentialHandleId !== pin.credentialHandleId || a.credentialEpoch !== pin.credentialEpoch || a.configDigest !== pin.configDigest) reasons.push("PAIR_PIN_MISMATCH");
  if (!baselineTariff || !candidateTariff || baselineTariff.state !== "active" || candidateTariff.state !== "active" ||
      baselineTariff.certainty === "unknown" || candidateTariff.certainty === "unknown" ||
      baselineTariff.id !== candidateTariff.id || baselineTariff.id !== a.tariffRevisionId ||
      Date.parse(baselineTariff.validUntilUtc) <= Date.parse(input.dispatchMustFinishByUtc) || Date.parse(candidateTariff.validUntilUtc) <= Date.parse(input.dispatchMustFinishByUtc) ||
      !fresh(baselineTariff.observedAtUtc, baselineTariff.validUntilUtc, input.nowUtc, input.maxTariffAgeMs) || !fresh(candidateTariff.observedAtUtc, candidateTariff.validUntilUtc, input.nowUtc, input.maxTariffAgeMs) ||
      !withinEffectiveTime(baselineTariff.effectiveTime, input.nowUtc, input.dispatchMustFinishByUtc) || !withinEffectiveTime(candidateTariff.effectiveTime, input.nowUtc, input.dispatchMustFinishByUtc)) reasons.push("PAIR_TARIFF_UNVERIFIED");
  if (baseline.lifecycleState === "revoked" || candidate.lifecycleState === "revoked" || baseline.lifecycleState === "retired" || candidate.lifecycleState === "retired") reasons.push("PAIR_ROUTE_REVOKED");
  const reasonOrder: StrictPairReasonCode[] = ["PAIR_IDENTITY_UNVERIFIED", "PAIR_ROUTE_REVOKED", "PAIR_PIN_MISMATCH", "PAIR_TARIFF_UNVERIFIED"];
  const stable = reasonOrder.filter((reason) => reasons.includes(reason));
  return stable.length ? { eligible: false, reasonCodes: stable } : { eligible: true, deploymentRevisionId: baseline.id, routeBindingDigest: digestJson(a) };
}
