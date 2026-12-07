import { execFileSync } from "node:child_process";
import { readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { assertLocalQualificationDatabase } from "./assert-local-qualification-database.mjs";

const projectId = "noitra-n4-qual";
const container = await assertLocalQualificationDatabase(projectId);
const migrationName = "20261205000007_byok_route_catalog_private_schema.sql";
const files = (await readdir(resolve("supabase/migrations"))).filter((name) => /^\d{14}_.+\.sql$/u.test(name)).sort();
const index = files.indexOf(migrationName);
if (index < 1 || index !== files.length - 1) throw new Error("BYOK_ROUTE_SCHEMA_MIGRATION_NOT_LATEST");
const version = migrationName.slice(0, 14);
const ledgerName = migrationName.slice(15, -4);
const priorVersion = files[index - 1].slice(0, 14);

function docker(args, input) {
  return execFileSync("docker", args, { input, encoding: "utf8", windowsHide: true,
    timeout: 90_000, maxBuffer: 2 * 1024 * 1024 }).trim();
}
function query(sql) {
  return docker(["exec", container, "psql", "-X", "-U", "postgres", "-d", "postgres", "-Atq", "-c", sql]);
}
function checkFunction() {
  const state = query(`select position('private.byok_credential_models' in pg_catalog.pg_get_functiondef(
    'private.list_byok_execution_route_options(uuid,uuid,uuid)'::regprocedure)) > 0 and
    position('public.byok_credential_models' in pg_catalog.pg_get_functiondef(
    'private.list_byok_execution_route_options(uuid,uuid,uuid)'::regprocedure)) = 0;`);
  if (state !== "t") throw new Error("LOCAL_BYOK_ROUTE_SCHEMA_FUNCTION_INVALID");
}

const baseline = query(`select count(*)::int || '|' || coalesce(max(version),'') || '|' ||
  (current_database()='postgres')::text || '|' ||
  (split_part(current_setting('server_version'),'.',1)::int=17)::text
  from supabase_migrations.schema_migrations;`);
if (baseline === `${index + 1}|${version}|true|true`) {
  checkFunction();
  process.stdout.write(`${JSON.stringify({ projectId, migration: version, state: "already_applied_and_verified" })}\n`);
  process.exit(0);
}
if (baseline !== `${index}|${priorVersion}|true|true`) throw new Error("LOCAL_BYOK_ROUTE_SCHEMA_BASELINE_MISMATCH");

const source = (await readFile(resolve("supabase/migrations", migrationName), "utf8")).replace(/^\uFEFF/u, "");
const sql = source.split(/\r?\n/u).filter((line) => !line.trim().startsWith("--")).join("\n").trim();
if (!/^begin;[\s\S]*commit;$/iu.test(sql)) throw new Error("MIGRATION_TRANSACTION_INVALID");
const body = sql.replace(/^begin;\s*/iu, "").replace(/\s*commit;$/iu, "");
const transaction = `begin;
set local lock_timeout='5s';
set local statement_timeout='30s';
select pg_advisory_xact_lock(hashtextextended('noitra:local-qualification:byok-route-catalog-schema',0));
${body}
reset role;
insert into supabase_migrations.schema_migrations(version,statements,name)
values ('${version}',null,'${ledgerName}');
commit;
`;
docker(["exec", "-i", container, "psql", "-X", "-U", "postgres", "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-q"], transaction);
checkFunction();
const post = query(`select count(*)::int || '|' || coalesce(max(version),'') || '|' ||
  exists(select 1 from supabase_migrations.schema_migrations where version='${version}')::text
  from supabase_migrations.schema_migrations;`);
if (post !== `${index + 1}|${version}|true`) throw new Error("LOCAL_BYOK_ROUTE_SCHEMA_POSTCHECK_FAILED");
process.stdout.write(`${JSON.stringify({ projectId, migration: version, state: "applied_and_verified" })}\n`);
