import { canonicalJson, digestJson } from "@noitra/admission";
import { createHash } from "node:crypto";
import {
  ProviderBillingCostFactV1,
  ProviderBillingPageReceiptV1,
  type ProviderBillingCostFact,
  type ProviderBillingPageReceipt,
} from "@noitra/contracts/v1";
import { z } from "zod";

const BillingScopeV1 = z.strictObject({
  billingAccountRef: z.string().min(1).max(256).refine((value) => !/[\u0000-\u001f\u007f]/u.test(value)),
  queryStartUtc: z.iso.datetime(),
  queryEndUtc: z.iso.datetime(),
  requestCursorDigest: z.string().regex(/^[0-9a-f]{64}$/).nullable().optional(),
});
const ParsedPageEnvelopeV1 = z.strictObject({
  page: z.unknown(),
  sourceBodyDigest: z.string().regex(/^[0-9a-f]{64}$/),
});

const OpenAIResult = z.strictObject({
  object: z.literal("organization.costs.result"),
  // The HTTP adapter must use a lossless JSON-number parser and pass the original numeric lexeme.
  amount: z.strictObject({ value: z.string().regex(/^(0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]{1,3})?$/), currency: z.string().min(1).max(16) }),
  line_item: z.string().max(512).nullable(),
  project_id: z.string().max(256).nullable(),
  api_key_id: z.string().max(256).nullable(),
  quantity: z.number().finite().nullable(),
  quantity_unit: z.string().max(128).nullable(),
});
const OpenAIBucket = z.strictObject({
  object: z.literal("bucket"),
  start_time: z.number().int().nonnegative(),
  end_time: z.number().int().positive(),
  results: z.array(OpenAIResult).max(100_000),
});
const OpenAIPage = z.strictObject({
  object: z.literal("page"),
  data: z.array(OpenAIBucket).max(180),
  has_more: z.boolean(),
  next_page: z.string().min(1).max(4096).nullable(),
}).superRefine((page, ctx) => {
  if (page.has_more !== (page.next_page !== null)) {
    ctx.addIssue({ code: "custom", path: ["next_page"], message: "OpenAI page cursor must match has_more." });
  }
});

const AnthropicCost = z.strictObject({
  amount: z.string().min(1).max(64),
  list_amount: z.string().min(1).max(64),
  currency: z.literal("USD"),
  requests: z.number().int().nonnegative().nullable().optional(),
});
const AnthropicRow = z.strictObject({
  starting_at: z.iso.datetime(),
  ending_at: z.iso.datetime(),
  group: z.record(z.string().min(1).max(64), z.string().max(512).nullable()).refine((group) => Object.keys(group).length <= 64),
  cost: AnthropicCost,
});
const AnthropicPage = z.strictObject({
  data: z.array(AnthropicRow).max(100_000),
  has_more: z.boolean(),
  next_page: z.string().min(1).max(4096).nullable(),
  data_refreshed_at: z.iso.datetime(),
}).superRefine((page, ctx) => {
  if (page.has_more !== (page.next_page !== null)) {
    ctx.addIssue({ code: "custom", path: ["next_page"], message: "Anthropic page cursor must match has_more." });
  }
});

type NormalizedPage = { facts: ProviderBillingCostFact[]; receipt: ProviderBillingPageReceipt; nextCursor: string | null };

/** Convert a decimal JSON representation to exact integer target units without binary-money arithmetic. */
function decimalToIntegerUnits(value: string, unitsPerWhole: number): string | null {
  if (value.length > 96 || !Number.isSafeInteger(unitsPerWhole) || unitsPerWhole < 1) return null;
  const match = /^(0|[1-9][0-9]*)(?:\.([0-9]+))?(?:[eE]([+-]?[0-9]{1,3}))?$/.exec(value);
  if (!match) return null;
  const fraction = match[2] ?? "";
  const exponent = Number(match[3] ?? "0");
  if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > 96) return null;
  const digits = `${match[1]}${fraction}`;
  let integer: bigint;
  try { integer = BigInt(digits); } catch { return null; }
  const unitText = String(unitsPerWhole);
  if (!/^10*$/.test(unitText)) return null;
  const power = exponent - fraction.length + unitText.length - 1;
  if (!Number.isInteger(power) || Math.abs(power) > 128) {
    return null;
  }
  if (power >= 0) integer *= 10n ** BigInt(power);
  else {
    const divisor = 10n ** BigInt(-power);
    if (integer % divisor !== 0n) return null;
    integer /= divisor;
  }
  return integer.toString();
}

