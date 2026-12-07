import { z } from "zod";
import {
  ExecutionStreamLimitsV1,
  PlanningLimitsV1,
  ProviderBillingApiLimitsV1,
  type ExecutionStreamLimits,
  type ProviderBillingApiLimits,
  type PlanningLimitsV1 as PlanningLimits,
} from "@noitra/contracts/v1";

/** Build-time release gate shared by web admissions, UI capability projections, and worker configuration. */
export const MODEL_EXECUTION_RELEASED_V1 = false as const;

const nonEmpty = z.string().trim().min(1);
const absoluteUrl = z.string().url().refine((value) => {
  try { return new URL(value).origin === value.replace(/\/$/, ""); } catch { return false; }
}, "Expected an absolute URL without a path");

const databaseUrl = z.string().min(1).superRefine((value, context) => {
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") context.addIssue({ code: "custom", message: "Expected a PostgreSQL URL" });
    if (!parsed.password) context.addIssue({ code: "custom", message: "Database password is required" });
  } catch { context.addIssue({ code: "custom", message: "Expected a valid PostgreSQL URL" }); }
});

const profile = z.enum(["fixture", "live"]);
const planningLimitsFromJson = z.string().min(2).max(4096).transform((value, context) => {
  let decoded: unknown;
  try { decoded = JSON.parse(value); }
  catch {
    context.addIssue({ code: "custom", message: "Expected a JSON planning limit object" });
    return z.NEVER;
  }
  const parsed = PlanningLimitsV1.safeParse(decoded);
  if (!parsed.success) {
    context.addIssue({ code: "custom", message: "Planning deployment limits do not match the supported schema" });
    return z.NEVER;
  }
  return parsed.data;
});
const executionStreamLimitsFromJson = z.string().min(2).max(4096).transform((value, context) => {
  let decoded: unknown;
  try { decoded = JSON.parse(value); }
  catch {
    context.addIssue({ code: "custom", message: "Expected a JSON execution stream-limits object" });
    return z.NEVER;
  }
  const parsed = ExecutionStreamLimitsV1.safeParse(decoded);
  if (!parsed.success) {
    context.addIssue({ code: "custom", message: "Execution stream limits do not match the supported schema" });
    return z.NEVER;
  }
  return parsed.data;
});
const providerBillingLimitsFromJson = z.string().min(2).max(4096).transform((value, context) => {
  let decoded: unknown;
  try { decoded = JSON.parse(value); }
  catch {
    context.addIssue({ code: "custom", message: "Expected a JSON provider-billing limit object" });
    return z.NEVER;
  }
  const parsed = ProviderBillingApiLimitsV1.safeParse(decoded);
  if (!parsed.success || parsed.data.maxResponseBytes > 8_388_608) {
    context.addIssue({ code: "custom", message: "Provider billing limits must match the supported schema and the private 8 MiB source-bucket limit" });
    return z.NEVER;
  }
  return parsed.data;
});
const supabasePublicShape = z.object({
  NEXT_PUBLIC_SUPABASE_URL: absoluteUrl,
  NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: nonEmpty,
}).strict();
const supabasePublic = supabasePublicShape.superRefine((config, context) => {
  if (!isSecureSupabaseEndpoint(config.NEXT_PUBLIC_SUPABASE_URL)) context.addIssue({ code: "custom", path: ["NEXT_PUBLIC_SUPABASE_URL"], message: "Non-local Supabase endpoints require HTTPS" });
});

