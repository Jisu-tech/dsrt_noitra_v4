import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { assertLocalQualificationDatabase } from "./assert-local-qualification-database.mjs";

const migrationsDir = resolve("supabase/migrations");
const migrationFiles = (await readdir(migrationsDir))
  .filter((name) => /^\d{14}_.+\.sql$/u.test(name))
  .sort();
if (migrationFiles.length === 0) throw new Error("MIGRATION_INVENTORY_EMPTY");
const expectedMigrationCount = migrationFiles.length;
const latestMigration = migrationFiles.at(-1);
if (!latestMigration) throw new Error("MIGRATION_INVENTORY_EMPTY");
const expectedMigrationVersion = latestMigration.slice(0, 14);
const projectId = process.argv[2];
if (!projectId) throw new Error("QUALIFICATION_PROJECT_ID_REQUIRED");
const container = await assertLocalQualificationDatabase(projectId);

const psqlBaseArgs = ["exec", "-i", container, "psql", "-X", "-qAt", "-v", "ON_ERROR_STOP=1"];

function startPsql(args = [], dbUser = "postgres") {
  const child = spawn("docker", [...psqlBaseArgs, "-U", dbUser, "-d", "postgres", ...args], {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  const state = { child, stdout: "", stderr: "", waiters: [], closed: false };
  state.closePromise = new Promise((resolveClose, rejectClose) => {
    child.once("error", rejectClose);
    child.once("close", (code, signal) => {
      state.closed = true;
      state.exitCode = signal ? 1 : (code ?? 1);
      for (const waiter of state.waiters.splice(0)) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error(`QUALIFICATION_PSQL_CLOSED_BEFORE_MARKER:${waiter.marker}`));
      }
      resolveClose(state.exitCode);
    });
  });
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    state.stdout += chunk;
    for (const waiter of [...state.waiters]) {
      if (state.stdout.includes(waiter.marker)) {
        state.waiters.splice(state.waiters.indexOf(waiter), 1);
        clearTimeout(waiter.timer);
        waiter.resolve();
      }
    }
  });
  child.stderr.setEncoding("utf8").on("data", (chunk) => { state.stderr += chunk; });
  return state;
}

function waitForMarker(state, marker, timeoutMs = 10000) {
  if (state.stdout.includes(marker)) return Promise.resolve();
  return new Promise((resolveMarker, rejectMarker) => {
    const waiter = { marker, resolve: resolveMarker, reject: rejectMarker };
    waiter.timer = setTimeout(() => {
      state.waiters.splice(state.waiters.indexOf(waiter), 1);
      rejectMarker(new Error(`QUALIFICATION_MARKER_TIMEOUT:${marker}`));
    }, timeoutMs);
    state.waiters.push(waiter);
  });
}

async function runSql(sql, variables = [], dbUser = "postgres") {
  const state = startPsql([...variables.flatMap(([name, value]) => ["-v", `${name}=${value}`]), "-f", "-"], dbUser);
  state.child.stdin.end(sql);
  const exitCode = await state.closePromise;
  if (exitCode !== 0) throw new Error(`QUALIFICATION_SQL_FAILED:${state.stderr.trim() || state.stdout.trim()}`);
  return state.stdout.trim();
}

function assertCount(output, expected, labelName) {
  const values = output.split(/\s+/u).filter((value) => /^\d+$/u.test(value));
  if (values.at(-1) !== String(expected)) {
    throw new Error(`${labelName}_MISMATCH:expected=${expected}:observed=${values.at(-1) ?? "none"}`);
  }
}

function assertMarker(output, marker) {
  if (!output.includes(marker)) throw new Error(`QUALIFICATION_MARKER_MISSING:${marker}`);
}

const ids = {
  user_id: randomUUID(),
  workspace_id: randomUUID(),
  input_id: randomUUID(),
  quote_id: randomUUID(),
  run_id: randomUUID(),
  lane_id: randomUUID(),
  job_id: randomUUID(),
  worker_id: randomUUID(),
  decision_id: randomUUID(),
  binding_id: randomUUID(),
  outbox_id: randomUUID(),
  routing_job_id: randomUUID(),
  email: `noitra-qual-${randomUUID()}@example.invalid`,
};

