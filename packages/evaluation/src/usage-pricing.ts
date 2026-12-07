import { digestJson } from "@noitra/admission";
import { TariffChargeRulesV1, TariffRevisionV1 } from "@noitra/contracts/v1";
import { RouteCostEnvelopeV2 } from "@noitra/contracts/v2";
import { verifyExecutionRequestProofV1, verifyProviderMeteredUsageReceiptV1, verifyRouteCostEnvelopeV2 } from "@noitra/execution";
import { z } from "zod";
import { digestUsageUpperBoundsV1 } from "./reservation-pricing.js";

const Digest = /^[0-9a-f]{64}$/;

export type AggregatedProviderUsageV1 = {
  canonicalCategory: string;
  unit: "token" | "image" | "audio_millisecond" | "request" | "byte" | "millisecond" | "accelerator_millisecond" | "usd_microunit" | "usd_tick";
  scope: string;
  amount: string;
};

export type UsageTariffEstimateErrorV1 =
  | "INPUT_INVALID"
  | "USAGE_INVALID"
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
  | "CHARGE_RULE_UNKNOWN";

export type UsageTariffEstimateResultV1 =
  | { ok: false; reason: UsageTariffEstimateErrorV1 }
  | {
    ok: true;
    schemaVersion: 1;
    status: "bounded_estimate";
    tariffId: string;
    tariffDigest: string;
    chargeRulesDigest: string;
    deploymentRevisionId: string;
    billingRouteDigest: string;
    measuredAtUtc: string;
    usageDigest: string;
    currency: "USD";
    lowerMicros: string;
    upperMicros: string;
    components: Array<{
      usageUnit: string;
      sku: string | null;
      scope: string;
      treatment: "independently_charged" | "included_in";
      includedInCategory: string | null;
      quantity: string;
      lowerMicros: string;
      upperMicros: string;
      evidenceObservationIds: string[];
    }>;
  };

export type UsageTariffEstimateInputV1 = {
  tariff: unknown;
  chargeRules: unknown;
  expectedTariffId: string;
  expectedDeploymentRevisionId: string;
  expectedBillingRouteDigest: string;
  measuredAtUtc: string;
  maxTariffAgeMs: number;
  expectedUsageDigest: string;
  usage: unknown;
};

/** Digest normalized aggregate usage independent of input ordering. */
export function digestAggregatedUsageV1(value: unknown): string | null {
  const canonical = canonicalUsage(value);
  return canonical?.digest ?? null;
}

/**
 * Price already-reconciled usage with a digest-valid, route-pinned tariff. This returns conservative
 * USD-microunit bounds only; it is not a provider invoice, a cost posting, or proof of savings.
 */
