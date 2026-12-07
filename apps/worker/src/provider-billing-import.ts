import { createHash } from "node:crypto";
import type { Pool } from "pg";
import { z } from "zod";
import { canonicalJson } from "@noitra/admission";
import {
  ProviderBillingImportBeginRequestV1,
  ProviderBillingImportPageV1,
  ProviderBillingImportReceiptV1,
  type ProviderBillingImportBeginRequest,
} from "@noitra/contracts/v1";
import {
  parseAnthropicAnalyticsCostJsonPageV1,
  parseOpenAIAdminCostsJsonPageV1,
  verifyProviderBillingPageReceiptV1,
} from "@noitra/evaluation";
import {
  readAnthropicAnalyticsCostApiReportV1,
  readOpenAIAdminCostsApiReportV1,
  ProviderBillingApiLimitsV1Schema,
  type ProviderBillingApiLimitsV1,
  type ProviderBillingApiReportPageV1,
  type ProviderBillingApiReportResultV1,
} from "./provider-billing-api.js";
import { stageProviderBillingSourcePageV1 } from "./storage-broker.js";

type BillingImportQueryV1 = (sql: string, values: readonly unknown[]) => Promise<{
  rows: Array<{ receipt?: unknown }>;
}>;
const validBillingLeaseFence = (value: string) => /^[1-9][0-9]{0,18}$/.test(value)
  && BigInt(value) <= 9_223_372_036_854_775_807n;

const ProviderBillingVaultCredentialV1 = z.strictObject({
  schemaVersion: z.literal(1),
  provider: z.enum(["openai", "anthropic"]),
  billingAccountRef: z.string().min(1).max(256).refine((value) => !/[\u0000-\u001f\u007f]/u.test(value)),
  organizationId: z.string().min(1).max(128).refine((value) => !/[\s\u0000]/u.test(value)),
  credentialEpoch: z.string().regex(/^[1-9][0-9]{0,18}$/),
  bearerToken: z.string().min(1).max(16_384).refine((value) => !/[\s\u0000]/u.test(value)),
}).superRefine((value, ctx) => {
  const organizationValid = value.provider === "openai"
    ? /^org-[A-Za-z0-9_-]+$/.test(value.organizationId)
    : /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value.organizationId);
  if (!organizationValid) {
    ctx.addIssue({ code: "custom", path: ["organizationId"], message: "Provider organization identity is invalid." });
  }
});

export class ProviderBillingImportRetryableError extends Error {
  constructor(readonly reasonCode: string) {
    super("PROVIDER_BILLING_IMPORT_RETRYABLE");
    this.name = "ProviderBillingImportRetryableError";
  }
}

/** Start or replay an immutable provider billing import under one stable import ID. */
export async function beginProviderBillingImportV1(input: {
  query: BillingImportQueryV1;
  workerId: string;
  leaseFence: string;
  request: unknown;
}) {
  const request = ProviderBillingImportBeginRequestV1.safeParse(input.request);
  if (!request.success || !/^[0-9a-f-]{36}$/i.test(input.workerId)
    || !validBillingLeaseFence(input.leaseFence)) {
    throw new Error("PROVIDER_BILLING_IMPORT_BEGIN_INVALID");
  }
  const result = await input.query(
    "select private.begin_provider_billing_import_job_v1($1::uuid,$2::uuid,$3::bigint,$4::jsonb) as receipt",
    [input.workerId, request.data.importId, input.leaseFence, canonicalJson(request.data)],
  );
  const receipt = ProviderBillingImportReceiptV1.safeParse(result.rows[0]?.receipt);
  if (!receipt.success || receipt.data.importId !== request.data.importId) {
    throw new Error("PROVIDER_BILLING_IMPORT_BEGIN_RECEIPT_INVALID");
  }
  return receipt.data;
}

