import { digestJson } from "@noitra/admission";
import {
  EffectiveRouteBindingV1,
  PlanCandidateV1,
  RouteCostModelV1,
  TariffChargeRulesV1,
  TariffRevisionV1,
} from "@noitra/contracts/v1";
import {
  FutureInputTokenFitEvidenceV1,
  RouteCostEnvelopeV2,
  RouteCostEnvelopeV2Body,
  RouteTokenFitEvidenceV2,
} from "@noitra/contracts/v2";
import { digestUsageUpperBoundsV1, reserveUsageWithTariffV1 } from "@noitra/evaluation";
import type { ReserveUsageWithTariffInputV1, UsageReservationBoundErrorV1 } from "@noitra/evaluation";
import { sealRouteCostEnvelopeV2, verifyRouteCostEnvelopeV2 } from "@noitra/execution";
import { z } from "zod";
import { deriveRouteUsageBoundsV2 } from "./route-cost-model.js";
import type { RouteUsageBoundDerivationErrorV2, RouteUsageBoundDerivationInputV2, RouteUsageBoundDerivationResultV2 } from "./route-cost-model.js";

type TariffPricingInputsV2 = Omit<ReserveUsageWithTariffInputV1,
  "tariff" | "chargeRules" | "expectedUsageBoundsDigest" | "usageBoundsPerDispatch" | "attemptMax" | "dispatchesPerAttempt">;

export type CalibratedRouteCostEnvelopeInputV2 = {
  plan: unknown;
  optionId: string;
  nodeId: string;
  mode: "work" | "war_soul" | "war_noitra";
  lane: "soul" | "noitra";
  /** The exact effective route binding joined from the current catalog source. */
  effectiveRouteBinding: unknown;
  usage: RouteUsageBoundDerivationInputV2;
  catalogValidUntilUtc: string;
  tariff: unknown;
  chargeRules: unknown;
  pricing: TariffPricingInputsV2;
  attemptMax: number;
  dispatchesPerAttempt: number;
};

export type CalibratedRouteCostEnvelopeResultV2 =
  | { ok: false; stage: "plan"; reason: "PLAN_INVALID" | "PLAN_PIN_MISMATCH" | "NODE_NOT_FOUND" | "NODE_LIMIT_EXCEEDED" }
  | { ok: false; stage: "route_binding"; reason: "ROUTE_BINDING_INVALID" | "ROUTE_BINDING_MISMATCH" }
  | { ok: false; stage: "usage_bounds"; reason: RouteUsageBoundDerivationErrorV2 }
  | { ok: false; stage: "tariff_bound"; reason: UsageReservationBoundErrorV1 }
  | { ok: false; stage: "envelope"; reason: "ENVELOPE_INVALID" }
  | { ok: true; routeBindingDigest: string; usageBounds: Extract<RouteUsageBoundDerivationResultV2, { ok: true }>; envelope: z.infer<typeof RouteCostEnvelopeV2> };

/**
 * Calculate a V2 cost envelope from the calibrated token upper bound. This
 * creates no hold and grants no route authorization; callers must still bind
 * the resulting receipt with the fenced route-selection transaction.
 */
