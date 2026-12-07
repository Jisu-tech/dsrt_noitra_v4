import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import pg from "pg";

const { Client } = pg;
const REF = "moikmkmowvizespxikas";
const VERSION = "20261128000006";
const BASELINE_COUNT = 186;
const BASELINE_VERSION = "20261128000005";
const MIGRATION = `supabase/migrations/${VERSION}_live_run_cancellation.sql`;

function fail(code) { throw new Error(code); }

function splitSqlStatements(source) {
  const statements = [];
  let start = 0; let index = 0; let quote = ""; let dollar = "";
  let lineComment = false; let blockDepth = 0;
  while (index < source.length) {
    const char = source[index]; const next = source[index + 1];
    if (lineComment) { if (char === "\n") lineComment = false; index += 1; continue; }
    if (blockDepth > 0) {
      if (char === "/" && next === "*") { blockDepth += 1; index += 2; continue; }
      if (char === "*" && next === "/") { blockDepth -= 1; index += 2; continue; }
      index += 1; continue;
    }
    if (dollar) { if (source.startsWith(dollar, index)) { index += dollar.length; dollar = ""; } else index += 1; continue; }
    if (quote) {
      if (char === quote && next === quote) { index += 2; continue; }
      if (char === quote) quote = "";
      index += 1; continue;
    }
    if (char === "-" && next === "-") { lineComment = true; index += 2; continue; }
    if (char === "/" && next === "*") { blockDepth = 1; index += 2; continue; }
    if (char === "'" || char === '"') { quote = char; index += 1; continue; }
    if (char === "$") {
      const tag = source.slice(index).match(/^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/u)?.[0];
      if (tag) { dollar = tag; index += tag.length; continue; }
    }
    if (char === ";") { const statement = source.slice(start, index).trim(); if (statement) statements.push(statement); start = index + 1; }
    index += 1;
  }
  const tail = source.slice(start).trim();
  if (tail) statements.push(tail);
  return statements;
}

async function makeRun(client, workspaceId, userId, profile) {
  const input = await client.query(`insert into public.input_snapshots(workspace_id,schema_version,digest,payload,created_by)
    values($1::uuid,1,repeat('a',64),'{}'::jsonb,$2::uuid) returning id`, [workspaceId, userId]);
  const quote = await client.query(`insert into public.quotes(workspace_id,user_id,request_digest,proposal,expires_at,pins,limits)
    values($1::uuid,$2::uuid,repeat('b',64),'{}'::jsonb,clock_timestamp()+interval '1 hour','{}'::jsonb,'{}'::jsonb) returning id`,
  [workspaceId, userId]);
  const run = await client.query(`insert into public.runs(workspace_id,user_id,kind,status,input_id,quote_id,manifest_digest,manifest)
    values($1::uuid,$2::uuid,'work','running',$3::uuid,$4::uuid,repeat('c',64),jsonb_build_object('profile',$5::text))
    returning id`, [workspaceId, userId, input.rows[0].id, quote.rows[0].id, profile]);
  const lane = await client.query(`insert into public.run_lanes(workspace_id,run_id,kind,status)
    values($1::uuid,$2::uuid,'noitra','running') returning id`, [workspaceId, run.rows[0].id]);
  return { runId: run.rows[0].id, laneId: lane.rows[0].id };
}