function parsedScope(value: unknown) {
  const scope = BillingScopeV1.safeParse(value);
  if (!scope.success || Date.parse(scope.data.queryStartUtc) >= Date.parse(scope.data.queryEndUtc)) return null;
  return scope.data;
}

function utcIso(value: string): string | null {
  const milliseconds = Date.parse(value);
  if (!Number.isFinite(milliseconds)) return null;
  try { return new Date(milliseconds).toISOString(); } catch { return null; }
}

function withinQuery(startUtc: string, endUtc: string, scope: z.infer<typeof BillingScopeV1>): boolean {
  return Date.parse(startUtc) >= Date.parse(scope.queryStartUtc)
    && Date.parse(endUtc) <= Date.parse(scope.queryEndUtc)
    && Date.parse(startUtc) < Date.parse(endUtc);
}

function pageReceipt(input: {
  provider: "openai" | "anthropic";
  source: "openai_admin_costs_api" | "anthropic_usage_cost_analytics_api";
  scope: z.infer<typeof BillingScopeV1>;
  facts: ProviderBillingCostFact[];
  sourceBodyDigest: string;
  hasMore: boolean;
  nextCursor: string | null;
  snapshot: string | null;
  sourcePage: unknown;
}): ProviderBillingPageReceipt | null {
  const receipt = ProviderBillingPageReceiptV1.safeParse({
    schemaVersion: 1,
    provider: input.provider,
    source: input.source,
    billingAccountRef: input.scope.billingAccountRef,
    queryStartUtc: new Date(input.scope.queryStartUtc).toISOString(),
    queryEndUtc: new Date(input.scope.queryEndUtc).toISOString(),
    pageDigest: digestJson(input.sourcePage),
    sourceBodyDigest: input.sourceBodyDigest,
    rowCount: input.facts.length,
    hasMore: input.hasMore,
    requestCursorDigest: input.scope.requestCursorDigest ?? null,
    nextCursorDigest: input.nextCursor === null ? null : createHash("sha256").update(input.nextCursor, "utf8").digest("hex"),
    sourceSnapshotAtUtc: input.snapshot,
  });
  return receipt.success ? receipt.data : null;
}

/** Normalize one OpenAI Admin Costs page. The API amount is USD; retain 10^-8 USD units exactly. */
export function normalizeOpenAIAdminCostsPageV1(value: unknown, scopeValue: unknown): NormalizedPage | null {
  const envelope = ParsedPageEnvelopeV1.safeParse(value);
  if (!envelope.success) return null;
  const page = OpenAIPage.safeParse(envelope.data.page);
  const scope = parsedScope(scopeValue);
  if (!page.success || !scope) return null;
  if (page.data.data.reduce((count, bucket) => count + bucket.results.length, 0) > 100_000) return null;
  const facts: ProviderBillingCostFact[] = [];
  for (const bucket of page.data.data) {
    const startUtc = new Date(bucket.start_time * 1000);
    const endUtc = new Date(bucket.end_time * 1000);
    if (!Number.isFinite(startUtc.getTime()) || !Number.isFinite(endUtc.getTime())) return null;
    const start = startUtc.toISOString();
    const end = endUtc.toISOString();
    if (!withinQuery(start, end, scope)) return null;
    for (const result of bucket.results) {
      if (result.amount.currency.toUpperCase() !== "USD") return null;
      const amountUsdSubmicros = decimalToIntegerUnits(result.amount.value, 100_000_000);
      if (amountUsdSubmicros === null) return null;
      const dimensions = {
        apiKeyId: result.api_key_id,
        lineItem: result.line_item,
        projectId: result.project_id,
        quantity: result.quantity === null ? null : result.quantity.toString(),
        quantityUnit: result.quantity_unit,
      };
      const sourceRowDigest = digestJson({
        schemaVersion: 1, provider: "openai", source: "openai_admin_costs_api",
        billingAccountRef: scope.billingAccountRef, periodStartUtc: start, periodEndUtc: end,
        dimensions, amountUsdSubmicros, sourceRow: result,
      });
      const parsedFact = ProviderBillingCostFactV1.safeParse({
        schemaVersion: 1, provider: "openai", source: "openai_admin_costs_api",
        billingAccountRef: scope.billingAccountRef, periodStartUtc: start, periodEndUtc: end,
        currency: "USD", amountUsdSubmicros, listAmountUsdSubmicros: null, dimensions,
        sourceRowDigest, sourceSnapshotAtUtc: null,
      });
      if (!parsedFact.success) return null;
      facts.push(parsedFact.data);
    }
  }
  const receipt = pageReceipt({ provider: "openai", source: "openai_admin_costs_api", scope, facts,
    sourceBodyDigest: envelope.data.sourceBodyDigest,
    hasMore: page.data.has_more, nextCursor: page.data.next_page, snapshot: null, sourcePage: page.data });
  return receipt ? { facts, receipt, nextCursor: page.data.next_page } : null;
}