export function estimateUsageWithTariffV1(input: UsageTariffEstimateInputV1): UsageTariffEstimateResultV1 {
  if (!input || typeof input !== "object"
    || typeof input.expectedTariffId !== "string" || input.expectedTariffId.length === 0
    || typeof input.expectedDeploymentRevisionId !== "string" || input.expectedDeploymentRevisionId.length === 0
    || !Digest.test(input.expectedBillingRouteDigest) || !Digest.test(input.expectedUsageDigest)
    || !Number.isSafeInteger(input.maxTariffAgeMs) || input.maxTariffAgeMs < 0
    || !z.iso.datetime().safeParse(input.measuredAtUtc).success) {
    return { ok: false, reason: "INPUT_INVALID" };
  }

  const tariffResult = TariffRevisionV1.safeParse(input.tariff);
  if (!tariffResult.success) return { ok: false, reason: "TARIFF_INVALID" };
  const tariff = tariffResult.data;
  const { digest, ...tariffBody } = tariff;
  if (digestJson(tariffBody) !== digest) return { ok: false, reason: "TARIFF_INVALID" };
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

  const measuredAt = Date.parse(input.measuredAtUtc);
  const observedAt = Date.parse(tariff.observedAtUtc);
  if (tariff.state !== "active" || measuredAt < observedAt || measuredAt >= Date.parse(tariff.validUntilUtc)
    || measuredAt - observedAt > input.maxTariffAgeMs) {
    return { ok: false, reason: "TARIFF_NOT_CURRENT" };
  }
  const effective = tariff.effectiveTime;
  if (effective.precision === "unknown") return { ok: false, reason: "TARIFF_TIME_UNKNOWN" };
  if (effective.precision === "instant") {
    if ((effective.fromUtc !== null && measuredAt < Date.parse(effective.fromUtc))
      || (effective.toUtc !== null && measuredAt >= Date.parse(effective.toUtc))) return { ok: false, reason: "TARIFF_NOT_CURRENT" };
  } else if (effective.precision === "day") {
    const measuredDate = new Date(measuredAt).toISOString().slice(0, 10);
    if ((effective.fromDate !== null && measuredDate < effective.fromDate)
      || (effective.toDate !== null && measuredDate >= effective.toDate)) return { ok: false, reason: "TARIFF_NOT_CURRENT" };
  } else {
    return { ok: false, reason: "TARIFF_TIME_UNKNOWN" };
  }

  if (tariff.certainty === "unknown") return { ok: false, reason: "RATE_MISSING" };
  const canonical = canonicalUsage(input.usage);
  if (!canonical || canonical.digest !== input.expectedUsageDigest) return { ok: false, reason: "USAGE_INVALID" };
  const usage = canonical.items;

  const components: NonNullable<Extract<UsageTariffEstimateResultV1, { ok: true }>["components"]> = [];
  let lowerTotal = 0n;
  let upperTotal = 0n;
  const usageByKey = new Map(usage.map((item) => [`${item.canonicalCategory}\u0000${item.scope}\u0000${item.unit}`, item]));
  const ruleByKey = new Map(chargeRules.rules.map((rule) => [`${rule.canonicalCategory}\u0000${rule.scope}\u0000${rule.unit}`, rule]));
  for (const item of usage) {
    const mappedUnit = usageUnitFor(item.canonicalCategory, item.unit);
    if (mappedUnit === null) return { ok: false, reason: "USAGE_CATEGORY_UNSUPPORTED" };
    const rule = ruleByKey.get(`${item.canonicalCategory}\u0000${item.scope}\u0000${item.unit}`);
    if (!rule) return { ok: false, reason: "CHARGE_RULE_MISSING" };
    const treatment = rule.treatment;
    if (treatment.kind === "unknown") return { ok: false, reason: "CHARGE_RULE_UNKNOWN" };
    const { usageUnit, denominatorScale } = mappedUnit;
    const quantity = BigInt(item.amount);
    if (treatment.kind === "included_in") {
      const parent = usageByKey.get(`${treatment.category}\u0000${treatment.scope}\u0000${treatment.unit}`);
      if (!parent || parent.unit !== item.unit || BigInt(parent.amount) < quantity) return { ok: false, reason: "USAGE_INVALID" };
      components.push({ usageUnit, sku: null, scope: item.scope, treatment: "included_in", includedInCategory: treatment.category,
        quantity: item.amount, lowerMicros: "0", upperMicros: "0", evidenceObservationIds: [...rule.evidenceObservationIds] });
      continue;
    }
    if (treatment.usageUnit !== usageUnit) return { ok: false, reason: "CHARGE_RULES_INVALID" };
    if (quantity === 0n) continue;
    const matches = tariff.rates.filter((rate) => rate.usageUnit === treatment.usageUnit && rate.sku === treatment.sku);
    if (matches.length === 0) return { ok: false, reason: "RATE_MISSING" };
    if (matches.length !== 1) return { ok: false, reason: "RATE_AMBIGUOUS" };
    const rate = matches[0]!;
    if (rate.currency !== "USD") return { ok: false, reason: "CURRENCY_UNSUPPORTED" };
    const denominator = BigInt(rate.unitDenominator) * BigInt(denominatorScale);
    const lowerNumerator = quantity * BigInt(rate.lowerMicrosNumerator);
    const upperNumerator = quantity * BigInt(rate.upperMicrosNumerator);
    const lower = lowerNumerator / denominator;
    const upper = (upperNumerator + denominator - 1n) / denominator;
    lowerTotal += lower;
    upperTotal += upper;
    components.push({ usageUnit, sku: rate.sku, scope: item.scope, treatment: "independently_charged", includedInCategory: null,
      quantity: item.amount, lowerMicros: lower.toString(), upperMicros: upper.toString(),
      evidenceObservationIds: [...new Set([...rule.evidenceObservationIds, rate.evidenceObservationId])].sort() });
  }

  return {
    ok: true,
    schemaVersion: 1,
    status: "bounded_estimate",
    tariffId: tariff.id,
    tariffDigest: digest,
    chargeRulesDigest,
    deploymentRevisionId: tariff.deploymentRevisionId,
    billingRouteDigest: tariff.billingRouteDigest,
    measuredAtUtc: input.measuredAtUtc,
    usageDigest: input.expectedUsageDigest,
    currency: "USD",
    lowerMicros: lowerTotal.toString(),
    upperMicros: upperTotal.toString(),
    components: components.sort((a, b) => a.usageUnit < b.usageUnit ? -1 : a.usageUnit > b.usageUnit ? 1
      : (a.sku ?? "") < (b.sku ?? "") ? -1 : (a.sku ?? "") > (b.sku ?? "") ? 1 : 0),
  };
}

