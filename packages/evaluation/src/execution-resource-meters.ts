import { ProviderMeteredUsageV1 } from "@noitra/contracts/v1";
import { RouteCostEnvelopeV2, WorkByokBaselineCostEnvelopeV1 } from "@noitra/contracts/v2";
import {
  verifyProviderMeteredUsageReceiptV1,
  verifyRouteCostEnvelopeV2,
  verifyWorkByokBaselineCostEnvelopeV1,
} from "@noitra/execution";
import { z } from "zod";
import { ExactProviderCostReceiptV1 } from "./exact-provider-cost.js";
import { digestAggregatedUsageV1, verifyProviderUsageRouteCostEstimateV1 } from "./usage-pricing.js";

const MeterResultV1 = z.discriminatedUnion("status", [
  z.strictObject({
    schemaVersion: z.literal(1), status: z.literal("available"), attemptId: z.uuid(),
    usageDigest: z.string().regex(/^[0-9a-f]{64}$/), costEnvelopeDigest: z.string().regex(/^[0-9a-f]{64}$/),
    resources: z.strictObject({
      request: z.literal("1"), token: z.string().regex(/^(0|[1-9][0-9]{0,23})$/),
      computeMs: z.string().regex(/^(0|[1-9][0-9]{0,23})$/),
      providerExposureMicros: z.string().regex(/^(0|[1-9][0-9]{0,23})$/),
    }),
    providerExposureBasis: z.enum(["exact_provider_reported_request_cost", "tariff_upper_bound_internal_quota"]),
    providerCostUsdTicks: z.string().regex(/^(0|[1-9][0-9]{0,31})$/).nullable(),
  }),
  z.strictObject({
    schemaVersion: z.literal(1), status: z.literal("incomplete"), attemptId: z.uuid(),
    usageDigest: z.string().regex(/^[0-9a-f]{64}$/), costEnvelopeDigest: z.string().regex(/^[0-9a-f]{64}$/),
    missingResources: z.array(z.enum(["token", "compute_ms", "provider_exposure_micros"])).min(1).max(3),
  }),
]);

export type ExecutionResourceMeterV1 = z.infer<typeof MeterResultV1>;

/**
 * Derive internal per-attempt meters from a verified provider usage receipt.
 * This is a proposal only: it does not authenticate database origin, move a
 * hold, post a provider charge, or settle a parent reservation. The database
 * command must independently bind these facts to the attempt and allocations.
 */
