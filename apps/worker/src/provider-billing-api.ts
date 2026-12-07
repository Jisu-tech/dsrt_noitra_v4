import {
  normalizeAnthropicAnalyticsCostPageV1,
  normalizeOpenAIAdminCostsPageV1,
  parseAnthropicAnalyticsCostJsonPageV1,
  parseOpenAIAdminCostsJsonPageV1,
  type ProviderBillingCostFact,
  type ProviderBillingJsonParseResultV1,
  type ProviderBillingPageReceipt,
} from "@noitra/evaluation";
import { createHash } from "node:crypto";
import { z } from "zod";
import { ProviderBillingApiLimitsV1 as ProviderBillingApiLimitsV1Schema,
  type ProviderBillingApiLimits as ProviderBillingApiLimitsV1 } from "@noitra/contracts/v1";
export { ProviderBillingApiLimitsV1Schema };
export type { ProviderBillingApiLimitsV1 };
const SafeSecret = z.string().min(1).max(16_384).refine((value) => !/[\s\u0000]/u.test(value));
const DateRange = z.strictObject({ startingAtUtc: z.iso.datetime(), endingAtUtc: z.iso.datetime() });
const Cursor = z.string().min(1).max(4096).nullable().optional();

type NormalizedProviderBillingApiPageResultV1 =
  | { ok: true; facts: ProviderBillingCostFact[]; receipt: ProviderBillingPageReceipt; nextCursor: string | null; sourceBodyBytes: Uint8Array }
  | { ok: false; reason: string };
export type ProviderBillingApiPageResultV1 =
  | { ok: true; facts: ProviderBillingCostFact[]; receipt: ProviderBillingPageReceipt; nextCursor: string | null;
      responseByteLength: number; sourceBodyBytes: Uint8Array }
  | { ok: false; reason: string };
export type ProviderBillingApiReportPageV1 = {
  pageIndex: number;
  facts: ProviderBillingCostFact[];
  receipt: ProviderBillingPageReceipt;
  /** Exact bounded provider response bytes; sinks must persist privately and verify sourceBodyDigest. */
  sourceBodyBytes: Uint8Array;
};
export type ProviderBillingApiReportResultV1 =
  | { ok: true; pageCount: number; rowCount: number; sourceSnapshotAtUtc: string | null }
  | { ok: false; reason: string };

const OpenAIOrganizationIdV1 = z.string().min(1).max(128).regex(/^org-[A-Za-z0-9_-]+$/);
const AnthropicOrganizationV1 = z.strictObject({ id: z.uuid(), name: z.string().min(1).max(512), type: z.literal("organization") });

/** Uses an explicitly Vault-resolved OpenAI Admin API credential. Only the fixed api.openai.com origin is contacted. */
export async function readOpenAIAdminCostsApiPageV1(input: {
  credential: string;
  organizationId: string;
  billingAccountRef: string;
  range: unknown;
  limits: unknown;
  cursor?: string | null;
  signal: AbortSignal;
  fetcher?: typeof fetch;
}): Promise<ProviderBillingApiPageResultV1> {
  const organization = OpenAIOrganizationIdV1.safeParse(input.organizationId);
  const credential = SafeSecret.safeParse(input.credential);
  const range = DateRange.safeParse(input.range);
  const limits = ProviderBillingApiLimitsV1Schema.safeParse(input.limits);
  const cursor = Cursor.safeParse(input.cursor);
  if (!organization.success || !credential.success || !range.success || !limits.success || !cursor.success
    || !(input.signal instanceof AbortSignal) || !validDateRange(range.data, limits.data.maxRangeDays)) {
    return { ok: false, reason: "OPENAI_BILLING_INPUT_INVALID" };
  }
  const startSeconds = Date.parse(range.data.startingAtUtc) / 1000;
  const endSeconds = Date.parse(range.data.endingAtUtc) / 1000;
  if (!Number.isSafeInteger(startSeconds) || !Number.isSafeInteger(endSeconds)) {
    return { ok: false, reason: "OPENAI_BILLING_RANGE_UNSUPPORTED" };
  }
  const url = new URL("https://api.openai.com/v1/organization/costs");
  url.searchParams.set("start_time", String(startSeconds));
  url.searchParams.set("end_time", String(endSeconds));
  url.searchParams.set("bucket_width", "1d");
  url.searchParams.set("limit", String(limits.data.maxBucketsPerPage));
  url.searchParams.append("group_by[]", "project_id");
  url.searchParams.append("group_by[]", "api_key_id");
  url.searchParams.append("group_by[]", "line_item");
  if (cursor.data) url.searchParams.set("page", cursor.data);

  const response = await fetchBounded({
    fetcher: input.fetcher ?? fetch,
    url,
    headers: {
      authorization: `Bearer ${credential.data}`,
      "openai-organization": organization.data,
      accept: "application/json",
    },
    timeoutMs: limits.data.timeoutMs,
    maxResponseBytes: limits.data.maxResponseBytes,
    signal: input.signal,
  });
  if (!response.ok) return response;
  const parsed = parseOpenAIAdminCostsJsonPageV1(response.body, {
    maxResponseBytes: limits.data.maxResponseBytes,
    maxDepth: limits.data.maxJsonDepth,
    maxNodes: limits.data.maxJsonNodes,
  });
  return withResponseLength(normalizePage(parsed, "openai", {
    billingAccountRef: input.billingAccountRef,
    queryStartUtc: new Date(startSeconds * 1000).toISOString(),
    queryEndUtc: new Date(endSeconds * 1000).toISOString(),
    requestCursorDigest: providerCursorDigest(cursor.data ?? null),
  }, limits.data.maxRowsPerPage, response.body), response.body.byteLength);
}

