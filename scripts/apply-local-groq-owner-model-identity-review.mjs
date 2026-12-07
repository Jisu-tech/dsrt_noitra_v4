import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { assertLocalQualificationDatabase } from "./assert-local-qualification-database.mjs";

const projectId = "noitra-n4-qual";
const migrationName = "20261206000008_groq_owner_model_identity_review.sql";
const container = await assertLocalQualificationDatabase(projectId);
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
const priorBaseline = "262|20261206000007|0|0";
const appliedBaseline = "263|20261206000008|0|0";
const body = migration.replace(/(^|\n)begin;\s*/iu, "$1").replace(/\s*commit;\s*$/iu, "");
const qualification = `
do $check$
declare
  v_list text;
  v_bulk text;
  v_selected text;
  v_owner text;
begin
  select pg_get_functiondef('private.list_registry_model_identity_candidates_for_owner_v1(uuid,uuid)'::regprocedure) into v_list;
  select pg_get_functiondef('private.review_registry_model_identity_candidates_for_owner_v1(uuid,uuid,uuid,bigint,uuid,integer,text,text)'::regprocedure) into v_bulk;
  select pg_get_functiondef('private.review_registry_model_identity_candidate_for_owner_v1(uuid,uuid,uuid,bigint,uuid,text,text,text)'::regprocedure) into v_selected;
  if position('groq.public-models' in lower(v_list))=0
    or position('groq.public-models' in lower(v_bulk))=0
    or position('groq.public-models' in lower(v_selected))=0
    or position('groq.public-models.html.v1' in lower(v_selected))=0
    or position('v_candidate.parser_revision <> v_scan.response_schema_revision' in lower(v_selected))=0
    or position('routeauthoritygranted' in lower(v_selected))=0
    or has_table_privilege('noitra_web','public.registry_model_inventory_candidates','SELECT') then
    raise exception 'GROQ_OWNER_IDENTITY_REVIEW_SCOPE_QUALIFICATION_FAILED';
  end if;
  select pg_get_userbyid(proowner) into v_owner from pg_proc
    where oid='private.review_registry_model_identity_candidate_for_owner_v1(uuid,uuid,uuid,bigint,uuid,text,text,text)'::regprocedure;
  if v_owner <> 'noitra_rpc_owner'
    or not has_function_privilege('noitra_web','private.review_registry_model_identity_candidate_for_owner_v1(uuid,uuid,uuid,bigint,uuid,text,text,text)','EXECUTE')
    or has_function_privilege('noitra_worker','private.review_registry_model_identity_candidate_for_owner_v1(uuid,uuid,uuid,bigint,uuid,text,text,text)','EXECUTE')
    or has_function_privilege('anon','private.review_registry_model_identity_candidate_for_owner_v1(uuid,uuid,uuid,bigint,uuid,text,text,text)','EXECUTE') then
    raise exception 'GROQ_OWNER_IDENTITY_REVIEW_PRIVILEGE_QUALIFICATION_FAILED';
  end if;
  if position('groq.public-models.html.v1' in lower(v_list))=0
    or position('groq.public-models.html.v1' in lower(v_bulk))=0
    or position('openrouter.public-models' in lower(v_list))=0
    or position('openrouter.public-models' in lower(v_bulk))=0 then
    raise exception 'GROQ_OWNER_IDENTITY_REVIEW_SOURCE_PAIR_QUALIFICATION_FAILED';
  end if;
end
$check$;
`;

if (baseline === appliedBaseline) {
  psql(`begin;\n${qualification}\nrollback;`);
  if (state() !== appliedBaseline) throw new Error("LOCAL_GROQ_IDENTITY_REQUALIFICATION_CHANGED_BASELINE");
  process.stdout.write(`${JSON.stringify({ projectId, migration: migrationName, migrationAlreadyApplied: true,
    groqAndOpenRouterIdentitySources: true, noDirectWebInventoryRead: true, webOnlySelectedReviewRpc: true,
    migrationLedger: appliedBaseline.split("|").slice(0, 2).join("/"), committedFixtures: false })}\n`);
} else {
  if (baseline !== priorBaseline) throw new Error(`LOCAL_GROQ_IDENTITY_BASELINE_MISMATCH:${baseline}`);
  psql(`begin;\n${body}\n${qualification}\nrollback;`);
  if (state() !== baseline) throw new Error("LOCAL_GROQ_IDENTITY_PREFLIGHT_NOT_ROLLED_BACK");
  psql(`${migration}\ninsert into supabase_migrations.schema_migrations(version,statements,name) values('20261206000008',null,'groq_owner_model_identity_review');\n${qualification}\n`);
  const finalState = state();
  if (finalState !== appliedBaseline) throw new Error(`LOCAL_GROQ_IDENTITY_POSTCHECK_MISMATCH:${finalState}`);
  process.stdout.write(`${JSON.stringify({ projectId, migration: migrationName, rollbackPreflight: "passed",
    groqAndOpenRouterIdentitySources: true, noDirectWebInventoryRead: true, webOnlySelectedReviewRpc: true,
    migrationLedger: finalState.split("|").slice(0, 2).join("/"), committedFixtures: false })}\n`);
}