export function deriveExecutionResourceMetersV1(input: {
  attemptId: string;
  providerUsage: unknown;
  costEnvelope: unknown;
  dispatchElapsedMs: string | null;
  costEstimate?: unknown;
  exactProviderCost?: unknown;
}): ExecutionResourceMeterV1 | null {
  if (!input || !z.uuid().safeParse(input.attemptId).success) return null;
  const usage = verifyProviderMeteredUsageReceiptV1(input.providerUsage);
  if (!usage || usage.attemptId !== input.attemptId) return null;

  const routeEnvelope = RouteCostEnvelopeV2.safeParse(input.costEnvelope);
  const baselineEnvelope = WorkByokBaselineCostEnvelopeV1.safeParse(input.costEnvelope);
  const verifiedRouteEnvelope = verifyRouteCostEnvelopeV2(input.costEnvelope);
  const verifiedBaselineEnvelope = verifyWorkByokBaselineCostEnvelopeV1(input.costEnvelope);
  const envelope = verifiedRouteEnvelope && routeEnvelope.success ? routeEnvelope.data
    : verifiedBaselineEnvelope && baselineEnvelope.success ? baselineEnvelope.data : null;
  if (!envelope) return null;
  const measuredAt = Date.parse(usage.measuredAtUtc);
  if (!Number.isFinite(measuredAt) || measuredAt < Date.parse(envelope.evaluatedAtUtc)
    || measuredAt > Date.parse(envelope.dispatchMustFinishByUtc)
    || measuredAt >= Date.parse(envelope.validUntilUtc)) return null;

  const estimate = input.costEstimate === undefined ? null
    : verifyProviderUsageRouteCostEstimateV1(input.costEstimate);
  const usageTotals = new Map<string, { canonicalCategory: string; scope: string; unit: string; amount: bigint }>();
  for (const item of usage.components) {
    const key = `${item.canonicalCategory}\u0000${item.scope}\u0000${item.unit}`;
    const current = usageTotals.get(key) ?? { canonicalCategory: item.canonicalCategory,
      scope: item.scope, unit: item.unit, amount: 0n };
    current.amount += BigInt(item.amount);
    if (current.amount > 10n ** 24n - 1n) return null;
    usageTotals.set(key, current);
  }
  const normalizedUsage = [...usageTotals.values()].map((item) => ({
    canonicalCategory: item.canonicalCategory, scope: item.scope, unit: item.unit, amount: item.amount.toString(),
  }));
  const normalizedUsageDigest = digestAggregatedUsageV1(normalizedUsage);
  const usageBounds = envelope.usageBoundsPerDispatch;
  const observedUsage = new Map(normalizedUsage.map((item) => [
    `${item.canonicalCategory}\u0000${item.scope}\u0000${item.unit}`, BigInt(item.amount),
  ]));
  const expectedUsageKeys = usageBounds.map((item) =>
    `${item.canonicalCategory}\u0000${item.scope}\u0000${item.unit}`);
  const observedUsageKeys = [...observedUsage.keys()].sort();
  if (expectedUsageKeys.length !== observedUsageKeys.length
    || expectedUsageKeys.some((key, index) => key !== observedUsageKeys[index])
    || usageBounds.some((bound) => (observedUsage.get(
      `${bound.canonicalCategory}\u0000${bound.scope}\u0000${bound.unit}`) ?? 0n) > BigInt(bound.unitsPerDispatchUpper))) {
    return null;
  }
  if (input.costEstimate !== undefined && (!estimate || estimate.attemptId !== input.attemptId
    || estimate.providerUsageDigest !== usage.digest || estimate.costEnvelopeDigest !== envelope.digest
    || estimate.usageDigest !== normalizedUsageDigest || estimate.measuredAtUtc !== usage.measuredAtUtc
    || estimate.estimate.measuredAtUtc !== usage.measuredAtUtc)) return null;

  const exactCost = input.exactProviderCost === undefined ? null
    : ExactProviderCostReceiptV1.safeParse(input.exactProviderCost);
  if (input.exactProviderCost !== undefined && (!exactCost?.success
    || exactCost.data.attemptId !== input.attemptId || exactCost.data.costEnvelopeDigest !== envelope.digest
    || exactCost.data.measuredAtUtc !== usage.measuredAtUtc)) return null;

  const missingResources: Array<"token" | "compute_ms" | "provider_exposure_micros"> = [];
  const supportedTokenCategories = new Set([
    "input_tokens", "cached_input_tokens", "cache_creation_input_tokens", "output_tokens", "reasoning_tokens",
  ]);
  const tokenComponents = usage.components.filter((item) => item.unit === "token"
    && item.canonicalCategory !== "provider_input_tokens_for_fit");
  if (tokenComponents.length === 0 || tokenComponents.some((item) => !supportedTokenCategories.has(item.canonicalCategory))) {
    missingResources.push("token");
  }
  const tokenUnits = tokenComponents.reduce((sum, item) => sum + BigInt(item.amount), 0n);
  if (tokenUnits.toString().length > 24) return null;

  // This is an internal dispatch-duration meter, supplied from database
  // timestamps. It is deliberately not described as provider compute usage.
  const dispatchElapsedMs = input.dispatchElapsedMs !== null
    && /^(0|[1-9][0-9]{0,23})$/.test(input.dispatchElapsedMs)
    ? BigInt(input.dispatchElapsedMs) : null;
  if (dispatchElapsedMs === null || dispatchElapsedMs.toString().length > 24) missingResources.push("compute_ms");

  let providerExposureMicros: bigint | null = null;
  let providerExposureBasis: "exact_provider_reported_request_cost" | "tariff_upper_bound_internal_quota" | null = null;
  let providerCostUsdTicks: string | null = null;
  if (exactCost?.success) {
    const ticks = BigInt(exactCost.data.providerCostUsdTicks);
    providerCostUsdTicks = ticks.toString();
    // xAI reports 10^-10 USD ticks. Round up when mapping to whole USD micros.
    providerExposureMicros = (ticks + 9_999n) / 10_000n;
    providerExposureBasis = "exact_provider_reported_request_cost";
  } else if (estimate) {
    providerExposureMicros = BigInt(estimate.estimate.upperMicros);
    providerExposureBasis = "tariff_upper_bound_internal_quota";
  } else {
    missingResources.push("provider_exposure_micros");
  }

  const costEnvelopeDigest = envelope.digest;
  if (missingResources.length > 0 || providerExposureMicros === null || providerExposureBasis === null) {
    return MeterResultV1.parse({ schemaVersion: 1, status: "incomplete", attemptId: input.attemptId,
      usageDigest: usage.digest, costEnvelopeDigest,
      missingResources: [...new Set(missingResources)].sort() });
  }

  const result = MeterResultV1.parse({
    schemaVersion: 1, status: "available", attemptId: input.attemptId,
    usageDigest: usage.digest, costEnvelopeDigest,
    resources: { request: "1", token: tokenUnits.toString(), computeMs: dispatchElapsedMs!.toString(),
      providerExposureMicros: providerExposureMicros.toString() },
    providerExposureBasis, providerCostUsdTicks,
  });
  return result;
}