/** Confirms the Anthropic credential's organization before reading its beta Analytics cost endpoint. */
export async function readAnthropicAnalyticsCostApiPageV1(input: {
  credential: string;
  organizationId: string;
  billingAccountRef: string;
  range: unknown;
  limits: unknown;
  cursor?: string | null;
  signal: AbortSignal;
  fetcher?: typeof fetch;
}): Promise<ProviderBillingApiPageResultV1> {
  const organizationId = z.uuid().safeParse(input.organizationId);
  const credential = SafeSecret.safeParse(input.credential);
  const range = DateRange.safeParse(input.range);
  const limits = ProviderBillingApiLimitsV1Schema.safeParse(input.limits);
  const cursor = Cursor.safeParse(input.cursor);
  if (!organizationId.success || !credential.success || !range.success || !limits.success || !cursor.success
    || !(input.signal instanceof AbortSignal) || !validAnthropicDateRange(range.data, limits.data.maxRangeDays)) {
    return { ok: false, reason: "ANTHROPIC_BILLING_INPUT_INVALID" };
  }
  const fetcher = input.fetcher ?? fetch;
  const requestSignal = AbortSignal.any([input.signal, AbortSignal.timeout(limits.data.timeoutMs)]);
  let identityResponse: Response;
  try {
    identityResponse = await fetcher("https://api.anthropic.com/v1/organizations/me", {
      method: "GET", redirect: "error", cache: "no-store", signal: requestSignal,
      headers: { "x-api-key": credential.data, "anthropic-version": ANTHROPIC_API_VERSION_V1, accept: "application/json" },
    });
  } catch {
    return { ok: false, reason: input.signal.aborted ? "ANTHROPIC_BILLING_ABORTED" : "ANTHROPIC_IDENTITY_UNAVAILABLE" };
  }
  const identityBody = await readResponseBody(identityResponse, limits.data.maxResponseBytes);
  if (!identityBody.ok) return { ok: false, reason: `ANTHROPIC_IDENTITY_${identityBody.reason}` };
  if (identityResponse.status !== 200 || !isJsonResponse(identityResponse)) {
    return { ok: false, reason: `ANTHROPIC_IDENTITY_HTTP_${identityResponse.status}` };
  }
  let identity: unknown;
  try { identity = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(identityBody.body)); }
  catch { return { ok: false, reason: "ANTHROPIC_IDENTITY_RESPONSE_INVALID" }; }
  const parsedIdentity = AnthropicOrganizationV1.safeParse(identity);
  if (!parsedIdentity.success || parsedIdentity.data.id !== organizationId.data) {
    return { ok: false, reason: "ANTHROPIC_BILLING_ORGANIZATION_MISMATCH" };
  }

  const url = new URL("https://api.anthropic.com/v1/organizations/analytics/cost");
  url.searchParams.set("starting_at", new Date(range.data.startingAtUtc).toISOString());
  url.searchParams.set("ending_at", new Date(range.data.endingAtUtc).toISOString());
  url.searchParams.set("time_bucket_width", "1d");
  url.searchParams.set("limit", String(Math.min(1000, limits.data.maxRowsPerPage)));
  for (const dimension of ["workspace_id", "api_key_id", "model", "cost_type", "token_type"]) {
    url.searchParams.append("group_by[]", dimension);
  }
  if (cursor.data) url.searchParams.set("page", cursor.data);
  const response = await fetchBounded({
    fetcher, url,
    headers: {
      "x-api-key": credential.data,
      "anthropic-version": ANTHROPIC_API_VERSION_V1,
      "anthropic-beta": ANTHROPIC_ANALYTICS_BETA_V1,
      accept: "application/json",
    },
    timeoutMs: limits.data.timeoutMs,
    maxResponseBytes: limits.data.maxResponseBytes,
    signal: input.signal,
  });
  if (!response.ok) return response;
  const parsed = parseAnthropicAnalyticsCostJsonPageV1(response.body, {
    maxResponseBytes: limits.data.maxResponseBytes,
    maxDepth: limits.data.maxJsonDepth,
    maxNodes: limits.data.maxJsonNodes,
  });
  return withResponseLength(normalizePage(parsed, "anthropic", {
    billingAccountRef: input.billingAccountRef,
    queryStartUtc: new Date(range.data.startingAtUtc).toISOString(),
    queryEndUtc: new Date(range.data.endingAtUtc).toISOString(),
    requestCursorDigest: providerCursorDigest(cursor.data ?? null),
  }, limits.data.maxRowsPerPage, response.body), response.body.byteLength);
}