const webRuntimeSchema = z.object({
  NOITRA_PRODUCT_PROFILE: profile,
  NOITRA_EXECUTION_PROFILE: profile,
  NOITRA_DEMO_EXECUTION_PROFILE: z.enum(["disabled", "enabled"]).default("disabled"),
  NOITRA_DEMO_OWNER_ID: z.uuid().optional(),
  NOITRA_DEMO_WORKSPACE_ID: z.uuid().optional(),
  NOITRA_WORK_BYOK_PROFILE: z.enum(["disabled", "enabled"]).default("disabled"),
  NOITRA_WAR_SOUL_BYOK_PROFILE: z.enum(["disabled", "enabled"]).default("disabled"),
  NOITRA_ROUTE_AUTHORITY_PROFILE: z.enum(["disabled", "work_managed_pool"]).default("disabled"),
  NOITRA_INTAKE_PROFILE: z.enum(["disabled", "enabled"]),
  NODE_ENV: z.enum(["development", "test", "production"]).optional(),
  ...supabasePublicShape.shape,
  APP_ORIGIN: z.string().url(),
  WEB_DATABASE_URL: databaseUrl,
  NOITRA_ADMISSION_POLICY_REVISION: nonEmpty,
  NOITRA_INTAKE_POLICY_REVISION: nonEmpty.optional(),
  NOITRA_STORAGE_BROKER_URL: z.string().url().optional(),
  NOITRA_STORAGE_BROKER_TOKEN: z.string().min(32).optional(),
}).strict().superRefine((config, context) => {
  if (config.NODE_ENV === "production" && config.NOITRA_PRODUCT_PROFILE !== "live") context.addIssue({ code: "custom", path: ["NOITRA_PRODUCT_PROFILE"], message: "Production requires the live product profile" });
  if (config.NODE_ENV === "production" && config.NOITRA_EXECUTION_PROFILE !== "live") context.addIssue({ code: "custom", path: ["NOITRA_EXECUTION_PROFILE"], message: "Production requires the live execution profile" });
  if ((config.NOITRA_PRODUCT_PROFILE === "live" && config.NOITRA_EXECUTION_PROFILE === "fixture")
    || (config.NOITRA_PRODUCT_PROFILE === "fixture" && config.NOITRA_EXECUTION_PROFILE === "live")) {
    context.addIssue({ code: "custom", path: ["NOITRA_EXECUTION_PROFILE"], message: "Product and execution profiles must agree" });
  }
  if (config.NOITRA_WORK_BYOK_PROFILE === "enabled" && config.NOITRA_PRODUCT_PROFILE !== "live") {
    context.addIssue({ code: "custom", path: ["NOITRA_WORK_BYOK_PROFILE"], message: "Work BYOK requires the live product profile" });
  }
  if (config.NOITRA_WAR_SOUL_BYOK_PROFILE === "enabled" && config.NOITRA_PRODUCT_PROFILE !== "live") {
    context.addIssue({ code: "custom", path: ["NOITRA_WAR_SOUL_BYOK_PROFILE"], message: "War Soul BYOK requires the live product profile" });
  }
  if (!isSecureSupabaseEndpoint(config.NEXT_PUBLIC_SUPABASE_URL)) context.addIssue({ code: "custom", path: ["NEXT_PUBLIC_SUPABASE_URL"], message: "Non-local Supabase endpoints require HTTPS" });
  const brokerConfigured = config.NOITRA_STORAGE_BROKER_URL !== undefined;
  const tokenConfigured = config.NOITRA_STORAGE_BROKER_TOKEN !== undefined;
  if (brokerConfigured !== tokenConfigured) context.addIssue({ code: "custom", path: ["NOITRA_STORAGE_BROKER_TOKEN"], message: "Storage broker URL and token must be configured together" });
  if (config.NOITRA_INTAKE_PROFILE === "enabled" && (!config.NOITRA_INTAKE_POLICY_REVISION || !brokerConfigured || !tokenConfigured)) {
    context.addIssue({ code: "custom", path: ["NOITRA_INTAKE_PROFILE"], message: "Enabled intake requires an approved policy revision and configured storage broker" });
  }
  if (config.NOITRA_PRODUCT_PROFILE === "live" && config.NOITRA_ROUTE_AUTHORITY_PROFILE !== "work_managed_pool") {
    context.addIssue({ code: "custom", path: ["NOITRA_ROUTE_AUTHORITY_PROFILE"], message: "Live product quotes require the source-backed Work managed-pool authority" });
  }
  const demoEnabled = config.NOITRA_DEMO_EXECUTION_PROFILE === "enabled";
  const demoScopeConfigured = config.NOITRA_DEMO_OWNER_ID !== undefined && config.NOITRA_DEMO_WORKSPACE_ID !== undefined;
  if (demoEnabled && (config.NOITRA_PRODUCT_PROFILE !== "live" || !demoScopeConfigured)) {
    context.addIssue({ code: "custom", path: ["NOITRA_DEMO_EXECUTION_PROFILE"], message: "The demo execution path requires the live product profile and an explicit owner/workspace scope" });
  }
  if (!demoEnabled && demoScopeConfigured) {
    context.addIssue({ code: "custom", path: ["NOITRA_DEMO_OWNER_ID"], message: "Demo owner/workspace scope is only valid when demo execution is enabled" });
  }
  if ((config.NOITRA_DEMO_OWNER_ID === undefined) !== (config.NOITRA_DEMO_WORKSPACE_ID === undefined)) {
    context.addIssue({ code: "custom", path: ["NOITRA_DEMO_WORKSPACE_ID"], message: "Demo owner and workspace must be configured together" });
  }
});

