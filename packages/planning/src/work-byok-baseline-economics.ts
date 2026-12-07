import { digestJson } from "@noitra/admission";
import {
  EffectiveRouteBindingV1,
  RouteCostModelV1,
  TariffChargeRulesV1,
  TariffRevisionV1,
} from "@noitra/contracts/v1";
import { digestUsageUpperBoundsV1, reserveUsageWithTariffV1 } from "@noitra/evaluation";
import type { ReserveUsageWithTariffInputV1, UsageReservationBoundErrorV1 } from "@noitra/evaluation";
import {
  sealWorkByokBaselineCostEnvelopeV1,
  verifyExecutionTokenFitEvidenceV2,
  verifyTokenCounterProfileV2,
  verifyWorkByokBaselineCostEnvelopeV1,
} from "@noitra/execution";
import { WorkByokBaselineCostEnvelopeV1, type WorkByokBaselineCostEnvelope } from "@noitra/contracts/v2";
import { z } from "zod";
import { verifyWorkByokBaselineContractV1 } from "./work-byok-baseline.js";

type WorkByokTariffPricingInputs = Omit<ReserveUsageWithTariffInputV1,
  "tariff" | "chargeRules" | "expectedUsageBoundsDigest" | "usageBoundsPerDispatch" | "attemptMax" | "dispatchesPerAttempt" | "expectedTariffId" | "expectedDeploymentRevisionId">;

export type WorkByokBaselineEconomicsInputV1 = {
  baselineContract: unknown;
  originalTaskText: unknown;
  optionId: string;
  tokenFitEvidence: unknown;
  tokenCounterProfile: unknown;
  effectiveRouteBinding: unknown;
  catalogValidUntilUtc: string;
  costModel: unknown;
  expectedCostModelDigest: string;
  expectedCostModelRevision: string;
  expectedCatalogSnapshotId: string;
  tariff: unknown;
  chargeRules: unknown;
  expectedBillingRouteDigest: string;
  pricing: WorkByokTariffPricingInputs;
};

export type WorkByokBaselineEconomicsResultV1 =
  | { ok: false; stage: "baseline"; reason: "BASELINE_INVALID" | "OPTION_INVALID" }
  | { ok: false; stage: "request_fit"; reason: "REQUEST_FIT_INVALID" | "REQUEST_FIT_MISMATCH" }
  | { ok: false; stage: "route_binding"; reason: "ROUTE_BINDING_INVALID" | "ROUTE_BINDING_MISMATCH" }
  | { ok: false; stage: "cost_model"; reason: "COST_MODEL_INVALID" | "COST_MODEL_PIN_MISMATCH" | "COST_MODEL_NOT_CURRENT" | "CHARGE_RULES_INVALID" | "CHARGE_RULES_PIN_MISMATCH" | "COST_MODEL_COVERAGE_MISMATCH" | "USAGE_SOURCE_UNSUPPORTED" }
  | { ok: false; stage: "tariff_bound"; reason: UsageReservationBoundErrorV1 }
  | { ok: false; stage: "envelope"; reason: "ENVELOPE_INVALID" }
  | { ok: true; effectiveRouteBindingDigest: string; envelope: WorkByokBaselineCostEnvelope };

/**
 * Derive a plan-free cost estimate for the exact raw Work request. This estimate
 * is based on empirical local-token-fit evidence and a pinned published tariff;
 * it is not a provider invoice cap, reservation, or evidence of savings.
 */
