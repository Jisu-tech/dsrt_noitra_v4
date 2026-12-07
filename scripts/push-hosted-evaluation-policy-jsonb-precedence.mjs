import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import pg from "pg";

const { Client } = pg;
const REF = "moikmkmowvizespxikas";
const BASELINE_COUNT = 247;
const BASELINE_VERSION = "20261204000043";
const MIGRATIONS = [
  "20261205000001_evaluation_gate_policy_jsonb_precedence.sql",
  "20261205000002_evaluation_gate_publish_jsonb_precedence.sql",
];
const POLICY_FN = "private.valid_evaluation_gate_policy_body_v1(jsonb)";
const PUBLISH_FN = "private.publish_evaluation_gate_policy(jsonb,bytea,text,uuid,text)";
const CACHE = "C:\\Users\\jisum\\Documents\\Codex\\_noitra-codex-cache\\supabase";
let phase = "configuration";

function fail(code) { throw new Error(code); }

function target() {
  if (process.env.SUPABASE_PROJECT_REF !== REF || process.env.NOITRA_HOSTED_PROJECT_REF !== REF) {
    fail("HOSTED_PROJECT_CONFIRMATION_MISMATCH");
  }
  const expected = process.argv[2] ?? process.env.NOITRA_HOSTED_PROJECT_REF;
  const value = process.env.SUPABASE_DB_ADMIN_URL;
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (expected !== REF) fail("HOSTED_PROJECT_CONFIRMATION_MISMATCH");
  if (!value || !caFile) fail("HOSTED_DB_CONFIGURATION_REQUIRED");
  const url = new URL(value);
  if (!(url.protocol === "postgres:" || url.protocol === "postgresql:") || url.pathname !== "/postgres"
    || url.hostname !== "aws-0-ap-southeast-2.pooler.supabase.com" || url.port !== "5432"
    || decodeURIComponent(url.username).toLowerCase() !== `postgres.${REF}`) {
    fail("HOSTED_DATABASE_TARGET_INVALID");
  }
  return { value, caFile };
}

function migrationBody(source, name) {
  const lines = source.replace(/^\uFEFF/u, "").split(/\r?\n/u);
  const meaningful = lines.map((line, index) => ({ line: line.trim(), index }))
    .filter(({ line }) => line.length > 0 && !line.startsWith("--"));
  const hasBegin = meaningful[0]?.line.toLowerCase() === "begin;";
  const hasCommit = meaningful.at(-1)?.line.toLowerCase() === "commit;";
  if (hasBegin !== hasCommit) fail(`MIGRATION_BOUNDARY_INVALID:${name}`);
  const begins = lines.filter((line) => line.trim().toLowerCase() === "begin;").length;
  const commits = lines.filter((line) => line.trim().toLowerCase() === "commit;").length;
  if ((hasBegin ? begins !== 1 || commits !== 1 : begins !== 0 || commits !== 0)) {
    fail(`MIGRATION_NESTED_BOUNDARY:${name}`);
  }
  if (hasBegin) {
    lines.splice(meaningful.at(-1).index, 1);
    lines.splice(meaningful[0].index, 1);
  }
  return lines.join("\n");
}

function runCli(args, connectionString) {
  const result = spawnSync(process.execPath, [resolve("node_modules/supabase/dist/supabase.js"), ...args,
    "--workdir", process.cwd(), "--db-url", connectionString, "--skip-vault", "--yes"], {
    cwd: process.cwd(), encoding: "utf8", timeout: 120_000, windowsHide: true,
    env: { ...process.env, SUPABASE_TELEMETRY_DISABLED: "1", SUPABASE_NO_UPDATE_NOTIFIER: "1", SUPABASE_HOME: CACHE },
  });
  const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  const found = [...new Set(output.match(/\b\d{14}_[a-z0-9_-]+\.sql\b/giu) ?? [])];
  if (result.error || result.status !== 0) {
    let safe = output.replace(/postgres(?:ql)?:\/\/[^\s]*/giu, "[redacted]").replaceAll(connectionString, "[redacted]");
    const password = new URL(connectionString).password;
    if (password) safe = safe.replaceAll(password, "[redacted]").replaceAll(decodeURIComponent(password), "[redacted]");
    const detail = safe.replace(/[^A-Za-z0-9_.: /-]/gu, " ").split(/\r?\n/u).map((line) => line.trim())
      .filter(Boolean).slice(-3).join(" ").slice(0, 180);
    fail(`${args.includes("--dry-run") ? "SUPABASE_DRY_RUN_FAILED" : "SUPABASE_PUSH_FAILED"}${detail ? `:${detail}` : ""}`);
  }
  if (found.length !== MIGRATIONS.length || found.some((name, index) => name !== MIGRATIONS[index])) {
    fail("UNEXPECTED_HOSTED_MIGRATION_SET");
  }
}

