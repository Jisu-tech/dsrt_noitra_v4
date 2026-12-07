import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import pg from "pg";

const { Client } = pg;
const PROJECT_REF = "moikmkmowvizespxikas";
const BASELINE_VERSION = "20261130000009";
const BASELINE_COUNT = 214;
const MIGRATIONS = [
  "20261130000010_execution_attempt_resource_settlement.sql",
  "20261130000011_execution_lane_reservation_settlement.sql",
  "20261130000012_raw_byok_parent_settlement_publication_gate.sql",
];

function target() {
  const ref = process.env.SUPABASE_PROJECT_REF;
  const confirmation = process.argv[2] ?? process.env.NOITRA_HOSTED_PROJECT_REF;
  const connectionString = process.env.SUPABASE_DB_ADMIN_URL;
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (ref !== PROJECT_REF || confirmation !== PROJECT_REF) throw new Error("HOSTED_PROJECT_CONFIRMATION_MISMATCH");
  if (!connectionString || !caFile) throw new Error("HOSTED_DATABASE_CONFIGURATION_REQUIRED");
  const url = new URL(connectionString);
  const username = decodeURIComponent(url.username).toLowerCase();
  if ((url.protocol !== "postgres:" && url.protocol !== "postgresql:") || url.pathname !== "/postgres"
    || url.hostname !== "aws-0-ap-southeast-2.pooler.supabase.com"
    || url.port !== "5432" || username !== `postgres.${PROJECT_REF}`) {
    throw new Error("HOSTED_DATABASE_TARGET_INVALID");
  }
  return { connectionString, caFile };
}

function migrationBody(source, name) {
  const lines = source.replace(/^\uFEFF/u, "").split(/\r?\n/u);
  const meaningful = lines.map((line, index) => ({ line: line.trim(), index }))
    .filter(({ line }) => line.length > 0 && !line.startsWith("--"));
  if (meaningful[0]?.line.toLowerCase() !== "begin;" || meaningful.at(-1)?.line.toLowerCase() !== "commit;") {
    throw new Error(`MIGRATION_BOUNDARY_INVALID:${name}`);
  }
  if (lines.filter((line) => line.trim().toLowerCase() === "begin;").length !== 1
    || lines.filter((line) => line.trim().toLowerCase() === "commit;").length !== 1) {
    throw new Error(`MIGRATION_NESTED_BOUNDARY:${name}`);
  }
  lines.splice(meaningful.at(-1).index, 1);
  lines.splice(meaningful[0].index, 1);
  return lines.join("\n");
}

function statements(source) {
  const out = [];
  let start = 0, i = 0, single = false, double = false, line = false, block = 0, dollar = null;
  while (i < source.length) {
    const c = source[i], n = source[i + 1];
    if (line) { if (c === "\n") line = false; i++; continue; }
    if (block) {
      if (c === "/" && n === "*") { block++; i += 2; continue; }
      if (c === "*" && n === "/") { block--; i += 2; continue; }
      i++; continue;
    }
    if (dollar) { if (source.startsWith(dollar, i)) { i += dollar.length; dollar = null; } else i++; continue; }
    if (single) { if (c === "'" && n === "'") { i += 2; continue; } if (c === "'") single = false; i++; continue; }
    if (double) { if (c === '"' && n === '"') { i += 2; continue; } if (c === '"') double = false; i++; continue; }
    if (c === "-" && n === "-") { line = true; i += 2; continue; }
    if (c === "/" && n === "*") { block = 1; i += 2; continue; }
    if (c === "'") { single = true; i++; continue; }
    if (c === '"') { double = true; i++; continue; }
    if (c === "$") {
      const tag = source.slice(i).match(/^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/u)?.[0];
      if (tag) { dollar = tag; i += tag.length; continue; }
    }
    if (c === ";") { if (source.slice(start, i).trim()) out.push(source.slice(start, i + 1)); start = i + 1; }
    i++;
  }
  if (single || double || block || dollar) throw new Error("MIGRATION_SQL_UNTERMINATED_TOKEN");
  if (source.slice(start).trim()) out.push(source.slice(start));
  return out;
}

function assertTrue(row, code) {
  if (!row || Object.values(row).some((value) => value !== true)) {
    throw new Error(code);
  }
}

