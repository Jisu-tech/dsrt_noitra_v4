import { execFileSync } from "node:child_process";
import { readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { assertLocalQualificationDatabase } from "./assert-local-qualification-database.mjs";

const projectId = "noitra-n4-qual";
const container = await assertLocalQualificationDatabase(projectId);
const migrationName = "20261206000002_planning_catalog_transition_row_lock_privileges.sql";
const directory = resolve("supabase/migrations");
const files = (await readdir(directory)).filter((name) => /^\d{14}_.+\.sql$/u.test(name)).sort();
const index = files.indexOf(migrationName);
if (index < 1 || index !== files.length - 1) throw new Error("LOCAL_CATALOG_TRANSITION_MIGRATION_NOT_LATEST");
const version = migrationName.slice(0, 14);
const priorVersion = files[index - 1].slice(0, 14);
const ledgerName = migrationName.slice(15, -4);

function psql(sql) {
  return execFileSync(
    "docker",
    ["exec", "-i", container, "psql", "-X", "-U", "postgres", "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-qAt"],
    { input: sql, encoding: "utf8", windowsHide: true, timeout: 90_000, maxBuffer: 2 * 1024 * 1024 },
  ).trim();
}

function ledgerHead() {
  return psql(
    "select count(*) || '|' || max(version) || '|' || (split_part(current_setting('server_version'),'.',1)='17')::text from supabase_migrations.schema_migrations;",
  );
}

function assertPostconditions(expectedHead) {
  if (ledgerHead() !== expectedHead) throw new Error("LOCAL_CATALOG_TRANSITION_LEDGER_INVALID");
  const result = psql(`select
    (to_regclass('private.planning_catalog_transition_requests') is not null)::text || '|' ||
    (to_regprocedure('private.transition_reviewed_planning_catalog_v1(uuid,uuid,uuid,text,bigint,uuid,text,text,text)') is not null)::text || '|' ||
    (select pg_catalog.pg_get_userbyid(p.proowner)='noitra_rpc_owner' from pg_catalog.pg_proc p where p.oid='private.transition_reviewed_planning_catalog_v1(uuid,uuid,uuid,text,bigint,uuid,text,text,text)'::regprocedure)::text || '|' ||
    has_function_privilege('noitra_registry_operator','private.transition_reviewed_planning_catalog_v1(uuid,uuid,uuid,text,bigint,uuid,text,text,text)','EXECUTE')::text || '|' ||
    (not has_function_privilege('noitra_web','private.transition_reviewed_planning_catalog_v1(uuid,uuid,uuid,text,bigint,uuid,text,text,text)','EXECUTE'))::text || '|' ||
    (not has_table_privilege('noitra_registry_operator','private.planning_catalog_transition_requests','SELECT'))::text || '|' ||
    (select c.relrowsecurity and c.relforcerowsecurity from pg_catalog.pg_class c where c.oid='private.planning_catalog_transition_requests'::regclass)::text || '|' ||
    exists(select 1 from pg_catalog.pg_trigger where tgrelid='private.planning_catalog_transition_requests'::regclass and tgname='planning_catalog_transition_requests_append_only' and not tgisinternal)::text || '|' ||
    exists(select 1 from pg_catalog.pg_attribute where attrelid='private.planning_catalog_control_events'::regclass and attname='request_id' and not attisdropped)::text || '|' ||
    has_column_privilege('noitra_rpc_owner','private.planning_catalog_transition_requests','request_id','UPDATE')::text || '|' ||
    has_column_privilege('noitra_rpc_owner','private.planning_catalog_revisions','catalog_revision_id','UPDATE')::text || '|' ||
    (not has_column_privilege('noitra_registry_operator','private.planning_catalog_transition_requests','request_id','UPDATE'))::text || '|' ||
    (not has_column_privilege('noitra_registry_operator','private.planning_catalog_revisions','catalog_revision_id','UPDATE'))::text;`);
  if (result !== "true|true|true|true|true|true|true|true|true|true|true|true|true") {
    throw new Error(`LOCAL_CATALOG_TRANSITION_POSTCONDITION_FAILED:${result}`);
  }
}

const expectedBaseline = `${index}|${priorVersion}|true`;
if (ledgerHead() !== expectedBaseline) throw new Error("LOCAL_CATALOG_TRANSITION_LEDGER_BASELINE_MISMATCH");
const existingFixtures = psql("select (exists(select 1 from auth.users) or exists(select 1 from public.workspaces))::text;");
if (existingFixtures !== "false") throw new Error("LOCAL_CATALOG_TRANSITION_QUALIFICATION_DATABASE_NOT_EMPTY");

const source = (await readFile(resolve(directory, migrationName), "utf8")).replace(/^\uFEFF/u, "");
const sql = source.replace(/^(?:--[^\r\n]*(?:\r?\n|$)\s*)+/u, "");
if (!/^begin;[\s\S]*commit;\s*$/iu.test(sql)) throw new Error("LOCAL_CATALOG_TRANSITION_MIGRATION_TRANSACTION_INVALID");
const body = sql.replace(/^begin;\s*/iu, "").replace(/commit;\s*$/iu, "");
psql(`begin;\nset local lock_timeout='5s';\nset local statement_timeout='30s';\n${body}\nrollback;`);
if (ledgerHead() !== expectedBaseline) throw new Error("LOCAL_CATALOG_TRANSITION_ROLLBACK_CHANGED_LEDGER");

const apply = sql.replace(
  /commit;\s*$/iu,
  `insert into supabase_migrations.schema_migrations(version,statements,name) values ('${version}',null,'${ledgerName}');\ncommit;`,
);
psql(apply);
assertPostconditions(`${files.length}|${version}|true`);

process.stdout.write(
  `${JSON.stringify({
    projectId,
    migration: version,
    database: "isolated PostgreSQL 17 qualification only",
    rollbackPreflight: true,
    appliedAndLedgered: true,
    operatorFunctionOnly: true,
    webExecutionDenied: true,
  })}\n`,
);