export type ProviderUsageRouteCostEstimateV1 = {
  schemaVersion: 1;
  status: "bounded_estimate_within_route_reservation";
  assurance: "content_free_provider_usage_x_pinned_tariff_bounds";
  attemptId: string;
  routeBindingDigest: string;
  costEnvelopeDigest: string;
  providerUsageDigest: string;
  usageDigest: string;
  measuredAtUtc: string;
  reservationUpperMicros: string;
  estimate: Extract<UsageTariffEstimateResultV1, { ok: true }>;
  digest: string;
};

export type ProviderUsageRouteCostEstimateErrorV1 =
  | "INPUT_INVALID" | "REQUEST_PROOF_INVALID" | "USAGE_RECEIPT_INVALID" | "COST_ENVELOPE_INVALID"
  | "COST_ENVELOPE_TIME_INVALID" | "CURRENCY_UNSUPPORTED" | "USAGE_BOUNDS_DIGEST_INVALID"
  | "REQUEST_SCOPE_MISMATCH"
  | "USAGE_VECTOR_MISMATCH" | "USAGE_EXCEEDS_ROUTE_BOUND"
  | UsageTariffEstimateErrorV1 | "ESTIMATE_EXCEEDS_ROUTE_RESERVATION" | "ESTIMATE_RECEIPT_INVALID";

