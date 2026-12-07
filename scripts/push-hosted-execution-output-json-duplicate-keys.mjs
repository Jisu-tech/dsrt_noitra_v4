import { copyFile, mkdir, readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import pg from "pg";

const { Client } = pg;
const REF = "moikmkmowvizespxikas";
const BASE_VERSION = "20261201000001";
const BASE_COUNT = 232;
const VERSION = "20261202000001";
const COUNT = 233;
const MIGRATION = `${VERSION}_execution_output_json_duplicate_keys.sql`;
const GUARD = "private.guard_local_execution_node_authority_v1()";
const CACHE = "C:\\Users\\jisum\\Documents\\Codex\\_noitra-codex-cache\\supabase";
let phase = "target_validation";

function fail(code) { throw new Error(code); }
function ensureChecks(row, code) {
  if (!row || Object.values(row).some((value) => value !== true)) fail(code);
}

function target() {
  if (process.env.SUPABASE_PROJECT_REF !== REF
    || (process.argv[2] ?? process.env.NOITRA_HOSTED_PROJECT_REF) !== REF) {
    fail("PROJECT_CONFIRMATION_MISMATCH");
  }
  const connectionString = process.env.SUPABASE_DB_ADMIN_URL;
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (!connectionString || !caFile) fail("HOSTED_DATABASE_CONFIGURATION_REQUIRED");
  const url = new URL(connectionString);
  const username = decodeURIComponent(url.username).toLowerCase();
  if (!["postgres:", "postgresql:"].includes(url.protocol) || url.pathname !== "/postgres"
    || !(url.hostname === `db.${REF}.supabase.co`
      || (url.hostname.endsWith(".pooler.supabase.com") && username === `postgres.${REF}` && url.port === "5432"))) {
    fail("DATABASE_URL_PROJECT_REF_MISMATCH");
  }
  return { connectionString, caFile };
}

async function prepareCliProject() {
  const sourceDirectory = resolve("supabase");
  const names = (await readdir(resolve(sourceDirectory, "migrations"))).filter((name) => /^\d{14}_.+\.sql$/u.test(name)).sort();
  if (names.length !== COUNT || names.at(-1) !== MIGRATION) fail("LOCAL_MIGRATION_INVENTORY_MISMATCH");
  const stage = resolve(CACHE, `projects\\${VERSION}-migration-push`);
  const migrations = resolve(stage, "supabase", "migrations");
  await mkdir(migrations, { recursive: true });
  await copyFile(resolve(sourceDirectory, "config.toml"), resolve(stage, "supabase", "config.toml"));
  for (const name of names) await copyFile(resolve(sourceDirectory, "migrations", name), resolve(migrations, name));
  const stagedNames = (await readdir(migrations)).filter((name) => /^\d{14}_.+\.sql$/u.test(name)).sort();
  if (JSON.stringify(stagedNames) !== JSON.stringify(names)) fail("STAGED_MIGRATION_INVENTORY_MISMATCH");
  return stage;
}

function runCli(args, connectionString, workdir) {
  const result = spawnSync(process.execPath, [resolve("node_modules/supabase/dist/supabase.js"), ...args,
    "--workdir", workdir, "--db-url", connectionString, "--skip-vault", "--yes"], {
    cwd: workdir, encoding: "utf8", timeout: 120_000, windowsHide: true,
    env: { ...process.env, SUPABASE_TELEMETRY_DISABLED: "1", SUPABASE_NO_UPDATE_NOTIFIER: "1", SUPABASE_HOME: CACHE },
  });
  const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  if (result.error || result.status !== 0) {
    const safe = output.replace(/postgres(?:ql)?:\/\/[^\s]*/giu, "[redacted]");
    const detail = safe.replace(/[^A-Za-z0-9_.: /-]/gu, " ").split(/\r?\n/u)
      .map((line) => line.trim()).filter(Boolean).slice(-3).join(" ").slice(0, 180);
    fail(`${args.includes("--dry-run") ? "SUPABASE_DRY_RUN_FAILED" : "SUPABASE_PUSH_FAILED"}${detail ? `:${detail}` : ""}`);
  }
  const found = [...new Set(output.match(/\b\d{14}_[a-z0-9_-]+\.sql\b/giu) ?? [])].sort();
  if (JSON.stringify(found) !== JSON.stringify([MIGRATION])) fail("UNEXPECTED_PENDING_MIGRATION_SET");
}

function clientConfig(connectionString, ca, applicationName) {
  return new Client({ connectionString, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: applicationName });
}

async function readBaseline(client) {
  const result = await client.query(`select current_database()='postgres' as database_ok,
    current_user='postgres' as role_ok, current_setting('server_version') like '17.%' as version_ok,
    (select count(*)::integer from supabase_migrations.schema_migrations)=$1 as count_ok,
    (select version from supabase_migrations.schema_migrations order by version desc limit 1)=$2 as version_head_ok,
    to_regprocedure($3) is not null as guard_present,
    to_regprocedure('private.valid_local_operation_v1(jsonb)') is not null as validator_present,
    not exists(select 1 from supabase_migrations.schema_migrations where version=$4) as migration_absent`,
  [BASE_COUNT, BASE_VERSION, GUARD, VERSION]);
  ensureChecks(result.rows[0], "HOSTED_MIGRATION_BASELINE_MISMATCH");
}

async function main() {
  const { connectionString, caFile } = target();
  const ca = await readFile(caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) fail("DATABASE_CA_CERTIFICATE_INVALID");
  await mkdir(CACHE, { recursive: true });
  const source = (await readFile(resolve("supabase/migrations", MIGRATION), "utf8")).replace(/^\uFEFF/u, "");
  const lines = source.split(/\r?\n/u);
  const withoutComments = lines.filter((line) => !line.trim().startsWith("--")).join("\n").trim();
  if (!/^begin;[\s\S]*commit;$/iu.test(withoutComments)) fail("MIGRATION_BOUNDARY_INVALID");
  const body = withoutComments.replace(/^begin;\s*/iu, "").replace(/\s*commit;$/iu, "");
  if (!body.includes("noitra-ajv-draft07-8.20.0-v1")
    || !body.includes("noitra-ajv-draft07-8.20.0-v2")
    || !body.includes("private.valid_local_operation_v1")) fail("MIGRATION_CONTENT_MISMATCH");

  const qualification = clientConfig(connectionString, ca, "noitra-output-json-duplicate-keys-rollback-qualification");
  let connected = false;
  let inTransaction = false;
  try {
    phase = "rollback_qualification";
    await qualification.connect(); connected = true;
    await readBaseline(qualification);
    const prior = await qualification.query("select pg_get_functiondef($1::regprocedure) as definition", [GUARD]);
    const previousDefinition = prior.rows[0]?.definition;
    if (typeof previousDefinition !== "string" || !previousDefinition.includes("noitra-ajv-draft07-8.20.0-v1")) {
      fail("HOSTED_GUARD_BASELINE_MISMATCH");
    }
    await qualification.query("begin"); inTransaction = true;
    await qualification.query("set local lock_timeout='5s'; set local statement_timeout='90s'; select pg_advisory_xact_lock(hashtextextended('noitra:qualification:output-json-duplicate-keys',0))");
    await qualification.query(body);
    const after = await qualification.query(`select
      position('noitra-ajv-draft07-8.20.0-v1' in pg_get_functiondef($1::regprocedure))>0 as legacy_receipts,
      position('noitra-ajv-draft07-8.20.0-v2' in pg_get_functiondef($1::regprocedure))>0 as v2_receipts,
      position('private.valid_local_operation_v1' in pg_get_functiondef($1::regprocedure))>0 as approved_operation_check,
      (select pg_get_userbyid(proowner)='noitra_rpc_owner' from pg_proc where oid=$1::regprocedure) as owner_ok,
      (select proconfig @> array['search_path=""'] from pg_proc where oid=$1::regprocedure) as fixed_search_path,
      not has_function_privilege('anon',$1,'EXECUTE') as anon_denied,
      not has_function_privilege('authenticated',$1,'EXECUTE') as authenticated_denied,
      not has_function_privilege('noitra_web',$1,'EXECUTE') as web_denied,
      not has_function_privilege('noitra_worker',$1,'EXECUTE') as worker_denied`, [GUARD]);
    ensureChecks(after.rows[0], "MIGRATION_QUALIFICATION_FAILED");
    await qualification.query("rollback"); inTransaction = false;
    const restored = await qualification.query(`select
      pg_get_functiondef($1::regprocedure)=$2 as function_restored,
      (select count(*)::integer from supabase_migrations.schema_migrations)=$3 as count_restored,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1)=$4 as head_restored,
      not exists(select 1 from supabase_migrations.schema_migrations where version=$5) as migration_absent`,
    [GUARD, previousDefinition, BASE_COUNT, BASE_VERSION, VERSION]);
    ensureChecks(restored.rows[0], "ROLLBACK_VERIFICATION_FAILED");
  } finally {
    if (inTransaction) await qualification.query("rollback").catch(() => {});
    if (connected) await qualification.end();
  }

  phase = "pre_push_baseline";
  const pre = clientConfig(connectionString, ca, "noitra-output-json-duplicate-keys-pre-push");
  try { await pre.connect(); await readBaseline(pre); } finally { await pre.end(); }
  phase = "migration_dry_run";
  const cliProject = await prepareCliProject();
  runCli(["db", "push", "--dry-run"], connectionString, cliProject);
  phase = "migration_apply";
  runCli(["db", "push"], connectionString, cliProject);

  phase = "post_push_verification";
  const post = clientConfig(connectionString, ca, "noitra-output-json-duplicate-keys-post-push");
  try {
    await post.connect();
    const result = await post.query(`select current_user='postgres' as role_ok,
      current_setting('server_version') like '17.%' as version_ok,
      (select count(*)::integer from supabase_migrations.schema_migrations)=$1 as count_ok,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1)=$2 as head_ok,
      exists(select 1 from supabase_migrations.schema_migrations where version=$2) as migration_applied,
      position('noitra-ajv-draft07-8.20.0-v1' in pg_get_functiondef($3::regprocedure))>0 as v1_receipts,
      position('noitra-ajv-draft07-8.20.0-v2' in pg_get_functiondef($3::regprocedure))>0 as v2_receipts,
      position('private.valid_local_operation_v1' in pg_get_functiondef($3::regprocedure))>0 as operation_check,
      (select pg_get_userbyid(proowner)='noitra_rpc_owner' from pg_proc where oid=$3::regprocedure) as owner_ok,
      (select proconfig @> array['search_path=""'] from pg_proc where oid=$3::regprocedure) as search_path_ok,
      not has_function_privilege('anon',$3,'EXECUTE') as anon_denied,
      not has_function_privilege('authenticated',$3,'EXECUTE') as authenticated_denied,
      not has_function_privilege('noitra_web',$3,'EXECUTE') as web_denied,
      not has_function_privilege('noitra_worker',$3,'EXECUTE') as worker_denied`, [COUNT, VERSION, GUARD]);
    ensureChecks(result.rows[0], "HOSTED_POST_PUSH_VERIFICATION_FAILED");
    process.stdout.write(`${JSON.stringify({ projectRef: REF, migration: MIGRATION, migrationCount: COUNT,
      strictTls: true, rollbackQualification: "passed", exactDryRun: "passed", applied: true,
      acceptedValidatorRevisions: ["noitra-ajv-draft07-8.20.0-v1", "noitra-ajv-draft07-8.20.0-v2"],
      providerSendsEnabled: false, secretValuesReturned: false })}\n`);
  } finally { await post.end(); }
}

main().catch((error) => {
  const message = error instanceof Error && /^[A-Z][A-Z0-9_]{0,100}(?::[A-Za-z0-9_. /-]{1,180})?$/u.test(error.message)
    ? error.message : "HOSTED_OUTPUT_VALIDATOR_MIGRATION_FAILED";
  const state = typeof error === "object" && error !== null && "code" in error
    && typeof error.code === "string" && /^[0-9A-Z_]{1,16}$/u.test(error.code) ? error.code : undefined;
  const detail = error instanceof Error && message === "HOSTED_OUTPUT_VALIDATOR_MIGRATION_FAILED"
    ? error.message.replace(/postgres(?:ql)?:\/\/[^\s]*/giu, "[redacted]")
      .replace(/[^A-Za-z0-9_.: /-]/gu, " ").slice(0, 180).trim() : undefined;
  process.stderr.write(`${phase}:${message}${state ? `:${state}` : ""}${detail ? `:${detail}` : ""}\n`);
  process.exitCode = 1;
});
