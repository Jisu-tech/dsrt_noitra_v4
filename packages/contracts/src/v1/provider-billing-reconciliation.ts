import { z } from "zod";

const Digest = z.string().regex(/^[0-9a-f]{64}$/);
const UtcTimestamp = z.iso.datetime().refine((value) => value.endsWith("Z")
  && !/\.\d{4,}Z$/.test(value), "Expected UTC timestamp with at most millisecond precision.");
const SafeAmountSubmicros = z.string().regex(/^(0|[1-9][0-9]{0,29})$/);
const SafeAmountMicros = z.string().regex(/^(0|[1-9][0-9]{0,23})$/);
const Dimensions = z.record(z.string().min(1).max(64), z.string().max(512).nullable())
  .refine((value) => Object.keys(value).length <= 64);

const ReconciliationFact = z.strictObject({
  periodStartUtc: UtcTimestamp,
  periodEndUtc: UtcTimestamp,
  amountUsdSubmicros: SafeAmountSubmicros,
  currency: z.literal("USD"),
  dimensions: Dimensions,
});

const InternalAggregate = z.strictObject({
  periodStartUtc: UtcTimestamp,
  periodEndUtc: UtcTimestamp,
  amountUsdMicros: SafeAmountMicros,
  currency: z.literal("USD"),
  dimensions: Dimensions,
});

export const ProviderBillingReconciliationInputV1 = z.strictObject({
  schemaVersion: z.literal(1),
  provider: z.enum(["openai", "anthropic"]),
  billingAccountRef: z.string().min(1).max(256).refine((value) => !/[\u0000-\u001f\u007f]/u.test(value)),
  queryStartUtc: UtcTimestamp,
  queryEndUtc: UtcTimestamp,
  /** Exact non-null source dimensions required for a comparable aggregate. */
  comparisonDimensions: z.array(z.string().min(1).max(64)).min(1).max(16),
  providerImportId: z.uuid(),
  providerImportDigest: Digest,
  internalSnapshotDigest: Digest,
  providerImportState: z.enum(["complete", "incomplete", "receiving"]),
  providerFacts: z.array(ReconciliationFact).max(100_000),
  internalAggregates: z.array(InternalAggregate).max(100_000),
}).superRefine((value, ctx) => {
  if (Date.parse(value.queryStartUtc) >= Date.parse(value.queryEndUtc)) {
    ctx.addIssue({ code: "custom", path: ["queryEndUtc"], message: "Reconciliation interval must be non-empty." });
  }
  if (new Set(value.comparisonDimensions).size !== value.comparisonDimensions.length
    || value.comparisonDimensions.some((item, index) => index > 0 && value.comparisonDimensions[index - 1]! >= item)) {
    ctx.addIssue({ code: "custom", path: ["comparisonDimensions"], message: "Comparison dimensions must be unique and sorted." });
  }
  const validatePeriods = (rows: Array<{ periodStartUtc: string; periodEndUtc: string }>, path: "providerFacts" | "internalAggregates") => {
    for (const [index, row] of rows.entries()) {
      if (Date.parse(row.periodStartUtc) < Date.parse(value.queryStartUtc)
        || Date.parse(row.periodEndUtc) > Date.parse(value.queryEndUtc)
        || Date.parse(row.periodStartUtc) >= Date.parse(row.periodEndUtc)) {
        ctx.addIssue({ code: "custom", path: [path, index], message: "Aggregate period must fit within the import interval." });
      }
    }
  };
  validatePeriods(value.providerFacts, "providerFacts");
  validatePeriods(value.internalAggregates, "internalAggregates");
});

const Difference = z.strictObject({
  periodStartUtc: UtcTimestamp,
  periodEndUtc: UtcTimestamp,
  dimensions: z.record(z.string().min(1).max(64), z.string().max(512)),
  providerAmountSubmicros: SafeAmountSubmicros,
  internalAmountSubmicros: SafeAmountSubmicros,
  /** Signed provider minus internal difference in 10^-8 USD units. */
  differenceSubmicros: z.string().regex(/^(0|-?[1-9][0-9]{0,35})$/),
  status: z.enum(["equal", "variance_unattributed"]),
});