async function main() {
  if (process.env.SUPABASE_PROJECT_REF !== REF || (process.argv[2] ?? process.env.NOITRA_HOSTED_PROJECT_REF) !== REF) {
    fail("PROJECT_CONFIRMATION_MISMATCH");
  }
  const connectionString = process.env.SUPABASE_DB_ADMIN_URL;
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (!connectionString) fail("SUPABASE_DB_ADMIN_URL_REQUIRED");
  if (!caFile) fail("DATABASE_CA_FILE_REQUIRED");
  const url = new URL(connectionString);
  const username = decodeURIComponent(url.username).toLowerCase();
  if ((url.protocol !== "postgres:" && url.protocol !== "postgresql:") || url.pathname !== "/postgres"
    || !(url.hostname === `db.${REF}.supabase.co`
      || (url.hostname.endsWith(".pooler.supabase.com") && username === `postgres.${REF}` && url.port === "5432"))) {
    fail("DATABASE_URL_TARGET_INVALID");
  }
  const ca = await readFile(caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) fail("DATABASE_CA_CERTIFICATE_INVALID");
  let migration = await readFile(resolve(MIGRATION), "utf8");
  migration = migration.replace(/^\s*begin\s*;\s*/iu, "").replace(/\s*commit\s*;\s*$/iu, "");
  const client = new Client({ connectionString, ssl: { ca, rejectUnauthorized: true }, connectionTimeoutMillis: 10_000,
    application_name: "noitra-live-run-cancellation-rollback-qualification" });
  let connected = false; let transactionOpen = false; let phase = "connect";
  try {
    await client.connect(); connected = true;
    phase = "baseline";
    const before = await client.query(`select current_user as role,current_setting('server_version') as server_version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
      to_regprocedure('private.cancel_live_run_v1(uuid,uuid,uuid)') is null as function_absent`);
    const base = before.rows[0];
    if (base.role !== "postgres" || Number(String(base.server_version).split(".", 1)[0]) !== 17
      || Number(base.migration_count) !== BASELINE_COUNT || base.latest_version !== BASELINE_VERSION
      || base.function_absent !== true) fail("HOSTED_BASELINE_MISMATCH");

    phase = "transactional_qualification";
    await client.query("begin"); transactionOpen = true;
    await client.query("set local lock_timeout='5s'; set local statement_timeout='30s'; set local idle_in_transaction_session_timeout='45s'");
    for (const [index, statement] of splitSqlStatements(migration).entries()) {
      phase = `migration_statement_${index + 1}`;
      await client.query(statement);
    }

    phase = "temporary_live_run_behavior";
    const owner = await client.query(`select m.user_id,m.workspace_id from public.memberships m
      join public.workspaces w on w.id=m.workspace_id and w.state='active'
      join auth.users u on u.id=m.user_id and u.email_confirmed_at is not null
      where m.role='owner' and m.state='active' order by m.created_at,m.user_id limit 1`);
    if (owner.rows.length !== 1) fail("CONFIRMED_ACTIVE_OWNER_NOT_FOUND");
    const workspaceId = owner.rows[0].workspace_id;
    const userId = owner.rows[0].user_id;
    const live = await makeRun(client, workspaceId, userId, "live");
    const account = await client.query(`insert into public.budget_accounts(workspace_id,payer_ref,resource_unit,
      period_start,period_end,limit_units,held_units) values($1::uuid,$2,'request',clock_timestamp(),
      clock_timestamp()+interval '1 day',100,10) returning id`, [workspaceId, `cancel-qualify-${live.runId}`]);
    await client.query(`insert into public.reservations(workspace_id,run_id,lane_id,budget_account_id,resource_unit,
      idempotency_key,reserved_units,state) values($1::uuid,$2::uuid,$3::uuid,$4::uuid,'request',$5,10,'held')`,
    [workspaceId, live.runId, live.laneId, account.rows[0].id, `cancel-qualify-${live.runId}`]);
    await client.query(`insert into public.submission_keys(workspace_id,user_id,operation,key,request_digest,run_id,receipt,retain_until)
      values($1::uuid,$2::uuid,'work',$3,repeat('d',64),$4::uuid,'{}'::jsonb,clock_timestamp())`,
    [workspaceId, userId, `cancel-qualify-${live.runId}`, live.runId]);

    await client.query("set local role noitra_rpc_owner");
    const cancelled = await client.query("select private.cancel_live_run_v1($1::uuid,$2::uuid,$3::uuid) as receipt",
      [userId, workspaceId, live.runId]);
    const cancellationReceipt = cancelled.rows[0]?.receipt;
    if (cancellationReceipt?.profile !== "live" || cancellationReceipt?.status !== "cancelled"
      || cancellationReceipt?.changed !== true || cancellationReceipt?.runId !== live.runId) fail("LIVE_CANCELLATION_RECEIPT_INVALID");
    const replay = await client.query("select private.cancel_live_run_v1($1::uuid,$2::uuid,$3::uuid) as receipt",
      [userId, workspaceId, live.runId]);
    if (replay.rows[0]?.receipt?.changed !== false || replay.rows[0]?.receipt?.status !== "cancelled") {
      fail("LIVE_CANCELLATION_REPLAY_INVALID");
    }
    let memberDenied = false;
    await client.query("savepoint cancellation_member_denial");
    try {
      await client.query("select private.cancel_live_run_v1(gen_random_uuid(),$1::uuid,$2::uuid)", [workspaceId, live.runId]);
    } catch (error) { memberDenied = error.code === "P0001" && error.message === "NOT_FOUND"; }
    await client.query("rollback to savepoint cancellation_member_denial");
    if (!memberDenied) fail("LIVE_CANCELLATION_MEMBER_BOUNDARY_FAILED");
    await client.query("reset role");

    const behavior = await client.query(`select r.status as run_status,l.status as lane_status,
      reservation.state as reservation_state,reservation.reserved_units,
      account.held_units,account.spent_units,
      (select count(*)::integer from public.run_events event where event.workspace_id=r.workspace_id
        and event.run_id=r.id and event.kind='RunTerminal' and event.payload->>'profile'='live'
        and event.payload->>'status'='cancelled') as terminal_event_count,
      (select count(*)::integer from private.execution_node_job_events event
        where event.workspace_id=r.workspace_id and event.run_id=r.id and event.lane_id=l.id
          and event.event_type='cancel_requested') as cancellation_request_count,
      submission.retain_until >= clock_timestamp()+interval '6 days 23 hours' as submission_retained
      from public.runs r join public.run_lanes l on l.workspace_id=r.workspace_id and l.run_id=r.id
      join public.reservations reservation on reservation.workspace_id=r.workspace_id and reservation.run_id=r.id
      join public.budget_accounts account on account.workspace_id=reservation.workspace_id and account.id=reservation.budget_account_id
      join public.submission_keys submission on submission.workspace_id=r.workspace_id and submission.run_id=r.id
      where r.workspace_id=$1::uuid and r.id=$2::uuid`, [workspaceId, live.runId]);
    const state = behavior.rows[0];
    if (!state || state.run_status !== "cancelled" || state.lane_status !== "cancelled"
      || state.reservation_state !== "held" || Number(state.reserved_units) !== 10
      || Number(state.held_units) !== 10 || Number(state.spent_units) !== 0
      || Number(state.terminal_event_count) !== 1 || Number(state.cancellation_request_count) !== 0
      || state.submission_retained !== true) fail("LIVE_CANCELLATION_STATE_POSTCONDITION_FAILED");

    const fixture = await makeRun(client, workspaceId, userId, "fixture");
    let fixtureRejected = false;
    await client.query("savepoint cancellation_fixture_profile");
    await client.query("set local role noitra_rpc_owner");
    try {
      await client.query("select private.cancel_live_run_v1($1::uuid,$2::uuid,$3::uuid)", [userId, workspaceId, fixture.runId]);
    } catch (error) { fixtureRejected = error.code === "P0001" && error.message === "PROFILE_MISMATCH"; }
    await client.query("rollback to savepoint cancellation_fixture_profile");
    await client.query("reset role");
    if (!fixtureRejected) fail("LIVE_CANCELLATION_PROFILE_BOUNDARY_FAILED");

    phase = "privilege_and_trigger_postconditions";
    const checked = await client.query(`select
      (select pg_get_userbyid(p.proowner)='noitra_rpc_owner' from pg_proc p where p.oid=to_regprocedure('private.cancel_live_run_v1(uuid,uuid,uuid)')) as owner_ok,
      has_function_privilege('noitra_web','private.cancel_live_run_v1(uuid,uuid,uuid)','EXECUTE') as web_allowed,
      not has_function_privilege('noitra_worker','private.cancel_live_run_v1(uuid,uuid,uuid)','EXECUTE') as worker_denied,
      not has_function_privilege('authenticated','private.cancel_live_run_v1(uuid,uuid,uuid)','EXECUTE') as auth_denied,
      not has_function_privilege('anon','private.cancel_live_run_v1(uuid,uuid,uuid)','EXECUTE') as anon_denied,
      exists(select 1 from pg_trigger t join pg_proc p on p.oid=t.tgfoid join pg_class c on c.oid=t.tgrelid
        join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relname='run_lanes'
          and p.proname='request_execution_lane_sibling_cancellation' and not t.tgisinternal and t.tgenabled='O') as cancellation_trigger_enabled,
      position('reservations' in lower(pg_get_functiondef('private.cancel_live_run_v1(uuid,uuid,uuid)'::regprocedure)))=0 as holds_not_mutated,
      position('budget_accounts' in lower(pg_get_functiondef('private.cancel_live_run_v1(uuid,uuid,uuid)'::regprocedure)))=0 as budgets_not_mutated`);
    if (Object.values(checked.rows[0] ?? {}).some((value) => value !== true)) fail("PRIVILEGE_OR_CANCELLATION_POSTCONDITION_FAILED");

    phase = "rollback";
    await client.query("rollback"); transactionOpen = false;
    const after = await client.query(`select (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
      to_regprocedure('private.cancel_live_run_v1(uuid,uuid,uuid)') is null as function_absent`);
    const final = after.rows[0];
    if (Number(final.migration_count) !== BASELINE_COUNT || final.latest_version !== BASELINE_VERSION
      || final.function_absent !== true) fail("ROLLBACK_POSTCONDITION_FAILED");
    process.stdout.write(`${JSON.stringify({ projectRef: REF, serverVersion: base.server_version,
      qualifiedMigration: VERSION, transaction: "rolled_back", ledgerCountAfter: final.migration_count,
      latestMigrationAfter: final.latest_version, privilegeAndTriggerChecks: "passed",
      behaviorChecks: "live-cancel-idempotent-membership-profile-holds-terminal-event" })}\n`);
  } catch (error) {
    process.stderr.write(`${JSON.stringify({ phase, code: error.code ?? "QUALIFICATION_FAILED",
      message: String(error.message).replace(/[^A-Za-z0-9_ .:-]/gu, " ").slice(0, 160) })}\n`);
    process.exitCode = 1;
  } finally {
    if (transactionOpen) await client.query("rollback").catch(() => undefined);
    if (connected) await client.end();
  }
}

await main();