/** Persist one independently verified source page and its normalized content-free facts. */
export async function appendProviderBillingImportPageV1(input: {
  query: BillingImportQueryV1;
  workerId: string;
  leaseFence: string;
  page: unknown;
}) {
  const page = ProviderBillingImportPageV1.safeParse(input.page);
  if (!page.success || !/^[0-9a-f-]{36}$/i.test(input.workerId)
    || !validBillingLeaseFence(input.leaseFence)
    || Buffer.byteLength(canonicalJson(page.data), "utf8") > 16_777_216) {
    throw new Error("PROVIDER_BILLING_IMPORT_PAGE_INVALID");
  }
  const result = await input.query(
    "select private.append_provider_billing_import_job_page_v1($1::uuid,$2::uuid,$3::bigint,$4::jsonb) as receipt",
    [input.workerId, page.data.importId, input.leaseFence, canonicalJson(page.data)],
  );
  const receipt = ProviderBillingImportReceiptV1.safeParse(result.rows[0]?.receipt);
  if (!receipt.success || receipt.data.importId !== page.data.importId
    || receipt.data.pageCount <= page.data.pageIndex || receipt.data.rowCount < page.data.facts.length) {
    throw new Error("PROVIDER_BILLING_IMPORT_PAGE_RECEIPT_INVALID");
  }
  return receipt.data;
}

export async function completeProviderBillingImportV1(input: {
  query: BillingImportQueryV1;
  workerId: string;
  leaseFence: string;
  importId: string;
  pageCount: number;
  rowCount: number;
}) {
  if (!/^[0-9a-f-]{36}$/i.test(input.workerId) || !/^[0-9a-f-]{36}$/i.test(input.importId)
    || !validBillingLeaseFence(input.leaseFence)
    || !Number.isInteger(input.pageCount) || input.pageCount < 1 || input.pageCount > 1000
    || !Number.isInteger(input.rowCount) || input.rowCount < 0 || input.rowCount > 1_000_000) {
    throw new Error("PROVIDER_BILLING_IMPORT_COMPLETION_INVALID");
  }
  const result = await input.query(
    "select private.complete_provider_billing_import_job_page_v1($1::uuid,$2::uuid,$3::bigint,$4::integer,$5::bigint) as receipt",
    [input.workerId, input.importId, input.leaseFence, input.pageCount, input.rowCount],
  );
  const receipt = ProviderBillingImportReceiptV1.safeParse(result.rows[0]?.receipt);
  if (!receipt.success || receipt.data.importId !== input.importId || receipt.data.state !== "complete"
    || receipt.data.pageCount !== input.pageCount || receipt.data.rowCount !== input.rowCount) {
    throw new Error("PROVIDER_BILLING_IMPORT_COMPLETION_RECEIPT_INVALID");
  }
  return receipt.data;
}

export async function failProviderBillingImportV1(input: {
  query: BillingImportQueryV1;
  workerId: string;
  leaseFence: string;
  importId: string;
  reasonCode: string;
}) {
  if (!/^[0-9a-f-]{36}$/i.test(input.workerId) || !/^[0-9a-f-]{36}$/i.test(input.importId)
    || !validBillingLeaseFence(input.leaseFence)
    || !/^[A-Z][A-Z0-9_]{0,63}$/.test(input.reasonCode)) {
    throw new Error("PROVIDER_BILLING_IMPORT_FAILURE_INVALID");
  }
  const result = await input.query(
    "select private.fail_provider_billing_import_job_page_v1($1::uuid,$2::uuid,$3::bigint,$4::text) as receipt",
    [input.workerId, input.importId, input.leaseFence, input.reasonCode],
  );
  const receipt = ProviderBillingImportReceiptV1.safeParse(result.rows[0]?.receipt);
  if (!receipt.success || receipt.data.importId !== input.importId || receipt.data.state !== "incomplete") {
    throw new Error("PROVIDER_BILLING_IMPORT_FAILURE_RECEIPT_INVALID");
  }
  return receipt.data;
}

/** Resolve a reporting token only for the active import owned by this worker. */
export async function resolveProviderBillingVaultCredentialV1(input: {
  query: BillingImportQueryV1;
  workerId: string;
  importId: string;
  leaseFence: string;
}) {
  if (!/^[0-9a-f-]{36}$/i.test(input.workerId) || !/^[0-9a-f-]{36}$/i.test(input.importId)
    || !validBillingLeaseFence(input.leaseFence)) {
    throw new Error("PROVIDER_BILLING_CREDENTIAL_SCOPE_INVALID");
  }
  const result = await input.query(
    "select private.resolve_provider_billing_vault_credential_v1($1::uuid,$2::uuid,$3::bigint) as receipt",
    [input.workerId, input.importId, input.leaseFence],
  );
  const credential = ProviderBillingVaultCredentialV1.safeParse(result.rows[0]?.receipt);
  if (!credential.success) {
    throw new Error("PROVIDER_BILLING_CREDENTIAL_RECEIPT_INVALID");
  }
  return credential.data;
}

