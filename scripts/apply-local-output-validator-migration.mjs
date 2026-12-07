import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { assertLocalQualificationDatabase } from "./assert-local-qualification-database.mjs";

const PROJECT = "noitra-n4-qual";
const BASE_VERSION = "20261201000001";
const BASE_COUNT = 232;
const VERSION = "20261202000001";
const MIGRATION = `${VERSION}_execution_output_json_duplicate_keys.sql`;
const GUARD = "private.guard_local_execution_node_authority_v1()";
const CONTAINER = `supabase_db_${PROJECT}`;

function fail(code) { throw new Error(code); }

function docker(args, input) {
  const result = spawnSync("docker", args, { cwd: process.cwd(), input, encoding: "utf8",
    windowsHide: true, timeout: 60_000, maxBuffer: 2 * 1024 * 1024 });
  if (result.error || result.status !== 0) fail("LOCAL_QUALIFICATION_DATABASE_COMMAND_FAILED");
  return (result.stdout ?? "").trim();
}

function query(sql) {
  return docker(["exec", CONTAINER, "psql", "-X", "-U", "postgres", "-d", "postgres", "-Atq", "-c", sql]);
}

async function main() {
  await assertLocalQualificationDatabase(PROJECT);
  const baseline = query(`select (select count(*)::int from supabase_migrations.schema_migrations),
    (select version from supabase_migrations.schema_migrations order by version desc limit 1),
    current_user='postgres', current_setting('server_version') like '17.%',
    to_regprocedure('${GUARD}') is not null,
    to_regprocedure('private.valid_local_operation_v1(jsonb)') is not null,
    current_database()='postgres',
    (select pg_get_userbyid(proowner)='noitra_rpc_owner' from pg_proc where oid=to_regprocedure('${GUARD}')),
    (select proconfig @> array['search_path=""'] from pg_proc where oid=to_regprocedure('${GUARD}')),
    not has_function_privilege('noitra_worker','${GUARD}','EXECUTE'),
    position('noitra-ajv-draft07-8.20.0-v2' in pg_get_functiondef('${GUARD}'::regprocedure))>0`);
  const baselineFields = baseline.split("|");
  if (baselineFields.length !== 11) fail("LOCAL_QUALIFICATION_MIGRATION_BASELINE_MISMATCH");
  const commonBaselineValid = baselineFields.slice(2, 10).every((flag) => flag === "t");
  if (baselineFields[0] === String(BASE_COUNT + 1) && baselineFields[1] === VERSION
    && commonBaselineValid && baselineFields[10] === "t") {
    // Re-running after a successful application is an idempotent verify-only operation.
    process.stdout.write(`${JSON.stringify({ project: PROJECT, migration: VERSION, state: "already_applied" })}\n`);
    return;
  }
  if (baselineFields[0] !== String(BASE_COUNT) || baselineFields[1] !== BASE_VERSION
    || !commonBaselineValid || baselineFields[10] !== "f") fail("LOCAL_QUALIFICATION_MIGRATION_BASELINE_MISMATCH");

  const source = (await readFile(resolve("supabase/migrations", MIGRATION), "utf8")).replace(/^\uFEFF/u, "");
  const lines = source.split(/\r?\n/u);
  const sql = lines.filter((line) => !line.trim().startsWith("--")).join("\n").trim();
  if (!/^begin;[\s\S]*commit;$/iu.test(sql)) fail("MIGRATION_BOUNDARY_INVALID");
  const body = sql.replace(/^begin;\s*/iu, "").replace(/\s*commit;$/iu, "");
  if (!body.includes("noitra-ajv-draft07-8.20.0-v1") || !body.includes("noitra-ajv-draft07-8.20.0-v2")) {
    fail("MIGRATION_CONTENT_MISMATCH");
  }

  const transaction = `begin;
set local lock_timeout='5s';
set local statement_timeout='90s';
select pg_advisory_xact_lock(hashtextextended('noitra:local-qualification:output-json-duplicate-keys',0));
${body}
insert into supabase_migrations.schema_migrations(version, statements, name)
values ('${VERSION}', null, 'execution_output_json_duplicate_keys');
commit;
`;
  docker(["exec", "-i", CONTAINER, "psql", "-X", "-U", "postgres", "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-q"], transaction);

  const post = query(`select (select count(*)::int from supabase_migrations.schema_migrations),
    (select version from supabase_migrations.schema_migrations order by version desc limit 1),
    current_user='postgres', current_setting('server_version') like '17.%',
    exists(select 1 from supabase_migrations.schema_migrations where version='${VERSION}'),
    position('noitra-ajv-draft07-8.20.0-v1' in pg_get_functiondef('${GUARD}'::regprocedure))>0,
    position('noitra-ajv-draft07-8.20.0-v2' in pg_get_functiondef('${GUARD}'::regprocedure))>0,
    (select pg_get_userbyid(proowner)='noitra_rpc_owner' from pg_proc where oid='${GUARD}'::regprocedure),
    (select proconfig @> array['search_path=""'] from pg_proc where oid='${GUARD}'::regprocedure),
    not has_function_privilege('noitra_web','${GUARD}','EXECUTE'),
    not has_function_privilege('noitra_worker','${GUARD}','EXECUTE')`);
  const postFields = post.split("|");
  if (postFields.length !== 11 || postFields[0] !== String(BASE_COUNT + 1) || postFields[1] !== VERSION
    || postFields.slice(2).some((flag) => flag !== "t")) fail("LOCAL_QUALIFICATION_MIGRATION_POSTCONDITION_FAILED");
  process.stdout.write(`${JSON.stringify({ project: PROJECT, migration: VERSION, state: "applied",
    ledgerCount: BASE_COUNT + 1, workerSends: "unchanged" })}\n`);
}

main().catch((error) => {
  const message = error instanceof Error && /^[A-Z][A-Z0-9_]{0,100}$/u.test(error.message)
    ? error.message : "LOCAL_QUALIFICATION_MIGRATION_FAILED";
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
});
