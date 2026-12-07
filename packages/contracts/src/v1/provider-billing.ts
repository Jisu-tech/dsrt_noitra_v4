import { z } from "zod";

const Digest = z.string().regex(/^[0-9a-f]{64}$/);
const SafeLabel = z.string().min(1).max(256).refine((value) => !/[\u0000-\u001f\u007f]/u.test(value));
const BillingDimensions = z.record(z.string().min(1).max(64), z.string().max(512).nullable()).refine(
  (dimensions) => Object.keys(dimensions).length <= 64,
);

/** Owner-declared export scope. It is source metadata only and grants no settlement authority. */
export const ProviderBillingExportUploadBeginRequestV1 = z.strictObject({
  schemaVersion: z.literal(1),
  uploadId: z.uuid(),
  provider: z.enum(["openai", "anthropic"]),
  billingAccountRef: SafeLabel,
  exportKind: z.enum(["openai_cost_csv", "anthropic_platform_cost_csv", "anthropic_enterprise_analytics_csv"]),
  periodStartUtc: z.iso.datetime(),
  periodEndUtc: z.iso.datetime(),
  selection: z.record(z.string().min(1).max(64), z.union([z.string().max(512), z.boolean(), z.null()]))
    .refine((value) => Object.keys(value).length <= 32
      && new TextEncoder().encode(JSON.stringify(value)).byteLength <= 8192),
  fileName: z.string().min(5).max(255).refine((value) => !/[\u0000-\u001f\u007f/\\]/u.test(value)
    && value.toLowerCase().endsWith(".csv")),
  sha256: Digest,
  byteLength: z.number().int().min(1).max(8_388_608),
}).superRefine((value, context) => {
  if (Date.parse(value.periodEndUtc) <= Date.parse(value.periodStartUtc)
    || Date.parse(value.periodEndUtc) - Date.parse(value.periodStartUtc) > 366 * 24 * 60 * 60 * 1000) {
    context.addIssue({ code: "custom", path: ["periodEndUtc"], message: "Export period must be positive and at most 366 days." });
  }
  if ((value.provider === "openai") !== (value.exportKind === "openai_cost_csv")) {
    context.addIssue({ code: "custom", path: ["exportKind"], message: "Provider and export kind must agree." });
  }
});

export const ProviderBillingExportUploadReceiptV1 = z.strictObject({
  schemaVersion: z.literal(1),
  uploadId: z.uuid(),
  state: z.enum(["prepared", "review_required"]),
  provider: z.enum(["openai", "anthropic"]),
  billingAccountRef: SafeLabel,
  exportKind: z.enum(["openai_cost_csv", "anthropic_platform_cost_csv", "anthropic_enterprise_analytics_csv"]),
  periodStartUtc: z.iso.datetime(),
  periodEndUtc: z.iso.datetime(),
  fileName: z.string().min(5).max(255),
  sha256: Digest,
  byteLength: z.number().int().min(1).max(8_388_608),
  reviewRequired: z.literal(true),
  storedAtUtc: z.iso.datetime().nullable(),
  replayed: z.boolean(),
});
export const ProviderBillingExportUploadListV1 = z.strictObject({
  schemaVersion: z.literal(1),
  uploads: z.array(ProviderBillingExportUploadReceiptV1).max(50),
});
/** Bounded display-only view of owner-uploaded CSV source evidence; never an import or settlement receipt. */
export const ProviderBillingExportPreviewV1 = z.strictObject({
  schemaVersion: z.literal(1),
  uploadId: z.uuid(),
  provider: z.enum(["openai", "anthropic"]),
  sha256: Digest,
  byteLength: z.number().int().min(1).max(8_388_608),
  headers: z.array(z.string().max(4096)).min(1).max(128),
  sampleRows: z.array(z.array(z.string().max(4096)).max(128)).max(20),
  totalRows: z.number().int().min(0).max(10_000),
  hadUtf8Bom: z.boolean(),
  reviewOnly: z.literal(true),
});
export type ProviderBillingExportUploadBeginRequest = z.infer<typeof ProviderBillingExportUploadBeginRequestV1>;
export type ProviderBillingExportUploadReceipt = z.infer<typeof ProviderBillingExportUploadReceiptV1>;
export type ProviderBillingExportPreview = z.infer<typeof ProviderBillingExportPreviewV1>;