const workerRuntimeSchema = z.object({
  NOITRA_PRODUCT_PROFILE: profile,
  NOITRA_EXECUTION_PROFILE: z.enum(["fixture", "live", "disabled"]),
  NOITRA_ASSESSMENT_PROFILE: z.enum(["disabled", "deterministic"]).default("disabled"),
  NOITRA_PLANNING_PROFILE: z.enum(["disabled", "deterministic"]).default("disabled"),
  NOITRA_ROUTING_PROFILE: z.enum(["disabled", "enabled"]).default("disabled"),
  NOITRA_EVALUATION_PIPELINE_PROFILE: z.enum(["disabled", "enabled"]).default("disabled"),
  NOITRA_MODEL_EXECUTION_PROFILE: z.enum(["disabled", "enabled"]).default("disabled"),
  NOITRA_BILLING_IMPORT_PROFILE: z.enum(["disabled", "enabled"]).default("disabled"),
  NOITRA_REGISTRY_SCAN_PROFILE: z.enum(["disabled", "enabled"]).default("disabled"),
  NOITRA_EXECUTION_NODE_LEASE_SECONDS: z.coerce.number().int().min(10).max(300).default(60),
  NOITRA_PLANNING_DEPLOYMENT_LIMITS_JSON: planningLimitsFromJson.optional(),
  NOITRA_EXECUTION_STREAM_LIMITS_JSON: executionStreamLimitsFromJson.optional(),
  NOITRA_BILLING_IMPORT_LIMITS_JSON: providerBillingLimitsFromJson.optional(),
  NOITRA_INTAKE_PROFILE: z.enum(["disabled", "enabled"]),
  NODE_ENV: z.enum(["development", "test", "production"]).optional(),
  NEXT_PUBLIC_SUPABASE_URL: absoluteUrl.optional(),
  WORKER_DATABASE_URL: databaseUrl.optional(),
  NOITRA_STORAGE_BROKER_HOST: z.string().trim().min(1).default("127.0.0.1"),
  NOITRA_STORAGE_BROKER_PORT: z.coerce.number().int().min(1).max(65_535).optional(),
  NOITRA_STORAGE_BROKER_MAX_CONCURRENT: z.coerce.number().int().min(1).max(3).optional(),
  NOITRA_STORAGE_BROKER_TOKEN: z.string().min(32).optional(),
  NOITRA_STORAGE_SERVICE_KEY: nonEmpty.optional(),
  NOITRA_CLAMD_HOST: z.string().trim().min(1).optional(),
  NOITRA_CLAMD_PORT: z.coerce.number().int().min(1).max(65_535).optional(),
}).strict().superRefine((config, context) => {
  if (config.NODE_ENV === "production" && config.NOITRA_PRODUCT_PROFILE !== "live") context.addIssue({ code: "custom", path: ["NOITRA_PRODUCT_PROFILE"], message: "Production requires the live product profile" });
  if (config.NODE_ENV === "production" && config.NOITRA_EXECUTION_PROFILE !== "live") context.addIssue({ code: "custom", path: ["NOITRA_EXECUTION_PROFILE"], message: "Production requires the live execution profile" });
  if ((config.NOITRA_PRODUCT_PROFILE === "live" && config.NOITRA_EXECUTION_PROFILE === "fixture")
    || (config.NOITRA_PRODUCT_PROFILE === "fixture" && config.NOITRA_EXECUTION_PROFILE === "live")) {
    context.addIssue({ code: "custom", path: ["NOITRA_EXECUTION_PROFILE"], message: "Product and execution profiles must agree" });
  }
  if (config.NOITRA_EXECUTION_PROFILE === "fixture" && !config.NEXT_PUBLIC_SUPABASE_URL) context.addIssue({ code: "custom", path: ["NEXT_PUBLIC_SUPABASE_URL"], message: "Supabase URL is required for fixture execution" });
  if (config.NOITRA_EXECUTION_PROFILE === "fixture" && !config.WORKER_DATABASE_URL) context.addIssue({ code: "custom", path: ["WORKER_DATABASE_URL"], message: "Worker database URL is required for fixture execution" });
  if (config.NOITRA_ASSESSMENT_PROFILE === "deterministic" && (!config.WORKER_DATABASE_URL || config.NOITRA_EXECUTION_PROFILE === "disabled")) {
    context.addIssue({ code: "custom", path: ["NOITRA_ASSESSMENT_PROFILE"], message: "Deterministic assessment requires an enabled worker database profile" });
  }
  if (config.NOITRA_PLANNING_PROFILE === "deterministic" && (!config.WORKER_DATABASE_URL
    || config.NOITRA_EXECUTION_PROFILE === "disabled" || !config.NOITRA_PLANNING_DEPLOYMENT_LIMITS_JSON)) {
    context.addIssue({ code: "custom", path: ["NOITRA_PLANNING_PROFILE"], message: "Deterministic planning requires an enabled worker database and explicit deployment limits" });
  }
  if (config.NOITRA_ROUTING_PROFILE === "enabled" && (!config.WORKER_DATABASE_URL
    || config.NOITRA_EXECUTION_PROFILE === "disabled")) {
    context.addIssue({ code: "custom", path: ["NOITRA_ROUTING_PROFILE"], message: "Routing requires an enabled worker database profile" });
  }
  if (config.NOITRA_EVALUATION_PIPELINE_PROFILE === "enabled" && (config.NOITRA_EXECUTION_PROFILE !== "live"
    || !config.WORKER_DATABASE_URL || !config.NEXT_PUBLIC_SUPABASE_URL
    || !config.NOITRA_STORAGE_BROKER_PORT || !config.NOITRA_STORAGE_BROKER_MAX_CONCURRENT
    || !config.NOITRA_STORAGE_BROKER_TOKEN || !config.NOITRA_STORAGE_SERVICE_KEY)) {
    context.addIssue({ code: "custom", path: ["NOITRA_EVALUATION_PIPELINE_PROFILE"],
      message: "Evaluation verification and publication require a live worker database, private Storage, and the configured storage broker" });
  }
  if (config.NOITRA_REGISTRY_SCAN_PROFILE === "enabled" && (config.NOITRA_EXECUTION_PROFILE === "disabled"
    || !config.WORKER_DATABASE_URL || !config.NEXT_PUBLIC_SUPABASE_URL
    || !config.NOITRA_STORAGE_BROKER_PORT || !config.NOITRA_STORAGE_BROKER_MAX_CONCURRENT
    || !config.NOITRA_STORAGE_BROKER_TOKEN || !config.NOITRA_STORAGE_SERVICE_KEY)) {
    context.addIssue({ code: "custom", path: ["NOITRA_REGISTRY_SCAN_PROFILE"],
      message: "Registry scanning requires an enabled worker database, private Supabase Storage, and configured storage broker" });
  }
  if (config.NOITRA_MODEL_EXECUTION_PROFILE === "enabled" && !MODEL_EXECUTION_RELEASED_V1) {
    context.addIssue({ code: "custom", path: ["NOITRA_MODEL_EXECUTION_PROFILE"],
      message: "Model execution is not released: complete DAG handling, provider settlement, publication, and PostgreSQL/runtime qualification before enabling dispatch" });
  }
  if (config.NOITRA_EXECUTION_PROFILE === "live" && (!config.WORKER_DATABASE_URL || !config.NEXT_PUBLIC_SUPABASE_URL)) {
    context.addIssue({ code: "custom", path: ["NOITRA_EXECUTION_PROFILE"], message: "Live worker execution requires worker database and Supabase configuration" });
  }
  if (config.NOITRA_INTAKE_PROFILE === "enabled" && (!config.WORKER_DATABASE_URL || !config.NEXT_PUBLIC_SUPABASE_URL
    || !config.NOITRA_CLAMD_HOST || !config.NOITRA_CLAMD_PORT || !config.NOITRA_STORAGE_BROKER_PORT
    || !config.NOITRA_STORAGE_BROKER_MAX_CONCURRENT || !config.NOITRA_STORAGE_BROKER_TOKEN || !config.NOITRA_STORAGE_SERVICE_KEY)) {
    context.addIssue({ code: "custom", path: ["NOITRA_INTAKE_PROFILE"], message: "Enabled intake requires worker database, Supabase Storage, broker, and ClamAV configuration" });
  }
  if (config.NOITRA_BILLING_IMPORT_PROFILE === "enabled" && (config.NOITRA_PRODUCT_PROFILE !== "live"
    || config.NOITRA_EXECUTION_PROFILE !== "live"
    || !config.WORKER_DATABASE_URL || !config.NEXT_PUBLIC_SUPABASE_URL || !config.NOITRA_BILLING_IMPORT_LIMITS_JSON
    || !config.NOITRA_STORAGE_BROKER_PORT || !config.NOITRA_STORAGE_BROKER_MAX_CONCURRENT
    || !config.NOITRA_STORAGE_BROKER_TOKEN || !config.NOITRA_STORAGE_SERVICE_KEY)) {
    context.addIssue({ code: "custom", path: ["NOITRA_BILLING_IMPORT_PROFILE"],
      message: "Billing imports require live worker profiles, worker database, Supabase Storage, private-source bucket limits, and an explicit storage broker configuration" });
  }
  if (config.NOITRA_BILLING_IMPORT_PROFILE === "disabled" && config.NOITRA_BILLING_IMPORT_LIMITS_JSON !== undefined) {
    context.addIssue({ code: "custom", path: ["NOITRA_BILLING_IMPORT_LIMITS_JSON"],
      message: "Disabled billing imports cannot carry active API limits" });
  }
  if (config.NOITRA_EXECUTION_PROFILE === "disabled" && [config.WORKER_DATABASE_URL, config.NOITRA_STORAGE_BROKER_PORT, config.NOITRA_STORAGE_BROKER_MAX_CONCURRENT, config.NOITRA_STORAGE_BROKER_TOKEN, config.NOITRA_STORAGE_SERVICE_KEY].some((value) => value !== undefined)) {
    context.addIssue({ code: "custom", path: ["NOITRA_EXECUTION_PROFILE"], message: "Disabled worker profile cannot carry database or storage broker credentials" });
  }
  if (config.NOITRA_INTAKE_PROFILE === "disabled" && [config.NOITRA_CLAMD_HOST, config.NOITRA_CLAMD_PORT].some((value) => value !== undefined)) {
    context.addIssue({ code: "custom", path: ["NOITRA_INTAKE_PROFILE"], message: "Disabled intake profile cannot carry ClamAV configuration" });
  }
  const supplied = [config.NOITRA_STORAGE_BROKER_PORT, config.NOITRA_STORAGE_BROKER_MAX_CONCURRENT, config.NOITRA_STORAGE_BROKER_TOKEN, config.NOITRA_STORAGE_SERVICE_KEY].filter((value) => value !== undefined).length;
  if (supplied !== 0 && supplied !== 4) context.addIssue({ code: "custom", path: ["NOITRA_STORAGE_BROKER_PORT"], message: "Storage broker port, concurrency, token, and service key must be configured together" });
  if (config.NEXT_PUBLIC_SUPABASE_URL && !isSecureSupabaseEndpoint(config.NEXT_PUBLIC_SUPABASE_URL)) {
    context.addIssue({ code: "custom", path: ["NEXT_PUBLIC_SUPABASE_URL"], message: "Non-local Supabase endpoints require HTTPS" });
  }
});