export function deriveCalibratedRouteCostEnvelopeV2(
  input: CalibratedRouteCostEnvelopeInputV2,
): CalibratedRouteCostEnvelopeResultV2 {
  const planResult = PlanCandidateV1.safeParse(input.plan);
  if (!planResult.success) return { ok: false, stage: "plan", reason: "PLAN_INVALID" };
  const plan = planResult.data;
  if (digestJson(plan.body) !== plan.digest || plan.digest !== input.usage.planDigest
    || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(input.optionId)
    || plan.body.mode !== input.mode || (input.mode === "war_soul" ? "soul" : "noitra") !== input.lane
    || !z.iso.datetime().safeParse(input.catalogValidUntilUtc).success
    || Date.parse(input.usage.dispatchMustFinishByUtc) >= Date.parse(input.catalogValidUntilUtc)) {
    return { ok: false, stage: "plan", reason: "PLAN_PIN_MISMATCH" };
  }
  const node = plan.body.nodes.find((item) => item.id === input.nodeId);
  if (!node || input.usage.nodeId !== node.id) return { ok: false, stage: "plan", reason: "NODE_NOT_FOUND" };
  if (!Number.isSafeInteger(input.attemptMax) || input.attemptMax < 1 || input.attemptMax > node.limits.maxAttempts
    || !Number.isSafeInteger(input.dispatchesPerAttempt) || input.dispatchesPerAttempt < 1
    || input.dispatchesPerAttempt > node.limits.maxDispatches || input.usage.outputTokenUpper > node.limits.maxOutputTokens) {
    return { ok: false, stage: "plan", reason: "NODE_LIMIT_EXCEEDED" };
  }

  const routeBinding = EffectiveRouteBindingV1.safeParse(input.effectiveRouteBinding);
  if (!routeBinding.success) return { ok: false, stage: "route_binding", reason: "ROUTE_BINDING_INVALID" };
  const routeBindingDigest = digestJson(routeBinding.data);
  if (routeBinding.data.deploymentRevisionId !== input.usage.deploymentRevisionId
    || input.pricing.expectedDeploymentRevisionId !== input.usage.deploymentRevisionId
    || input.pricing.expectedTariffId !== routeBinding.data.tariffRevisionId
    || input.pricing.nowUtc !== input.usage.nowUtc
    || input.pricing.dispatchMustFinishByUtc !== input.usage.dispatchMustFinishByUtc) {
    return { ok: false, stage: "route_binding", reason: "ROUTE_BINDING_MISMATCH" };
  }

  const derived = deriveRouteUsageBoundsV2({
    ...input.usage,
    chargeRules: input.chargeRules,
  });
  if (!derived.ok) return { ok: false, stage: "usage_bounds", reason: derived.reason };
  const usageBoundsDigest = digestUsageUpperBoundsV1(derived.usageBoundsPerDispatch);
  if (!usageBoundsDigest || usageBoundsDigest !== derived.usageBoundsDigest) {
    return { ok: false, stage: "usage_bounds", reason: "USAGE_SOURCE_UNSUPPORTED" };
  }

  const tariff = TariffRevisionV1.safeParse(input.tariff);
  const rules = TariffChargeRulesV1.safeParse(input.chargeRules);
  const fit = RouteTokenFitEvidenceV2.safeParse(input.usage.tokenFitEvidence);
  const futureFit = FutureInputTokenFitEvidenceV1.safeParse(input.usage.tokenFitEvidence);
  const costModel = RouteCostModelV1.safeParse(input.usage.costModel);
  if (!tariff.success || !rules.success) return { ok: false, stage: "tariff_bound", reason: "TARIFF_INVALID" };
  const fitDigest = fit.success ? fit.data.digest : futureFit.success ? futureFit.data.digest : null;
  const fitValidUntilUtc = fit.success ? fit.data.validUntilUtc : futureFit.success ? futureFit.data.validUntilUtc : null;
  if (fitDigest === null || fitValidUntilUtc === null) {
    return { ok: false, stage: "envelope", reason: "ENVELOPE_INVALID" };
  }
  if (!costModel.success || fitDigest !== derived.tokenFitEvidenceDigest
    || costModel.data.digest !== derived.costModelDigest) {
    return { ok: false, stage: "envelope", reason: "ENVELOPE_INVALID" };
  }
  const tariffObservedAt = Date.parse(tariff.data.observedAtUtc);
  const tariffFreshUntil = tariffObservedAt + input.pricing.maxTariffAgeMs;
  const tariffFreshUntilUtc = Number.isFinite(tariffFreshUntil) && tariffFreshUntil <= 8_640_000_000_000_000
    ? new Date(tariffFreshUntil).toISOString() : tariff.data.validUntilUtc;
  const reservation = reserveUsageWithTariffV1({
    ...input.pricing,
    tariff: tariff.data,
    chargeRules: rules.data,
    expectedUsageBoundsDigest: usageBoundsDigest,
    usageBoundsPerDispatch: derived.usageBoundsPerDispatch,
    attemptMax: input.attemptMax,
    dispatchesPerAttempt: input.dispatchesPerAttempt,
  });
  if (!reservation.ok) return { ok: false, stage: "tariff_bound", reason: reservation.reason };

  const usageEvidenceByKey = new Map(derived.usageEvidence.map((item) => [
    `${item.canonicalCategory}\u0000${item.scope}\u0000${item.unit}`, item,
  ]));
  const body = {
    schemaVersion: 2 as const,
    assurance: "conservative_tariff_bound_from_empirical_fit" as const,
    planDigest: plan.digest,
    optionId: input.optionId,
    nodeId: node.id,
    mode: input.mode,
    lane: input.lane,
    deploymentRevisionId: input.usage.deploymentRevisionId,
    routeRevision: input.usage.routeRevision,
    adapterRevision: input.usage.adapterRevision,
    routeBindingDigest,
    evaluatedAtUtc: input.usage.nowUtc,
    tariffObservedAtUtc: tariff.data.observedAtUtc,
    maxTariffAgeMs: input.pricing.maxTariffAgeMs,
    dispatchMustFinishByUtc: input.usage.dispatchMustFinishByUtc,
    validUntilUtc: earliestIso([
      input.catalogValidUntilUtc,
      fitValidUntilUtc,
      costModel.data.validUntilUtc,
      tariff.data.validUntilUtc,
      tariffFreshUntilUtc,
    ]),
    tariffRevisionId: reservation.tariffId,
    tariffDigest: reservation.tariffDigest,
    billingRouteDigest: reservation.billingRouteDigest,
    chargeRulesDigest: reservation.chargeRulesDigest,
    catalogSnapshotId: derived.catalogSnapshotId,
    costModelRevision: derived.costModelRevision,
    costModelDigest: derived.costModelDigest,
    tokenFitEvidenceDigest: derived.tokenFitEvidenceDigest,
    usageBoundsDigest: reservation.usageBoundsDigest,
    usageBoundsPerDispatch: derived.usageBoundsPerDispatch,
    usageEvidence: derived.usageEvidence,
    attemptMax: reservation.attemptMax,
    dispatchesPerAttempt: reservation.dispatchesPerAttempt,
    maximumChargedDispatches: reservation.maximumChargedDispatches,
    currency: reservation.currency,
    upperBoundUsdMicros: reservation.upperMicros,
    components: reservation.components.map((component) => {
      const unitEvidence = usageEvidenceByKey.get(`${component.canonicalCategory}\u0000${component.scope}\u0000${unitForComponent(component.usageUnit, derived.usageBoundsPerDispatch, component.canonicalCategory, component.scope)}`);
      if (!unitEvidence) return null;
      return { ...component, unit: unitEvidence.unit };
    }),
  };
  if (body.components.some((component) => component === null)) return { ok: false, stage: "envelope", reason: "ENVELOPE_INVALID" };
  const envelope = sealRouteCostEnvelopeV2(body);
  const verifiedEnvelope = envelope ? verifyRouteCostEnvelopeV2(envelope) : null;
  if (!verifiedEnvelope || !RouteCostEnvelopeV2.safeParse(verifiedEnvelope).success) {
    return { ok: false, stage: "envelope", reason: "ENVELOPE_INVALID" };
  }
  return { ok: true, routeBindingDigest, usageBounds: derived, envelope: verifiedEnvelope };
}

function earliestIso(values: string[]): string {
  const parsed = values.map((value) => Date.parse(value));
  if (parsed.length === 0 || parsed.some((value) => !Number.isFinite(value))) return "";
  return new Date(Math.min(...parsed)).toISOString();
}

function unitForComponent(
  usageUnit: string,
  bounds: Array<{ canonicalCategory: string; scope: string; unit: string; unitsPerDispatchUpper: string }>,
  category: string,
  scope: string,
): string {
  const candidates = bounds.filter((item) => item.canonicalCategory === category && item.scope === scope);
  const matching = candidates.filter((item) => usageUnit === "compute_second"
    ? item.unit === "millisecond" || item.unit === "accelerator_millisecond"
    : usageUnit === "audio_second" ? item.unit === "audio_millisecond"
      : usageUnit === "image" ? item.unit === "image"
        : usageUnit === "request" ? item.unit === "request"
          : item.unit === "token");
  return matching.length === 1 ? matching[0]!.unit : "";
}
