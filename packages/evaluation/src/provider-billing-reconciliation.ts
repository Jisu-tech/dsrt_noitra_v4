import { canonicalJson, digestJson } from "@noitra/admission";
import {
  ProviderBillingReconciliationInputV1,
  ProviderBillingReconciliationResultV1,
  type ProviderBillingReconciliationInputV1 as ReconciliationInput,
  type ProviderBillingReconciliationResultV1 as ReconciliationResult,
} from "@noitra/contracts/v1";

const MAX_AMOUNT_SUBMICROS = 10n ** 36n - 1n;

type Aggregate = {
  periodStartUtc: string;
  periodEndUtc: string;
  dimensions: Record<string, string>;
  providerAmount: bigint;
  internalAmount: bigint;
  providerSeen: boolean;
  internalSeen: boolean;
};

function canonicalTime(value: string): string | null {
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

function aggregateKey(start: string, end: string, dimensions: Record<string, string>): string {
  return canonicalJson([start, end, dimensions]);
}

function comparisonDimensions(
  source: Record<string, string | null>,
  selected: readonly string[],
): Record<string, string> | null {
  const result: Record<string, string> = {};
  for (const key of selected) {
    const value = source[key];
    if (typeof value !== "string" || value.length === 0) return null;
    result[key] = value;
  }
  return result;
}

/**
 * Compare provider aggregates with internal estimates only at the exact selected shared grain.
 * This is descriptive evidence only: it cannot attribute aggregate variances to attempts or settle holds.
 * The caller must authenticate both snapshots and prove the provider import scope before invoking it.
 */
export function reconcileProviderBillingAggregatesV1(value: unknown): ReconciliationResult | null {
  const parsed = ProviderBillingReconciliationInputV1.safeParse(value);
  if (!parsed.success) return null;
  const input: ReconciliationInput = parsed.data;
  const groups = new Map<string, Aggregate>();
  const unmatched: ReconciliationResult["unmatched"] = [];
  const selected = input.comparisonDimensions;

  for (const row of input.providerFacts) {
    const start = canonicalTime(row.periodStartUtc);
    const end = canonicalTime(row.periodEndUtc);
    if (!start || !end) return null;
    const dimensions = comparisonDimensions(row.dimensions, selected);
    const amount = BigInt(row.amountUsdSubmicros);
    if (!dimensions) {
      unmatched.push({ side: "provider", periodStartUtc: start, periodEndUtc: end,
        dimensions: null, amountSubmicros: amount.toString(), reason: "comparison_dimension_missing" });
      continue;
    }
    const key = aggregateKey(start, end, dimensions);
    const group = groups.get(key) ?? { periodStartUtc: start, periodEndUtc: end,
      dimensions, providerAmount: 0n, internalAmount: 0n, providerSeen: false, internalSeen: false };
    group.providerAmount += amount;
    if (group.providerAmount > MAX_AMOUNT_SUBMICROS) return null;
    group.providerSeen = true;
    groups.set(key, group);
  }

  for (const row of input.internalAggregates) {
    const start = canonicalTime(row.periodStartUtc);
    const end = canonicalTime(row.periodEndUtc);
    if (!start || !end) return null;
    const dimensions = comparisonDimensions(row.dimensions, selected);
    const amount = BigInt(row.amountUsdMicros) * 100n;
    if (amount > MAX_AMOUNT_SUBMICROS) return null;
    if (!dimensions) {
      unmatched.push({ side: "internal", periodStartUtc: start, periodEndUtc: end,
        dimensions: null, amountSubmicros: amount.toString(), reason: "comparison_dimension_missing" });
      continue;
    }
    const key = aggregateKey(start, end, dimensions);
    const group = groups.get(key) ?? { periodStartUtc: start, periodEndUtc: end,
      dimensions, providerAmount: 0n, internalAmount: 0n, providerSeen: false, internalSeen: false };
    group.internalAmount += amount;
    if (group.internalAmount > MAX_AMOUNT_SUBMICROS) return null;
    group.internalSeen = true;
    groups.set(key, group);
  }

  const matched: ReconciliationResult["matched"] = [];
  for (const [, group] of groups) {
    if (!group.providerSeen || !group.internalSeen) {
      const side = group.providerSeen ? "provider" : "internal";
      const amount = group.providerSeen ? group.providerAmount : group.internalAmount;
      unmatched.push({ side, periodStartUtc: group.periodStartUtc, periodEndUtc: group.periodEndUtc,
        dimensions: group.dimensions, amountSubmicros: amount.toString(), reason: "no_exact_counterpart" });
      continue;
    }
    const difference = group.providerAmount - group.internalAmount;
    matched.push({ periodStartUtc: group.periodStartUtc, periodEndUtc: group.periodEndUtc,
      dimensions: group.dimensions, providerAmountSubmicros: group.providerAmount.toString(),
      internalAmountSubmicros: group.internalAmount.toString(), differenceSubmicros: difference.toString(),
      status: difference === 0n ? "equal" : "variance_unattributed" });
  }

  matched.sort((a, b) => {
    const left = aggregateKey(a.periodStartUtc, a.periodEndUtc, a.dimensions);
    const right = aggregateKey(b.periodStartUtc, b.periodEndUtc, b.dimensions);
    return left < right ? -1 : left > right ? 1 : 0;
  });
  unmatched.sort((a, b) => {
    const left = canonicalJson([a.side, a.periodStartUtc, a.periodEndUtc, a.dimensions, a.reason]);
    const right = canonicalJson([b.side, b.periodStartUtc, b.periodEndUtc, b.dimensions, b.reason]);
    return left < right ? -1 : left > right ? 1 : 0;
  });
  const body = {
    schemaVersion: 1 as const,
    status: input.providerImportState === "complete"
      ? "descriptive_complete_api_import" as const : "descriptive_incomplete_api_import" as const,
    sourceCoverage: input.providerImportState === "complete"
      ? "pagination_complete_period_completeness_unverified" as const
      : "pagination_incomplete_period_completeness_unverified" as const,
    provider: input.provider,
    billingAccountRef: input.billingAccountRef,
    currency: "USD" as const,
    queryStartUtc: canonicalTime(input.queryStartUtc)!,
    queryEndUtc: canonicalTime(input.queryEndUtc)!,
    providerImportId: input.providerImportId,
    providerImportDigest: input.providerImportDigest,
    internalSnapshotDigest: input.internalSnapshotDigest,
    comparisonDimensions: [...selected],
    matched,
    unmatched,
    settlementEligible: false as const,
    interpretation: "aggregate_comparison_only_no_per_attempt_attribution_or_settlement" as const,
  };
  const result = ProviderBillingReconciliationResultV1.safeParse({ ...body, digest: digestJson(body) });
  return result.success ? result.data : null;
}

export function verifyProviderBillingReconciliationV1(value: unknown): ReconciliationResult | null {
  const parsed = ProviderBillingReconciliationResultV1.safeParse(value);
  if (!parsed.success) return null;
  const { digest, ...body } = parsed.data;
  return digestJson(body) === digest && canonicalJson(parsed.data) === canonicalJson(value) ? parsed.data : null;
}