const Micros = z.string().regex(/^(0|[1-9][0-9]{0,23})$/);
const EstimateComponentV1 = z.strictObject({
  usageUnit: z.enum(["input_token", "output_token", "cached_input_token", "reasoning_token", "image", "audio_second", "request", "tool_call", "compute_second"]),
  sku: z.string().min(1).max(128).nullable(), scope: z.string().min(1).max(128),
  treatment: z.enum(["independently_charged", "included_in"]), includedInCategory: z.string().min(1).max(128).nullable(),
  quantity: Micros, lowerMicros: Micros, upperMicros: Micros,
  evidenceObservationIds: z.array(z.uuid()).max(100_000),
});
const ProviderUsageRouteCostEstimateBodyV1 = z.strictObject({
  schemaVersion: z.literal(1),
  status: z.literal("bounded_estimate_within_route_reservation"),
  assurance: z.literal("content_free_provider_usage_x_pinned_tariff_bounds"),
  attemptId: z.uuid(), routeBindingDigest: z.string().regex(/^[0-9a-f]{64}$/),
  costEnvelopeDigest: z.string().regex(/^[0-9a-f]{64}$/), providerUsageDigest: z.string().regex(/^[0-9a-f]{64}$/),
  usageDigest: z.string().regex(/^[0-9a-f]{64}$/), measuredAtUtc: z.iso.datetime(), reservationUpperMicros: Micros,
  estimate: z.strictObject({
    ok: z.literal(true), schemaVersion: z.literal(1), status: z.literal("bounded_estimate"),
    tariffId: z.uuid(), tariffDigest: z.string().regex(/^[0-9a-f]{64}$/),
    chargeRulesDigest: z.string().regex(/^[0-9a-f]{64}$/), deploymentRevisionId: z.uuid(),
    billingRouteDigest: z.string().regex(/^[0-9a-f]{64}$/), measuredAtUtc: z.iso.datetime(),
    usageDigest: z.string().regex(/^[0-9a-f]{64}$/), currency: z.literal("USD"),
    lowerMicros: Micros, upperMicros: Micros, components: z.array(EstimateComponentV1).max(64),
  }),
});
const ProviderUsageRouteCostEstimateReceiptV1 = z.strictObject({
  ...ProviderUsageRouteCostEstimateBodyV1.shape, digest: z.string().regex(/^[0-9a-f]{64}$/),
}).superRefine((value, context) => {
  const body = { ...value } as Record<string, unknown>;
  delete body.digest;
  const lowerTotal = value.estimate.components.filter((item) => item.treatment === "independently_charged")
    .reduce((sum, item) => sum + BigInt(item.lowerMicros), 0n);
  const upperTotal = value.estimate.components.filter((item) => item.treatment === "independently_charged")
    .reduce((sum, item) => sum + BigInt(item.upperMicros), 0n);
  if (digestJson(body) !== value.digest || value.estimate.measuredAtUtc !== value.measuredAtUtc
    || value.estimate.usageDigest !== value.usageDigest
    || BigInt(value.estimate.lowerMicros) !== lowerTotal || BigInt(value.estimate.upperMicros) !== upperTotal
    || BigInt(value.estimate.lowerMicros) > BigInt(value.estimate.upperMicros)
    || BigInt(value.estimate.upperMicros) > BigInt(value.reservationUpperMicros)) {
    context.addIssue({ code: "custom", path: ["digest"], message: "Provider estimate receipt digest, totals, or reservation check is inconsistent." });
  }
});