/** Read every cursor page; partial reports, cursor loops, row overflow and changed snapshots fail closed. */
export async function readOpenAIAdminCostsApiReportV1(input: {
  credential: string; organizationId: string; billingAccountRef: string; range: unknown; limits: unknown;
  signal: AbortSignal; onPage: (page: ProviderBillingApiReportPageV1) => Promise<void>; fetcher?: typeof fetch;
}): Promise<ProviderBillingApiReportResultV1> {
  if (!(input.signal instanceof AbortSignal) || typeof input.onPage !== "function") {
    return { ok: false, reason: "OPENAI_BILLING_REPORT_SINK_INVALID" };
  }
  const limits = ProviderBillingApiLimitsV1Schema.safeParse(input.limits);
  if (!limits.success) return { ok: false, reason: "OPENAI_BILLING_LIMITS_INVALID" };
  const signal = AbortSignal.any([input.signal, AbortSignal.timeout(limits.data.maxReportDurationMs)]);
  return readAllPages(limits.data, async (cursor) => readOpenAIAdminCostsApiPageV1({ ...input, signal, cursor }), false, input.onPage);
}

export async function readAnthropicAnalyticsCostApiReportV1(input: {
  credential: string; organizationId: string; billingAccountRef: string; range: unknown; limits: unknown;
  signal: AbortSignal; onPage: (page: ProviderBillingApiReportPageV1) => Promise<void>; fetcher?: typeof fetch;
}): Promise<ProviderBillingApiReportResultV1> {
  if (!(input.signal instanceof AbortSignal) || typeof input.onPage !== "function") {
    return { ok: false, reason: "ANTHROPIC_BILLING_REPORT_SINK_INVALID" };
  }
  const limits = ProviderBillingApiLimitsV1Schema.safeParse(input.limits);
  if (!limits.success) return { ok: false, reason: "ANTHROPIC_BILLING_LIMITS_INVALID" };
  const signal = AbortSignal.any([input.signal, AbortSignal.timeout(limits.data.maxReportDurationMs)]);
  return readAllPages(limits.data, async (cursor) => readAnthropicAnalyticsCostApiPageV1({ ...input, signal, cursor }), true, input.onPage);
}

