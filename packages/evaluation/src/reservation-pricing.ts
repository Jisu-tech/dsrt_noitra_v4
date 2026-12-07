import { digestJson } from "@noitra/admission";
import { TariffChargeRulesV1, TariffRevisionV1 } from "@noitra/contracts/v1";
import { z } from "zod";

const Digest = z.string().regex(/^[0-9a-f]{64}$/);
const Decimal = z.string().regex(/^(0|[1-9][0-9]{0,23})$/);
const UsageUpperBoundPerDispatchV1 = z.strictObject({
  canonicalCategory: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/),
  unit: z.enum(["token", "image", "audio_millisecond", "request", "byte", "millisecond", "accelerator_millisecond", "usd_microunit"]),
  scope: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/),
  unitsPerDispatchUpper: Decimal,
});

export type UsageUpperBoundPerDispatchV1 = z.infer<typeof UsageUpperBoundPerDispatchV1>;

export type ReserveUsageWithTariffInputV1 = {
  tariff: unknown;
  chargeRules: unknown;
  expectedTariffId: string;
  expectedDeploymentRevisionId: string;
  expectedBillingRouteDigest: string;
  nowUtc: string;
  dispatchMustFinishByUtc: string;
  maxTariffAgeMs: number;
  expectedUsageBoundsDigest: string;
  usageBoundsPerDispatch: unknown;
  attemptMax: number;
  dispatchesPerAttempt: number;
};

export type UsageReservationBoundErrorV1 =
  | "INPUT_INVALID"
  | "USAGE_BOUNDS_INVALID"
  | "TARIFF_INVALID"
  | "TARIFF_PIN_MISMATCH"
  | "TARIFF_NOT_CURRENT"
  | "TARIFF_TIME_UNKNOWN"
  | "CURRENCY_UNSUPPORTED"
  | "USAGE_CATEGORY_UNSUPPORTED"
  | "RATE_MISSING"
  | "RATE_AMBIGUOUS"
  | "CHARGE_RULES_INVALID"
  | "CHARGE_RULES_PIN_MISMATCH"
  | "CHARGE_RULE_MISSING"
  | "CHARGE_RULE_UNKNOWN"
  | "COST_BOUND_OVERFLOW";

export type UsageReservationBoundResultV1 =
  | { ok: false; reason: UsageReservationBoundErrorV1 }
  | {
    ok: true;
    schemaVersion: 1;
    status: "conservative_reservation_bound";
    tariffId: string;
    tariffDigest: string;
    chargeRulesDigest: string;
    deploymentRevisionId: string;
    billingRouteDigest: string;
    usageBoundsDigest: string;
    currency: "USD";
    attemptMax: number;
    dispatchesPerAttempt: number;
    maximumChargedDispatches: number;
    upperMicros: string;
    components: Array<{
      canonicalCategory: string;
      usageUnit: string;
      sku: string | null;
      scope: string;
      treatment: "independently_charged" | "included_in";
      includedInCategory: string | null;
      unitsPerDispatchUpper: string;
      upperMicrosPerDispatch: string;
      upperMicrosAcrossAllDispatches: string;
      evidenceObservationIds: string[];
    }>;
  };

/** Digest canonical, unique per-dispatch ceilings so they can be pinned by a quote or route input. */
export function digestUsageUpperBoundsV1(value: unknown): string | null {
  const canonical = canonicalUsageBounds(value);
  return canonical === null ? null : digestJson(canonical);
}

/**
 * Compute a route's conservative USD-microunit reservation component from per-dispatch usage
 * ceilings and an exactly pinned tariff. Rounding is upward per usage line and dispatch before
 * multiplying across every possible charged dispatch, so retries and repair calls stay covered.
 * The returned cost bound is not an invoice, an account reservation, or evidence of savings.
 */