const webDatabaseSchema = z.object({
  NOITRA_PRODUCT_PROFILE: profile,
  NOITRA_EXECUTION_PROFILE: profile,
  NODE_ENV: z.enum(["development", "test", "production"]).optional(),
  NEXT_PUBLIC_SUPABASE_URL: absoluteUrl.optional(),
  WEB_DATABASE_URL: databaseUrl,
  NOITRA_DB_SSL_CA_FILE: z.string().trim().min(1).optional(),
  NOITRA_WEB_DB_POOL_MAX: z.coerce.number().int().min(1).max(24).default(8),
  NOITRA_DB_STATEMENT_TIMEOUT_MS: z.coerce.number().int().min(250).max(60_000).default(10_000),
  NOITRA_DB_LOCK_TIMEOUT_MS: z.coerce.number().int().min(100).max(30_000).default(2_000),
  NOITRA_DB_IDLE_IN_TRANSACTION_TIMEOUT_MS: z.coerce.number().int().min(500).max(60_000).default(15_000),
  NOITRA_DB_CONNECTION_TIMEOUT_MS: z.coerce.number().int().min(500).max(30_000).default(5_000),
  NOITRA_DB_IDLE_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(120_000).default(30_000),
}).strict().superRefine((config, context) => {
  if (config.NODE_ENV === "production" && config.NOITRA_PRODUCT_PROFILE !== "live") context.addIssue({ code: "custom", path: ["NOITRA_PRODUCT_PROFILE"], message: "Production requires the live product profile" });
  if (config.NODE_ENV === "production" && config.NOITRA_EXECUTION_PROFILE !== "live") context.addIssue({ code: "custom", path: ["NOITRA_EXECUTION_PROFILE"], message: "Production requires the live execution profile" });
});