/** Build an onPage sink that verifies raw bytes, stores them privately, then persists normalized facts. */
export function createProviderBillingImportPageSinkV1(input: {
  pool: Pool;
  query: BillingImportQueryV1;
  workerId: string;
  leaseFence: string;
  import: ProviderBillingImportBeginRequest;
  limits: ProviderBillingApiLimitsV1;
}) {
  const request = ProviderBillingImportBeginRequestV1.parse(input.import);
  const limits = ProviderBillingApiLimitsV1Schema.safeParse(input.limits);
  if (!limits.success) throw new Error("PROVIDER_BILLING_IMPORT_LIMITS_INVALID");
  return async (page: ProviderBillingApiReportPageV1): Promise<void> => {
    const digest = createHash("sha256").update(page.sourceBodyBytes).digest("hex");
    if (digest !== page.receipt.sourceBodyDigest) throw new Error("PROVIDER_BILLING_SOURCE_BODY_DIGEST_MISMATCH");
    const parserLimits = {
      maxResponseBytes: limits.data.maxResponseBytes,
      maxDepth: limits.data.maxJsonDepth,
      maxNodes: limits.data.maxJsonNodes,
    };
    const parsed = request.provider === "openai"
      ? parseOpenAIAdminCostsJsonPageV1(page.sourceBodyBytes, parserLimits)
      : parseAnthropicAnalyticsCostJsonPageV1(page.sourceBodyBytes, parserLimits);
    if (!parsed.ok || !verifyProviderBillingPageReceiptV1(page.receipt, parsed.envelope, page.facts)) {
      throw new Error("PROVIDER_BILLING_SOURCE_PAGE_VERIFICATION_FAILED");
    }
    if (page.receipt.provider !== request.provider || page.receipt.source !== request.source
      || page.receipt.billingAccountRef !== request.billingAccountRef
      || page.receipt.queryStartUtc !== new Date(request.queryStartUtc).toISOString()
      || page.receipt.queryEndUtc !== new Date(request.queryEndUtc).toISOString()) {
      throw new Error("PROVIDER_BILLING_SOURCE_PAGE_SCOPE_MISMATCH");
    }
    const stored = await stageProviderBillingSourcePageV1({ pool: input.pool,
      importId: request.importId, pageIndex: page.pageIndex, provider: request.provider,
      sourceBodyBytes: page.sourceBodyBytes, sourceBodyDigest: digest });
    await appendProviderBillingImportPageV1({ query: input.query, workerId: input.workerId,
      leaseFence: input.leaseFence, page: {
      schemaVersion: 1, importId: request.importId, pageIndex: page.pageIndex,
      facts: page.facts, receipt: page.receipt, sourceBucket: stored.bucket,
      sourceObjectKey: stored.objectKey, sourceByteLength: stored.byteLength,
    } });
  };
}