export function reserveUsageWithTariffV1(input: ReserveUsageWithTariffInputV1): UsageReservationBoundResultV1 {
  if (!input || typeof input !== "object"
    || typeof input.expectedTariffId !== "string" || input.expectedTariffId.length === 0
    || typeof input.expectedDeploymentRevisionId !== "string" || input.expectedDeploymentRevisionId.length === 0
    || !Digest.safeParse(input.expectedBillingRouteDigest).success
    || !Digest.safeParse(input.expectedUsageBoundsDigest).success
    || !z.iso.datetime().safeParse(input.nowUtc).success
    || !z.iso.datetime().safeParse(input.dispatchMustFinishByUtc).success
    || !Number.isSafeInteger(input.maxTariffAgeMs) || input.maxTariffAgeMs < 0
    || !Number.isSafeInteger(input.attemptMax) || input.attemptMax < 1 || input.attemptMax > 100
    || !Number.isSafeInteger(input.dispatchesPerAttempt) || input.dispatchesPerAttempt < 1 || input.dispatchesPerAttempt > 100) {
    return { ok: false, reason: "INPUT_INVALID" };
  }

  const tariffResult = TariffRevisionV1.safeParse(input.tariff);
  if (!tariffResult.success) return { ok: false, reason: "TARIFF_INVALID" };
  const tariff = tariffResult.data;
  const { digest, ...tariffBody } = tariff;
  if (digestJson(tariffBody) !== digest || tariff.state !== "active" || tariff.certainty === "unknown") {
    return { ok: false, reason: "TARIFF_INVALID" };
  }
  if (tariff.id !== input.expectedTariffId || tariff.deploymentRevisionId !== input.expectedDeploymentRevisionId
    || tariff.billingRouteDigest !== input.expectedBillingRouteDigest) return { ok: false, reason: "TARIFF_PIN_MISMATCH" };
  const chargeRulesResult = TariffChargeRulesV1.safeParse(input.chargeRules);
  if (!chargeRulesResult.success) return { ok: false, reason: "CHARGE_RULES_INVALID" };
  const chargeRules = chargeRulesResult.data;
  const { digest: chargeRulesDigest, ...chargeRulesBody } = chargeRules;
  if (digestJson(chargeRulesBody) !== chargeRulesDigest) return { ok: false, reason: "CHARGE_RULES_INVALID" };
  if (chargeRules.tariffId !== tariff.id || chargeRulesDigest !== tariff.chargeRulesDigest) {
    return { ok: false, reason: "CHARGE_RULES_PIN_MISMATCH" };
  }
  const tariffSources = new Set(tariff.sourceObservationIds);
  if (chargeRules.rules.some((rule) => rule.evidenceObservationIds.some((id) => !tariffSources.has(id)))) {
    return { ok: false, reason: "CHARGE_RULES_INVALID" };
  }

  const now = Date.parse(input.nowUtc);
  const finishBy = Date.parse(input.dispatchMustFinishByUtc);
  const observedAt = Date.parse(tariff.observedAtUtc);
  const validUntil = Date.parse(tariff.validUntilUtc);
  if (now < observedAt || now >= validUntil || finishBy < now || finishBy >= validUntil
    || now - observedAt > input.maxTariffAgeMs) return { ok: false, reason: "TARIFF_NOT_CURRENT" };
  const effective = tariff.effectiveTime;
  if (effective.precision === "unknown") return { ok: false, reason: "TARIFF_TIME_UNKNOWN" };
  if (effective.precision === "instant") {
    if ((effective.fromUtc !== null && now < Date.parse(effective.fromUtc))
      || (effective.toUtc !== null && finishBy >= Date.parse(effective.toUtc))) return { ok: false, reason: "TARIFF_NOT_CURRENT" };
  } else {
    const nowDate = new Date(now).toISOString().slice(0, 10);
    const finishDate = new Date(finishBy).toISOString().slice(0, 10);
    if ((effective.fromDate !== null && nowDate < effective.fromDate)
      || (effective.toDate !== null && finishDate >= effective.toDate)) return { ok: false, reason: "TARIFF_NOT_CURRENT" };
  }

  const bounds = canonicalUsageBounds(input.usageBoundsPerDispatch);
  if (bounds === null || digestJson(bounds) !== input.expectedUsageBoundsDigest) return { ok: false, reason: "USAGE_BOUNDS_INVALID" };
  const boundByKey = new Map(bounds.map((bound) => [`${bound.canonicalCategory}\u0000${bound.scope}\u0000${bound.unit}`, bound]));
  const ruleByKey = new Map(chargeRules.rules.map((rule) => [`${rule.canonicalCategory}\u0000${rule.scope}\u0000${rule.unit}`, rule]));
  if (boundByKey.size !== ruleByKey.size || [...boundByKey.keys()].some((key) => !ruleByKey.has(key))) {
    return { ok: false, reason: "CHARGE_RULE_MISSING" };
  }
  for (const rule of chargeRules.rules) {
    if (rule.treatment.kind === "unknown") return { ok: false, reason: "CHARGE_RULE_UNKNOWN" };
    if (rule.treatment.kind !== "included_in") continue;
    const parentKey = `${rule.treatment.category}\u0000${rule.treatment.scope}\u0000${rule.treatment.unit}`;
    const child = boundByKey.get(`${rule.canonicalCategory}\u0000${rule.scope}\u0000${rule.unit}`);
    const parent = boundByKey.get(parentKey);
    if (!child || !parent || child.unit !== parent.unit || BigInt(child.unitsPerDispatchUpper) > BigInt(parent.unitsPerDispatchUpper)) {
      return { ok: false, reason: "USAGE_BOUNDS_INVALID" };
    }
  }

  const maximumChargedDispatches = input.attemptMax * input.dispatchesPerAttempt;
  const components: Extract<UsageReservationBoundResultV1, { ok: true }>["components"] = [];
  let total = 0n;
  for (const item of bounds) {
    const mapped = usageUnitFor(item.canonicalCategory, item.unit);
    if (mapped === null) return { ok: false, reason: "USAGE_CATEGORY_UNSUPPORTED" };
    const rule = ruleByKey.get(`${item.canonicalCategory}\u0000${item.scope}\u0000${item.unit}`)!;
    const treatment = rule.treatment;
    if (treatment.kind === "unknown") return { ok: false, reason: "CHARGE_RULE_UNKNOWN" };
    if (treatment.kind === "included_in") {
      components.push({
        canonicalCategory: item.canonicalCategory,
        usageUnit: mapped.usageUnit,
        sku: null,
        scope: item.scope,
        treatment: "included_in",
        includedInCategory: treatment.category,
        unitsPerDispatchUpper: item.unitsPerDispatchUpper,
        upperMicrosPerDispatch: "0",
        upperMicrosAcrossAllDispatches: "0",
        evidenceObservationIds: [...rule.evidenceObservationIds],
      });
      continue;
    }
    if (treatment.usageUnit !== mapped.usageUnit) return { ok: false, reason: "CHARGE_RULES_INVALID" };
    const rates = tariff.rates.filter((rate) => rate.usageUnit === treatment.usageUnit && rate.sku === treatment.sku);
    if (rates.length === 0) return { ok: false, reason: "RATE_MISSING" };
    if (rates.length !== 1) return { ok: false, reason: "RATE_AMBIGUOUS" };
    const rate = rates[0]!;
    if (rate.currency !== "USD") return { ok: false, reason: "CURRENCY_UNSUPPORTED" };
    const denominator = BigInt(rate.unitDenominator) * BigInt(mapped.denominatorScale);
    const numerator = BigInt(item.unitsPerDispatchUpper) * BigInt(rate.upperMicrosNumerator);
    const perDispatch = (numerator + denominator - 1n) / denominator;
    const acrossDispatches = perDispatch * BigInt(maximumChargedDispatches);
    total += acrossDispatches;
    if (perDispatch.toString().length > 24 || acrossDispatches.toString().length > 24 || total.toString().length > 24) {
      return { ok: false, reason: "COST_BOUND_OVERFLOW" };
    }
    components.push({
      canonicalCategory: item.canonicalCategory,
      usageUnit: mapped.usageUnit,
      sku: rate.sku,
      scope: item.scope,
      treatment: "independently_charged",
      includedInCategory: null,
      unitsPerDispatchUpper: item.unitsPerDispatchUpper,
      upperMicrosPerDispatch: perDispatch.toString(),
      upperMicrosAcrossAllDispatches: acrossDispatches.toString(),
      evidenceObservationIds: [...new Set([...rule.evidenceObservationIds, rate.evidenceObservationId])].sort(),
    });
  }

  return {
    ok: true,
    schemaVersion: 1,
    status: "conservative_reservation_bound",
    tariffId: tariff.id,
    tariffDigest: digest,
    chargeRulesDigest,
    deploymentRevisionId: tariff.deploymentRevisionId,
    billingRouteDigest: tariff.billingRouteDigest,
    usageBoundsDigest: input.expectedUsageBoundsDigest,
    currency: "USD",
    attemptMax: input.attemptMax,
    dispatchesPerAttempt: input.dispatchesPerAttempt,
    maximumChargedDispatches,
    upperMicros: total.toString(),
    components,
  };
}