export function verifyProviderUsageRouteCostEstimateV1(value: unknown): ProviderUsageRouteCostEstimateV1 | null {
  const parsed = ProviderUsageRouteCostEstimateReceiptV1.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/**
 * Reprice one completed provider attempt against the exact calibrated route envelope.
 * Callers must source all three receipts from authenticated worker/database readers;
 * self-consistent digests alone do not authenticate their origin.
 */
export function estimateProviderUsageAgainstRouteCostEnvelopeV2(input: {
  requestProof: unknown;
  providerUsage: unknown;
  costEnvelope: unknown;
  tariff: unknown;
  chargeRules: unknown;
  measuredAtUtc: string;
}): { ok: true; estimate: ProviderUsageRouteCostEstimateV1 }
  | { ok: false; reason: ProviderUsageRouteCostEstimateErrorV1 } {
  if (!input || typeof input !== "object" || !z.iso.datetime().safeParse(input.measuredAtUtc).success) {
    return { ok: false, reason: "INPUT_INVALID" };
  }
  const proof = verifyExecutionRequestProofV1(input.requestProof);
  if (!proof) return { ok: false, reason: "REQUEST_PROOF_INVALID" };
  const usage = verifyProviderMeteredUsageReceiptV1(input.providerUsage);
  if (!usage) return { ok: false, reason: "USAGE_RECEIPT_INVALID" };
  if (usage.measuredAtUtc !== input.measuredAtUtc) return { ok: false, reason: "USAGE_RECEIPT_INVALID" };
  const envelope = verifyRouteCostEnvelopeV2(input.costEnvelope);
  if (!envelope) return { ok: false, reason: "COST_ENVELOPE_INVALID" };
  const parsedEnvelope = RouteCostEnvelopeV2.safeParse(envelope);
  if (!parsedEnvelope.success) return { ok: false, reason: "COST_ENVELOPE_INVALID" };
  const route = parsedEnvelope.data;
  const measuredAt = Date.parse(input.measuredAtUtc);
  if (route.dispatchesPerAttempt !== 1 || measuredAt < Date.parse(route.evaluatedAtUtc)
    || measuredAt > Date.parse(route.dispatchMustFinishByUtc) || measuredAt >= Date.parse(route.validUntilUtc)) {
    return { ok: false, reason: "COST_ENVELOPE_TIME_INVALID" };
  }
  if (proof.attemptId !== usage.attemptId || proof.nodeId !== route.nodeId
    || proof.adapterRevision !== route.adapterRevision || proof.deploymentRevisionId !== route.deploymentRevisionId
    || proof.routeBindingDigest !== route.routeBindingDigest
    || measuredAt < Date.parse(proof.createdAtUtc) || measuredAt > Date.parse(proof.deadlineUtc)
    || proof.deadlineUtc !== route.dispatchMustFinishByUtc) {
    return { ok: false, reason: "REQUEST_SCOPE_MISMATCH" };
  }
  if (route.currency !== "USD") return { ok: false, reason: "CURRENCY_UNSUPPORTED" };
  if (route.usageBoundsDigest !== digestUsageUpperBoundsV1(route.usageBoundsPerDispatch)) {
    return { ok: false, reason: "USAGE_BOUNDS_DIGEST_INVALID" };
  }

  const totals = new Map<string, { canonicalCategory: string; scope: string; unit: AggregatedProviderUsageV1["unit"]; amount: bigint }>();
  for (const component of usage.components) {
    const key = `${component.canonicalCategory}\u0000${component.scope}\u0000${component.unit}`;
    const current = totals.get(key) ?? { canonicalCategory: component.canonicalCategory, scope: component.scope,
      unit: component.unit, amount: 0n };
    current.amount += BigInt(component.amount);
    if (current.amount > 10n ** 24n - 1n) return { ok: false, reason: "USAGE_RECEIPT_INVALID" };
    totals.set(key, current);
  }
  const usageVector = [...totals.values()].sort((a, b) => {
    const left = `${a.canonicalCategory}\u0000${a.scope}\u0000${a.unit}`;
    const right = `${b.canonicalCategory}\u0000${b.scope}\u0000${b.unit}`;
    return left < right ? -1 : left > right ? 1 : 0;
  }).map((item) => ({ ...item, amount: item.amount.toString() }));
  const expectedKeys = route.usageBoundsPerDispatch.map((item) => `${item.canonicalCategory}\u0000${item.scope}\u0000${item.unit}`);
  const observedKeys = usageVector.map((item) => `${item.canonicalCategory}\u0000${item.scope}\u0000${item.unit}`);
  if (expectedKeys.length !== observedKeys.length || expectedKeys.some((key, index) => key !== observedKeys[index])) {
    return { ok: false, reason: "USAGE_VECTOR_MISMATCH" };
  }
  if (usageVector.some((item, index) => BigInt(item.amount) > BigInt(route.usageBoundsPerDispatch[index]!.unitsPerDispatchUpper))) {
    return { ok: false, reason: "USAGE_EXCEEDS_ROUTE_BOUND" };
  }
  const usageDigest = digestAggregatedUsageV1(usageVector);
  if (!usageDigest) return { ok: false, reason: "USAGE_RECEIPT_INVALID" };
  const priced = estimateUsageWithTariffV1({
    tariff: input.tariff,
    chargeRules: input.chargeRules,
    expectedTariffId: route.tariffRevisionId,
    expectedDeploymentRevisionId: route.deploymentRevisionId,
    expectedBillingRouteDigest: route.billingRouteDigest,
    measuredAtUtc: input.measuredAtUtc,
    maxTariffAgeMs: route.maxTariffAgeMs,
    expectedUsageDigest: usageDigest,
    usage: usageVector,
  });
  if (!priced.ok) return { ok: false, reason: priced.reason };
  const reservationUpper = route.components.filter((component) => component.treatment === "independently_charged")
    .reduce((sum, component) => sum + BigInt(component.upperMicrosPerDispatch), 0n);
  if (BigInt(priced.upperMicros) > reservationUpper) {
    return { ok: false, reason: "ESTIMATE_EXCEEDS_ROUTE_RESERVATION" };
  }
  const body = {
    schemaVersion: 1 as const,
    status: "bounded_estimate_within_route_reservation" as const,
    assurance: "content_free_provider_usage_x_pinned_tariff_bounds" as const,
    attemptId: usage.attemptId,
    routeBindingDigest: route.routeBindingDigest,
    costEnvelopeDigest: route.digest,
    providerUsageDigest: usage.digest,
    usageDigest,
    measuredAtUtc: input.measuredAtUtc,
    reservationUpperMicros: reservationUpper.toString(),
    estimate: priced,
  };
  const receipt = verifyProviderUsageRouteCostEstimateV1({ ...body, digest: digestJson(body) });
  if (!receipt) return { ok: false, reason: "ESTIMATE_RECEIPT_INVALID" };
  return { ok: true, estimate: receipt };
}

function isAggregatedUsage(value: unknown): value is AggregatedProviderUsageV1 {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  return typeof item.canonicalCategory === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(item.canonicalCategory)
    && typeof item.scope === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(item.scope)
    && ["token", "image", "audio_millisecond", "request", "byte", "millisecond", "accelerator_millisecond", "usd_microunit", "usd_tick"].includes(String(item.unit))
    && typeof item.amount === "string" && /^(0|[1-9][0-9]{0,23})$/.test(item.amount);
}

function canonicalUsage(value: unknown): { items: AggregatedProviderUsageV1[]; digest: string } | null {
  if (!Array.isArray(value) || value.length < 1 || value.length > 64 || !value.every(isAggregatedUsage)) return null;
  const keys = value.map((item) => `${item.canonicalCategory}\u0000${item.scope}\u0000${item.unit}`);
  if (new Set(keys).size !== keys.length) return null;
  const items = [...value].sort((a, b) => {
    const left = `${a.canonicalCategory}\u0000${a.scope}\u0000${a.unit}`;
    const right = `${b.canonicalCategory}\u0000${b.scope}\u0000${b.unit}`;
    return left < right ? -1 : left > right ? 1 : 0;
  });
  return { items, digest: digestJson(items) };
}

function usageUnitFor(category: string, unit: AggregatedProviderUsageV1["unit"]): { usageUnit: string; denominatorScale: number } | null {
  switch (category) {
    case "input_tokens": return unit === "token" ? { usageUnit: "input_token", denominatorScale: 1 } : null;
    case "cached_input_tokens": return unit === "token" ? { usageUnit: "cached_input_token", denominatorScale: 1 } : null;
    case "output_tokens": return unit === "token" ? { usageUnit: "output_token", denominatorScale: 1 } : null;
    case "reasoning_tokens": return unit === "token" ? { usageUnit: "reasoning_token", denominatorScale: 1 } : null;
    case "image_count": return unit === "image" ? { usageUnit: "image", denominatorScale: 1 } : null;
    case "request_count": return unit === "request" ? { usageUnit: "request", denominatorScale: 1 } : null;
    case "audio_milliseconds": return unit === "audio_millisecond" ? { usageUnit: "audio_second", denominatorScale: 1_000 } : null;
    case "compute_milliseconds": return unit === "accelerator_millisecond" ? { usageUnit: "compute_second", denominatorScale: 1_000 } : null;
    default: return null;
  }
}