export function deriveWorkByokBaselineCostEnvelopeV1(
  input: WorkByokBaselineEconomicsInputV1,
): WorkByokBaselineEconomicsResultV1 {
  const baseline = verifyWorkByokBaselineContractV1(input.baselineContract, input.originalTaskText);
  if (!baseline) return { ok: false, stage: "baseline", reason: "BASELINE_INVALID" };
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(input.optionId)
    || input.optionId !== baseline.boundNode.routeOptionId) {
    return { ok: false, stage: "baseline", reason: "OPTION_INVALID" };
  }

  const evidence = verifyExecutionTokenFitEvidenceV2(input.tokenFitEvidence);
  if (!evidence) return { ok: false, stage: "request_fit", reason: "REQUEST_FIT_INVALID" };
  const node = baseline.boundNode;
  const authority = baseline.routeAuthority;
  const nowUtc = Date.parse(input.pricing.nowUtc);
  if (evidence.digest !== baseline.tokenFitEvidenceDigest
    || evidence.inputTokenUpperBound !== Number(node.inputUpper)
    || evidence.reservedOutputTokens !== Number(node.outputUpper)
    || evidence.inputTokenUpperBound + evidence.reservedOutputTokens > evidence.contextWindowTokens
    || !Number.isFinite(nowUtc) || nowUtc < Date.parse(evidence.measuredAtUtc)
    || nowUtc >= Date.parse(evidence.validUntilUtc)
    || Date.parse(baseline.dispatchMustFinishByUtc) >= Date.parse(evidence.validUntilUtc)) {
    return { ok: false, stage: "request_fit", reason: "REQUEST_FIT_MISMATCH" };
  }
  if (input.pricing.dispatchMustFinishByUtc !== baseline.dispatchMustFinishByUtc) {
    return { ok: false, stage: "request_fit", reason: "REQUEST_FIT_MISMATCH" };
  }

  const profile = verifyTokenCounterProfileV2(input.tokenCounterProfile, evidence.profileDigest);
  if (!profile || profile.providerId !== authority.providerId || profile.requestedModelId !== authority.requestedModelId
    || profile.routeRevision !== node.routeRevision || profile.adapterRevision !== node.adapterRevision
    || profile.modelRevision !== node.deploymentRevisionId
    || profile.modalityProfileDigest !== evidence.modalityProfileDigest
    || evidence.modalityKinds.length !== 1 || evidence.modalityKinds[0] !== "text") {
    return { ok: false, stage: "request_fit", reason: "REQUEST_FIT_MISMATCH" };
  }

  const route = EffectiveRouteBindingV1.safeParse(input.effectiveRouteBinding);
  if (!route.success) return { ok: false, stage: "route_binding", reason: "ROUTE_BINDING_INVALID" };
  const routeBindingDigest = digestJson(route.data);
  const routePin = authority.routeBinding;
  if (route.data.deploymentRevisionId !== node.deploymentRevisionId
    || route.data.endpointConfigId !== routePin.endpointConfigId
    || route.data.upstreamRouteId !== routePin.upstreamRouteId
    || route.data.effectiveRegionScope !== routePin.effectiveRegionScope
    || route.data.payerRef !== routePin.payerRef
    || route.data.tariffRevisionId !== routePin.tariffRevisionId
    || route.data.credentialHandleId !== authority.credentialHandle.id
    || route.data.credentialEpoch !== authority.credentialHandle.epoch
    || route.data.configDigest !== routePin.configDigest
    || route.data.policyRevisionId !== routePin.policyRevisionId
    || route.data.dataPolicyDigest !== routePin.dataPolicyDigest
    || route.data.tariffRevisionId !== node.tariffRevisionId
    || !z.iso.datetime().safeParse(input.catalogValidUntilUtc).success
    || Date.parse(baseline.dispatchMustFinishByUtc) >= Date.parse(input.catalogValidUntilUtc)) {
    return { ok: false, stage: "route_binding", reason: "ROUTE_BINDING_MISMATCH" };
  }

  const modelParsed = RouteCostModelV1.safeParse(input.costModel);
  if (!modelParsed.success) return { ok: false, stage: "cost_model", reason: "COST_MODEL_INVALID" };
  const model = modelParsed.data;
  const { digest: modelDigest, ...modelBody } = model;
  const now = Date.parse(input.pricing.nowUtc);
  const deadline = Date.parse(baseline.dispatchMustFinishByUtc);
  const rulesParsed = TariffChargeRulesV1.safeParse(input.chargeRules);
  if (digestJson(modelBody) !== modelDigest) return { ok: false, stage: "cost_model", reason: "COST_MODEL_INVALID" };
  if (model.digest !== input.expectedCostModelDigest || model.revision !== input.expectedCostModelRevision
    || model.catalogSnapshotId !== input.expectedCatalogSnapshotId
    || model.chargeRulesDigest !== (rulesParsed.success ? rulesParsed.data.digest : "")) {
    return { ok: false, stage: "cost_model", reason: "COST_MODEL_PIN_MISMATCH" };
  }
  if (!Number.isFinite(now) || !Number.isFinite(deadline) || now < Date.parse(model.observedAtUtc)
    || now >= Date.parse(model.validUntilUtc) || deadline < now || deadline >= Date.parse(model.validUntilUtc)) {
    return { ok: false, stage: "cost_model", reason: "COST_MODEL_NOT_CURRENT" };
  }
  if (!rulesParsed.success) return { ok: false, stage: "cost_model", reason: "CHARGE_RULES_INVALID" };
  const rules = rulesParsed.data;
  const { digest: rulesDigest, ...rulesBody } = rules;
  if (digestJson(rulesBody) !== rulesDigest) return { ok: false, stage: "cost_model", reason: "CHARGE_RULES_INVALID" };
  if (rulesDigest !== model.chargeRulesDigest || rules.tariffId !== route.data.tariffRevisionId) {
    return { ok: false, stage: "cost_model", reason: "CHARGE_RULES_PIN_MISMATCH" };
  }
  if (model.usageClasses.length !== rules.rules.length
    || model.usageClasses.some((item, index) => usageKey(item) !== usageKey(rules.rules[index]!))) {
    return { ok: false, stage: "cost_model", reason: "COST_MODEL_COVERAGE_MISMATCH" };
  }
  if (model.tokenizerRevision !== profile.tokenizerRevision) {
    return { ok: false, stage: "cost_model", reason: "COST_MODEL_PIN_MISMATCH" };
  }

  const usageBounds = model.usageClasses.map((item) => {
    const source = item.source;
    const upper = source.kind === "input_token_upper" ? evidence.inputTokenUpperBound
        : source.kind === "output_token_upper" ? evidence.reservedOutputTokens
        : source.kind === "one_per_dispatch" ? 1 : source.upper;
    if ((source.kind === "input_token_upper" || source.kind === "output_token_upper") && item.unit !== "token") return null;
    if (source.kind === "one_per_dispatch" && (item.unit !== "request" || item.canonicalCategory !== "request_count")) return null;
    if (typeof upper === "number" && (!Number.isSafeInteger(upper) || upper < 0)) return null;
    return { canonicalCategory: item.canonicalCategory, scope: item.scope, unit: item.unit, unitsPerDispatchUpper: String(upper) };
  });
  if (usageBounds.some((item) => item === null)) return { ok: false, stage: "cost_model", reason: "USAGE_SOURCE_UNSUPPORTED" };
  const bounds = usageBounds as NonNullable<(typeof usageBounds)[number]>[];
  const usageBoundsDigest = digestUsageUpperBoundsV1(bounds);
  if (!usageBoundsDigest) return { ok: false, stage: "cost_model", reason: "USAGE_SOURCE_UNSUPPORTED" };

  const tariffParsed = TariffRevisionV1.safeParse(input.tariff);
  if (!tariffParsed.success) return { ok: false, stage: "tariff_bound", reason: "TARIFF_INVALID" };
  const tariff = tariffParsed.data;
  const tariffFreshUntil = Date.parse(tariff.observedAtUtc) + input.pricing.maxTariffAgeMs;
  const reservation = reserveUsageWithTariffV1({
    ...input.pricing,
    expectedTariffId: baseline.routeAuthority.routeBinding.tariffRevisionId,
    expectedDeploymentRevisionId: baseline.routeAuthority.routeBinding.deploymentRevisionId,
    expectedBillingRouteDigest: input.expectedBillingRouteDigest,
    tariff,
    chargeRules: rules,
    expectedUsageBoundsDigest: usageBoundsDigest,
    usageBoundsPerDispatch: bounds,
    attemptMax: 1,
    dispatchesPerAttempt: 1,
  });
  if (!reservation.ok) return { ok: false, stage: "tariff_bound", reason: reservation.reason };

  const usageEvidence = model.usageClasses.map((item) => ({
    canonicalCategory: item.canonicalCategory,
    scope: item.scope,
    unit: item.unit,
    evidenceObservationIds: [...new Set([
      ...item.evidenceObservationIds,
      ...(item.source.kind === "input_token_upper" || item.source.kind === "output_token_upper"
        ? evidence.contributingObservationIds : []),
    ])].sort(),
  }));
  const validUntilMillis = Math.min(
    Date.parse(input.catalogValidUntilUtc),
    Date.parse(evidence.validUntilUtc),
    Date.parse(model.validUntilUtc),
    Date.parse(tariff.validUntilUtc),
    tariffFreshUntil,
  );
  if (!Number.isFinite(validUntilMillis) || validUntilMillis <= deadline) {
    return { ok: false, stage: "tariff_bound", reason: "TARIFF_NOT_CURRENT" };
  }
  const components = reservation.components.map((component) => {
    const bound = bounds.find((item) => item.canonicalCategory === component.canonicalCategory && item.scope === component.scope);
    return bound ? { ...component, unit: bound.unit } : null;
  });
  if (components.some((component) => component === null)) return { ok: false, stage: "envelope", reason: "ENVELOPE_INVALID" };
  const envelope = sealWorkByokBaselineCostEnvelopeV1({
    schemaVersion: 1,
    assurance: "published_tariff_estimate_not_provider_invoice_cap",
    originalTaskDigest: baseline.originalTaskDigest,
    optionId: input.optionId,
    nodeId: node.nodeId,
    mode: baseline.mode,
    lane: "raw",
    deploymentRevisionId: route.data.deploymentRevisionId,
    routeRevision: node.routeRevision,
    adapterRevision: node.adapterRevision,
    effectiveRouteBindingDigest: routeBindingDigest,
    evaluatedAtUtc: input.pricing.nowUtc,
    tariffObservedAtUtc: tariff.observedAtUtc,
    maxTariffAgeMs: input.pricing.maxTariffAgeMs,
    dispatchMustFinishByUtc: baseline.dispatchMustFinishByUtc,
    validUntilUtc: new Date(validUntilMillis).toISOString(),
    tariffRevisionId: reservation.tariffId,
    tariffDigest: reservation.tariffDigest,
    billingRouteDigest: reservation.billingRouteDigest,
    chargeRulesDigest: reservation.chargeRulesDigest,
    catalogSnapshotId: model.catalogSnapshotId,
    costModelRevision: model.revision,
    costModelDigest: model.digest,
    tokenFitEvidenceDigest: evidence.digest,
    usageBoundsDigest: reservation.usageBoundsDigest,
    usageBoundsPerDispatch: bounds,
    usageEvidence,
    attemptMax: 1,
    dispatchesPerAttempt: 1,
    maximumChargedDispatches: 1,
    currency: reservation.currency,
    estimatedProviderCostUsdMicros: reservation.upperMicros,
    components,
  });
  const verified = envelope ? verifyWorkByokBaselineCostEnvelopeV1(envelope) : null;
  if (!verified) return { ok: false, stage: "envelope", reason: "ENVELOPE_INVALID" };
  return { ok: true, effectiveRouteBindingDigest: routeBindingDigest, envelope: verified };
}