async function main() {
  const { value: connectionString, caFile } = target();
  const ca = await readFile(caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) fail("DATABASE_CA_CERTIFICATE_INVALID");
  const files = (await Promise.all(MIGRATIONS.map(async (name) => ({
    name, body: migrationBody(await readFile(resolve("supabase/migrations", name), "utf8"), name),
  }))));

  const client = new Client({ connectionString, ssl: { ca, rejectUnauthorized: true }, connectionTimeoutMillis: 10_000,
    application_name: "noitra-evaluation-policy-jsonb-hosted-qualification" });
  let connected = false;
  let transaction = false;
  let alreadyApplied = false;
  try {
    phase = "hosted_baseline";
    await client.connect(); connected = true;
    const baseline = (await client.query(`select current_database() as db,current_user as role,
      current_setting('server_version') as server_version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
      to_regprocedure($1) is not null as validator_present,to_regprocedure($2) is not null as publisher_present,
      (select pg_catalog.pg_get_userbyid(p.proowner) from pg_catalog.pg_proc p where p.oid=to_regprocedure($1)) as validator_owner,
      (select pg_catalog.pg_get_userbyid(p.proowner) from pg_catalog.pg_proc p where p.oid=to_regprocedure($2)) as publisher_owner`,
    [POLICY_FN, PUBLISH_FN])).rows[0];
    alreadyApplied = Number(baseline.migration_count) === BASELINE_COUNT + MIGRATIONS.length
      && baseline.latest_version === MIGRATIONS.at(-1).slice(0,14);
    const expectedBaseline = Number(baseline.migration_count) === BASELINE_COUNT
      && baseline.latest_version === BASELINE_VERSION;
    if (baseline.db !== "postgres" || baseline.role !== "postgres"
      || Number(String(baseline.server_version).split(".", 1)[0]) !== 17
      || (!expectedBaseline && !alreadyApplied)
      || baseline.validator_present !== true || baseline.publisher_present !== true
      || baseline.validator_owner !== "noitra_rpc_owner" || baseline.publisher_owner !== "noitra_rpc_owner") {
      fail("HOSTED_MIGRATION_BASELINE_MISMATCH");
    }

    if (!alreadyApplied) {
    phase = "rollback_qualification";
    await client.query("begin isolation level serializable"); transaction = true;
    await client.query("set local lock_timeout='5s'; set local statement_timeout='60s'; set local idle_in_transaction_session_timeout='90s'");
    await client.query("select pg_advisory_xact_lock(hashtextextended('noitra:hosted:migration-qualification:248-249',0))");
    for (const migration of files) await client.query(migration.body);

    const validatorBody = (await client.query("select pg_get_functiondef($1::regprocedure) as body", [POLICY_FN])).rows[0].body;
    const publisherBody = (await client.query("select pg_get_functiondef($1::regprocedure) as body", [PUBLISH_FN])).rows[0].body;
    if (!validatorBody.includes("(v_definition->'acceptancePredicate') ?&")
      || !publisherBody.includes("(p_policy_body->>'evaluationPolicyRevision')")
      || !publisherBody.includes("(p_policy_body->>'rubricDigest')")) fail("JSONB_PRECEDENCE_FIX_NOT_INSTALLED_IN_QUALIFICATION");

    const qualified = (await client.query(`select
      (select pg_catalog.pg_get_userbyid(p.proowner)='noitra_rpc_owner' from pg_catalog.pg_proc p where p.oid=to_regprocedure($1)) as validator_owner,
      (select pg_catalog.pg_get_userbyid(p.proowner)='noitra_rpc_owner' from pg_catalog.pg_proc p where p.oid=to_regprocedure($2)) as publisher_owner,
      has_function_privilege('noitra_registry_operator',$2,'EXECUTE') as operator_publish_allowed,
      not has_function_privilege('noitra_web',$1,'EXECUTE') as web_validator_denied,
      not has_function_privilege('noitra_web',$2,'EXECUTE') as web_publisher_denied,
      not has_function_privilege('authenticated',$2,'EXECUTE') as browser_publisher_denied,
      position('(v_definition->''acceptancePredicate'') ?&' in pg_get_functiondef(to_regprocedure($1)))>0 as validator_precedence_fixed,
      position('(p_policy_body->>''evaluationPolicyRevision'')' in pg_get_functiondef(to_regprocedure($2)))>0 as publisher_precedence_fixed`,
    [POLICY_FN, PUBLISH_FN])).rows[0];
    if (Object.values(qualified).some((value) => value !== true)) fail("HOSTED_ROLLBACK_QUALIFICATION_FAILED");
    await client.query("rollback"); transaction = false;

    phase = "rollback_postcheck";
    const afterRollback = (await client.query(`select
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
      not exists(select 1 from private.evaluation_verifier_revisions where verifier_id='qual.hosted.verifier') as verifier_absent,
      not exists(select 1 from private.evaluation_gate_policy_revisions where evaluation_policy_revision='qual.hosted.policy.v1') as policy_absent`)).rows[0];
    if (Number(afterRollback.migration_count) !== BASELINE_COUNT || afterRollback.latest_version !== BASELINE_VERSION
      || afterRollback.verifier_absent !== true || afterRollback.policy_absent !== true) {
      fail("HOSTED_ROLLBACK_POSTCHECK_FAILED");
    }
    }
  } finally {
    if (connected && transaction) await client.query("rollback").catch(() => {});
    if (connected) await client.end();
  }

  if (!alreadyApplied) {
    phase = "cli_dry_run";
    runCli(["db", "push", "--dry-run"], connectionString);
    phase = "cli_push";
    runCli(["db", "push"], connectionString);
  }

  phase = "hosted_postcheck";
  const verify = new Client({ connectionString, ssl: { ca, rejectUnauthorized: true }, connectionTimeoutMillis: 10_000,
    application_name: "noitra-evaluation-policy-jsonb-hosted-postcheck" });
  try {
    await verify.connect();
    const row = (await verify.query(`select current_user as role,current_setting('server_version') as server_version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
      (select pg_catalog.pg_get_userbyid(p.proowner)='noitra_rpc_owner' from pg_catalog.pg_proc p where p.oid=to_regprocedure($1)) as validator_owner,
      (select pg_catalog.pg_get_userbyid(p.proowner)='noitra_rpc_owner' from pg_catalog.pg_proc p where p.oid=to_regprocedure($2)) as publisher_owner,
      not has_function_privilege('noitra_web',$1,'EXECUTE') as web_validator_denied,
      not has_function_privilege('noitra_web',$2,'EXECUTE') as web_publisher_denied,
      not has_function_privilege('authenticated',$2,'EXECUTE') as browser_publisher_denied,
      position('(v_definition->''acceptancePredicate'') ?&' in pg_get_functiondef(to_regprocedure($1)))>0 as validator_precedence_fixed,
      position('(p_policy_body->>''evaluationPolicyRevision'')' in pg_get_functiondef(to_regprocedure($2)))>0 as publisher_precedence_fixed,
      (select count(*)::integer=2 from supabase_migrations.schema_migrations where version=any($3::text[])) as both_migrations_applied`,
    [POLICY_FN,PUBLISH_FN,MIGRATIONS.map((name)=>name.slice(0,14))])).rows[0];
    if (row.role !== "postgres" || Number(String(row.server_version).split(".",1)[0]) !== 17
      || Number(row.migration_count) !== BASELINE_COUNT + MIGRATIONS.length
      || row.latest_version !== MIGRATIONS.at(-1).slice(0,14)
      || Object.entries(row).some(([key,value]) => key !== "role" && key !== "server_version" && key !== "migration_count"
        && key !== "latest_version" && value !== true)) fail("HOSTED_MIGRATION_POSTCHECK_FAILED");
  } finally { await verify.end(); }

  process.stdout.write(`${JSON.stringify({ projectRef: REF, migrations: MIGRATIONS.map((name)=>name.slice(0,14)),
    strictTls: true, rollbackQualification: alreadyApplied ? "previously_passed_and_rolled_back" : "passed_and_rolled_back",
    exactDryRun: alreadyApplied ? "verified_on_prior_apply" : "passed", applied: true, alreadyApplied,
    hostedMigrationCount: BASELINE_COUNT+MIGRATIONS.length, latestMigration: MIGRATIONS.at(-1).slice(0,14),
    privilegeAndFunctionPostchecks: "passed", providerCalls: 0, modelExecution: "unchanged" })}\n`);
}

main().catch((error) => {
  const state = error && typeof error === "object" && "code" in error && typeof error.code === "string"
    && /^[0-9A-Z]{5}$/u.test(error.code) ? `POSTGRES_${error.code}` : null;
  const raw = error instanceof Error ? error.message : "";
  const safeMessage = raw.replace(/[^A-Za-z0-9_ -]/gu, " ").trim().slice(0, 140);
  const message = raw && /^[A-Z][A-Z0-9_]{0,120}$/u.test(raw) ? raw
    : state ? `${state}${safeMessage ? `:${safeMessage}` : ""}` : "HOSTED_EVALUATION_POLICY_MIGRATION_FAILED";
  process.stderr.write(`${JSON.stringify({ phase, error: message })}\n`);
  process.exitCode = 1;
});