const workerDatabaseSchema = z.object({
  NOITRA_PRODUCT_PROFILE: profile,
  NOITRA_EXECUTION_PROFILE: profile,
  NODE_ENV: z.enum(["development", "test", "production"]).optional(),
  NEXT_PUBLIC_SUPABASE_URL: absoluteUrl.optional(),
  WORKER_DATABASE_URL: databaseUrl,
  NOITRA_DB_SSL_CA_FILE: z.string().trim().min(1).optional(),
  NOITRA_WORKER_DB_POOL_MAX: z.coerce.number().int().min(1).max(24).default(4),
  NOITRA_DB_STATEMENT_TIMEOUT_MS: z.coerce.number().int().min(250).max(60_000).default(10_000),
  NOITRA_DB_LOCK_TIMEOUT_MS: z.coerce.number().int().min(100).max(30_000).default(2_000),
  NOITRA_DB_IDLE_IN_TRANSACTION_TIMEOUT_MS: z.coerce.number().int().min(500).max(60_000).default(15_000),
  NOITRA_DB_CONNECTION_TIMEOUT_MS: z.coerce.number().int().min(500).max(30_000).default(5_000),
  NOITRA_DB_IDLE_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(120_000).default(30_000),
}).strict().superRefine((config, context) => {
  if (config.NODE_ENV === "production" && config.NOITRA_PRODUCT_PROFILE !== "live") context.addIssue({ code: "custom", path: ["NOITRA_PRODUCT_PROFILE"], message: "Production requires the live product profile" });
  if (config.NODE_ENV === "production" && config.NOITRA_EXECUTION_PROFILE !== "live") context.addIssue({ code: "custom", path: ["NOITRA_EXECUTION_PROFILE"], message: "Production requires the live execution profile" });
});

const registryPublisherDatabaseSchema = z.object({
  NOITRA_PRODUCT_PROFILE: z.literal("live"),
  NODE_ENV: z.enum(["development", "test", "production"]).optional(),
  NEXT_PUBLIC_SUPABASE_URL: absoluteUrl,
  PUBLISHER_DATABASE_URL: databaseUrl,
  NOITRA_DB_SSL_CA_FILE: z.string().trim().min(1),
  NOITRA_PUBLISHER_DB_POOL_MAX: z.coerce.number().int().min(1).max(8).default(2),
  NOITRA_DB_STATEMENT_TIMEOUT_MS: z.coerce.number().int().min(250).max(60_000).default(10_000),
  NOITRA_DB_LOCK_TIMEOUT_MS: z.coerce.number().int().min(100).max(30_000).default(2_000),
  NOITRA_DB_IDLE_IN_TRANSACTION_TIMEOUT_MS: z.coerce.number().int().min(500).max(60_000).default(15_000),
  NOITRA_DB_CONNECTION_TIMEOUT_MS: z.coerce.number().int().min(500).max(30_000).default(5_000),
  NOITRA_DB_IDLE_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(120_000).default(30_000),
}).strict().superRefine((config, context) => {
  if (config.NODE_ENV === "production" && !config.PUBLISHER_DATABASE_URL.startsWith("postgres")) {
    context.addIssue({ code: "custom", path: ["PUBLISHER_DATABASE_URL"], message: "A PostgreSQL publisher login is required" });
  }
});

