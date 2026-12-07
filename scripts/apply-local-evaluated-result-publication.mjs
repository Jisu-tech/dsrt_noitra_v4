import { execFileSync } from "node:child_process";
import { readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { assertLocalQualificationDatabase } from "./assert-local-qualification-database.mjs";

const projectId = "noitra-n4-qual";
const container = await assertLocalQualificationDatabase(projectId);
const migrationName = "20261204000043_evaluated_result_publication_queue.sql";
const migrationFiles = (await readdir(resolve("supabase/migrations")))
  .filter((name) => /^\d{14}_.+\.sql$/u.test(name)).sort();
const index = migrationFiles.indexOf(migrationName);
if (index < 1 || index !== migrationFiles.length - 1) throw new Error("PUBLICATION_MIGRATION_NOT_LATEST");
const migrationVersion = migrationName.slice(0, 14);
const migrationLedgerName = migrationName.slice(15, -4);
const priorVersion = migrationFiles[index - 1].slice(0, 14);
const priorCount = index;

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
if (baseline === `${priorCount + 1}|${migrationVersion}|true|true`) {
  const tablePresent = query("select to_regclass('private.evaluated_result_publication_jobs') is not null;");
  if (tablePresent !== "t") throw new Error("PUBLICATION_MIGRATION_LEDGER_SCHEMA_MISMATCH");
  process.stdout.write(`${JSON.stringify({ projectId, migration: migrationVersion, state: "already_applied" })}\n`);
  process.exit(0);
}
if (baseline !== `${priorCount}|${priorVersion}|true|true`) {
  throw new Error("PUBLICATION_MIGRATION_BASELINE_MISMATCH");
}

const source = (await readFile(resolve("supabase/migrations", migrationName), "utf8")).replace(/^\uFEFF/u, "");
const sql = source.split(/\r?\n/u).filter((line) => !line.trim().startsWith("--")).join("\n").trim();
if (!/^begin;[\s\S]*commit;$/iu.test(sql)) throw new Error("PUBLICATION_MIGRATION_TRANSACTION_INVALID");
const body = sql.replace(/^begin;\s*/iu, "").replace(/\s*commit;$/iu, "");
const transaction = `begin;
set local lock_timeout='5s';
set local statement_timeout='90s';
select pg_advisory_xact_lock(hashtextextended('noitra:local-qualification:evaluated-result-publication',0));
${body}
insert into supabase_migrations.schema_migrations(version,statements,name)
values ('${migrationVersion}',null,'${migrationLedgerName}');
commit;
`;
docker(["exec", "-i", container, "psql", "-X", "-U", "postgres", "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-q"], transaction);

const post = query(`select count(*)::int || '|' || coalesce(max(version),'') || '|' ||
  (to_regclass('private.evaluated_result_publication_jobs') is not null)::text || '|' ||
  (select pg_catalog.pg_get_userbyid(p.proowner)='noitra_rpc_owner'
     from pg_catalog.pg_proc p where p.oid='private.finish_evaluated_result_publication_job_v1(uuid,bigint,jsonb)'::regprocedure)::text
  from supabase_migrations.schema_migrations;`);
if (post !== `${priorCount + 1}|${migrationVersion}|true|true`) {
  throw new Error("PUBLICATION_MIGRATION_POSTCONDITION_FAILED");
}
process.stdout.write(`${JSON.stringify({ projectId, migration: migrationVersion,
  state: "applied_to_isolated_qualification_database", workerSendGate: "unchanged" })}\n`);