const baselineSql = `
select split_part(current_setting('server_version'),'.',1)||'|'||
  (select count(*) from supabase_migrations.schema_migrations)::text||'|'||
  (select version from supabase_migrations.schema_migrations order by version desc limit 1)||'|'||
  (select count(*) from auth.users)::text||'|'||
  (select count(*) from public.workspaces)::text||'|'||
  (select count(*) from private.execution_node_jobs where state='leased' and lease_until<=clock_timestamp())::text;`;
const baseline = await runSql(baselineSql);
const [postgresMajor, migrationCount, migrationVersion, authUserCount, workspaceCount, expiredLeaseCount] = baseline.split("|");
if (postgresMajor !== "17" || migrationCount !== String(expectedMigrationCount)
  || migrationVersion !== expectedMigrationVersion || authUserCount !== "0"
  || workspaceCount !== "0" || expiredLeaseCount !== "0") {
  throw new Error(`QUALIFICATION_DATABASE_BASELINE_MISMATCH:${baseline.replaceAll("|", "/")}`);
}

const setupTemplate = await readFile(resolve("scripts/qualify-local-recovery-concurrency.sql"), "utf8");
const cleanupSql = `
begin;
set local lock_timeout='5s';
set local statement_timeout='30s';
set local session_replication_role=replica;
select set_config('noitra.qual_cleanup_workspace', :'workspace_id', true) as workspace_id \\gset
select set_config('noitra.qual_cleanup_user', :'user_id', true) as user_id \\gset
do $$
declare
  v_workspace uuid:=current_setting('noitra.qual_cleanup_workspace')::uuid;
  v_user uuid:=current_setting('noitra.qual_cleanup_user')::uuid;
  v_table record;
  v_count bigint;
begin
  for v_table in
    select n.nspname,c.relname
      from pg_catalog.pg_class c
      join pg_catalog.pg_namespace n on n.oid=c.relnamespace
      where n.nspname in ('public','private') and c.relkind in ('r','p')
        and exists(select 1 from pg_catalog.pg_attribute a
          where a.attrelid=c.oid and a.attname='workspace_id' and a.atttypid='uuid'::regtype
            and a.attnum>0 and not a.attisdropped)
      order by n.nspname,c.relname
  loop
    execute format('delete from %I.%I where workspace_id=$1',v_table.nspname,v_table.relname)
      using v_workspace;
  end loop;
  for v_table in
    select n.nspname,c.relname
      from pg_catalog.pg_class c
      join pg_catalog.pg_namespace n on n.oid=c.relnamespace
      where n.nspname='auth' and c.relkind in ('r','p')
        and exists(select 1 from pg_catalog.pg_attribute a
          where a.attrelid=c.oid and a.attname='user_id' and a.atttypid='uuid'::regtype
            and a.attnum>0 and not a.attisdropped)
      order by c.relname
  loop
    execute format('delete from %I.%I where user_id=$1',v_table.nspname,v_table.relname)
      using v_user;
  end loop;
  delete from public.workspaces where id=v_workspace;
  delete from auth.users where id=v_user;
  for v_table in
    select n.nspname,c.relname
      from pg_catalog.pg_class c
      join pg_catalog.pg_namespace n on n.oid=c.relnamespace
      where n.nspname in ('public','private') and c.relkind in ('r','p')
        and exists(select 1 from pg_catalog.pg_attribute a
          where a.attrelid=c.oid and a.attname='workspace_id' and a.atttypid='uuid'::regtype
            and a.attnum>0 and not a.attisdropped)
  loop
    execute format('select count(*) from %I.%I where workspace_id=$1',v_table.nspname,v_table.relname)
      into v_count using v_workspace;
    if v_count<>0 then raise exception 'QUALIFICATION_WORKSPACE_CLEANUP_INCOMPLETE'; end if;
  end loop;
end
$$;
set local session_replication_role=origin;
commit;
select (select count(*) from auth.users where id=:'user_id'::uuid)::text||'|'||
  (select count(*) from public.workspaces where id=:'workspace_id'::uuid)::text||'|'||
  (select count(*) from private.execution_node_jobs where workspace_id=:'workspace_id'::uuid)::text;`;