const evaluationVerifierDatabaseSchema = z.object({
  NOITRA_PRODUCT_PROFILE: z.literal("live"),
  NODE_ENV: z.enum(["development", "test", "production"]).optional(),
  NEXT_PUBLIC_SUPABASE_URL: absoluteUrl,
  VERIFIER_DATABASE_URL: databaseUrl,
  NOITRA_DB_SSL_CA_FILE: z.string().trim().min(1),
  NOITRA_VERIFIER_DB_POOL_MAX: z.coerce.number().int().min(1).max(2).default(1),
  NOITRA_DB_STATEMENT_TIMEOUT_MS: z.coerce.number().int().min(250).max(60_000).default(10_000),
  NOITRA_DB_LOCK_TIMEOUT_MS: z.coerce.number().int().min(100).max(30_000).default(2_000),
  NOITRA_DB_IDLE_IN_TRANSACTION_TIMEOUT_MS: z.coerce.number().int().min(500).max(60_000).default(15_000),
  NOITRA_DB_CONNECTION_TIMEOUT_MS: z.coerce.number().int().min(500).max(30_000).default(5_000),
  NOITRA_DB_IDLE_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(120_000).default(30_000),
}).strict();

export type WebRuntimeConfig = z.infer<typeof webRuntimeSchema>;
type ParsedWorkerRuntimeConfig = z.infer<typeof workerRuntimeSchema>;
export type WorkerRuntimeConfig = Omit<ParsedWorkerRuntimeConfig,
  "NOITRA_PLANNING_DEPLOYMENT_LIMITS_JSON" | "NOITRA_EXECUTION_STREAM_LIMITS_JSON" | "NOITRA_BILLING_IMPORT_LIMITS_JSON"> & {
  planningDeploymentLimits?: PlanningLimits;
  executionStreamLimits?: ExecutionStreamLimits;
  providerBillingImportLimits?: ProviderBillingApiLimits;
};

function parseConfig<T>(schema: z.ZodType<T>, values: Record<string, string | undefined>): T {
  const result = schema.safeParse(values);
  if (result.success) return result.data;
  const details = result.error.issues.map((issue) => `${issue.path.join(".") || "environment"}:${issue.message}`).join("; ");
  throw new Error(`RUNTIME_CONFIGURATION_INVALID:${details}`);
}

export function webRuntimeConfig(values: Record<string, string | undefined>): WebRuntimeConfig {
  return parseConfig(webRuntimeSchema, select(values, ["NOITRA_PRODUCT_PROFILE", "NOITRA_EXECUTION_PROFILE", "NOITRA_DEMO_EXECUTION_PROFILE", "NOITRA_DEMO_OWNER_ID", "NOITRA_DEMO_WORKSPACE_ID", "NOITRA_WORK_BYOK_PROFILE", "NOITRA_WAR_SOUL_BYOK_PROFILE", "NOITRA_ROUTE_AUTHORITY_PROFILE", "NOITRA_INTAKE_PROFILE", "NODE_ENV", "NEXT_PUBLIC_SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", "APP_ORIGIN", "WEB_DATABASE_URL", "NOITRA_ADMISSION_POLICY_REVISION", "NOITRA_INTAKE_POLICY_REVISION", "NOITRA_STORAGE_BROKER_URL", "NOITRA_STORAGE_BROKER_TOKEN"]));
}