/** Bind the independently derived tariff estimate back to the sealed raw contract. */
export function verifyWorkByokBaselineEconomicsBindingV1(input: {
  baselineContract: unknown;
  originalTaskText: unknown;
  envelope: unknown;
}): { baselineContractDigest: string; envelope: WorkByokBaselineCostEnvelope } | null {
  const baseline = verifyWorkByokBaselineContractV1(input.baselineContract, input.originalTaskText);
  const parsed = WorkByokBaselineCostEnvelopeV1.safeParse(input.envelope);
  if (!baseline || !parsed.success) return null;
  const envelope = verifyWorkByokBaselineCostEnvelopeV1(parsed.data);
  if (!envelope || baseline.routeCostEvidenceDigest !== envelope.digest
    || baseline.tokenFitEvidenceDigest !== envelope.tokenFitEvidenceDigest
    || baseline.originalTaskDigest !== envelope.originalTaskDigest
    || baseline.boundNode.routeOptionId !== envelope.optionId
    || baseline.boundNode.nodeId !== envelope.nodeId
    || baseline.boundNode.deploymentRevisionId !== envelope.deploymentRevisionId
    || baseline.boundNode.routeRevision !== envelope.routeRevision
    || baseline.boundNode.adapterRevision !== envelope.adapterRevision
    || baseline.routeAuthority.routeBinding.tariffRevisionId !== envelope.tariffRevisionId) return null;
  return { baselineContractDigest: baseline.digest, envelope };
}

function usageKey(value: { canonicalCategory: string; scope: string; unit: string }): string {
  return `${value.canonicalCategory}\u0000${value.scope}\u0000${value.unit}`;
}
