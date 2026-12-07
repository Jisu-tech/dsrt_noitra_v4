import { execFileSync } from "node:child_process";
import { readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { assertLocalQualificationDatabase } from "./assert-local-qualification-database.mjs";

const projectId = "noitra-n4-qual";
const container = await assertLocalQualificationDatabase(projectId);
const migrationName = "20261205000006_evaluation_verifier_bootstrap_row_lock_privileges.sql";
const migrationFiles = (await readdir(resolve("supabase/migrations")))
  .filter((name) => /^\d{14}_.+\.sql$/u.test(name)).sort();
const index = migrationFiles.indexOf(migrationName);
if (index < 1 || index !== migrationFiles.length - 1) throw new Error("VERIFIER_LOCK_GRANT_MIGRATION_NOT_LATEST");
const version = migrationName.slice(0, 14);
const ledgerName = migrationName.slice(15, -4);
const priorVersion = migrationFiles[index - 1].slice(0, 14);

function docker(args, input) {
  return execFileSync("docker", args, { input, encoding: "utf8", windowsHide: true,
    timeout: 90_000, maxBuffer: 2 * 1024 * 1024 }).trim();
}
function query(sql) {
  return docker(["exec", container, "psql", "-X", "-U", "postgres", "-d", "postgres", "-Atq", "-c", sql]);
}

const baseline = query(`select count(*)::int || '|' || coalesce(max(version),'') || '|' ||
  (current_database()='postgres')::text || '|' ||
  (split_part(current_setting('server_version'),'.',1)::int=17)::text
  from supabase_migrations.schema_migrations;`);
const alreadyApplied = baseline === `${index + 1}|${version}|true|true`;
if (alreadyApplied) {
  const grantState = query(`select has_column_privilege('noitra_rpc_owner','public.route_bindings','route_binding_id','update') and
    has_column_privilege('noitra_rpc_owner','public.route_decisions','route_decision_id','update') and
    has_column_privilege('noitra_rpc_owner','private.plan_candidates','candidate_id','update') and
    has_column_privilege('noitra_rpc_owner','private.plan_decisions','decision_id','update');`);
  if (grantState === "t") {
    process.stdout.write(`${JSON.stringify({ projectId, migration: version, state: "already_applied" })}\n`);
    process.exit(0);
  }
} else if (baseline !== `${index}|${priorVersion}|true|true`) {
  throw new Error("VERIFIER_LOCK_GRANT_MIGRATION_BASELINE_MISMATCH");
}

const source = (await readFile(resolve("supabase/migrations", migrationName), "utf8")).replace(/^\uFEFF/u, "");
const sql = source.split(/\r?\n/u).filter((line) => !line.trim().startsWith("--")).join("\n").trim();
if (!/^begin;[\s\S]*commit;$/iu.test(sql)) throw new Error("MIGRATION_TRANSACTION_INVALID");
const body = sql.replace(/^begin;\s*/iu, "").replace(/\s*commit;$/iu, "");
const transaction = `begin;
set local lock_timeout='5s';
set local statement_timeout='30s';
select pg_advisory_xact_lock(hashtextextended('noitra:local-qualification:verifier-bootstrap-lock-grants',0));
${body}
insert into supabase_migrations.schema_migrations(version,statements,name)
values ('${version}',null,'${ledgerName}');
commit;
`;
docker(["exec", "-i", container, "psql", "-X", "-U", "postgres", "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-q"], transaction);
const post = query(`select count(*)::int || '|' || coalesce(max(version),'') || '|' ||
  (has_column_privilege('noitra_rpc_owner','public.route_bindings','route_binding_id','update') and
   has_column_privilege('noitra_rpc_owner','public.route_decisions','route_decision_id','update') and
   has_column_privilege('noitra_rpc_owner','private.plan_candidates','candidate_id','update') and
   has_column_privilege('noitra_rpc_owner','private.plan_decisions','decision_id','update'))::text
  from supabase_migrations.schema_migrations;`);
if (post !== `${index + 1}|${version}|true`) throw new Error("VERIFIER_LOCK_GRANT_MIGRATION_POSTCHECK_FAILED");
process.stdout.write(`${JSON.stringify({ projectId, migration: version, state: "applied_and_verified" })}\n`);
