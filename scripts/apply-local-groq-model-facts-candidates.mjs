import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { assertLocalQualificationDatabase } from "./assert-local-qualification-database.mjs";

const projectId = "noitra-n4-qual";
const container = await assertLocalQualificationDatabase(projectId);
const migrationName = "20261206000006_groq_model_facts_candidates.sql";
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
if (baseline !== "260|20261206000005|0|0") throw new Error(`LOCAL_GROQ_FACTS_BASELINE_MISMATCH:${baseline}`);
const body = migration.replace(/(^|\n)begin;\s*/iu, "$1").replace(/\s*commit;\s*$/iu, "");
const qualification = `
do $check$
declare v_owner text; v_definition text; v_valid_definition text; v_trigger_enabled text;
begin
  if to_regclass('public.registry_groq_model_facts_candidates') is null
    or not (select relrowsecurity from pg_class where oid='public.registry_groq_model_facts_candidates'::regclass)
    or not has_table_privilege('noitra_registry_operator','public.registry_groq_model_facts_candidates','SELECT')
    or has_table_privilege('noitra_worker','public.registry_groq_model_facts_candidates','SELECT')
    or has_table_privilege('noitra_worker','public.registry_groq_model_facts_candidates','INSERT')
    or has_table_privilege('noitra_web','public.registry_groq_model_facts_candidates','SELECT')
    or not has_function_privilege('noitra_worker','private.record_registry_groq_model_facts_candidates_v1(uuid,uuid,bigint,jsonb)','EXECUTE')
    or has_function_privilege('noitra_web','private.record_registry_groq_model_facts_candidates_v1(uuid,uuid,bigint,jsonb)','EXECUTE') then
    raise exception 'GROQ_FACT_CANDIDATE_ACL_POSTCONDITION_FAILED';
  end if;
  select pg_get_userbyid(proowner) into v_owner from pg_proc
    where oid='private.record_registry_groq_model_facts_candidates_v1(uuid,uuid,bigint,jsonb)'::regprocedure;
  if v_owner<>'noitra_rpc_owner' then raise exception 'GROQ_FACT_CANDIDATE_RPC_OWNER_INVALID'; end if;
  select t.tgenabled into v_trigger_enabled from pg_trigger t
    where t.tgrelid='public.registry_groq_model_facts_candidates'::regclass
      and t.tgname='registry_groq_model_facts_candidates_append_only' and not t.tgisinternal;
  if v_trigger_enabled is null or v_trigger_enabled not in ('O','A') then
    raise exception 'GROQ_FACT_CANDIDATE_APPEND_ONLY_TRIGGER_INVALID';
  end if;
  select pg_get_functiondef('private.record_registry_groq_model_facts_candidates_v1(uuid,uuid,bigint,jsonb)'::regprocedure)
    into v_definition;
  select pg_get_functiondef('private.valid_registry_groq_model_facts_candidate_v1(jsonb)'::regprocedure)
    into v_valid_definition;
  if position('REGISTRY_GROQ_FACT_EVIDENCE_UNBOUND' in v_definition)=0
    or position('REGISTRY_GROQ_FACT_SOURCE_MISMATCH' in v_definition)=0
    or position('candidate_only_no_route_authority' in v_valid_definition)=0 then
    raise exception 'GROQ_FACT_CANDIDATE_SOURCE_BINDING_GATES_MISSING';
  end if;
end
$check$;
`;
psql(`begin;\n${body}\n${qualification}\nrollback;`);
if (state() !== baseline) throw new Error("LOCAL_GROQ_FACTS_PREFLIGHT_NOT_ROLLED_BACK");
psql(`${migration}\ninsert into supabase_migrations.schema_migrations(version,statements,name) values('20261206000006',null,'groq_model_facts_candidates');\n${qualification}\n`);
const finalState = state();
if (finalState !== "261|20261206000006|0|0") throw new Error(`LOCAL_GROQ_FACTS_POSTCHECK_MISMATCH:${finalState}`);
process.stdout.write(`${JSON.stringify({ projectId, migration: migrationName, rollbackPreflight: "passed",
  appendOnly: true, scanFenceAndEvidenceBinding: true, routeAuthority: false,
  migrationLedger: finalState.split("|").slice(0, 2).join("/"), userFixturesCommitted: false })}\n`);