export function workerRuntimeConfig(values: Record<string, string | undefined>): WorkerRuntimeConfig {
  const parsed = parseConfig(workerRuntimeSchema, select(values, ["NOITRA_PRODUCT_PROFILE", "NOITRA_EXECUTION_PROFILE", "NOITRA_ASSESSMENT_PROFILE", "NOITRA_PLANNING_PROFILE", "NOITRA_ROUTING_PROFILE", "NOITRA_EVALUATION_PIPELINE_PROFILE", "NOITRA_MODEL_EXECUTION_PROFILE", "NOITRA_BILLING_IMPORT_PROFILE", "NOITRA_REGISTRY_SCAN_PROFILE", "NOITRA_EXECUTION_NODE_LEASE_SECONDS", "NOITRA_PLANNING_DEPLOYMENT_LIMITS_JSON", "NOITRA_EXECUTION_STREAM_LIMITS_JSON", "NOITRA_BILLING_IMPORT_LIMITS_JSON", "NOITRA_INTAKE_PROFILE", "NODE_ENV", "NEXT_PUBLIC_SUPABASE_URL", "WORKER_DATABASE_URL", "NOITRA_STORAGE_BROKER_HOST", "NOITRA_STORAGE_BROKER_PORT", "NOITRA_STORAGE_BROKER_MAX_CONCURRENT", "NOITRA_STORAGE_BROKER_TOKEN", "NOITRA_STORAGE_SERVICE_KEY", "NOITRA_CLAMD_HOST", "NOITRA_CLAMD_PORT"]));
  const { NOITRA_PLANNING_DEPLOYMENT_LIMITS_JSON, NOITRA_EXECUTION_STREAM_LIMITS_JSON,
    NOITRA_BILLING_IMPORT_LIMITS_JSON, ...config } = parsed;
  return {
    ...config,
    ...(NOITRA_PLANNING_DEPLOYMENT_LIMITS_JSON === undefined
      ? {} : { planningDeploymentLimits: NOITRA_PLANNING_DEPLOYMENT_LIMITS_JSON }),
    ...(NOITRA_EXECUTION_STREAM_LIMITS_JSON === undefined
      ? {} : { executionStreamLimits: NOITRA_EXECUTION_STREAM_LIMITS_JSON }),
    ...(NOITRA_BILLING_IMPORT_LIMITS_JSON === undefined
      ? {} : { providerBillingImportLimits: NOITRA_BILLING_IMPORT_LIMITS_JSON }),
  };
}

export function supabasePublicConfig(values: Record<string, string | undefined>) {
  return parseConfig(supabasePublic, select(values, ["NEXT_PUBLIC_SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY"]));
}

export type DatabaseRuntimeConfig = {
  connectionString: string;
  supabaseProjectRef?: string;
  sslCaFile?: string;
  profile: "fixture" | "live";
  poolMax: number;
  statementTimeoutMs: number;
  lockTimeoutMs: number;
  idleInTransactionTimeoutMs: number;
  connectionTimeoutMs: number;
  idleTimeoutMs: number;
};

