import pg from "pg";

const { Client } = pg;
const projectRef = process.env.SUPABASE_PROJECT_REF;
const targetRef = process.env.NOITRA_BILLING_IMPORT_TARGET_REF;
const databaseUrl = process.env.SUPABASE_DB_URL;
const importId = process.env.NOITRA_BILLING_IMPORT_ID;
const provider = process.env.NOITRA_BILLING_PROVIDER;
const source = process.env.NOITRA_BILLING_SOURCE;
const billingAccountRef = process.env.NOITRA_BILLING_ACCOUNT_REF;
const queryStartUtc = process.env.NOITRA_BILLING_START_UTC;
const queryEndUtc = process.env.NOITRA_BILLING_END_UTC;
const maxAttemptsText = process.env.NOITRA_BILLING_MAX_ATTEMPTS;
const confirmation = process.env.NOITRA_BILLING_IMPORT_CONFIRM;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function required(value, name) {
  if (typeof value !== "string" || value.length === 0) throw new Error(`${name}_REQUIRED`);
  return value;
}

function parseUtcDay(value, name) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T00:00:00(?:\.000)?Z$/.test(value)) {
    throw new Error(`${name}_MUST_BE_UTC_DAY_BOUNDARY`);
  }
  const time = Date.parse(value);
  if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== value.slice(0, 10)) {
    throw new Error(`${name}_INVALID`);
  }
  return new Date(time).toISOString();
}

function isSupabaseDatabaseTarget(parsedUrl, ref) {
  if (parsedUrl.pathname !== "/postgres") return false;
  const host = parsedUrl.hostname.toLowerCase();
  const username = decodeURIComponent(parsedUrl.username).toLowerCase();
  const direct = host === `db.${ref}.supabase.co`;
  const pooler = host.endsWith(".pooler.supabase.com") && username === `postgres.${ref}`;
  return direct || pooler;
}

function validateInput() {
  required(databaseUrl, "SUPABASE_DB_URL");
  const ref = required(projectRef, "SUPABASE_PROJECT_REF");
  if (!/^[a-z0-9]{20}$/.test(ref) || required(targetRef, "NOITRA_BILLING_IMPORT_TARGET_REF") !== ref) {
    throw new Error("PROJECT_CONFIRMATION_MISMATCH");
  }
  const id = required(importId, "NOITRA_BILLING_IMPORT_ID");
  if (!uuidPattern.test(id)) throw new Error("IMPORT_ID_INVALID");
  if (confirmation !== `ENQUEUE_PROVIDER_BILLING_IMPORT:${ref}:${id}`) {
    throw new Error("EXPLICIT_PROJECT_AND_IMPORT_CONFIRMATION_REQUIRED");
  }
  if (provider !== "openai" && provider !== "anthropic") throw new Error("PROVIDER_INVALID");
  const expectedSource = provider === "openai"
    ? "openai_admin_costs_api" : "anthropic_usage_cost_analytics_api";
  if (source !== expectedSource) throw new Error("BILLING_SOURCE_PROVIDER_MISMATCH");
  const account = required(billingAccountRef, "NOITRA_BILLING_ACCOUNT_REF");
  if (account.length > 256 || /[\u0000-\u001f\u007f]/u.test(account)) throw new Error("BILLING_ACCOUNT_REF_INVALID");
  const start = parseUtcDay(required(queryStartUtc, "NOITRA_BILLING_START_UTC"), "NOITRA_BILLING_START_UTC");
  const end = parseUtcDay(required(queryEndUtc, "NOITRA_BILLING_END_UTC"), "NOITRA_BILLING_END_UTC");
  const durationDays = (Date.parse(end) - Date.parse(start)) / 86_400_000;
  if (!Number.isInteger(durationDays) || durationDays < 1 || durationDays > 366) throw new Error("BILLING_RANGE_MUST_BE_1_TO_366_UTC_DAYS");
  const maxAttempts = Number(maxAttemptsText);
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 10
    || String(maxAttempts) !== maxAttemptsText) throw new Error("MAX_ATTEMPTS_MUST_BE_1_TO_10");
  const parsedUrl = new URL(databaseUrl);
  if (parsedUrl.protocol !== "postgres:" && parsedUrl.protocol !== "postgresql:") throw new Error("DATABASE_URL_SCHEME_INVALID");
  if (!isSupabaseDatabaseTarget(parsedUrl, ref)) throw new Error("DATABASE_URL_PROJECT_REF_MISMATCH");
  return { ref, id, account, start, end, maxAttempts };
}

async function enqueue() {
  const scope = validateInput();
  const client = new Client({ connectionString: databaseUrl,
    application_name: "noitra-provider-billing-import-enqueue", connectionTimeoutMillis: 5_000 });
  await client.connect();
  try {
    const server = await client.query(`select current_database() as database_name,
      current_user as database_role, current_setting('server_version_num')::integer as server_version_num`);
    if (server.rows[0]?.database_name !== "postgres" || server.rows[0]?.database_role !== "postgres"
      || Number(server.rows[0]?.server_version_num) < 160000) {
      throw new Error("HOSTED_POSTGRES_ADMIN_CONNECTION_REQUIRED");
    }
    const readiness = await client.query(`select
      to_regprocedure('private.enqueue_provider_billing_import_job_v1(jsonb)') is not null as enqueue_rpc,
      to_regprocedure('private.begin_provider_billing_import_v1(uuid,jsonb)') is not null as import_schema,
      exists(select 1 from storage.buckets b where b.id='noitra-billing-source'
        and b.public=false and b.file_size_limit=8388608) as source_bucket_ready`);
    if (readiness.rows[0]?.enqueue_rpc !== true || readiness.rows[0]?.import_schema !== true) {
      throw new Error("PROVIDER_BILLING_IMPORT_MIGRATIONS_NOT_APPLIED");
    }
    if (readiness.rows[0]?.source_bucket_ready !== true) throw new Error("PROVIDER_BILLING_SOURCE_BUCKET_NOT_READY");
    const request = {
      schemaVersion: 1, importId: scope.id, provider, source,
      billingAccountRef: scope.account, queryStartUtc: scope.start,
      queryEndUtc: scope.end, maxAttempts: scope.maxAttempts,
    };
    const result = await client.query(
      "select private.enqueue_provider_billing_import_job_v1($1::jsonb) as receipt",
      [JSON.stringify(request)],
    );
    const receipt = result.rows[0]?.receipt;
    if (receipt === null || typeof receipt !== "object" || Array.isArray(receipt)
      || receipt.schemaVersion !== 1 || receipt.importId !== scope.id
      || !["queued", "leased", "complete", "incomplete"].includes(receipt.state)
      || typeof receipt.replayed !== "boolean") {
      throw new Error("PROVIDER_BILLING_IMPORT_ENQUEUE_RECEIPT_INVALID");
    }
    process.stdout.write(JSON.stringify({ status: "accepted", importId: scope.id,
      state: receipt.state, replayed: receipt.replayed }) + "\n");
  } finally {
    await client.end();
  }
}

enqueue().catch((error) => {
  const message = error instanceof Error ? error.message : "";
  const code = /^[A-Z][A-Z0-9_]{0,100}$/.test(message) ? message : "PROVIDER_BILLING_IMPORT_ENQUEUE_FAILED";
  process.stderr.write(`Provider billing import enqueue failed: ${code}\n`);
  process.exitCode = 1;
});