const ANTHROPIC_API_VERSION_V1 = "2026-10-21";
const ANTHROPIC_ANALYTICS_BETA_V1 = "analytics-usage-cost-2026-08-24";
const UTC_DAY_MS = 86_400_000;

function normalizePage(
  parsed: ProviderBillingJsonParseResultV1,
  provider: "openai" | "anthropic",
  scope: { billingAccountRef: string; queryStartUtc: string; queryEndUtc: string; requestCursorDigest: string | null },
  maxRows: number,
  sourceBodyBytes: Uint8Array,
): NormalizedProviderBillingApiPageResultV1 {
  if (!parsed.ok) return { ok: false, reason: `BILLING_JSON_${parsed.reason}` };
  const normalized = provider === "openai"
    ? normalizeOpenAIAdminCostsPageV1(parsed.envelope, scope)
    : normalizeAnthropicAnalyticsCostPageV1(parsed.envelope, scope);
  if (!normalized) return { ok: false, reason: `${provider.toUpperCase()}_BILLING_PAGE_INVALID` };
  if (createHash("sha256").update(sourceBodyBytes).digest("hex") !== normalized.receipt.sourceBodyDigest) {
    return { ok: false, reason: "BILLING_SOURCE_BODY_DIGEST_MISMATCH" };
  }
  if (normalized.facts.length > maxRows) return { ok: false, reason: `${provider.toUpperCase()}_BILLING_PAGE_ROW_LIMIT` };
  return { ok: true, facts: normalized.facts, receipt: normalized.receipt,
    nextCursor: normalized.nextCursor, sourceBodyBytes };
}

function withResponseLength(
  result: NormalizedProviderBillingApiPageResultV1,
  responseByteLength: number,
): ProviderBillingApiPageResultV1 {
  return result.ok ? { ...result, responseByteLength } : result;
}

async function readAllPages(
  limits: ProviderBillingApiLimitsV1,
  readPage: (cursor: string | null) => Promise<ProviderBillingApiPageResultV1>,
  requireStableSnapshot: boolean,
  onPage: (page: ProviderBillingApiReportPageV1) => Promise<void>,
): Promise<ProviderBillingApiReportResultV1> {
  const seenCursors = new Set<string>();
  let cursor: string | null = null;
  let expectedRequestCursorDigest: string | null = null;
  let totalRows = 0;
  let totalResponseBytes = 0;
  let snapshot: string | null = null;
  for (let pageIndex = 0; pageIndex < limits.maxPages; pageIndex += 1) {
    const result = await readPage(cursor);
    if (!result.ok) return result;
    if (result.receipt.requestCursorDigest !== expectedRequestCursorDigest) {
      return { ok: false, reason: "BILLING_CURSOR_CHAIN_INVALID" };
    }
    totalResponseBytes += result.responseByteLength;
    if (totalResponseBytes > limits.maxTotalResponseBytes) {
      return { ok: false, reason: "BILLING_REPORT_TOTAL_RESPONSE_LIMIT" };
    }
    totalRows += result.facts.length;
    if (totalRows > limits.maxTotalRows) return { ok: false, reason: "BILLING_REPORT_TOTAL_ROW_LIMIT" };
    if (requireStableSnapshot) {
      const pageSnapshot = result.receipt.sourceSnapshotAtUtc;
      if (pageSnapshot === null || (snapshot !== null && snapshot !== pageSnapshot)) {
        return { ok: false, reason: "ANTHROPIC_BILLING_SNAPSHOT_CHANGED" };
      }
      snapshot = pageSnapshot;
    }
    const next = result.nextCursor;
    if (result.receipt.hasMore !== (next !== null)) return { ok: false, reason: "BILLING_CURSOR_CHAIN_INVALID" };
    if (next && seenCursors.has(next)) return { ok: false, reason: "BILLING_CURSOR_REPEATED" };
    const sourceDigestBeforeSink = createHash("sha256").update(result.sourceBodyBytes).digest("hex");
    if (sourceDigestBeforeSink !== result.receipt.sourceBodyDigest) {
      return { ok: false, reason: "BILLING_SOURCE_BODY_DIGEST_MISMATCH" };
    }
    await onPage({ pageIndex, facts: result.facts, receipt: result.receipt, sourceBodyBytes: result.sourceBodyBytes });
    if (createHash("sha256").update(result.sourceBodyBytes).digest("hex") !== sourceDigestBeforeSink) {
      return { ok: false, reason: "BILLING_SOURCE_BODY_MUTATED_BY_SINK" };
    }
    if (!result.receipt.hasMore) {
      return { ok: true, pageCount: pageIndex + 1, rowCount: totalRows, sourceSnapshotAtUtc: snapshot };
    }
    if (!next || seenCursors.has(next)) return { ok: false, reason: "BILLING_CURSOR_REPEATED" };
    seenCursors.add(next);
    expectedRequestCursorDigest = result.receipt.nextCursorDigest;
    cursor = next;
  }
  return { ok: false, reason: "BILLING_REPORT_PAGE_LIMIT" };
}

