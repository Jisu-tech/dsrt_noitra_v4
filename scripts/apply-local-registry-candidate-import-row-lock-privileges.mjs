import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { assertLocalQualificationDatabase } from "./assert-local-qualification-database.mjs";

const projectId = "noitra-n4-qual";
const container = await assertLocalQualificationDatabase(projectId);
const migrationName = "20261206000005_registry_candidate_import_row_lock_privileges.sql";
const migration = await readFile(new URL(`../supabase/migrations/${migrationName}`, import.meta.url), "utf8");
function psql(sql) {
  return execFileSync("docker", ["exec", "-i", container, "psql", "-X", "-U", "postgres", "-d", "postgres",
    "-v", "ON_ERROR_STOP=1", "-qAt", "-f", "-"], {
    input: sql, encoding: "utf8", windowsHide: true, timeout: 45_000, maxBuffer: 1024 * 1024,
  }).trim();
}
function state() {
  return execFileSync("docker", ["exec", container, "psql", "-X", "-U", "postgres", "-d", "postgres", "-qAt", "-c",
    "select count(*)||'|'||max(version)||'|'||(select count(*) from auth.users)||'|'||(select count(*) from public.workspaces) from supabase_migrations.schema_migrations;"],
  { encoding: "utf8", windowsHide: true, timeout: 20_000 }).trim();
}
const baseline = state();
if (baseline !== "259|20261206000004|0|0") throw new Error(`LOCAL_ROW_LOCK_BASELINE_MISMATCH:${baseline}`);
const body = migration.replace(/^begin;\s*/iu, "").replace(/\s*commit;\s*$/iu, "");
psql(`begin;\n${body}\ndo $check$ begin
  if not has_column_privilege('noitra_rpc_owner','public.registry_scan_completions','scan_fence','UPDATE')
    or not has_column_privilege('noitra_rpc_owner','public.registry_model_identity_reviews','source_scope_digest','UPDATE')
    or not has_column_privilege('noitra_rpc_owner','private.registry_provider_partition_candidate_imports','bundle_digest','UPDATE')
    or has_table_privilege('noitra_rpc_owner','public.registry_scan_completions','UPDATE')
    or has_table_privilege('noitra_rpc_owner','public.registry_model_identity_reviews','UPDATE')
    or has_table_privilege('noitra_rpc_owner','private.registry_provider_partition_candidate_imports','UPDATE') then
    raise exception 'ROW_LOCK_COLUMN_PRIVILEGE_POSTCONDITION_FAILED';
  end if;
end $check$; rollback;`);
if (state() !== baseline) throw new Error("ROW_LOCK_PREFLIGHT_NOT_ROLLED_BACK");
psql(`${migration}\ninsert into supabase_migrations.schema_migrations(version,statements,name) values('20261206000005',null,'registry_candidate_import_row_lock_privileges');`);
const result = state();
if (result !== "260|20261206000005|0|0") throw new Error(`ROW_LOCK_APPLY_POSTCONDITION_FAILED:${result}`);
process.stdout.write(`${JSON.stringify({ projectId, migration: migrationName, transactionPreflight: "passed",
  privileges: "column_scoped_only", migrationLedger: "260/20261206000005", userFixturesCommitted: false })}\n`);
