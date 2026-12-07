import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { assertLocalQualificationDatabase } from "./assert-local-qualification-database.mjs";

const projectId = "noitra-n4-qual";
const container = await assertLocalQualificationDatabase(projectId);
const migrationName = "20261206000007_verifier_scoped_context_fragment_read.sql";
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
const priorBaseline = "261|20261206000006|0|0";
const appliedBaseline = "262|20261206000007|0|0";
const body = migration.replace(/(^|\n)begin;\s*/iu, "$1").replace(/\s*commit;\s*$/iu, "");
const qualification = `
do $check$
declare v_pack_def text; v_fragment_def text; v_owner text; v_path_config text;
begin
  if not has_table_privilege('noitra_rpc_owner','private.context_packs','SELECT')
    or has_table_privilege('noitra_verifier','private.context_packs','SELECT')
    or has_table_privilege('noitra_web','private.context_packs','SELECT')
    or not has_function_privilege('noitra_verifier','private.read_evaluation_context_pack_v1(uuid,uuid,uuid)','EXECUTE')
    or not has_function_privilege('noitra_verifier','private.read_evaluation_deliverable_sources_v1(uuid,uuid,uuid)','EXECUTE')
    or not has_function_privilege('noitra_verifier','private.read_context_fragment(uuid,uuid,uuid,uuid,text,text,text,text)','EXECUTE')
    or not has_function_privilege('noitra_worker','private.read_context_fragment(uuid,uuid,uuid,uuid,text,text,text,text)','EXECUTE')
    or has_function_privilege('noitra_web','private.read_evaluation_context_pack_v1(uuid,uuid,uuid)','EXECUTE')
    or has_function_privilege('anon','private.read_evaluation_context_pack_v1(uuid,uuid,uuid)','EXECUTE')
    or has_function_privilege('authenticated','private.read_evaluation_context_pack_v1(uuid,uuid,uuid)','EXECUTE') then
    raise exception 'VERIFIER_CONTEXT_FRAGMENT_ACL_QUALIFICATION_FAILED';
  end if;
  select pg_get_userbyid(proowner) into v_owner from pg_proc
    where oid='private.read_evaluation_context_pack_v1(uuid,uuid,uuid)'::regprocedure;
  if v_owner <> 'noitra_rpc_owner' then raise exception 'VERIFIER_CONTEXT_PACK_RPC_OWNER_INVALID'; end if;
  select pg_get_functiondef(p.oid), array_to_string(p.proconfig,',') into v_pack_def, v_path_config from pg_proc p
    where p.oid='private.read_evaluation_context_pack_v1(uuid,uuid,uuid)'::regprocedure;
  select pg_get_functiondef('private.read_context_fragment(uuid,uuid,uuid,uuid,text,text,text,text)'::regprocedure) into v_fragment_def;
  if position('search_path=""' in coalesce(v_path_config,''))=0
    or position('contextpackdigest' in lower(v_pack_def))=0
    or position('scopedigest' in lower(v_pack_def))=0
    or position('p_purpose = any(g.allowed_purposes)' in v_fragment_def)=0
    or position('private.context_source_accessible' in v_fragment_def)=0 then
    raise exception 'VERIFIER_CONTEXT_FRAGMENT_SCOPE_GUARD_MISSING';
  end if;
end
$check$;
`;

if (baseline === appliedBaseline) {
  psql(`begin;\n${qualification}\nrollback;`);
  if (state() !== appliedBaseline) throw new Error("LOCAL_VERIFIER_CONTEXT_REQUALIFICATION_CHANGED_BASELINE");
  process.stdout.write(`${JSON.stringify({ projectId, migration: migrationName, migrationAlreadyApplied: true,
    currentAclContextReads: true, verifierDirectTableAccess: false, webAndPublicAccess: false,
    migrationLedger: appliedBaseline.split("|").slice(0, 2).join("/"), userFixturesCommitted: false })}\n`);
} else {
  if (baseline !== priorBaseline) throw new Error(`LOCAL_VERIFIER_CONTEXT_BASELINE_MISMATCH:${baseline}`);
  psql(`begin;\n${body}\n${qualification}\nrollback;`);
  if (state() !== baseline) throw new Error("LOCAL_VERIFIER_CONTEXT_PREFLIGHT_NOT_ROLLED_BACK");
  psql(`${migration}\ninsert into supabase_migrations.schema_migrations(version,statements,name) values('20261206000007',null,'verifier_scoped_context_fragment_read');\n${qualification}\n`);
  const finalState = state();
  if (finalState !== appliedBaseline) throw new Error(`LOCAL_VERIFIER_CONTEXT_POSTCHECK_MISMATCH:${finalState}`);
  process.stdout.write(`${JSON.stringify({ projectId, migration: migrationName, rollbackPreflight: "passed",
    currentAclContextReads: true, verifierDirectTableAccess: false, webAndPublicAccess: false,
    migrationLedger: finalState.split("|").slice(0, 2).join("/"), userFixturesCommitted: false })}\n`);
}