function providerCursorDigest(cursor: string | null): string | null {
  return cursor === null ? null : createHash("sha256").update(cursor, "utf8").digest("hex");
}

function validDateRange(range: z.infer<typeof DateRange>, maximumDays: number): boolean {
  const start = Date.parse(range.startingAtUtc);
  const end = Date.parse(range.endingAtUtc);
  return Number.isFinite(start) && Number.isFinite(end) && start < end
    // Both adapters ask providers for daily buckets. Require complete UTC days
    // because Anthropic rounds range endpoints down to bucket boundaries.
    && start % UTC_DAY_MS === 0 && end % UTC_DAY_MS === 0
    && end - start <= maximumDays * 86_400_000;
}

function validAnthropicDateRange(range: z.infer<typeof DateRange>, configuredMaximumDays: number): boolean {
  if (!validDateRange(range, Math.min(31, configuredMaximumDays))) return false;
  const start = Date.parse(range.startingAtUtc);
  const end = Date.parse(range.endingAtUtc);
  const now = Date.now();
  const earliestSupported = Date.UTC(2026, 0, 1);
  return start >= earliestSupported && start >= now - 365 * UTC_DAY_MS && end <= now;
}

async function fetchBounded(input: {
  fetcher: typeof fetch;
  url: URL;
  headers: Record<string, string>;
  timeoutMs: number;
  maxResponseBytes: number;
  signal: AbortSignal;
}): Promise<{ ok: true; body: Uint8Array } | { ok: false; reason: string }> {
  if (input.signal.aborted) return { ok: false, reason: "BILLING_REQUEST_ABORTED" };
  let response: Response;
  try {
    response = await input.fetcher(input.url, {
      method: "GET", redirect: "error", cache: "no-store",
      signal: AbortSignal.any([input.signal, AbortSignal.timeout(input.timeoutMs)]),
      headers: input.headers,
    });
  } catch {
    return { ok: false, reason: input.signal.aborted ? "BILLING_REQUEST_ABORTED" : "BILLING_NETWORK_UNAVAILABLE" };
  }
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => undefined);
    return { ok: false, reason: `BILLING_HTTP_${response.status}` };
  }
  if (!isJsonResponse(response)) {
    await response.body?.cancel().catch(() => undefined);
    return { ok: false, reason: "BILLING_RESPONSE_CONTENT_TYPE_INVALID" };
  }
  return readResponseBody(response, input.maxResponseBytes);
}

function isJsonResponse(response: Response): boolean {
  const type = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  return type === "application/json" || type === "application/vnd.api+json";
}

async function readResponseBody(response: Response, maximumBytes: number): Promise<{ ok: true; body: Uint8Array } | { ok: false; reason: string }> {
  const contentLength = response.headers.get("content-length");
  if (contentLength !== null && (!/^(0|[1-9][0-9]{0,15})$/.test(contentLength)
    || BigInt(contentLength) > BigInt(maximumBytes))) {
    await response.body?.cancel().catch(() => undefined);
    return { ok: false, reason: "RESPONSE_TOO_LARGE" };
  }
  if (!response.body) return { ok: false, reason: "RESPONSE_BODY_MISSING" };
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maximumBytes) {
        await reader.cancel().catch(() => undefined);
        return { ok: false, reason: "RESPONSE_TOO_LARGE" };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, reason: "RESPONSE_READ_FAILED" };
  } finally { reader.releaseLock(); }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
  return { ok: true, body };
}
