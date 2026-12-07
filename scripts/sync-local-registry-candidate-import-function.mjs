import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { assertLocalQualificationDatabase } from "./assert-local-qualification-database.mjs";

const projectId = "noitra-n4-qual";
const container = await assertLocalQualificationDatabase(projectId);
const migration = await readFile(new URL("../supabase/migrations/20261206000004_registry_partition_candidate_import.sql", import.meta.url), "utf8");
const functionDefinition = migration.match(/create function private\.import_registry_provider_partition_candidate_v1\([\s\S]*?\n\$\$;/iu)?.[0];
if (!functionDefinition) throw new Error("CANDIDATE_IMPORT_FUNCTION_DEFINITION_MISSING");
const replaceable = functionDefinition.replace(/^create function/iu, "create or replace function");
function psql(sql) {
  return execFileSync("docker", ["exec", "-i", container, "psql", "-X", "-U", "supabase_admin", "-d", "postgres",
    "-v", "ON_ERROR_STOP=1", "-qAt", "-f", "-"], {
    input: sql, encoding: "utf8", windowsHide: true, timeout: 45_000, maxBuffer: 1024 * 1024,
  }).trim();
}
const before = execFileSync("docker", ["exec", container, "psql", "-X", "-U", "supabase_admin", "-d", "postgres", "-qAt", "-c",
  "select count(*)||'|'||max(version) from supabase_migrations.schema_migrations;"],
{ encoding: "utf8", windowsHide: true, timeout: 20_000 }).trim();
if (before !== "260|20261206000005") throw new Error(`LOCAL_FUNCTION_SYNC_BASELINE_MISMATCH:${before}`);
const postcheck = `do $check$ declare v_definition text; v_owner text; begin
  select pg_catalog.pg_get_functiondef(p.oid),pg_catalog.pg_get_userbyid(p.proowner) into v_definition,v_owner
  from pg_catalog.pg_proc p where p.oid='private.import_registry_provider_partition_candidate_v1(uuid,uuid,uuid,bigint,uuid,jsonb,bytea,jsonb,text,text)'::regprocedure;
  if v_owner<>'noitra_rpc_owner' or position('routeCandidateCount' in v_definition)=0
    or position('sourceScopeDigest' in v_definition)=0 then raise exception 'LOCAL_FUNCTION_SYNC_POSTCONDITION_FAILED'; end if;
end $check$;`;
psql(`begin;\n${replaceable}\n${postcheck}\ncommit;`);
process.stdout.write(`${JSON.stringify({ projectId, function: "import_registry_provider_partition_candidate_v1",
  source: "20261206000004", owner: "noitra_rpc_owner", replayReceiptFields: "synced", migrationLedger: before })}\n`);
