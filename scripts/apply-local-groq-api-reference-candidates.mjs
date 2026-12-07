import { execFileSync } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { assertLocalQualificationDatabase } from "./assert-local-qualification-database.mjs";

const projectId = "noitra-n4-qual";
const container = await assertLocalQualificationDatabase(projectId);
const migrationName = "20261207000006_groq_api_reference_candidates.sql";
const migrationFiles = (await readdir(resolve("supabase/migrations")))
  .filter((name) => /^\d{14}_.+\.sql$/u.test(name)).sort();
const migrationIndex = migrationFiles.indexOf(migrationName);
if (migrationIndex < 1 || migrationIndex !== migrationFiles.length - 1) {
  throw new Error("GROQ_API_REFERENCE_MIGRATION_NOT_LATEST");
}
const version = migrationName.slice(0, 14);
const ledgerName = migrationName.slice(15, -4);
const priorVersion = migrationFiles[migrationIndex - 1].slice(0, 14);

function docker(args, input) {
  return execFileSync("docker", args, { input, encoding: "utf8", windowsHide: true,
    timeout: 90_000, maxBuffer: 2 * 1024 * 1024 }).trim();
}
function query(sql) {
  return docker(["exec", container, "psql", "-X", "-U", "postgres", "-d", "postgres", "-Atq", "-c", sql]);
}
function verifyDefinition() {
  const result = query(`select
    (to_regclass('public.registry_groq_endpoint_facts_candidates') is not null
      and (select relrowsecurity from pg_catalog.pg_class where oid='public.registry_groq_endpoint_facts_candidates'::regclass)
      and has_table_privilege('noitra_registry_operator','public.registry_groq_endpoint_facts_candidates','SELECT')
      and not has_table_privilege('noitra_web','public.registry_groq_endpoint_facts_candidates','SELECT')
      and not has_table_privilege('noitra_worker','public.registry_groq_endpoint_facts_candidates','SELECT')
      and not has_table_privilege('noitra_registry_scanner','public.registry_groq_endpoint_facts_candidates','SELECT')
      and has_function_privilege('noitra_worker','private.record_registry_groq_endpoint_facts_candidates_v1(uuid,uuid,bigint,jsonb)','EXECUTE')
      and not has_function_privilege('noitra_web','private.record_registry_groq_endpoint_facts_candidates_v1(uuid,uuid,bigint,jsonb)','EXECUTE')
      and (select pg_catalog.pg_get_userbyid(proowner)='noitra_rpc_owner' from pg_catalog.pg_proc
        where oid='private.record_registry_groq_endpoint_facts_candidates_v1(uuid,uuid,bigint,jsonb)'::regprocedure)
      and exists(select 1 from pg_catalog.pg_trigger where tgrelid='public.registry_groq_endpoint_facts_candidates'::regclass
        and tgname='registry_groq_endpoint_facts_append_only' and not tgisinternal and tgenabled in ('O','A'))
    )::text;`);
  if (result !== "true") throw new Error("LOCAL_GROQ_API_REFERENCE_POSTCONDITION_FAILED");
}

const baseline = query(`select count(*)::int||'|'||coalesce(max(version),'')||'|'||
  (current_database()='postgres')::text||'|'||
  (split_part(current_setting('server_version'),'.',1)::int=17)::text
  from supabase_migrations.schema_migrations;`);
const appliedBaseline = `${migrationIndex + 1}|${version}|true|true`;
if (baseline === appliedBaseline) {
  verifyDefinition();
  process.stdout.write(`${JSON.stringify({ projectId, migration: version, state: "already_applied_and_verified" })}\n`);
  process.exit(0);
}
const expectedPrior = `${migrationIndex}|${priorVersion}|true|true`;
if (baseline !== expectedPrior) throw new Error("LOCAL_GROQ_API_REFERENCE_BASELINE_MISMATCH");

const migration = (await readFile(resolve("supabase/migrations", migrationName), "utf8"))
  .replace(/^\uFEFF/u, "").replace(/^(?:\s*--[^\r\n]*(?:\r?\n|$))*/u, "").trim();
if (!/^begin;[\s\S]*commit;$/iu.test(migration)) throw new Error("MIGRATION_TRANSACTION_INVALID");
const body = migration.replace(/^begin;\s*/iu, "").replace(/\s*commit;$/iu, "");
const transaction = `begin;
set local lock_timeout='5s';
set local statement_timeout='45s';
select pg_advisory_xact_lock(hashtextextended('noitra:local-qualification:groq-api-reference-candidates',0));
${body}
insert into supabase_migrations.schema_migrations(version,statements,name)
values ('${version}',null,'${ledgerName}');
commit;
`;
docker(["exec", "-i", container, "psql", "-X", "-U", "postgres", "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-q"], transaction);
verifyDefinition();
const after = query(`select count(*)::int||'|'||coalesce(max(version),'')||'|'||
  exists(select 1 from supabase_migrations.schema_migrations where version='${version}')::text
  from supabase_migrations.schema_migrations;`);
if (after !== `${migrationIndex + 1}|${version}|true`) throw new Error("LOCAL_GROQ_API_REFERENCE_POSTCHECK_FAILED");
process.stdout.write(`${JSON.stringify({ projectId, migration: version, state: "applied_and_verified" })}\n`);
