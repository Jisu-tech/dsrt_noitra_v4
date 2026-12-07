import { execFileSync } from "node:child_process";
import { readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { assertLocalQualificationDatabase } from "./assert-local-qualification-database.mjs";

const projectId = "noitra-n4-qual";
const container = await assertLocalQualificationDatabase(projectId);
const migrationName = "20261205000008_groq_chat_completions_json_execution_surface.sql";
const directory = resolve("supabase/migrations");
const files = (await readdir(directory)).filter((name) => /^\d{14}_.+\.sql$/u.test(name)).sort();
const index = files.indexOf(migrationName);
if (index < 1 || index !== files.length - 1) throw new Error("LOCAL_GROQ_MIGRATION_NOT_LATEST");

const version = migrationName.slice(0, 14);
const priorVersion = files[index - 1].slice(0, 14);
const ledgerName = migrationName.slice(15, -4);
const expectedDefinitions = new Map([
  ["private.issue_byok_credential_entitlement_v1(uuid,uuid,uuid,uuid,uuid,integer)", "173a2015586cbf0ef953c6825e7a3b5188a71f6198cec2b9c087a9d040e3b27a"],
  ["private.issue_execution_send_permit_with_execution_fit_v2(uuid,uuid,uuid,bigint,uuid,text)", "23636c90bf5d8bada77e4a596c84df061d4a02f064927735fb784ab683a17fba"],
  ["private.list_byok_execution_route_options(uuid,uuid,uuid)", "105870fef67366c995af1a8b20821cca4faa26645c84c6591cdc6280f1406543"],
  ["private.read_execution_token_fit_calibration_v2(uuid,uuid,uuid,bigint,jsonb,bytea,text)", "f8e7a58a227eb085616d5f97db9cd007d507f9993e796bb4fde4cc1a5a4f5a00"],
  ["private.read_routing_token_fit_calibration_v2(uuid,uuid,uuid,bigint,jsonb,bytea,text)", "03d2b76ded3e957c14bf26e51c37048153f43887f9178c69a7db6e1733e02b11"],
  ["private.read_work_byok_baseline_route_source_v1(uuid,uuid,uuid,bigint)", "d31cbd553d36d79ad60a139755f71926bbbf99afe91bde62fb8ac7982c7220ca"],
  ["private.record_execution_token_fit_calibration_sample(uuid,uuid,uuid,bigint,uuid,jsonb,text,bytea,jsonb,text,bytea)", "bc44496afe393d918db708b9346afc625dad93c57128f61da05ca42e66a1a69d"],
]);

function psql(sql) {
  return execFileSync("docker", ["exec", "-i", container, "psql", "-X", "-U", "postgres", "-d", "postgres",
    "-v", "ON_ERROR_STOP=1", "-qAt"], { input: sql, encoding: "utf8", windowsHide: true,
    timeout: 90_000, maxBuffer: 2 * 1024 * 1024 }).trim();
}

function ledgerHead() {
  return psql("select count(*) || '|' || max(version) || '|' || (split_part(current_setting('server_version'),'.',1)='17')::text from supabase_migrations.schema_migrations;");
}

function functionSnapshot() {
  const output = psql(`select p.oid::regprocedure::text || '|' || pg_catalog.pg_get_userbyid(p.proowner)
    || '|' || coalesce(p.proacl::text,'<default>') from pg_catalog.pg_proc p
    join pg_catalog.pg_namespace n on n.oid=p.pronamespace where n.nspname='private'
    and p.oid::regprocedure::text in (${[...expectedDefinitions.keys()].map((name) => `'${name}'`).join(",")})
    order by 1;`);
  return output.split(/\r?\n/u).filter(Boolean).join("\n");
}

function functionDigests() {
  const output = psql(`select p.oid::regprocedure::text || '|' || encode(extensions.digest(
    convert_to(pg_catalog.pg_get_functiondef(p.oid),'UTF8'),'sha256'),'hex')
    from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid=p.pronamespace
    where n.nspname='private' and p.oid::regprocedure::text in
    (${[...expectedDefinitions.keys()].map((name) => `'${name}'`).join(",")}) order by 1;`);
  return new Map(output.split(/\r?\n/u).filter(Boolean).map((line) => {
    const separator = line.lastIndexOf("|");
    return [line.slice(0, separator), line.slice(separator + 1)];
  }));
}

function assertExpectedDigests(actual) {
  if (actual.size !== expectedDefinitions.size) throw new Error("LOCAL_GROQ_FUNCTION_SET_MISMATCH");
  for (const [name, digest] of expectedDefinitions) {
    if (actual.get(name) !== digest) throw new Error(`LOCAL_GROQ_FUNCTION_BASELINE_MISMATCH:${name}`);
  }
}

const expectedBaseline = `${index}|${priorVersion}|true`;
const initialHead = ledgerHead();
if (initialHead !== expectedBaseline) throw new Error(`LOCAL_GROQ_LEDGER_BASELINE_MISMATCH:${initialHead}`);
assertExpectedDigests(functionDigests());
const beforeSnapshot = functionSnapshot();

const source = (await readFile(resolve(directory, migrationName), "utf8")).replace(/^\uFEFF/u, "");
const migrationSql = source.replace(/^(?:--[^\r\n]*(?:\r?\n|$)\s*)+/u, "");
if (!/^begin;[\s\S]*commit;\s*$/iu.test(migrationSql)) throw new Error("LOCAL_GROQ_MIGRATION_TRANSACTION_INVALID");
const body = migrationSql.replace(/^begin;\s*/iu, "").replace(/commit;\s*$/iu, "");
psql(`begin;\nset local lock_timeout='5s';\nset local statement_timeout='30s';\n${body}\nrollback;`);
if (ledgerHead() !== expectedBaseline || functionSnapshot() !== beforeSnapshot) {
  throw new Error("LOCAL_GROQ_ROLLBACK_QUALIFICATION_CHANGED_DATABASE");
}
assertExpectedDigests(functionDigests());

const apply = migrationSql.replace(/commit;\s*$/iu,
  `insert into supabase_migrations.schema_migrations(version,statements,name)\nvalues ('${version}',null,'${ledgerName}');\ncommit;`);
psql(apply);

const expectedHead = `${files.length}|${version}|true`;
const actualHead = ledgerHead();
if (actualHead !== expectedHead) throw new Error(`LOCAL_GROQ_POST_MIGRATION_LEDGER_INVALID:${actualHead}`);
const afterSnapshot = functionSnapshot();
if (afterSnapshot !== beforeSnapshot) throw new Error("LOCAL_GROQ_FUNCTION_OWNER_OR_ACL_CHANGED");
const routeDefinition = psql(`select position('groq_chat_completions_json_v1' in
  pg_catalog.pg_get_functiondef('private.issue_execution_send_permit_with_execution_fit_v2(uuid,uuid,uuid,bigint,uuid,text)'::regprocedure)) > 0
  and position('/openai/v1/chat/completions' in
  pg_catalog.pg_get_functiondef('private.list_byok_execution_route_options(uuid,uuid,uuid)'::regprocedure)) > 0;`);
if (routeDefinition !== "t") throw new Error("LOCAL_GROQ_POST_MIGRATION_FUNCTION_CHECK_FAILED");

console.info(JSON.stringify({ projectId, migration: version, database: "PostgreSQL 17 qualification only",
  rollbackPreflight: "passed", appliedAndLedgered: true, exactFunctionBaseline: true,
  functionOwnersAndACLs: "preserved", modelExecutionReleaseChanged: false }));