function canonicalUsageBounds(value: unknown): UsageUpperBoundPerDispatchV1[] | null {
  const parsed = z.array(UsageUpperBoundPerDispatchV1).min(1).max(64).safeParse(value);
  if (!parsed.success) return null;
  const bounds = [...parsed.data].sort((a, b) => {
    const left = `${a.canonicalCategory}\u0000${a.scope}\u0000${a.unit}`;
    const right = `${b.canonicalCategory}\u0000${b.scope}\u0000${b.unit}`;
    return left < right ? -1 : left > right ? 1 : 0;
  });
  const keys = bounds.map((item) => `${item.canonicalCategory}\u0000${item.scope}\u0000${item.unit}`);
  return new Set(keys).size === keys.length ? bounds : null;
}

function usageUnitFor(category: string, unit: UsageUpperBoundPerDispatchV1["unit"]): { usageUnit: string; denominatorScale: number } | null {
  switch (category) {
    case "input_tokens": return unit === "token" ? { usageUnit: "input_token", denominatorScale: 1 } : null;
    case "cached_input_tokens": return unit === "token" ? { usageUnit: "cached_input_token", denominatorScale: 1 } : null;
    case "output_tokens": return unit === "token" ? { usageUnit: "output_token", denominatorScale: 1 } : null;
    case "reasoning_tokens": return unit === "token" ? { usageUnit: "reasoning_token", denominatorScale: 1 } : null;
    case "image_count": return unit === "image" ? { usageUnit: "image", denominatorScale: 1 } : null;
    case "request_count": return unit === "request" ? { usageUnit: "request", denominatorScale: 1 } : null;
    case "tool_call_count": return unit === "request" ? { usageUnit: "tool_call", denominatorScale: 1 } : null;
    case "audio_milliseconds": return unit === "audio_millisecond" ? { usageUnit: "audio_second", denominatorScale: 1_000 } : null;
    case "compute_milliseconds": return unit === "accelerator_millisecond" ? { usageUnit: "compute_second", denominatorScale: 1_000 } : null;
    default: return null;
  }
}
