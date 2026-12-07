import { execFileSync } from "node:child_process";
import { readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { assertLocalQualificationDatabase } from "./assert-local-qualification-database.mjs";

const qualificationProjectId = "noitra-n4-qual";
const container = await assertLocalQualificationDatabase(qualificationProjectId);
const migrationsDirectory = resolve("supabase/migrations");
const migrationFiles = (await readdir(migrationsDirectory)).filter((name) => /^\d{14}_.+\.sql$/u.test(name)).sort();
const migrationName = "20261204000043_evaluated_result_publication_queue.sql";
const index = migrationFiles.indexOf(migrationName);
const latestMigration = migrationFiles.at(-1);
if (index < 1 || !latestMigration) {
  throw new Error("PUBLICATION_QUALIFICATION_SCHEMA_HEAD_UNEXPECTED");
}
const migrationCount = migrationFiles.length;
const migrationVersion = latestMigration.slice(0, 14);

const baseline = psql(`select count(*) || '|' || max(version) from supabase_migrations.schema_migrations;`);
const currentBaseline = `${migrationFiles.length}|${migrationVersion}`;
if (baseline !== currentBaseline) throw new Error(`QUALIFICATION_DATABASE_BASELINE_MISMATCH:${baseline}`);

const qualification = `
begin;
do $$ begin
  if not exists(select 1 from pg_catalog.pg_roles where rolname='noitra_worker_login') then
    create role noitra_worker_login nologin;
  end if;
  if not exists(select 1 from pg_catalog.pg_roles where rolname='noitra_web_login') then
    create role noitra_web_login nologin;
  end if;
end $$;
grant noitra_worker to noitra_worker_login;
grant noitra_web to noitra_web_login;
do $$
declare v_claim jsonb;
begin
  if not has_function_privilege('noitra_worker_login',
       'private.claim_evaluated_result_publication_job_v1(integer)','execute')
     or has_function_privilege('noitra_web_login',
       'private.claim_evaluated_result_publication_job_v1(integer)','execute')
     or has_table_privilege('noitra_worker_login',
       'private.evaluated_result_publication_jobs','select') then
    raise exception 'PUBLICATION_ROLE_BOUNDARY_INVALID';
  end if;
  if (select pg_catalog.pg_get_userbyid(p.proowner) from pg_catalog.pg_proc p
       where p.oid='private.claim_evaluated_result_publication_job_v1(integer)'::regprocedure)
       is distinct from 'noitra_rpc_owner'
     or not exists(select 1 from pg_catalog.pg_trigger t
       where t.tgname='evaluation_verifier_completion_publication_outbox'
         and not t.tgisinternal) then
    raise exception 'PUBLICATION_FUNCTION_OR_TRIGGER_INVALID';
  end if;
end $$;
set session authorization noitra_worker_login;
do $$
begin
  if private.claim_evaluated_result_publication_job_v1(15) is not null then
    raise exception 'PUBLICATION_EMPTY_QUEUE_CLAIM_NOT_IDLE';
  end if;
  begin
    perform private.read_evaluation_gate_attestations_for_publication_v1(
      '00000000-0000-4000-8000-000000000001','00000000-0000-4000-8000-000000000002',
      '00000000-0000-4000-8000-000000000003');
    raise exception 'PUBLICATION_ATTESTATION_READ_ACCEPTED_MISSING_VERIFIER_JOB';
  exception when check_violation then null;
  end;
  begin
    perform count(*) from private.evaluated_result_publication_jobs;
    raise exception 'PUBLICATION_DIRECT_TABLE_READ_ALLOWED';
  exception when insufficient_privilege then null;
  end;
end $$;
reset session authorization;
set session authorization noitra_web_login;
do $$
begin
  begin
    perform private.claim_evaluated_result_publication_job_v1(15);
    raise exception 'PUBLICATION_WEB_CLAIM_ALLOWED';
  exception when insufficient_privilege then null;
  end;
end $$;
reset session authorization;
rollback;
`;

psql(qualification);
const after = psql(`select count(*) || '|' || max(version) from supabase_migrations.schema_migrations;`);
if (after !== baseline) throw new Error(`QUALIFICATION_ROLLBACK_BASELINE_CHANGED:${after}`);
console.info(JSON.stringify({ qualifiedMigration: migrationName, projectId: qualificationProjectId,
  migrationState: "current_schema_requalified",
  transaction: "rolled_back", roleBoundaries: "verified", emptyQueueClaim: "idle",
  verifierCompletionTrigger: "present", migrationLedgerUnchanged: true }));

function psql(sql) {
  return execFileSync("docker", ["exec", container, "psql", "-X", "-qAt", "-v", "ON_ERROR_STOP=1",
    "-U", "supabase_admin", "-d", "postgres", "-c", sql], { encoding: "utf8", windowsHide: true }).trim();
}
