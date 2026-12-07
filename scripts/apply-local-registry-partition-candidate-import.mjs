import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { assertLocalQualificationDatabase } from "./assert-local-qualification-database.mjs";

const projectId = "noitra-n4-qual";
const container = await assertLocalQualificationDatabase(projectId);
const migrationName = "20261206000004_registry_partition_candidate_import.sql";
const migration = await readFile(new URL(`../supabase/migrations/${migrationName}`, import.meta.url), "utf8");

function psql(sql) {
  return execFileSync("docker", ["exec", "-i", container, "psql", "-X", "-U", "postgres", "-d", "postgres",
    "-v", "ON_ERROR_STOP=1", "-qAt", "-f", "-"], {
    input: sql, encoding: "utf8", windowsHide: true, timeout: 90_000, maxBuffer: 2 * 1024 * 1024,
  }).trim();
}

function state() {
  return execFileSync("docker", ["exec", container, "psql", "-X", "-U", "postgres", "-d", "postgres", "-qAt", "-c",
    "select count(*)||'|'||max(version)||'|'||(select count(*) from auth.users)||'|'||(select count(*) from public.workspaces) from supabase_migrations.schema_migrations;"],
  { encoding: "utf8", windowsHide: true, timeout: 20_000 }).trim();
}

const baseline = state();
if (baseline !== "258|20261206000003|0|0") throw new Error(`LOCAL_CANDIDATE_IMPORT_BASELINE_MISMATCH:${baseline}`);
const preflightMigration = migration.replace(/^begin;\s*/iu, "").replace(/\s*commit;\s*$/iu, "");
const sourceCheck = `
do $check$
declare v_owner text; v_acl text; v_definition text;
begin
  if to_regclass('private.registry_provider_partition_candidate_imports') is null then
    raise exception 'CANDIDATE_IMPORT_AUDIT_TABLE_MISSING';
  end if;
  select pg_catalog.pg_get_userbyid(p.proowner),coalesce(p.proacl::text,'')
    into v_owner,v_acl from pg_catalog.pg_proc p
    where p.oid='private.import_registry_provider_partition_candidate_v1(uuid,uuid,uuid,bigint,uuid,jsonb,bytea,jsonb,text,text)'::regprocedure;
  if v_owner<>'noitra_rpc_owner' or v_acl not like '%noitra_registry_operator=X%' then
    raise exception 'CANDIDATE_IMPORT_FUNCTION_PRIVILEGE_MISMATCH';
  end if;
  if has_function_privilege('noitra_web','private.import_registry_provider_partition_candidate_v1(uuid,uuid,uuid,bigint,uuid,jsonb,bytea,jsonb,text,text)','EXECUTE')
    or has_function_privilege('noitra_worker','private.import_registry_provider_partition_candidate_v1(uuid,uuid,uuid,bigint,uuid,jsonb,bytea,jsonb,text,text)','EXECUTE') then
    raise exception 'CANDIDATE_IMPORT_EXECUTE_SCOPE_TOO_BROAD';
  end if;
  select pg_catalog.pg_get_functiondef('private.import_registry_provider_partition_candidate_v1(uuid,uuid,uuid,bigint,uuid,jsonb,bytea,jsonb,text,text)'::regprocedure) into v_definition;
  if position('OWNER_ROUTE_REVIEW_REQUIRED' in v_definition)=0 or position('REGISTRY_PARTITION_WHOLE_SET_REVIEW_REQUIRED' in v_definition)=0
    or position('candidate_only_no_route_authority' in v_definition)=0 or position('published' in v_definition)=0 then
    raise exception 'CANDIDATE_IMPORT_NONAUTHORIZING_GATES_MISSING';
  end if;
end
$check$;
`;
psql(`begin;\n${preflightMigration}\n${sourceCheck}\nrollback;`);
if (state() !== baseline) throw new Error("LOCAL_CANDIDATE_IMPORT_PREFLIGHT_NOT_ROLLED_BACK");
psql(`${migration}\ninsert into supabase_migrations.schema_migrations(version,statements,name) values('20261206000004',null,'registry_partition_candidate_import');\n${sourceCheck}\n`);
const finalState = state();
if (finalState !== "259|20261206000004|0|0") throw new Error(`LOCAL_CANDIDATE_IMPORT_POSTCHECK_MISMATCH:${finalState}`);
process.stdout.write(`${JSON.stringify({ projectId, isolation: "noitra-n4-qual", migration: migrationName,
  rollbackPreflight: "passed", functionRoleBoundary: "operator-only", candidateOnly: true,
  migrationLedger: finalState.split("|").slice(0, 2).join("/"), userFixturesCommitted: false })}\n`);
