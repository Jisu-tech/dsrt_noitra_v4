import { mkdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import pg from "pg";

const { Client } = pg;
const projectRef = "moikmkmowvizespxikas";
const baselineCount = 263;
const baselineVersion = "20261206000008";
const migrations = [
  "20261206000009_evaluation_source_span_linkage_authority.sql",
  "20261206000010_extractive_answer_publication.sql",
];
const latestVersion = migrations.at(-1).slice(0, 14);
const cacheHome = "C:\\Users\\jisum\\Documents\\Codex\\_noitra-codex-cache\\supabase";
const bootstrap = "private.bootstrap_evaluation_verifier_job_v1(uuid,uuid,jsonb,bytea,jsonb,bytea,text,jsonb,bytea,bytea,text)";
const publisher = "private.publish_evaluated_lane_result(uuid,uuid,uuid,uuid,uuid,jsonb,bytea,text)";
const extractiveGate = "private.extractive_answer_publication_authorized_v1(uuid,uuid,uuid,text,jsonb)";
let phase = "configuration";

function fail(code) { throw new Error(code); }

function target() {
  const confirmation = process.argv[2] ?? process.env.NOITRA_HOSTED_PROJECT_REF;
  const value = process.env.SUPABASE_DB_ADMIN_URL;
  if (process.env.SUPABASE_PROJECT_REF !== projectRef || confirmation !== projectRef || !value) {
    fail("PROJECT_CONFIRMATION_OR_ADMIN_URL_MISMATCH");
  }
  const url = new URL(value);
  if (!["postgres:", "postgresql:"].includes(url.protocol) || url.pathname !== "/postgres"
    || url.hostname !== "aws-0-ap-southeast-2.pooler.supabase.com" || url.port !== "5432"
    || decodeURIComponent(url.username).toLowerCase() !== `postgres.${projectRef}`) fail("DATABASE_TARGET_INVALID");
  return value;
}

function safeCli(args, databaseUrl) {
  const result = spawnSync(process.execPath,
    [resolve("node_modules/supabase/dist/supabase.js"), ...args, "--workdir", process.cwd(),
      "--db-url", databaseUrl, "--skip-vault", "--yes"],
    { cwd: process.cwd(), encoding: "utf8", timeout: 120_000, windowsHide: true,
      env: { ...process.env, SUPABASE_TELEMETRY_DISABLED: "1", SUPABASE_NO_UPDATE_NOTIFIER: "1", SUPABASE_HOME: cacheHome } });
  if (result.error) fail("SUPABASE_CLI_START_FAILED");
  const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  if (result.status !== 0) {
    const parsed = new URL(databaseUrl);
    let redacted = output.replace(/postgres(?:ql)?:\/\/[^\s]*/giu, "[redacted]").replaceAll(databaseUrl, "[redacted]");
    if (parsed.password) redacted = redacted.replaceAll(parsed.password, "[redacted]").replaceAll(decodeURIComponent(parsed.password), "[redacted]");
    const detail = redacted.replace(/[^A-Za-z0-9_.: /-]/gu, " ").split(/\r?\n/u).map((line) => line.trim())
      .filter(Boolean).slice(-3).join(" ").slice(0, 180);
    fail(`${args.includes("--dry-run") ? "SUPABASE_DRY_RUN_FAILED" : "SUPABASE_PUSH_FAILED"}${detail ? `:${detail}` : ""}`);
  }
  const found = [...new Set(output.match(/\b\d{14}_[a-z0-9_-]+\.sql\b/giu) ?? [])];
  if (found.length !== migrations.length || found.some((name, index) => name !== migrations[index])) fail("UNEXPECTED_MIGRATION_SET");
}

function migrationBody(source) {
  const sql = source.replace(/^\uFEFF/u, "").trim().replace(/^(?:--[^\r\n]*\r?\n)+/u, "");
  if (!/^begin;[\s\S]*commit;$/iu.test(sql)) fail("MIGRATION_TRANSACTION_BOUNDARY_INVALID");
  return sql.replace(/^begin;\s*/iu, "").replace(/\s*commit;$/iu, "");
}

async function main() {
  const databaseUrl = target();
  const caPath = process.env.NOITRA_DB_SSL_CA_FILE;
  if (!caPath) fail("DATABASE_CA_FILE_REQUIRED");
  const ca = await readFile(caPath, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) fail("DATABASE_CA_CERTIFICATE_INVALID");
  await readFile(resolve("node_modules/supabase/dist/supabase.js"));
  await mkdir(cacheHome, { recursive: true });
  const bodies = await Promise.all(migrations.map(async (name) => migrationBody(
    await readFile(resolve("supabase/migrations", name), "utf8"))));
  const client = new Client({ connectionString: databaseUrl, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: "noitra-extractive-answer-publication-migration" });
  let connected = false;
  try {
    phase = "baseline_check";
    await client.connect(); connected = true;
    const baseline = await client.query(`select current_database() as db,current_user as role,
      current_setting('server_version') as server_version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
      to_regprocedure($1) is not null as existing_bootstrap,
      (select pg_catalog.pg_get_userbyid(p.proowner) from pg_catalog.pg_proc p where p.oid=to_regprocedure($1)) as bootstrap_owner,
      not has_function_privilege('noitra_web',$1,'EXECUTE') as web_denied,
      not has_function_privilege('noitra_worker',$1,'EXECUTE') as worker_denied,
      not has_function_privilege('authenticated',$1,'EXECUTE') as browser_denied,
      to_regprocedure($2) is null as extractive_gate_absent,
      to_regprocedure('private.valid_evaluation_predicate_config_body_v1(jsonb)') is not null as prior_config_validator,
      to_regclass('private.evaluation_predicate_configs') is not null as predicate_config_table`, [bootstrap, extractiveGate]);
    const b = baseline.rows[0];
    if (b.db !== "postgres" || b.role !== "postgres" || Number(String(b.server_version).split(".", 1)[0]) !== 17
      || Number(b.migration_count) !== baselineCount || b.latest_version !== baselineVersion
      || b.existing_bootstrap !== true || b.bootstrap_owner !== "noitra_rpc_owner"
      || b.web_denied !== true || b.worker_denied !== true || b.browser_denied !== true
      || b.extractive_gate_absent !== true || b.prior_config_validator !== true || b.predicate_config_table !== true) {
      fail("HOSTED_MIGRATION_BASELINE_MISMATCH");
    }

    phase = "rollback_qualification";
    await client.query("begin");
    try {
      await client.query("set local lock_timeout='5s'; set local statement_timeout='90s'");
      await client.query("select pg_advisory_xact_lock(hashtextextended('noitra:hosted:extractive-answer-publication',0))");
      for (const body of bodies) await client.query(body);
      const qualified = await client.query(`select
        position('source_span_linkage' in pg_catalog.pg_get_functiondef('private.valid_evaluation_predicate_config_body_v1(jsonb)'::regprocedure))>0 as predicate_supported,
        position('source_span_linkage' in pg_catalog.pg_get_functiondef('private.valid_evaluation_gate_policy_body_v1(jsonb)'::regprocedure))>0 as policy_supported,
        position('application/json' in pg_catalog.pg_get_functiondef($1::regprocedure))>0 as bootstrap_requires_structured_evidence,
        (select pg_catalog.pg_get_userbyid(p.proowner)='noitra_rpc_owner' from pg_catalog.pg_proc p where p.oid=$1::regprocedure) as bootstrap_owner_preserved,
        not has_function_privilege('noitra_web',$1,'EXECUTE') as bootstrap_web_denied,
        not has_function_privilege('noitra_worker',$1,'EXECUTE') as bootstrap_worker_denied,
        not has_function_privilege('authenticated',$1,'EXECUTE') as bootstrap_browser_denied,
        (select pg_catalog.pg_get_userbyid(p.proowner)='noitra_rpc_owner' from pg_catalog.pg_proc p where p.oid=$2::regprocedure) as gate_owner,
        not has_function_privilege('noitra_web',$2,'EXECUTE') as gate_web_denied,
        not has_function_privilege('noitra_worker',$2,'EXECUTE') as gate_worker_denied,
        position('private.extractive_answer_publication_authorized_v1' in pg_catalog.pg_get_functiondef($3::regprocedure))>0 as publication_guarded,
        position('source_span_linkage' in (select pg_catalog.pg_get_constraintdef(c.oid) from pg_catalog.pg_constraint c
          where c.conrelid='private.evaluation_predicate_configs'::regclass and c.conname='evaluation_predicate_configs_predicate_kind_check'))>0 as predicate_constraint_updated,
        (select count(*)::integer=0 from supabase_migrations.schema_migrations where version=any($4::text[])) as ledger_unchanged`,
      [bootstrap, extractiveGate, publisher, migrations.map((name) => name.slice(0, 14))]);
      if (Object.values(qualified.rows[0] ?? {}).some((value) => value !== true)) fail("HOSTED_ROLLBACK_QUALIFICATION_FAILED");
    } finally { phase = "rollback"; await client.query("rollback"); }
  } finally { if (connected) await client.end(); }

  phase = "migration_dry_run";
  safeCli(["db", "push", "--dry-run"], databaseUrl);
  phase = "migration_apply";
  safeCli(["db", "push"], databaseUrl);

  phase = "postcondition_check";
  const post = new Client({ connectionString: databaseUrl, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: "noitra-extractive-answer-publication-postcheck" });
  try {
    await post.connect();
    const check = await post.query(`select current_database() as db,current_user as role,
      current_setting('server_version') as server_version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
      (select count(*)::integer=2 from supabase_migrations.schema_migrations where version=any($1::text[])) as both_migrations_recorded,
      position('source_span_linkage' in pg_catalog.pg_get_functiondef('private.valid_evaluation_predicate_config_body_v1(jsonb)'::regprocedure))>0 as predicate_supported,
      position('source_span_linkage' in pg_catalog.pg_get_functiondef('private.valid_evaluation_gate_policy_body_v1(jsonb)'::regprocedure))>0 as policy_supported,
      (select pg_catalog.pg_get_userbyid(p.proowner) from pg_catalog.pg_proc p where p.oid=to_regprocedure($2)) as bootstrap_owner,
      not has_function_privilege('noitra_web',$2,'EXECUTE') as bootstrap_web_denied,
      not has_function_privilege('noitra_worker',$2,'EXECUTE') as bootstrap_worker_denied,
      (select pg_catalog.pg_get_userbyid(p.proowner) from pg_catalog.pg_proc p where p.oid=to_regprocedure($3)) as gate_owner,
      not has_function_privilege('noitra_web',$3,'EXECUTE') as gate_web_denied,
      not has_function_privilege('noitra_worker',$3,'EXECUTE') as gate_worker_denied,
      position('private.extractive_answer_publication_authorized_v1' in pg_catalog.pg_get_functiondef(to_regprocedure($4)))>0 as publication_guarded,
      (select count(*)::integer=0 from private.evaluated_result_publication_jobs) as publication_queue_empty`,
    [migrations.map((name) => name.slice(0, 14)), bootstrap, extractiveGate, publisher]);
    const row = check.rows[0];
    if (row.db !== "postgres" || row.role !== "postgres" || Number(String(row.server_version).split(".", 1)[0]) !== 17
      || Number(row.migration_count) !== baselineCount + migrations.length || row.latest_version !== latestVersion
      || row.bootstrap_owner !== "noitra_rpc_owner" || row.gate_owner !== "noitra_rpc_owner"
      || Object.entries(row).some(([key, value]) => ["both_migrations_recorded", "predicate_supported", "policy_supported",
        "bootstrap_web_denied", "bootstrap_worker_denied", "gate_web_denied", "gate_worker_denied",
        "publication_guarded", "publication_queue_empty"].includes(key) && value !== true)) fail("HOSTED_MIGRATION_POSTCONDITION_FAILED");
  } finally { await post.end(); }
  process.stdout.write(`${JSON.stringify({ projectRef, strictTls: true, migrationsApplied: migrations.map((name) => name.slice(0, 14)),
    migrationCount: baselineCount + migrations.length, migrationHead: latestVersion,
    rollbackQualification: "passed_and_rolled_back", ownerAndPrivilegeChecks: "passed",
    modelExecutionRelease: "unchanged_and_closed" })}\n`);
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : "HOSTED_EXTRACTIVE_PUBLICATION_FAILED";
  process.stderr.write(`${JSON.stringify({ phase, error: /^[A-Z0-9_]{1,100}(?::[A-Za-z0-9_.: /-]{0,180})?$/u.test(message)
    ? message : "HOSTED_EXTRACTIVE_PUBLICATION_FAILED" })}\n`);
  process.exitCode = 1;
});
