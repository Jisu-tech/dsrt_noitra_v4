import { mkdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import pg from "pg";

const { Client } = pg;
const REF = "moikmkmowvizespxikas";
const BASELINE_COUNT = 255;
const BASELINE_VERSION = "20261205000008";
const VERSIONS = ["20261206000001", "20261206000002"];
const NAMES = [
  "20261206000001_planning_catalog_activation_lifecycle.sql",
  "20261206000002_planning_catalog_transition_row_lock_privileges.sql",
];
const TRANSITION = "private.transition_reviewed_planning_catalog_v1(uuid,uuid,uuid,text,bigint,uuid,text,text,text)";
const CACHE = "C:\\Users\\jisum\\Documents\\Codex\\_noitra-codex-cache\\supabase";
let phase = "target_validation";

function fail(code) { throw new Error(code); }

function validateDatabaseUrl(value) {
  if (!value) fail("SUPABASE_DB_ADMIN_URL_REQUIRED");
  const url = new URL(value);
  const username = decodeURIComponent(url.username).toLowerCase();
  const pooler = url.hostname.endsWith(".pooler.supabase.com");
  if ((url.protocol !== "postgres:" && url.protocol !== "postgresql:") || url.pathname !== "/postgres"
    || !(url.hostname === `db.${REF}.supabase.co` || pooler)
    || username !== (pooler ? `postgres.${REF}` : "postgres") || pooler && url.port !== "5432") {
    fail("DATABASE_URL_PROJECT_REF_MISMATCH");
  }
  return value;
}

async function connect(connectionString, ca, applicationName) {
  const client = new Client({ connectionString, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: applicationName });
  await client.connect();
  return client;
}

function migrationBody(source) {
  const lines = source.replace(/^\uFEFF/u, "").split(/\r?\n/u);
  const meaningful = lines.map((line, index) => ({ line: line.trim().toLowerCase(), index }))
    .filter(({ line }) => line.length > 0 && !line.startsWith("--"));
  if (meaningful[0]?.line === "begin;") lines.splice(meaningful[0].index, 1);
  const last = lines.map((line, index) => ({ line: line.trim().toLowerCase(), index }))
    .filter(({ line }) => line.length > 0 && !line.startsWith("--")).at(-1);
  if (last?.line === "commit;") lines.splice(last.index, 1);
  return lines.join("\n");
}

function runCli(args, adminUrl) {
  const cli = process.env.NOITRA_SUPABASE_CLI ?? (process.platform === "win32" ? "supabase.exe" : "supabase");
  const result = spawnSync(cli, [...args, "--workdir", process.cwd(), "--db-url", adminUrl,
    "--skip-vault", "--yes"], {
    cwd: process.cwd(), encoding: "utf8", timeout: 120_000, windowsHide: true,
    env: { ...process.env, SUPABASE_TELEMETRY_DISABLED: "1", SUPABASE_NO_UPDATE_NOTIFIER: "1", SUPABASE_HOME: CACHE },
  });
  if (result.error || result.status !== 0) {
    const raw = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
    const password = new URL(adminUrl).password;
    let safe = raw.replace(/postgres(?:ql)?:\/\/[^\s]*/giu, "[redacted]").replaceAll(adminUrl, "[redacted]");
    if (password) safe = safe.replaceAll(password, "[redacted]").replaceAll(decodeURIComponent(password), "[redacted]");
    const detail = safe.replace(/[^A-Za-z0-9_.: /-]/gu, " ").split(/\r?\n/u).map((line) => line.trim())
      .filter(Boolean).slice(-3).join(" ").slice(0, 220);
    fail(`${args.includes("--dry-run") ? "SUPABASE_DRY_RUN_FAILED" : "SUPABASE_PUSH_FAILED"}${detail ? `:${detail}` : ""}`);
  }
  const files = [...new Set(`${result.stdout ?? ""}\n${result.stderr ?? ""}`
    .match(/\b\d{14}_[a-z0-9_-]+\.sql\b/giu) ?? [])];
  if (files.length !== NAMES.length || NAMES.some((name) => !files.includes(name))) fail("UNEXPECTED_MIGRATION_SET");
}

async function readState(client) {
  const { rows: [row] } = await client.query(`select current_database() as database_name,current_user as database_role,
    current_setting('server_version') as server_version,
    (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
    (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
    to_regclass('private.planning_catalog_transition_requests') is not null as request_table,
    to_regprocedure($1) is not null as transition_function,
    exists(select 1 from information_schema.columns where table_schema='private'
      and table_name='planning_catalog_control_events' and column_name='request_id') as event_request_column,
    coalesce((select relrowsecurity and relforcerowsecurity from pg_catalog.pg_class
      where oid=to_regclass('private.planning_catalog_transition_requests')),false) as forced_rls,
    exists(select 1 from pg_catalog.pg_trigger where tgrelid=to_regclass('private.planning_catalog_transition_requests')
      and tgname='planning_catalog_transition_requests_append_only' and not tgisinternal) as append_only,
    coalesce((select pg_catalog.pg_get_userbyid(p.proowner)='noitra_rpc_owner'
      from pg_catalog.pg_proc p where p.oid=to_regprocedure($1)),false) as function_owner,
    coalesce((select pg_catalog.pg_get_userbyid(p.proowner)='noitra_rpc_owner'
      from pg_catalog.pg_proc p where p.oid=to_regprocedure('private.record_planning_catalog_control_event()')),false) as event_function_owner,
    coalesce((select not exists(select 1 from pg_catalog.aclexplode(coalesce(p.proacl,
      pg_catalog.acldefault('f',p.proowner))) acl where acl.grantee=0 and acl.privilege_type='EXECUTE')
      from pg_catalog.pg_proc p where p.oid=to_regprocedure($1)),false) as public_execute_denied,
    case when to_regprocedure($1) is null then false else has_function_privilege('noitra_registry_operator',$1,'EXECUTE') end as operator_execute,
    case when to_regprocedure($1) is null then true else not has_function_privilege('noitra_web',$1,'EXECUTE') end as web_denied,
    case when to_regprocedure($1) is null then true else not has_function_privilege('noitra_worker',$1,'EXECUTE') end as worker_denied,
    case when to_regprocedure($1) is null then true else not has_function_privilege('authenticated',$1,'EXECUTE') end as authenticated_denied,
    case when to_regprocedure($1) is null then true else not has_function_privilege('anon',$1,'EXECUTE') end as anon_denied,
    case when to_regprocedure($1) is null then true else not has_function_privilege('noitra_registry_scanner',$1,'EXECUTE') end as scanner_denied,
    case when to_regprocedure($1) is null then true else not has_function_privilege('noitra_registry_publisher',$1,'EXECUTE') end as publisher_denied,
    not has_function_privilege('noitra_web','private.record_planning_catalog_control_event()','EXECUTE') as event_web_denied,
    not has_function_privilege('noitra_worker','private.record_planning_catalog_control_event()','EXECUTE') as event_worker_denied,
    not has_function_privilege('noitra_registry_operator','private.record_planning_catalog_control_event()','EXECUTE') as event_operator_denied,
    case when to_regclass('private.planning_catalog_transition_requests') is null then true else
      not has_table_privilege('noitra_registry_operator','private.planning_catalog_transition_requests','SELECT') end as operator_table_read_denied,
    case when to_regclass('private.planning_catalog_transition_requests') is null then true else
      not has_table_privilege('noitra_registry_operator','private.planning_catalog_transition_requests','INSERT') end as operator_table_insert_denied,
    case when to_regclass('private.planning_catalog_transition_requests') is null then true else
      not has_table_privilege('noitra_registry_operator','private.planning_catalog_transition_requests','UPDATE') end as operator_table_update_denied,
    case when to_regclass('private.planning_catalog_transition_requests') is null then true else
      not has_table_privilege('noitra_registry_operator','private.planning_catalog_transition_requests','DELETE') end as operator_table_delete_denied,
    case when to_regclass('private.planning_catalog_transition_requests') is null then true else
      not has_table_privilege('noitra_web','private.planning_catalog_transition_requests','SELECT') end as web_table_read_denied,
    case when to_regclass('private.planning_catalog_transition_requests') is null then true else
      not has_table_privilege('noitra_worker','private.planning_catalog_transition_requests','SELECT') end as worker_table_read_denied,
    case when to_regclass('private.planning_catalog_transition_requests') is null then false else
      has_column_privilege('noitra_rpc_owner','private.planning_catalog_transition_requests','request_id','UPDATE') end as owner_request_key_lock,
    has_column_privilege('noitra_rpc_owner','private.planning_catalog_revisions','catalog_revision_id','UPDATE') as owner_catalog_key_lock,
    case when to_regclass('private.planning_catalog_transition_requests') is null then true else
      not has_table_privilege('noitra_rpc_owner','private.planning_catalog_transition_requests','UPDATE') end as no_broad_request_update,
    not has_table_privilege('noitra_rpc_owner','private.planning_catalog_revisions','UPDATE') as no_broad_catalog_update`, [TRANSITION]);
  return row;
}

function assertState(state, count, latest) {
  if (state?.database_name !== "postgres" || state.database_role !== "postgres"
    || Number(String(state.server_version).split(".", 1)[0]) !== 17
    || Number(state.migration_count) !== count || state.latest_version !== latest
    || state.request_table !== true || state.transition_function !== true || state.event_request_column !== true
    || state.forced_rls !== true || state.append_only !== true || state.function_owner !== true
    || state.event_function_owner !== true || state.event_web_denied !== true || state.event_worker_denied !== true
    || state.event_operator_denied !== true || state.public_execute_denied !== true
    || state.operator_execute !== true || state.web_denied !== true
    || state.worker_denied !== true || state.authenticated_denied !== true || state.anon_denied !== true
    || state.scanner_denied !== true || state.publisher_denied !== true
    || state.operator_table_read_denied !== true || state.operator_table_insert_denied !== true
    || state.operator_table_update_denied !== true || state.operator_table_delete_denied !== true
    || state.web_table_read_denied !== true || state.worker_table_read_denied !== true || state.owner_request_key_lock !== true
    || state.owner_catalog_key_lock !== true || state.no_broad_request_update !== true
    || state.no_broad_catalog_update !== true) fail("PLANNING_TRANSITION_POSTCONDITION_FAILED");
}

async function qualifyAndRollback(adminUrl, ca, sources) {
  const client = await connect(adminUrl, ca, "noitra-planning-transition-rollback-qualification");
  let transactionOpen = false;
  try {
    const before = await readState(client);
    if (before.database_name !== "postgres" || before.database_role !== "postgres"
      || Number(String(before.server_version).split(".", 1)[0]) !== 17
      || Number(before.migration_count) !== BASELINE_COUNT || before.latest_version !== BASELINE_VERSION
      || before.request_table || before.transition_function || before.event_request_column) {
      fail("HOSTED_MIGRATION_BASELINE_MISMATCH");
    }
    await client.query("begin"); transactionOpen = true;
    await client.query("set transaction isolation level serializable");
    await client.query("set local lock_timeout='5s'; set local statement_timeout='45s'; set local idle_in_transaction_session_timeout='60s'");
    await client.query("select pg_advisory_xact_lock(hashtextextended('noitra:hosted:planning-catalog-transition:256-257',0))");
    for (const [index, source] of sources.entries()) {
      phase = `rollback_qualification_${VERSIONS[index]}`;
      await client.query(migrationBody(source));
    }
    assertState(await readState(client), BASELINE_COUNT, BASELINE_VERSION);
    await client.query("rollback"); transactionOpen = false;
    const after = await readState(client);
    if (Number(after.migration_count) !== BASELINE_COUNT || after.latest_version !== BASELINE_VERSION
      || after.request_table || after.transition_function || after.event_request_column) fail("ROLLBACK_POSTCONDITION_FAILED");
    return { rollbackQualification: true, persistentMutation: false };
  } finally {
    if (transactionOpen) await client.query("rollback").catch(() => undefined);
    await client.end();
  }
}

async function main() {
  if (process.env.SUPABASE_PROJECT_REF !== REF || process.env.NOITRA_HOSTED_PROJECT_REF !== REF) fail("PROJECT_CONFIRMATION_MISMATCH");
  const adminUrl = validateDatabaseUrl(process.env.SUPABASE_DB_ADMIN_URL);
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (!caFile) fail("DATABASE_CA_REQUIRED");
  const ca = await readFile(caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) fail("DATABASE_CA_CERTIFICATE_INVALID");
  const sources = await Promise.all(NAMES.map((name) => readFile(resolve("supabase/migrations", name), "utf8")));
  const initial = await connect(adminUrl, ca, "noitra-planning-transition-baseline");
  let baseline;
  try { baseline = await readState(initial); } finally { await initial.end(); }
  if (Number(baseline.migration_count) === BASELINE_COUNT + NAMES.length && baseline.latest_version === VERSIONS.at(-1)) {
    assertState(baseline, BASELINE_COUNT + NAMES.length, VERSIONS.at(-1));
    process.stdout.write(`${JSON.stringify({ projectRef: REF, alreadyApplied: true,
      migrationCount: baseline.migration_count, latestMigration: baseline.latest_version })}\n`);
    return;
  }
  if (Number(baseline.migration_count) !== BASELINE_COUNT || baseline.latest_version !== BASELINE_VERSION) fail("HOSTED_MIGRATION_BASELINE_MISMATCH");

  const qualification = await qualifyAndRollback(adminUrl, ca, sources);
  await mkdir(CACHE, { recursive: true });
  phase = "migration_dry_run";
  runCli(["db", "push", "--dry-run"], adminUrl);
  phase = "migration_apply";
  runCli(["db", "push"], adminUrl);
  phase = "post_push_verification";
  const verify = await connect(adminUrl, ca, "noitra-planning-transition-post-push");
  let state;
  try { state = await readState(verify); } finally { await verify.end(); }
  assertState(state, BASELINE_COUNT + NAMES.length, VERSIONS.at(-1));
  process.stdout.write(`${JSON.stringify({ projectRef: REF, migrations: NAMES,
    exactSetApplied: true, ...qualification, migrationCount: state.migration_count,
    latestMigration: state.latest_version, ownerFunctionOnly: true, directOperatorTableReadDenied: true })}\n`);
}

main().catch((error) => {
  const message = error instanceof Error && /^[A-Z][A-Z0-9_]{0,100}(?::[A-Za-z0-9_.: /-]{0,220})?$/u.test(error.message)
    ? error.message : "PLANNING_TRANSITION_MIGRATION_PUSH_FAILED";
  process.stderr.write(`${phase}:${message}\n`);
  process.exitCode = 1;
});