const Unmatched = z.strictObject({
  side: z.enum(["provider", "internal"]),
  periodStartUtc: UtcTimestamp,
  periodEndUtc: UtcTimestamp,
  dimensions: z.record(z.string().min(1).max(64), z.string().max(512)).nullable(),
  amountSubmicros: SafeAmountSubmicros.nullable(),
  reason: z.enum(["comparison_dimension_missing", "no_exact_counterpart"]),
});

export const ProviderBillingReconciliationResultV1 = z.strictObject({
  schemaVersion: z.literal(1),
  status: z.enum(["descriptive_complete_api_import", "descriptive_incomplete_api_import"]),
  /** Reaching the final API page does not prove the provider covered every expected charge or finalized the period. */
  sourceCoverage: z.enum([
    "pagination_complete_period_completeness_unverified",
    "pagination_incomplete_period_completeness_unverified",
  ]),
  provider: z.enum(["openai", "anthropic"]),
  billingAccountRef: z.string().min(1).max(256),
  currency: z.literal("USD"),
  queryStartUtc: UtcTimestamp,
  queryEndUtc: UtcTimestamp,
  providerImportId: z.uuid(),
  providerImportDigest: Digest,
  internalSnapshotDigest: Digest,
  comparisonDimensions: z.array(z.string().min(1).max(64)).min(1).max(16),
  matched: z.array(Difference).max(100_000),
  unmatched: z.array(Unmatched).max(200_000),
  settlementEligible: z.literal(false),
  interpretation: z.literal("aggregate_comparison_only_no_per_attempt_attribution_or_settlement"),
  digest: Digest,
}).superRefine((value, ctx) => {
  if ((value.status === "descriptive_complete_api_import") !==
      (value.sourceCoverage === "pagination_complete_period_completeness_unverified")) {
    ctx.addIssue({ code: "custom", path: ["sourceCoverage"], message: "Coverage status must reflect whether API pagination completed; period completeness remains unverified." });
  }
  if (Date.parse(value.queryStartUtc) >= Date.parse(value.queryEndUtc)) {
    ctx.addIssue({ code: "custom", path: ["queryEndUtc"], message: "Reconciliation interval must be non-empty." });
  }
  if (new Set(value.comparisonDimensions).size !== value.comparisonDimensions.length
    || value.comparisonDimensions.some((item, index) => index > 0 && value.comparisonDimensions[index - 1]! >= item)) {
    ctx.addIssue({ code: "custom", path: ["comparisonDimensions"], message: "Comparison dimensions must be unique and sorted." });
  }
  const expected = value.comparisonDimensions;
  const dimensionsMatch = (dimensions: Record<string, string>) => {
    const keys = Object.keys(dimensions);
    return keys.length === expected.length && keys.every((key, index) => key === expected[index]);
  };
  if (value.matched.some((item) => !dimensionsMatch(item.dimensions)
    || Date.parse(item.periodStartUtc) < Date.parse(value.queryStartUtc)
    || Date.parse(item.periodEndUtc) > Date.parse(value.queryEndUtc)
    || Date.parse(item.periodStartUtc) >= Date.parse(item.periodEndUtc))) {
    ctx.addIssue({ code: "custom", path: ["matched"], message: "Matched rows must have the exact selected dimensions and a valid interval." });
  }
  if (value.unmatched.some((item) => (item.dimensions !== null && !dimensionsMatch(item.dimensions))
    || Date.parse(item.periodStartUtc) < Date.parse(value.queryStartUtc)
    || Date.parse(item.periodEndUtc) > Date.parse(value.queryEndUtc)
    || Date.parse(item.periodStartUtc) >= Date.parse(item.periodEndUtc))) {
    ctx.addIssue({ code: "custom", path: ["unmatched"], message: "Unmatched rows must preserve the selected dimensions when available and have a valid interval." });
  }
  if (value.matched.some((item) => (item.status === "equal") !== (item.differenceSubmicros === "0"))) {
    ctx.addIssue({ code: "custom", path: ["matched"], message: "Matched status must agree with the exact signed difference." });
  }
});

export type ProviderBillingReconciliationInputV1 = z.infer<typeof ProviderBillingReconciliationInputV1>;
export type ProviderBillingReconciliationResultV1 = z.infer<typeof ProviderBillingReconciliationResultV1>;