async function main() {
  const { connectionString, caFile } = target();
  const ca = await readFile(caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) throw new Error("HOSTED_DATABASE_CA_INVALID");
  const client = new Client({ connectionString, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: "noitra-execution-resource-settlement-rollback-qualification" });
  let connected = false, inTransaction = false;
  try {
    await client.connect(); connected = true;
    const before = (await client.query(`select current_database() as database_name,current_user as database_role,
      current_setting('server_version') as server_version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_migration,
      pg_get_functiondef('private.publish_work_byok_raw_answer(uuid,uuid,uuid,bigint,uuid,text)'::regprocedure) as raw_publisher_definition,
      pg_get_constraintdef(c.oid,true) as movement_constraint_definition
      from pg_catalog.pg_constraint c where c.conrelid='public.route_allocation_movements'::regclass
        and c.conname='route_allocation_movements_check1'`)).rows[0];
    if (!before || before.database_name !== "postgres" || before.database_role !== "postgres"
      || Number(before.server_version.split(".",1)[0]) !== 17
      || Number(before.migration_count) !== BASELINE_COUNT || before.latest_migration !== BASELINE_VERSION
      || !before.raw_publisher_definition || !before.movement_constraint_definition) {
      throw new Error("HOSTED_SETTLEMENT_BASELINE_MISMATCH");
    }

    await client.query("begin"); inTransaction = true;
    await client.query("set local lock_timeout='5s'; set local statement_timeout='120s'; set local idle_in_transaction_session_timeout='180s'");
    await client.query("select pg_advisory_xact_lock(hashtextextended('noitra:qualification:execution-resource-settlement',0))");
    for (const name of MIGRATIONS) {
      const source = await readFile(resolve("supabase/migrations", name), "utf8");
      for (const statement of statements(migrationBody(source, name))) {
        try { await client.query(statement); }
        catch (error) {
          const code = typeof error === "object" && error !== null && "code" in error
            && typeof error.code === "string" ? error.code : "UNKNOWN";
          const detail = typeof error === "object" && error !== null && "message" in error
            && typeof error.message === "string"
            ? error.message.replace(/[^A-Za-z0-9_ ]/gu, " ").slice(0, 120).trim() : "";
          const command = statement.trim().split(/\s+/u).slice(0, 5).join(" ")
            .replace(/[^A-Za-z0-9_]/gu, " ").trim().replace(/\s+/gu, "_");
          throw new Error(`SETTLEMENT_SQL_FAILED:${name}:${command}:${code}:${detail}`);
        }
      }
      await client.query("reset role");
      process.stdout.write(`qualified-in-transaction ${name}\n`);
    }

    const qualified = (await client.query(`select
      to_regclass('private.execution_attempt_resource_settlements') is not null as attempt_receipt_table,
      to_regclass('private.execution_lane_reservation_settlements') is not null as parent_receipt_table,
      p.oid is not null as attempt_rpc,
      pg_catalog.pg_get_userbyid(p.proowner)='noitra_rpc_owner' as attempt_rpc_owner,
      pg_catalog.has_function_privilege('noitra_worker',p.oid,'EXECUTE') as worker_attempt_rpc,
      not pg_catalog.has_function_privilege('noitra_web',p.oid,'EXECUTE') as web_denied_attempt_rpc,
      q.oid is not null as parent_rpc,
      pg_catalog.pg_get_userbyid(q.proowner)='noitra_rpc_owner' as parent_rpc_owner,
      pg_catalog.has_function_privilege('noitra_worker',q.oid,'EXECUTE') as worker_parent_rpc,
      not pg_catalog.has_function_privilege('noitra_web',q.oid,'EXECUTE') as web_denied_parent_rpc,
      exists (select 1 from pg_catalog.pg_trigger t where t.tgrelid='public.run_lanes'::regclass
        and t.tgname='settle_byok_parent_hold_before_success' and not t.tgisinternal) as success_trigger,
      pg_catalog.pg_get_userbyid(tf.proowner)='noitra_rpc_owner' as trigger_owner,
      position('settle_execution_lane_reservations_v1' in pg_catalog.pg_get_functiondef(tf.oid))>0 as trigger_calls_parent,
      position('execution_lane_reservation_settlements' in pg_catalog.pg_get_functiondef(pub.oid))>0 as publisher_checks_parent,
      position('execution_attempt_resource_settlements' in pg_catalog.pg_get_functiondef(pub.oid))>0 as publisher_checks_attempt,
      pg_catalog.pg_get_userbyid(pub.proowner)='noitra_rpc_owner' as publisher_owner,
      not pg_catalog.has_function_privilege('noitra_web',pub.oid,'EXECUTE') as publisher_web_denied,
      position('retained_unknown' in pg_catalog.pg_get_constraintdef(c.oid,true))>0 as unknown_remainder_transition
      from pg_catalog.pg_proc p,pg_catalog.pg_proc q,pg_catalog.pg_proc tf,pg_catalog.pg_proc pub,
        pg_catalog.pg_constraint c
      where p.oid=pg_catalog.to_regprocedure('private.settle_byok_execution_attempt_resources_v1(uuid,uuid,uuid,bigint,uuid)')
        and q.oid=pg_catalog.to_regprocedure('private.settle_execution_lane_reservations_v1(uuid,uuid,uuid)')
        and tf.oid=pg_catalog.to_regprocedure('private.settle_byok_parent_hold_before_success_v1()')
        and pub.oid=pg_catalog.to_regprocedure('private.publish_work_byok_raw_answer(uuid,uuid,uuid,bigint,uuid,text)')
        and c.conrelid='public.route_allocation_movements'::regclass
        and c.conname='route_allocation_movements_check1'`)).rows[0];
    assertTrue(qualified, "HOSTED_SETTLEMENT_QUALIFICATION_FAILED");

    await client.query("rollback"); inTransaction = false;
    const after = (await client.query(`select
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_migration,
      to_regclass('private.execution_attempt_resource_settlements') is null as attempt_receipt_absent,
      to_regclass('private.execution_lane_reservation_settlements') is null as parent_receipt_absent,
      to_regprocedure('private.settle_byok_execution_attempt_resources_v1(uuid,uuid,uuid,bigint,uuid)') is null as attempt_rpc_absent,
      to_regprocedure('private.settle_execution_lane_reservations_v1(uuid,uuid,uuid)') is null as parent_rpc_absent,
      not exists (select 1 from pg_catalog.pg_trigger t where t.tgrelid='public.run_lanes'::regclass
        and t.tgname='settle_byok_parent_hold_before_success' and not t.tgisinternal) as trigger_absent,
      pg_get_functiondef('private.publish_work_byok_raw_answer(uuid,uuid,uuid,bigint,uuid,text)'::regprocedure) as raw_publisher_definition,
      pg_catalog.pg_get_constraintdef(c.oid,true) as movement_constraint_definition
      from pg_catalog.pg_constraint c where c.conrelid='public.route_allocation_movements'::regclass
        and c.conname='route_allocation_movements_check1'`)).rows[0];
    if (!after || Number(after.migration_count) !== BASELINE_COUNT || after.latest_migration !== BASELINE_VERSION
      || after.attempt_receipt_absent !== true || after.parent_receipt_absent !== true
      || after.attempt_rpc_absent !== true || after.parent_rpc_absent !== true || after.trigger_absent !== true
      || after.raw_publisher_definition !== before.raw_publisher_definition
      || after.movement_constraint_definition !== before.movement_constraint_definition) {
      throw new Error("HOSTED_SETTLEMENT_ROLLBACK_VERIFICATION_FAILED");
    }
    process.stdout.write("rollback-verified hosted schema and migration ledger unchanged\n");
  } finally {
    if (inTransaction) await client.query("rollback").catch(() => {});
    if (connected) await client.end();
  }
}

main().catch((error) => {
  const code = typeof error === "object" && error !== null && "code" in error
    && typeof error.code === "string" && /^[A-Za-z0-9_]{1,32}$/u.test(error.code) ? error.code : "UNKNOWN";
  const raw = error instanceof Error ? error.message : "HOSTED_SETTLEMENT_QUALIFICATION_FAILED";
  const safe = raw.replace(/(?:postgres|postgresql):\/\/[^\s]+/giu, "<connection-redacted>")
    .replace(/password[=: ]+[^\s]+/giu, "password <redacted>")
    .replace(/[^A-Za-z0-9_: .-]/gu, " ").slice(0, 180).trim();
  process.stderr.write(`${safe || "HOSTED_SETTLEMENT_QUALIFICATION_FAILED"} [${code}]\n`);
  process.exitCode = 1;
});
