import { copyFile, mkdir, readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import pg from "pg";

const { Client } = pg;
const REF = "moikmkmowvizespxikas";
const BASE_VERSION = "20261202000001";
const BASE_COUNT = 233;
const VERSION = "20261202000002";
const COUNT = 234;
const MIGRATION = `${VERSION}_evaluation_verifier_vault_secrets.sql`;
const PERSIST = "private.persist_evaluation_assessment_with_attestations(uuid,jsonb,bytea,text,jsonb,bytea,bytea,bytea[],text,jsonb,bytea[])";
const RESOLVE = "private.resolve_evaluation_verifier_secret(text)";
const BIND = "private.bind_evaluation_verifier_vault_secret(text,text,uuid,uuid,text)";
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
  const names = (await readdir(resolve(sourceDirectory, "migrations")))
    .filter((name) => /^\d{14}_.+\.sql$/u.test(name)).sort();
  if (names.length !== COUNT || names.at(-1) !== MIGRATION) fail("LOCAL_MIGRATION_INVENTORY_MISMATCH");
  const stage = resolve(CACHE, `projects\\${VERSION}-verifier-vault-push`);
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
    to_regprocedure($3) is not null as persistence_function_present,
    to_regprocedure($4) is null as resolver_absent,
    not exists(select 1 from pg_catalog.pg_roles where rolname='noitra_verifier') as verifier_role_absent,
    not exists(select 1 from supabase_migrations.schema_migrations where version=$5) as migration_absent`,
  [BASE_COUNT, BASE_VERSION, PERSIST, RESOLVE, VERSION]);
  ensureChecks(result.rows[0], "HOSTED_MIGRATION_BASELINE_MISMATCH");
}

const verify = async (client, expected) => {
  const result = await client.query(`select
    exists(select 1 from pg_catalog.pg_roles where rolname='noitra_verifier' and not rolcanlogin and not rolinherit) as verifier_role_ok,
    (select pg_catalog.pg_get_userbyid(p.proowner)='noitra_rpc_owner' from pg_catalog.pg_proc p where p.oid=$1::regprocedure) as resolver_owner_ok,
    (select p.proconfig @> array['search_path=""'] from pg_catalog.pg_proc p where p.oid=$1::regprocedure) as resolver_search_path_ok,
    has_function_privilege('noitra_verifier',$1,'EXECUTE') as verifier_can_resolve,
    not has_function_privilege('noitra_worker',$1,'EXECUTE') as worker_cannot_resolve,
    not has_function_privilege('noitra_web',$1,'EXECUTE') as web_cannot_resolve,
    not has_function_privilege('anon',$1,'EXECUTE') as anon_cannot_resolve,
    has_function_privilege('noitra_registry_operator',$2,'EXECUTE') as operator_can_bind,
    not has_function_privilege('noitra_worker',$2,'EXECUTE') as worker_cannot_bind,
    has_function_privilege('noitra_verifier',$3,'EXECUTE') as verifier_can_persist,
    not has_function_privilege('noitra_worker',$3,'EXECUTE') as worker_cannot_persist,
    not has_function_privilege('noitra_worker_login',$3,'EXECUTE') as worker_login_cannot_persist,
    not has_table_privilege('noitra_verifier','vault.decrypted_secrets','SELECT') as no_direct_vault_read,
    (select relrowsecurity from pg_catalog.pg_class where oid='private.evaluation_verifier_vault_refs'::regclass) as refs_rls,
    (select relrowsecurity from pg_catalog.pg_class where oid='private.evaluation_verifier_secret_resolutions'::regclass) as resolutions_rls,
    exists(select 1 from pg_catalog.pg_trigger where tgname='evaluation_verifier_key_revocation_deletes_vault_secret' and not tgisinternal) as revocation_trigger_ok`,
  [RESOLVE, BIND, PERSIST]);
  const row = result.rows[0];
  ensureChecks(row, "MIGRATION_QUALIFICATION_FAILED");
  if (expected.migrationCount !== undefined) {
    const ledger = await client.query(`select (select count(*)::integer from supabase_migrations.schema_migrations) as count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as head,
      exists(select 1 from supabase_migrations.schema_migrations where version=$1) as applied`, [VERSION]);
    if (Number(ledger.rows[0]?.count) !== expected.migrationCount
      || ledger.rows[0]?.head !== expected.head || ledger.rows[0]?.applied !== expected.applied) {
      fail(expected.code);
    }
  }
};

async function main() {
  const { connectionString, caFile } = target();
  const ca = await readFile(caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) fail("DATABASE_CA_CERTIFICATE_INVALID");
  await mkdir(CACHE, { recursive: true });
  const source = (await readFile(resolve("supabase/migrations", MIGRATION), "utf8")).replace(/^\uFEFF/u, "");
  const clean = source.split(/\r?\n/u).filter((line) => !line.trim().startsWith("--")).join("\n").trim();
  if (!clean.startsWith("do $$") || !clean.endsWith("reset role;")) fail("MIGRATION_CONTENT_MISMATCH");

  const existing = clientConfig(connectionString, ca, "noitra-verifier-vault-idempotent-check");
  try {
    await existing.connect();
    const ledger = await existing.query(`select
      (select count(*)::integer from supabase_migrations.schema_migrations) as count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as head,
      exists(select 1 from supabase_migrations.schema_migrations where version=$1) as applied`, [VERSION]);
    const row = ledger.rows[0];
    if (Number(row?.count) === COUNT && row?.head === VERSION && row?.applied === true) {
      phase = "existing_apply_verification";
      await verify(existing, { migrationCount: COUNT, head: VERSION, applied: true, code: "HOSTED_POST_PUSH_LEDGER_MISMATCH" });
      process.stdout.write(`${JSON.stringify({ projectRef: REF, migration: MIGRATION, migrationCount: COUNT,
        strictTls: true, alreadyApplied: true, currentPrivilegeChecks: "passed",
        verifierLoginProvisioned: false, modelExecutionEnabled: false, providerSendsEnabled: false })}\n`);
      return;
    }
  } finally { await existing.end(); }

  const qualification = clientConfig(connectionString, ca, "noitra-verifier-vault-rollback-qualification");
  let connected = false;
  let inTransaction = false;
  try {
    phase = "rollback_qualification";
    await qualification.connect(); connected = true;
    await readBaseline(qualification);
    await qualification.query("begin"); inTransaction = true;
    await qualification.query("set local lock_timeout='5s'; set local statement_timeout='90s'; select pg_advisory_xact_lock(hashtextextended('noitra:qualification:evaluation-verifier-vault',0))");
    await qualification.query(clean);
    await verify(qualification, {});
    await qualification.query("rollback"); inTransaction = false;
    const restored = await qualification.query(`select
      (select count(*)::integer from supabase_migrations.schema_migrations)=$1 as count_restored,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1)=$2 as head_restored,
      not exists(select 1 from supabase_migrations.schema_migrations where version=$3) as migration_absent,
      not exists(select 1 from pg_catalog.pg_roles where rolname='noitra_verifier') as verifier_role_absent,
      to_regprocedure($4) is null as resolver_absent,
      has_function_privilege('noitra_worker',$5,'EXECUTE') as worker_restore_privilege` ,
    [BASE_COUNT, BASE_VERSION, VERSION, RESOLVE, PERSIST]);
    ensureChecks(restored.rows[0], "ROLLBACK_VERIFICATION_FAILED");
  } finally {
    if (inTransaction) await qualification.query("rollback").catch(() => {});
    if (connected) await qualification.end();
  }

  phase = "pre_push_baseline";
  const pre = clientConfig(connectionString, ca, "noitra-verifier-vault-pre-push");
  try { await pre.connect(); await readBaseline(pre); } finally { await pre.end(); }
  phase = "migration_dry_run";
  const cliProject = await prepareCliProject();
  runCli(["db", "push", "--dry-run"], connectionString, cliProject);
  phase = "migration_apply";
  runCli(["db", "push"], connectionString, cliProject);

  phase = "post_push_verification";
  const post = clientConfig(connectionString, ca, "noitra-verifier-vault-post-push");
  try {
    await post.connect();
    await verify(post, { migrationCount: COUNT, head: VERSION, applied: true, code: "HOSTED_POST_PUSH_LEDGER_MISMATCH" });
    process.stdout.write(`${JSON.stringify({ projectRef: REF, migration: MIGRATION, migrationCount: COUNT,
      strictTls: true, rollbackQualification: "passed", exactDryRun: "passed", applied: true,
      verifierRole: "no-login, no-inherit; no verifier login or key was provisioned",
      modelExecutionEnabled: false, providerSendsEnabled: false })}\n`);
  } finally { await post.end(); }
}

main().catch((error) => {
  const message = error instanceof Error && /^[A-Z][A-Z0-9_]{0,100}$/u.test(error.message)
    ? error.message : "HOSTED_VERIFIER_VAULT_MIGRATION_FAILED";
  const state = typeof error === "object" && error !== null && "code" in error
    && typeof error.code === "string" && /^[0-9A-Z_]{1,16}$/u.test(error.code) ? error.code : undefined;
  const databaseDetail = error instanceof Error && /^(?:permission denied for (?:table|schema|function|relation|sequence) [A-Za-z0-9_."]+|must be owner of (?:table|function|relation|sequence) [A-Za-z0-9_."]+|must be able to SET ROLE [A-Za-z0-9_."]+)$/u.test(error.message)
    ? error.message.replaceAll('"', "") : undefined;
  process.stderr.write(`${phase}:${message}${state ? `:${state}` : ""}${databaseDetail ? `:${databaseDetail}` : ""}\n`);
  process.exitCode = 1;
});