let fixtureCommitted = false;
let lockSession;
let qualificationError;
try {
  const setup = await runSql(setupTemplate, Object.entries(ids));
  assertMarker(setup, "QUAL_RECOVERY_FIXTURE_COMMITTED");
  fixtureCommitted = true;

  lockSession = startPsql();
  lockSession.child.stdin.write(`begin;\nset local lock_timeout='5s';\nselect id from public.runs where workspace_id='${ids.workspace_id}' and id='${ids.run_id}' for update;\n\\echo QUAL_RUN_LOCK_HELD\n`);
  await waitForMarker(lockSession, "QUAL_RUN_LOCK_HELD");
  if (!lockSession.stdout.includes(ids.run_id)) throw new Error("QUALIFICATION_RUN_LOCK_TARGET_MISMATCH");

  const workerReaperSql = "set role noitra_worker; select private.recover_expired_execution_node_job(10); reset role;";
  assertCount(await runSql(workerReaperSql, [], "supabase_admin"), 0,
    "LOCKED_RUN_RECOVERY_SHOULD_SKIP");
  lockSession.child.stdin.write("commit;\n\\echo QUAL_RUN_LOCK_RELEASED\n");
  await waitForMarker(lockSession, "QUAL_RUN_LOCK_RELEASED");
  lockSession.child.stdin.end();
  const lockExit = await lockSession.closePromise;
  if (lockExit !== 0) throw new Error(`QUALIFICATION_LOCK_SESSION_FAILED:${lockSession.stderr.trim()}`);
  lockSession = undefined;

  assertCount(await runSql(workerReaperSql, [], "supabase_admin"), 1,
    "UNLOCKED_RUN_RECOVERY");
  assertCount(await runSql(workerReaperSql, [], "supabase_admin"), 0,
    "RECOVERY_REPLAY");
  const verify = await runSql(`
    select case when
      (select count(*) from private.execution_node_jobs where workspace_id='${ids.workspace_id}'::uuid
        and execution_job_id='${ids.job_id}'::uuid and state='recovery_required' and lease_owner is null
        and lease_until is null and reason_code='WORKER_LEASE_EXPIRED' and finished_at is not null)=1
      and (select count(*) from private.execution_node_job_events where workspace_id='${ids.workspace_id}'::uuid
        and execution_job_id='${ids.job_id}'::uuid and event_type='recovery_required'
        and reason_code='WORKER_LEASE_EXPIRED')=1
      and (select count(*) from public.jobs where workspace_id='${ids.workspace_id}'::uuid
        and run_id='${ids.run_id}'::uuid and lane_id='${ids.lane_id}'::uuid and state='failed' and gate_state='blocked')=1
      and (select status from public.run_lanes where workspace_id='${ids.workspace_id}'::uuid
        and id='${ids.lane_id}'::uuid)='failed'
      and (select status from public.runs where workspace_id='${ids.workspace_id}'::uuid
        and id='${ids.run_id}'::uuid)='incomplete'
      and (select count(*) from public.run_events where workspace_id='${ids.workspace_id}'::uuid
        and run_id='${ids.run_id}'::uuid and kind='ExecutionFailed')=1
      then 'QUAL_CONCURRENT_RECOVERY_PASSED' else 'QUAL_CONCURRENT_RECOVERY_FAILED' end;`);
  assertMarker(verify, "QUAL_CONCURRENT_RECOVERY_PASSED");
} catch (error) {
  qualificationError = error;
} finally {
  if (lockSession && !lockSession.closed) {
    lockSession.child.stdin.write("rollback;\n");
    lockSession.child.stdin.end();
    await lockSession.closePromise.catch(() => undefined);
  }
  if (fixtureCommitted) {
    try {
      const cleanup = await runSql(cleanupSql, [["workspace_id", ids.workspace_id], ["user_id", ids.user_id]], "supabase_admin");
      if (cleanup !== "0|0|0") throw new Error(`QUALIFICATION_CLEANUP_REMAINS:${cleanup}`);
    } catch (error) {
      qualificationError = new AggregateError([qualificationError, error].filter(Boolean),
        "QUALIFICATION_FIXTURE_CLEANUP_FAILED");
    }
  }
}

if (qualificationError) throw qualificationError;
console.log("TWO_SESSION_SKIP_LOCKED_RECOVERY_PASSED; fixture removed; no provider call sent");