/** Normalize one Anthropic Usage and Cost Analytics page. Cost API values are cents with six decimals. */
export function normalizeAnthropicAnalyticsCostPageV1(value: unknown, scopeValue: unknown): NormalizedPage | null {
  const envelope = ParsedPageEnvelopeV1.safeParse(value);
  if (!envelope.success) return null;
  const page = AnthropicPage.safeParse(envelope.data.page);
  const scope = parsedScope(scopeValue);
  if (!page.success || !scope) return null;
  const facts: ProviderBillingCostFact[] = [];
  for (const row of page.data.data) {
    const start = utcIso(row.starting_at);
    const end = utcIso(row.ending_at);
    const snapshot = utcIso(page.data.data_refreshed_at);
    if (!start || !end || !snapshot || !withinQuery(start, end, scope)) return null;
    const amountUsdSubmicros = decimalToIntegerUnits(row.cost.amount, 1_000_000);
    const listAmountUsdSubmicros = decimalToIntegerUnits(row.cost.list_amount, 1_000_000);
    if (amountUsdSubmicros === null || listAmountUsdSubmicros === null) return null;
    const dimensions = Object.fromEntries(Object.entries(row.group).sort(([a], [b]) => a.localeCompare(b)));
    const sourceRowDigest = digestJson({
      schemaVersion: 1, provider: "anthropic", source: "anthropic_usage_cost_analytics_api",
      billingAccountRef: scope.billingAccountRef, periodStartUtc: start, periodEndUtc: end,
      dimensions, amountUsdSubmicros, listAmountUsdSubmicros, sourceRow: row,
    });
    const parsedFact = ProviderBillingCostFactV1.safeParse({
      schemaVersion: 1, provider: "anthropic", source: "anthropic_usage_cost_analytics_api",
      billingAccountRef: scope.billingAccountRef, periodStartUtc: start, periodEndUtc: end,
      currency: "USD", amountUsdSubmicros, listAmountUsdSubmicros, dimensions,
      sourceRowDigest, sourceSnapshotAtUtc: snapshot,
    });
    if (!parsedFact.success) return null;
    facts.push(parsedFact.data);
  }
  const receipt = pageReceipt({ provider: "anthropic", source: "anthropic_usage_cost_analytics_api", scope, facts,
    sourceBodyDigest: envelope.data.sourceBodyDigest,
    hasMore: page.data.has_more, nextCursor: page.data.next_page,
    snapshot: utcIso(page.data.data_refreshed_at), sourcePage: page.data });
  return receipt ? { facts, receipt, nextCursor: page.data.next_page } : null;
}

/** Recompute a normalized provider row's content digest before persistence or replay. */
export function verifyProviderBillingPageReceiptV1(value: unknown, sourcePageEnvelope: unknown, factsValue: unknown): boolean {
  const receipt = ProviderBillingPageReceiptV1.safeParse(value);
  const facts = z.array(ProviderBillingCostFactV1).max(100_000).safeParse(factsValue);
  const envelope = ParsedPageEnvelopeV1.safeParse(sourcePageEnvelope);
  if (!receipt.success || !facts.success || !envelope.success
    || receipt.data.sourceBodyDigest !== envelope.data.sourceBodyDigest
    || receipt.data.pageDigest !== digestJson(envelope.data.page)
    || canonicalJson(receipt.data) !== canonicalJson(value)) return false;
  const scope = {
    billingAccountRef: receipt.data.billingAccountRef,
    queryStartUtc: receipt.data.queryStartUtc,
    queryEndUtc: receipt.data.queryEndUtc,
    requestCursorDigest: receipt.data.requestCursorDigest,
  };
  const normalized = receipt.data.provider === "openai"
    ? normalizeOpenAIAdminCostsPageV1(envelope.data, scope)
    : normalizeAnthropicAnalyticsCostPageV1(envelope.data, scope);
  return normalized !== null
    && canonicalJson(normalized.receipt) === canonicalJson(receipt.data)
    && canonicalJson(normalized.facts) === canonicalJson(facts.data);
}