/** Run one API report. Provider failures become an explicit incomplete import; sink failures propagate for safe replay. */
export async function runProviderBillingImportApiV1(input: {
  pool: Pool;
  query: BillingImportQueryV1;
  workerId: string;
  leaseFence: string;
  request: unknown;
  credential: string;
  organizationId: string;
  limits: unknown;
  signal: AbortSignal;
  fetcher?: typeof fetch;
}): Promise<{ state: "complete" | "incomplete"; reasonCode?: string }> {
  const request = ProviderBillingImportBeginRequestV1.safeParse(input.request);
  const limits = ProviderBillingApiLimitsV1Schema.safeParse(input.limits);
  if (!request.success || !limits.success) throw new Error("PROVIDER_BILLING_IMPORT_BEGIN_INVALID");
  const begun = await beginProviderBillingImportV1({ query: input.query,
    workerId: input.workerId, leaseFence: input.leaseFence, request: request.data });
  if (begun.state === "complete") return { state: "complete" };
  if (begun.state === "incomplete") return { state: "incomplete", reasonCode: "PROVIDER_BILLING_IMPORT_ALREADY_INCOMPLETE" };
  const sink = createProviderBillingImportPageSinkV1({ pool: input.pool, query: input.query,
    workerId: input.workerId, leaseFence: input.leaseFence, import: request.data, limits: limits.data });
  let report: ProviderBillingApiReportResultV1;
  if (request.data.provider === "openai") {
    report = await readOpenAIAdminCostsApiReportV1({ credential: input.credential,
      organizationId: input.organizationId, billingAccountRef: request.data.billingAccountRef,
      range: { startingAtUtc: request.data.queryStartUtc, endingAtUtc: request.data.queryEndUtc },
      limits: limits.data, signal: input.signal, onPage: sink,
      ...(input.fetcher === undefined ? {} : { fetcher: input.fetcher }) });
  } else {
    report = await readAnthropicAnalyticsCostApiReportV1({ credential: input.credential,
      organizationId: input.organizationId, billingAccountRef: request.data.billingAccountRef,
      range: { startingAtUtc: request.data.queryStartUtc, endingAtUtc: request.data.queryEndUtc },
      limits: limits.data, signal: input.signal, onPage: sink,
      ...(input.fetcher === undefined ? {} : { fetcher: input.fetcher }) });
  }
  if (!report.ok) {
    if (input.signal.aborted) throw new Error("PROVIDER_BILLING_IMPORT_ABORTED");
    if (isRetryableProviderBillingApiFailureV1(report.reason)) {
      throw new ProviderBillingImportRetryableError(report.reason);
    }
    const failed = await failProviderBillingImportV1({ query: input.query, workerId: input.workerId,
      leaseFence: input.leaseFence,
      importId: request.data.importId, reasonCode: report.reason });
    if (failed.state !== "incomplete") throw new Error("PROVIDER_BILLING_IMPORT_FAILURE_STATE_INVALID");
    return { state: "incomplete", reasonCode: report.reason };
  }
  await completeProviderBillingImportV1({ query: input.query, workerId: input.workerId,
    leaseFence: input.leaseFence,
    importId: request.data.importId, pageCount: report.pageCount, rowCount: report.rowCount });
  return { state: "complete" };
}

/** End-to-end API import using only a Vault credential scoped to the new import row. */
export async function runProviderBillingImportApiWithVaultV1(input: {
  pool: Pool;
  query: BillingImportQueryV1;
  workerId: string;
  leaseFence: string;
  request: unknown;
  limits: unknown;
  signal: AbortSignal;
  fetcher?: typeof fetch;
}): Promise<{ state: "complete" | "incomplete"; reasonCode?: string }> {
  const request = ProviderBillingImportBeginRequestV1.safeParse(input.request);
  if (!request.success) throw new Error("PROVIDER_BILLING_IMPORT_BEGIN_INVALID");
  const begun = await beginProviderBillingImportV1({ query: input.query,
    workerId: input.workerId, leaseFence: input.leaseFence, request: request.data });
  if (begun.state === "complete") return { state: "complete" };
  if (begun.state === "incomplete") {
    return { state: "incomplete", reasonCode: "PROVIDER_BILLING_IMPORT_ALREADY_INCOMPLETE" };
  }
  const credential = await resolveProviderBillingVaultCredentialV1({ query: input.query,
    workerId: input.workerId, importId: request.data.importId, leaseFence: input.leaseFence });
  if (credential.provider !== request.data.provider
    || credential.billingAccountRef !== request.data.billingAccountRef) {
    throw new Error("PROVIDER_BILLING_CREDENTIAL_SCOPE_MISMATCH");
  }
  return runProviderBillingImportApiV1({ ...input, request: request.data,
    credential: credential.bearerToken, organizationId: credential.organizationId });
}

function isRetryableProviderBillingApiFailureV1(reason: string): boolean {
  return reason === "BILLING_NETWORK_UNAVAILABLE"
    || reason === "RESPONSE_READ_FAILED"
    || reason === "ANTHROPIC_IDENTITY_UNAVAILABLE"
    || reason === "ANTHROPIC_IDENTITY_RESPONSE_READ_FAILED"
    || /^BILLING_HTTP_(408|425|429|5[0-9]{2})$/.test(reason)
    || /^ANTHROPIC_IDENTITY_HTTP_(408|425|429|5[0-9]{2})$/.test(reason);
}