export const ProviderBillingApiLimitsV1 = z.strictObject({
  maxResponseBytes: z.number().int().min(1).max(67_108_864),
  maxTotalResponseBytes: z.number().int().min(1).max(268_435_456),
  maxJsonDepth: z.number().int().min(1).max(64),
  maxJsonNodes: z.number().int().min(1).max(500_000),
  maxRowsPerPage: z.number().int().min(1).max(100_000),
  maxTotalRows: z.number().int().min(1).max(1_000_000),
  maxPages: z.number().int().min(1).max(1_000),
  maxBucketsPerPage: z.number().int().min(1).max(180),
  maxRangeDays: z.number().int().min(1).max(366),
  timeoutMs: z.number().int().min(100).max(120_000),
  maxReportDurationMs: z.number().int().min(100).max(3_600_000),
}).superRefine((limits, ctx) => {
  if (limits.maxTotalResponseBytes < limits.maxResponseBytes) {
    ctx.addIssue({ code: "custom", path: ["maxTotalResponseBytes"], message: "Report byte ceiling must cover at least one maximum-sized page." });
  }
});
export type ProviderBillingApiLimits = z.infer<typeof ProviderBillingApiLimitsV1>;

/** Aggregated provider cost fact. Amounts use 10^-8 USD units so both supported API precisions remain exact. */
export const ProviderBillingCostFactV1 = z.strictObject({
  schemaVersion: z.literal(1),
  provider: z.enum(["openai", "anthropic"]),
  source: z.enum(["openai_admin_costs_api", "anthropic_usage_cost_analytics_api"]),
  billingAccountRef: SafeLabel,
  periodStartUtc: z.iso.datetime(),
  periodEndUtc: z.iso.datetime(),
  currency: z.literal("USD"),
  /** Integer count of 10^-8 USD; do not round this aggregate to budget micros yet. */
  amountUsdSubmicros: z.string().regex(/^(0|[1-9][0-9]{0,29})$/),
  /** Anthropic list price is distinct from its net amount; OpenAI currently omits this field. */
  listAmountUsdSubmicros: z.string().regex(/^(0|[1-9][0-9]{0,29})$/).nullable(),
  dimensions: BillingDimensions,
  sourceRowDigest: Digest,
  /** Anthropic's data_refreshed_at; null for providers without a page snapshot marker. */
  sourceSnapshotAtUtc: z.iso.datetime().nullable(),
});

export const ProviderBillingPageReceiptV1 = z.strictObject({
  schemaVersion: z.literal(1),
  provider: z.enum(["openai", "anthropic"]),
  source: z.enum(["openai_admin_costs_api", "anthropic_usage_cost_analytics_api"]),
  billingAccountRef: SafeLabel,
  queryStartUtc: z.iso.datetime(),
  queryEndUtc: z.iso.datetime(),
  pageDigest: Digest,
  sourceBodyDigest: Digest,
  rowCount: z.number().int().min(0).max(100_000),
  hasMore: z.boolean(),
  requestCursorDigest: Digest.nullable(),
  nextCursorDigest: Digest.nullable(),
  sourceSnapshotAtUtc: z.iso.datetime().nullable(),
}).superRefine((receipt, ctx) => {
  if (Date.parse(receipt.queryStartUtc) >= Date.parse(receipt.queryEndUtc)) {
    ctx.addIssue({ code: "custom", path: ["queryEndUtc"], message: "Billing query interval must be non-empty." });
  }
  if (receipt.hasMore !== (receipt.nextCursorDigest !== null)) {
    ctx.addIssue({ code: "custom", path: ["nextCursorDigest"], message: "Billing pagination digest must match hasMore." });
  }
});