export function databaseRuntimeConfig(role: "web" | "worker" | "publisher" | "verifier", values: Record<string, string | undefined>): DatabaseRuntimeConfig {
  if (role === "publisher") {
    const config = parseConfig(registryPublisherDatabaseSchema, select(values, ["NOITRA_PRODUCT_PROFILE", "NODE_ENV",
      "NEXT_PUBLIC_SUPABASE_URL", "PUBLISHER_DATABASE_URL", "NOITRA_DB_SSL_CA_FILE", "NOITRA_PUBLISHER_DB_POOL_MAX",
      "NOITRA_DB_STATEMENT_TIMEOUT_MS", "NOITRA_DB_LOCK_TIMEOUT_MS", "NOITRA_DB_IDLE_IN_TRANSACTION_TIMEOUT_MS",
      "NOITRA_DB_CONNECTION_TIMEOUT_MS", "NOITRA_DB_IDLE_TIMEOUT_MS"]));
    const projectRef = supabaseProjectRef(config.NEXT_PUBLIC_SUPABASE_URL);
    return { connectionString: config.PUBLISHER_DATABASE_URL,
      ...(projectRef === undefined ? {} : { supabaseProjectRef: projectRef }),
      sslCaFile: config.NOITRA_DB_SSL_CA_FILE,
      profile: "live", poolMax: config.NOITRA_PUBLISHER_DB_POOL_MAX,
      statementTimeoutMs: config.NOITRA_DB_STATEMENT_TIMEOUT_MS, lockTimeoutMs: config.NOITRA_DB_LOCK_TIMEOUT_MS,
      idleInTransactionTimeoutMs: config.NOITRA_DB_IDLE_IN_TRANSACTION_TIMEOUT_MS,
      connectionTimeoutMs: config.NOITRA_DB_CONNECTION_TIMEOUT_MS, idleTimeoutMs: config.NOITRA_DB_IDLE_TIMEOUT_MS };
  }
  if (role === "verifier") {
    const config = parseConfig(evaluationVerifierDatabaseSchema, select(values, ["NOITRA_PRODUCT_PROFILE", "NODE_ENV",
      "NEXT_PUBLIC_SUPABASE_URL", "VERIFIER_DATABASE_URL", "NOITRA_DB_SSL_CA_FILE", "NOITRA_VERIFIER_DB_POOL_MAX",
      "NOITRA_DB_STATEMENT_TIMEOUT_MS", "NOITRA_DB_LOCK_TIMEOUT_MS", "NOITRA_DB_IDLE_IN_TRANSACTION_TIMEOUT_MS",
      "NOITRA_DB_CONNECTION_TIMEOUT_MS", "NOITRA_DB_IDLE_TIMEOUT_MS"]));
    const projectRef = supabaseProjectRef(config.NEXT_PUBLIC_SUPABASE_URL);
    return { connectionString: config.VERIFIER_DATABASE_URL,
      ...(projectRef === undefined ? {} : { supabaseProjectRef: projectRef }),
      sslCaFile: config.NOITRA_DB_SSL_CA_FILE, profile: "live",
      poolMax: config.NOITRA_VERIFIER_DB_POOL_MAX, statementTimeoutMs: config.NOITRA_DB_STATEMENT_TIMEOUT_MS,
      lockTimeoutMs: config.NOITRA_DB_LOCK_TIMEOUT_MS, idleInTransactionTimeoutMs: config.NOITRA_DB_IDLE_IN_TRANSACTION_TIMEOUT_MS,
      connectionTimeoutMs: config.NOITRA_DB_CONNECTION_TIMEOUT_MS, idleTimeoutMs: config.NOITRA_DB_IDLE_TIMEOUT_MS };
  }
  const commonKeys = ["NOITRA_PRODUCT_PROFILE", "NOITRA_EXECUTION_PROFILE", "NODE_ENV", "NEXT_PUBLIC_SUPABASE_URL", "NOITRA_DB_SSL_CA_FILE", "NOITRA_DB_STATEMENT_TIMEOUT_MS", "NOITRA_DB_LOCK_TIMEOUT_MS", "NOITRA_DB_IDLE_IN_TRANSACTION_TIMEOUT_MS", "NOITRA_DB_CONNECTION_TIMEOUT_MS", "NOITRA_DB_IDLE_TIMEOUT_MS"];
  const keys = role === "web" ? [...commonKeys, "WEB_DATABASE_URL", "NOITRA_WEB_DB_POOL_MAX"] : [...commonKeys, "WORKER_DATABASE_URL", "NOITRA_WORKER_DB_POOL_MAX"];
  const selected = select(values, keys);
  if (role === "web") {
    const config = parseConfig(webDatabaseSchema, selected);
    const projectRef = supabaseProjectRef(config.NEXT_PUBLIC_SUPABASE_URL);
    return { connectionString: config.WEB_DATABASE_URL,
      ...(projectRef === undefined ? {} : { supabaseProjectRef: projectRef }),
      ...(config.NOITRA_DB_SSL_CA_FILE === undefined ? {} : { sslCaFile: config.NOITRA_DB_SSL_CA_FILE }),
      profile: config.NOITRA_PRODUCT_PROFILE,
      poolMax: config.NOITRA_WEB_DB_POOL_MAX, statementTimeoutMs: config.NOITRA_DB_STATEMENT_TIMEOUT_MS,
      lockTimeoutMs: config.NOITRA_DB_LOCK_TIMEOUT_MS, idleInTransactionTimeoutMs: config.NOITRA_DB_IDLE_IN_TRANSACTION_TIMEOUT_MS,
      connectionTimeoutMs: config.NOITRA_DB_CONNECTION_TIMEOUT_MS, idleTimeoutMs: config.NOITRA_DB_IDLE_TIMEOUT_MS };
  }
  const config = parseConfig(workerDatabaseSchema, selected);
  const projectRef = supabaseProjectRef(config.NEXT_PUBLIC_SUPABASE_URL);
  return { connectionString: config.WORKER_DATABASE_URL,
    ...(projectRef === undefined ? {} : { supabaseProjectRef: projectRef }),
    ...(config.NOITRA_DB_SSL_CA_FILE === undefined ? {} : { sslCaFile: config.NOITRA_DB_SSL_CA_FILE }),
    profile: config.NOITRA_PRODUCT_PROFILE,
    poolMax: config.NOITRA_WORKER_DB_POOL_MAX, statementTimeoutMs: config.NOITRA_DB_STATEMENT_TIMEOUT_MS,
    lockTimeoutMs: config.NOITRA_DB_LOCK_TIMEOUT_MS, idleInTransactionTimeoutMs: config.NOITRA_DB_IDLE_IN_TRANSACTION_TIMEOUT_MS,
    connectionTimeoutMs: config.NOITRA_DB_CONNECTION_TIMEOUT_MS, idleTimeoutMs: config.NOITRA_DB_IDLE_TIMEOUT_MS };
}

export function registryPublisherRuntimeConfig(values: Record<string, string | undefined>): DatabaseRuntimeConfig | null {
  const profile = values.NOITRA_REGISTRY_PUBLISH_PROFILE ?? "disabled";
  if (profile === "disabled") return null;
  if (profile !== "enabled") throw new Error("REGISTRY_PUBLISH_PROFILE_INVALID");
  return databaseRuntimeConfig("publisher", values);
}

function select(values: Record<string, string | undefined>, keys: readonly string[]): Record<string, string | undefined> {
  return Object.fromEntries(keys.map((key) => [key, values[key] === "" ? undefined : values[key]]));
}

function isSecureSupabaseEndpoint(value: string): boolean {
  return !value.startsWith("http:") || /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?\/?$/.test(value);
}

function supabaseProjectRef(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const match = new URL(value).hostname.match(/^([a-z0-9]{20})\.supabase\.co$/i);
  return match?.[1];
}
