import { readFile } from "node:fs/promises";
import pg from "pg";

const { Client } = pg;
const ref = "moikmkmowvizespxikas";
if (process.env.SUPABASE_PROJECT_REF !== ref || process.env.NOITRA_HOSTED_PROJECT_REF !== ref) {
  throw new Error("HOSTED_PROJECT_CONFIRMATION_MISMATCH");
}
const connectionString = process.env.SUPABASE_DB_ADMIN_URL;
if (!connectionString) throw new Error("ADMIN_DATABASE_URL_REQUIRED");
const url = new URL(connectionString);
if (!["postgres:", "postgresql:"].includes(url.protocol) || url.pathname !== "/postgres"
  || url.hostname !== "aws-0-ap-southeast-2.pooler.supabase.com" || url.port !== "5432"
  || decodeURIComponent(url.username).toLowerCase() !== `postgres.${ref}`) {
  throw new Error("ADMIN_DATABASE_TARGET_INVALID");
}
const caPath = process.env.NOITRA_DB_SSL_CA_FILE;
if (!caPath) throw new Error("DATABASE_CA_FILE_REQUIRED");
const ca = await readFile(caPath, "utf8");
if (!ca.includes("-----BEGIN CERTIFICATE-----")) throw new Error("DATABASE_CA_CERTIFICATE_INVALID");

const client = new Client({ connectionString, ssl: { ca, rejectUnauthorized: true },
  connectionTimeoutMillis: 10_000, application_name: "noitra-verifier-lock-grants-audit" });
let connected = false;
try {
  await client.connect(); connected = true;
  const result = await client.query(`select current_user as role,current_setting('server_version') as server_version,
    (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
    (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
    has_column_privilege('noitra_rpc_owner','public.route_bindings','route_binding_id','update') as binding_lock_grant,
    has_column_privilege('noitra_rpc_owner','public.route_decisions','route_decision_id','update') as decision_lock_grant,
    has_column_privilege('noitra_rpc_owner','private.plan_candidates','candidate_id','update') as candidate_lock_grant,
    has_column_privilege('noitra_rpc_owner','private.plan_decisions','decision_id','update') as plan_lock_grant,
    has_table_privilege('noitra_rpc_owner','public.route_bindings','update') as broad_binding_update,
    has_table_privilege('noitra_rpc_owner','public.route_decisions','update') as broad_decision_update,
    has_table_privilege('noitra_rpc_owner','private.plan_candidates','update') as broad_candidate_update,
    has_table_privilege('noitra_rpc_owner','private.plan_decisions','update') as broad_plan_update,
    (select count(*)::integer=1 from supabase_migrations.schema_migrations where version='20261205000006') as migration_recorded`);
  const row = result.rows[0];
  if (row.role !== "postgres" || Number(String(row.server_version).split(".",1)[0]) !== 17
    || Number(row.migration_count) !== 253 || row.latest_version !== "20261205000006"
    || !row.binding_lock_grant || !row.decision_lock_grant || !row.candidate_lock_grant || !row.plan_lock_grant
    || row.broad_binding_update || row.broad_decision_update || row.broad_candidate_update || row.broad_plan_update
    || !row.migration_recorded) throw new Error("HOSTED_LOCK_PRIVILEGE_AUDIT_FAILED");
  process.stdout.write(`${JSON.stringify({ projectRef: ref, strictTls: true, migrationCount: 253,
    latestMigration: "20261205000006", requiredColumnLockGrants: "present", broadTableUpdates: "denied" })}\n`);
} finally { if (connected) await client.end(); }