/** One bounded, non-settling import of a provider's daily aggregate report. */
export const ProviderBillingImportBeginRequestV1 = z.strictObject({
  schemaVersion: z.literal(1),
  importId: z.uuid(),
  provider: z.enum(["openai", "anthropic"]),
  source: z.enum(["openai_admin_costs_api", "anthropic_usage_cost_analytics_api"]),
  billingAccountRef: SafeLabel,
  queryStartUtc: z.iso.datetime(),
  queryEndUtc: z.iso.datetime(),
}).superRefine((value, ctx) => {
  if (Date.parse(value.queryStartUtc) >= Date.parse(value.queryEndUtc)) {
    ctx.addIssue({ code: "custom", path: ["queryEndUtc"], message: "Billing import interval must be non-empty." });
  }
  if ((value.provider === "openai") !== (value.source === "openai_admin_costs_api")) {
    ctx.addIssue({ code: "custom", path: ["source"], message: "Provider and billing source must agree." });
  }
});

/** Exact source object and normalized facts for one immutable provider API page. */
export const ProviderBillingImportPageV1 = z.strictObject({
  schemaVersion: z.literal(1),
  importId: z.uuid(),
  pageIndex: z.number().int().min(0).max(999),
  facts: z.array(ProviderBillingCostFactV1).max(100_000),
  receipt: ProviderBillingPageReceiptV1,
  sourceBucket: z.literal("noitra-billing-source"),
  sourceObjectKey: z.string().min(1).max(512).regex(/^(openai|anthropic)\/[0-9a-f-]{36}\/[0-9]{1,3}\/[0-9a-f]{64}$/),
  sourceByteLength: z.number().int().min(1).max(8_388_608),
}).superRefine((value, ctx) => {
  if ((value.receipt.provider === "openai") !== (value.receipt.source === "openai_admin_costs_api")) {
    ctx.addIssue({ code: "custom", path: ["receipt", "source"], message: "Provider and billing source must agree." });
  }
  if (value.receipt.rowCount !== value.facts.length) {
    ctx.addIssue({ code: "custom", path: ["receipt", "rowCount"], message: "Receipt row count must match normalized facts." });
  }
  if (value.receipt.provider !== value.facts[0]?.provider && value.facts.length > 0) {
    ctx.addIssue({ code: "custom", path: ["facts"], message: "Billing page facts must match the receipt provider." });
  }
  if (value.facts.some((fact) => fact.provider !== value.receipt.provider
    || fact.source !== value.receipt.source || fact.billingAccountRef !== value.receipt.billingAccountRef)) {
    ctx.addIssue({ code: "custom", path: ["facts"], message: "Billing page facts must match the receipt scope." });
  }
  const [, importId, pageIndex, sourceDigest] = value.sourceObjectKey.split("/");
  if (importId !== value.importId || pageIndex !== String(value.pageIndex)
    || sourceDigest !== value.receipt.sourceBodyDigest
    || value.sourceObjectKey.split("/")[0] !== value.receipt.provider) {
    ctx.addIssue({ code: "custom", path: ["sourceObjectKey"], message: "Source object identity must match the page receipt." });
  }
});

export const ProviderBillingImportReceiptV1 = z.strictObject({
  schemaVersion: z.literal(1),
  importId: z.uuid(),
  state: z.enum(["receiving", "complete", "incomplete"]),
  pageCount: z.number().int().min(0).max(1000),
  rowCount: z.number().int().min(0).max(1_000_000),
  sourceBytes: z.number().int().min(0).max(268_435_456),
  replayed: z.boolean(),
});

export type ProviderBillingCostFact = z.infer<typeof ProviderBillingCostFactV1>;
export type ProviderBillingPageReceipt = z.infer<typeof ProviderBillingPageReceiptV1>;
export type ProviderBillingImportBeginRequest = z.infer<typeof ProviderBillingImportBeginRequestV1>;
export type ProviderBillingImportPage = z.infer<typeof ProviderBillingImportPageV1>;
