import { readFile, mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import pg from "pg";

const { Client } = pg;
const REF = "moikmkmowvizespxikas";
const BASELINE_COUNT = 231;
const BASELINE_VERSION = "20261130000026";
const VERSION = "20261201000001";
const NAME = `${VERSION}_openrouter_chat_completions_execution_surface.sql`;
const MIGRATION = resolve("supabase/migrations", NAME);
const CACHE = "C:\\Users\\jisum\\Documents\\Codex\\_noitra-codex-cache\\supabase";
const FUNCTIONS = [
  ["private.issue_byok_credential_entitlement_v1(uuid,uuid,uuid,uuid,uuid,integer)", "issue_byok_credential_entitlement_v1", "fb654f94e56039299f86aec9a1688eb6785e4ed98235b3673b585388dfea71b4"],
  ["private.issue_execution_send_permit_with_execution_fit_v2(uuid,uuid,uuid,bigint,uuid,text)", "issue_execution_send_permit_with_execution_fit_v2", "3c3f04af6f42228d91b85b1ef7fc1ff49d7790b5f61608619582e020a6034c66"],
  ["private.list_byok_execution_route_options(uuid,uuid,uuid)", "list_byok_execution_route_options", "6f75f40ba7f70209c2107882f1f311a9745e666fbd7694acd8375d57b49e4c97"],
  ["private.read_execution_token_fit_calibration_v2(uuid,uuid,uuid,bigint,jsonb,bytea,text)", "read_execution_token_fit_calibration_v2", "660f41b082efff62e6c0a9faf9e6d0dabbfbd6b7bf74dc928c9b4210b0ec5332"],
  ["private.read_routing_token_fit_calibration_v2(uuid,uuid,uuid,bigint,jsonb,bytea,text)", "read_routing_token_fit_calibration_v2", "3456161f674717a0e4be8ec3f7ca5632c822b543764d4596f9af27bc15526eb0"],
  ["private.read_work_byok_baseline_route_source_v1(uuid,uuid,uuid,bigint)", "read_work_byok_baseline_route_source_v1", "875c85698710771a0c72fc795d4058bf64bd6cf335817322aa333aab64d7d6c9"],
  ["private.record_execution_attempt_token_fit_v2(uuid,uuid,uuid,bigint,uuid,text,jsonb,text,bytea,jsonb,text,bytea,jsonb,text,bytea,jsonb,bytea)", "record_execution_attempt_token_fit_v2", "cc256498a006341031db3144745aed5b644928bec9404e6fad13e78bcc194fb8"],
  ["private.record_execution_token_fit_calibration_sample(uuid,uuid,uuid,bigint,uuid,jsonb,text,bytea,jsonb,text,bytea)", "record_execution_token_fit_calibration_sample", "20657af24c58698832f0b554c26979fcbc526100294c803f5139e9c5336b5dd3"],
];

function fail(code) { throw new Error(code); }

function targetUrl(value) {
  if (!value) fail("SUPABASE_DB_ADMIN_URL_REQUIRED");
  const url = new URL(value);
  const username = decodeURIComponent(url.username).toLowerCase();
  if (!["postgres:", "postgresql:"].includes(url.protocol) || url.pathname !== "/postgres"
    || !(url.hostname === `db.${REF}.supabase.co`
      || url.hostname.endsWith(".pooler.supabase.com") && username === `postgres.${REF}` && url.port === "5432")) {
    fail("DATABASE_URL_TARGET_INVALID");
  }
  return value;
}

async function connect(url, ca, applicationName) {
  const client = new Client({ connectionString: url, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: applicationName });
  await client.connect();
  return client;
}

async function snapshot(client) {
  const names = FUNCTIONS.map(([, name]) => name);
  const { rows } = await client.query(`select p.proname,
      pg_catalog.pg_get_userbyid(p.proowner) as owner, coalesce(p.proacl::text,'') as acl,
      p.prosecdef as security_definer, p.proconfig::text as function_config,
      pg_catalog.pg_get_functiondef(p.oid) as definition
    from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid=p.pronamespace
    where n.nspname='private' and p.proname=any($1::text[])`, [names]);
  if (rows.length !== FUNCTIONS.length) fail("FUNCTION_SET_MISMATCH");
  return new Map(rows.map((row) => [row.proname, row]));
}

function checkBaseline(rows) {
  for (const [, name, digest] of FUNCTIONS) {
    const row = rows.get(name);
    if (row.owner !== "noitra_rpc_owner" || row.security_definer !== true
      || createHash("sha256").update(row.definition).digest("hex") !== digest) {
      fail(`HOSTED_FUNCTION_BASELINE_MISMATCH:${name}`);
    }
  }
}

function checkPatched(rows) {
  const requirements = {
    issue_byok_credential_entitlement_v1: ["openrouter_chat_completions_sse_v1"],
    issue_execution_send_permit_with_execution_fit_v2: ["noitra.openrouter.chat-completions-sse.v1", "openrouter_chat_completions_sse_v1"],
    list_byok_execution_route_options: ["openrouter_chat_completions_sse_v1", "/api/v1/chat/completions"],
    read_execution_token_fit_calibration_v2: ["openrouter_chat_completions_sse_v1", "tiktoken-1.0.22:cl100k_base:cross_provider_proxy_tiktoken"],
    read_routing_token_fit_calibration_v2: ["openrouter_chat_completions_sse_v1", "tiktoken-1.0.22:cl100k_base:cross_provider_proxy_tiktoken"],
    read_work_byok_baseline_route_source_v1: ["openrouter_chat_completions_sse_v1", "noitra.openrouter.chat-completions-sse.v1"],
    record_execution_attempt_token_fit_v2: ["openrouter_chat_completions_sse_v1", "tiktoken-1.0.22:cl100k_base:cross_provider_proxy_tiktoken"],
    record_execution_token_fit_calibration_sample: ["openrouter_chat_completions_sse_v1", "noitra.openrouter.chat-completions-sse.v1"],
  };
  for (const [, name] of FUNCTIONS) {
    const row = rows.get(name);
    if (row.owner !== "noitra_rpc_owner" || row.security_definer !== true
      || !String(row.function_config).includes("search_path=\\\"\\\"")) fail(`FUNCTION_BOUNDARY_CHANGED:${name}`);
    if (requirements[name].some((required) => !row.definition.includes(required))) fail(`OPENROUTER_SURFACE_INCOMPLETE:${name}`);
  }
}

async function hostedState(client) {
  return (await client.query(`select current_user as role,current_setting('server_version') as server_version,
    (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
    (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
    exists(select 1 from supabase_migrations.schema_migrations where version=$1) as migration_applied`, [VERSION])).rows[0];
}

function runCli(args, adminUrl) {
  const result = spawnSync(process.execPath, [resolve("node_modules/supabase/dist/supabase.js"), ...args,
    "--workdir", process.cwd(), "--db-url", adminUrl, "--skip-vault", "--yes"], {
    cwd: process.cwd(), encoding: "utf8", timeout: 120_000, windowsHide: true,
    env: { ...process.env, SUPABASE_TELEMETRY_DISABLED: "1", SUPABASE_NO_UPDATE_NOTIFIER: "1", SUPABASE_HOME: CACHE },
  });
  if (result.error || result.status !== 0) fail(args.includes("--dry-run") ? "SUPABASE_DRY_RUN_FAILED" : "SUPABASE_PUSH_FAILED");
  const names = [...new Set(`${result.stdout ?? ""}\n${result.stderr ?? ""}`
    .match(/\b\d{14}_[a-z0-9_-]+\.sql\b/giu) ?? [])];
  if (names.length !== 1 || names[0] !== NAME) fail("UNEXPECTED_MIGRATION_SET");
}

async function main() {
  const confirm = process.argv[2] ?? process.env.NOITRA_HOSTED_PROJECT_REF;
  if (process.env.SUPABASE_PROJECT_REF !== REF || confirm !== REF || !process.env.NOITRA_DB_SSL_CA_FILE) {
    fail("PROJECT_OR_CA_CONFIRMATION_REQUIRED");
  }
  const adminUrl = targetUrl(process.env.SUPABASE_DB_ADMIN_URL);
  const ca = await readFile(process.env.NOITRA_DB_SSL_CA_FILE, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) fail("DATABASE_CA_CERTIFICATE_INVALID");
  const migration = await readFile(MIGRATION, "utf8");
  const begin = migration.indexOf("begin;"), commit = migration.lastIndexOf("commit;");
  if (begin < 0 || commit <= begin) fail("MIGRATION_SHAPE_INVALID");
  await mkdir(CACHE, { recursive: true });

  const client = await connect(adminUrl, ca, "noitra-openrouter-surface-qualification");
  let transaction = false;
  let priorBoundaries;
  try {
    const state = await hostedState(client);
    if (state.role !== "postgres" || Number(String(state.server_version).split(".", 1)[0]) !== 17) fail("HOSTED_TARGET_MISMATCH");
    if (Number(state.migration_count) === BASELINE_COUNT + 1 && state.latest_version === VERSION && state.migration_applied) {
      checkPatched(await snapshot(client));
      process.stdout.write(`${JSON.stringify({ projectRef: REF, migration: NAME, alreadyApplied: true,
        migrationCount: Number(state.migration_count), strictTls: true, functionsUpdated: FUNCTIONS.length })}\n`);
      return;
    }
    if (Number(state.migration_count) !== BASELINE_COUNT || state.latest_version !== BASELINE_VERSION || state.migration_applied) {
      fail("HOSTED_MIGRATION_BASELINE_MISMATCH");
    }
    const before = await snapshot(client);
    checkBaseline(before);
    priorBoundaries = new Map([...before].map(([name, row]) => [name,
      `${row.owner}|${row.acl}|${row.security_definer}|${row.function_config}`]));

    await client.query("begin; set local lock_timeout='5s'; set local statement_timeout='60s'; set local idle_in_transaction_session_timeout='90s'");
    transaction = true;
    await client.query(migration.slice(begin + "begin;".length, commit));
    const qualified = await snapshot(client);
    checkPatched(qualified);
    for (const [name, row] of qualified) {
      const beforeRow = before.get(name);
      if (priorBoundaries.get(name) !== `${row.owner}|${row.acl}|${row.security_definer}|${row.function_config}`) {
        fail(`FUNCTION_BOUNDARY_CHANGED:${name}`);
      }
      if (row.definition === beforeRow.definition) fail(`FUNCTION_UNCHANGED:${name}`);
    }
    await client.query("rollback");
    transaction = false;
  } finally {
    if (transaction) await client.query("rollback").catch(() => {});
    await client.end();
  }

  runCli(["db", "push", "--dry-run"], adminUrl);
  const beforeApply = await connect(adminUrl, ca, "noitra-openrouter-surface-pre-apply");
  try {
    const state = await hostedState(beforeApply);
    if (Number(state.migration_count) !== BASELINE_COUNT || state.latest_version !== BASELINE_VERSION
      || state.migration_applied) fail("HOSTED_BASELINE_CHANGED_BEFORE_APPLY");
  } finally { await beforeApply.end(); }
  runCli(["db", "push"], adminUrl);

  const after = await connect(adminUrl, ca, "noitra-openrouter-surface-post-apply");
  try {
    const state = await hostedState(after);
    if (state.role !== "postgres" || Number(String(state.server_version).split(".", 1)[0]) !== 17
      || Number(state.migration_count) !== BASELINE_COUNT + 1 || state.latest_version !== VERSION || !state.migration_applied) {
      fail("HOSTED_MIGRATION_POSTCONDITION_FAILED");
    }
    const rows = await snapshot(after);
    checkPatched(rows);
    for (const [name, row] of rows) {
      if (priorBoundaries.get(name) !== `${row.owner}|${row.acl}|${row.security_definer}|${row.function_config}`) {
        fail(`FUNCTION_BOUNDARY_CHANGED:${name}`);
      }
    }
    process.stdout.write(`${JSON.stringify({ projectRef: REF, migration: NAME,
      migrationCount: Number(state.migration_count), serverVersion: state.server_version,
      functionsUpdated: rows.size, strictTls: true, ownersAndAclsPreserved: true, applied: true,
      routeCreated: false, providerRequestsSent: false, executionReleaseChanged: false })}\n`);
  } finally { await after.end(); }
}

main().catch((error) => {
  const message = error instanceof Error && /^[A-Z][A-Z0-9_]{0,100}(?::[A-Za-z0-9_.: /-]{0,220})?$/u.test(error.message)
    ? error.message : "OPENROUTER_SURFACE_MIGRATION_FAILED";
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
});
