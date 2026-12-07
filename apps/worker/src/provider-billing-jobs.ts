import type { Pool } from "pg";
import { z } from "zod";
import { ProviderBillingImportBeginRequestV1 } from "@noitra/contracts/v1";
import type { ProviderBillingApiLimitsV1 } from "./provider-billing-api.js";
import { ProviderBillingApiLimitsV1Schema } from "./provider-billing-api.js";
import { ProviderBillingImportRetryableError, runProviderBillingImportApiWithVaultV1 } from "./provider-billing-import.js";

type BillingJobQueryV1 = (sql: string, values: readonly unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>;
const PositiveFence = z.string().regex(/^[1-9][0-9]{0,18}$/).refine(
  (value) => BigInt(value) <= 9_223_372_036_854_775_807n,
);
const JobClaimV1 = z.strictObject({
  schemaVersion: z.literal(1),
  importId: z.uuid(),
  provider: z.enum(["openai", "anthropic"]),
  source: z.enum(["openai_admin_costs_api", "anthropic_usage_cost_analytics_api"]),
  billingAccountRef: z.string().min(1).max(256),
  queryStartUtc: z.iso.datetime(),
  queryEndUtc: z.iso.datetime(),
  leaseFence: PositiveFence,
  leaseUntilUtc: z.iso.datetime(),
  attempt: z.number().int().min(1).max(10),
  maxAttempts: z.number().int().min(1).max(10),
}).superRefine((claim, ctx) => {
  if ((claim.provider === "openai") !== (claim.source === "openai_admin_costs_api")) {
    ctx.addIssue({ code: "custom", path: ["source"], message: "Provider and source must agree." });
  }
  if (claim.attempt > claim.maxAttempts || Date.parse(claim.queryStartUtc) >= Date.parse(claim.queryEndUtc)) {
    ctx.addIssue({ code: "custom", path: ["attempt"], message: "Claim range or attempt is invalid." });
  }
});
const LeaseReceiptV1 = z.strictObject({
  schemaVersion: z.literal(1), importId: z.uuid(), leaseFence: PositiveFence,
  leaseUntilUtc: z.iso.datetime(),
});
const TerminalReceiptV1 = z.strictObject({
  schemaVersion: z.literal(1), importId: z.uuid(), state: z.enum(["complete", "incomplete"]),
});
const DeferredReceiptV1 = z.strictObject({
  schemaVersion: z.literal(1), importId: z.uuid(), state: z.enum(["queued", "complete", "incomplete"]),
  availableAtUtc: z.iso.datetime().nullable().optional(), failureCode: z.string().nullable().optional(),
});

export async function claimProviderBillingImportJobV1(input: {
  query: BillingJobQueryV1; workerId: string; leaseSeconds: number;
}) {
  if (!z.uuid().safeParse(input.workerId).success || !Number.isInteger(input.leaseSeconds)
    || input.leaseSeconds < 10 || input.leaseSeconds > 300) throw new Error("PROVIDER_BILLING_JOB_CLAIM_INVALID");
  const result = await input.query(
    "select private.claim_provider_billing_import_job_v1($1::uuid,$2::integer) as job",
    [input.workerId, input.leaseSeconds],
  );
  const raw = result.rows[0]?.job;
  if (raw === null || raw === undefined) return null;
  const claim = JobClaimV1.safeParse(raw);
  if (!claim.success) throw new Error("PROVIDER_BILLING_JOB_CLAIM_RECEIPT_INVALID");
  return claim.data;
}

async function renewProviderBillingImportJobV1(input: {
  query: BillingJobQueryV1; workerId: string; importId: string; leaseFence: string; leaseSeconds: number;
}): Promise<void> {
  const result = await input.query(
    "select private.renew_provider_billing_import_job_v1($1::uuid,$2::uuid,$3::bigint,$4::integer) as receipt",
    [input.workerId, input.importId, input.leaseFence, input.leaseSeconds],
  );
  const receipt = LeaseReceiptV1.safeParse(result.rows[0]?.receipt);
  if (!receipt.success || receipt.data.importId !== input.importId || receipt.data.leaseFence !== input.leaseFence) {
    throw new Error("PROVIDER_BILLING_JOB_RENEWAL_INVALID");
  }
}

async function finishProviderBillingImportJobV1(input: {
  query: BillingJobQueryV1; workerId: string; importId: string; leaseFence: string;
}) {
  const result = await input.query(
    "select private.finish_provider_billing_import_job_v1($1::uuid,$2::uuid,$3::bigint) as receipt",
    [input.workerId, input.importId, input.leaseFence],
  );
  const receipt = TerminalReceiptV1.safeParse(result.rows[0]?.receipt);
  if (!receipt.success || receipt.data.importId !== input.importId) {
    throw new Error("PROVIDER_BILLING_JOB_FINISH_INVALID");
  }
  return receipt.data;
}

async function deferProviderBillingImportJobV1(input: {
  query: BillingJobQueryV1; workerId: string; importId: string; leaseFence: string;
}) {
  const result = await input.query(
    "select private.defer_provider_billing_import_job_v1($1::uuid,$2::uuid,$3::bigint,$4::text) as receipt",
    [input.workerId, input.importId, input.leaseFence, "IMPORT_WORKER_RETRYABLE"],
  );
  const receipt = DeferredReceiptV1.safeParse(result.rows[0]?.receipt);
  if (!receipt.success || receipt.data.importId !== input.importId) {
    throw new Error("PROVIDER_BILLING_JOB_DEFER_INVALID");
  }
  return receipt.data;
}

/** Claim one operator-authorized job, renew its fence while reading, then persist a terminal or retry state. */
export async function processOneProviderBillingImportJobV1(input: {
  pool: Pool;
  workerId: string;
  leaseSeconds: number;
  limits: ProviderBillingApiLimitsV1;
  signal: AbortSignal;
  fetcher?: typeof fetch;
}): Promise<{ status: "idle" | "complete" | "incomplete" | "deferred";
  importId?: string; reasonCode?: string; errorType?: string }> {
  const limits = ProviderBillingApiLimitsV1Schema.safeParse(input.limits);
  if (!limits.success || !(input.signal instanceof AbortSignal)) throw new Error("PROVIDER_BILLING_JOB_CONFIG_INVALID");
  if (input.signal.aborted) return { status: "idle" };
  const query: BillingJobQueryV1 = (sql, values) => input.pool.query(sql, [...values]);
  const claim = await claimProviderBillingImportJobV1({ query, workerId: input.workerId,
    leaseSeconds: input.leaseSeconds });
  if (!claim) return { status: "idle" };
  const request = ProviderBillingImportBeginRequestV1.parse({ schemaVersion: 1, importId: claim.importId,
    provider: claim.provider, source: claim.source, billingAccountRef: claim.billingAccountRef,
    queryStartUtc: claim.queryStartUtc, queryEndUtc: claim.queryEndUtc });
  const controller = new AbortController();
  const abortFromParent = () => controller.abort(input.signal.reason);
  if (input.signal.aborted) abortFromParent();
  else input.signal.addEventListener("abort", abortFromParent, { once: true });
  let leaseLost = false;
  let heartbeat: Promise<void> | undefined;
  const timer = setInterval(() => {
    if (heartbeat) return;
    heartbeat = renewProviderBillingImportJobV1({ query, workerId: input.workerId,
      importId: claim.importId, leaseFence: claim.leaseFence, leaseSeconds: input.leaseSeconds })
      .catch(() => { leaseLost = true; controller.abort(new Error("PROVIDER_BILLING_JOB_LEASE_LOST")); })
      .finally(() => { heartbeat = undefined; });
  }, Math.max(1_000, Math.floor(input.leaseSeconds * 1000 / 3)));
  try {
    const result = await runProviderBillingImportApiWithVaultV1({ pool: input.pool, query,
      workerId: input.workerId, leaseFence: claim.leaseFence, request, limits: limits.data,
      signal: controller.signal, ...(input.fetcher === undefined ? {} : { fetcher: input.fetcher }) });
    clearInterval(timer);
    await heartbeat;
    if (leaseLost) throw new Error("PROVIDER_BILLING_JOB_LEASE_LOST");
    const terminal = await finishProviderBillingImportJobV1({ query, workerId: input.workerId,
      importId: claim.importId, leaseFence: claim.leaseFence });
    if (terminal.state !== result.state) throw new Error("PROVIDER_BILLING_JOB_STATE_MISMATCH");
    return { status: terminal.state, importId: claim.importId,
      ...(result.reasonCode === undefined ? {} : { reasonCode: result.reasonCode }) };
  } catch (error) {
    clearInterval(timer);
    await heartbeat;
    if (!leaseLost) {
      const deferred = await deferProviderBillingImportJobV1({ query, workerId: input.workerId,
        importId: claim.importId, leaseFence: claim.leaseFence });
      const errorType = error instanceof Error && /^[A-Za-z][A-Za-z0-9_.]{0,63}$/.test(error.name)
        ? error.name : "UnknownError";
      const retryReason = error instanceof ProviderBillingImportRetryableError
        ? error.reasonCode : "IMPORT_WORKER_RETRYABLE";
      if (deferred.state === "queued") return { status: "deferred", importId: claim.importId,
        reasonCode: retryReason, errorType };
      if (deferred.state === "complete") return { status: "complete", importId: claim.importId };
      return { status: "incomplete", importId: claim.importId,
        reasonCode: deferred.failureCode ?? "WORKER_ATTEMPTS_EXHAUSTED", errorType };
    }
    throw error;
  } finally {
    clearInterval(timer);
    if (heartbeat) await heartbeat;
    input.signal.removeEventListener("abort", abortFromParent);
    controller.abort();
  }
}
