import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import pg from "pg";

const { Client } = pg;
const DATABASE_NAME = "n4_13_lab";
const DATABASE_HOST = "localhost";
const DATABASE_PORT = "54329";
const SERVICE_ROLE = "noitra_n4_13_service_login";
const SERVICE_GROUP = "noitra_n4_13_service";
const FORCED_RLS_TABLES = ["studies", "events", "control_approvals", "outbox", "assignment_manifests",
  "assignment_units", "trials", "trial_attempts", "deployment_authentications", "machine_events", "machine_outbox",
  "grade_rights_epochs", "grade_packets", "grade_reviewer_assignments", "grade_signing_keys", "grades", "grade_outbox"];
const fail = (code) => { throw new Error(code); };

function required(name) {
  const value = process.env[name]?.trim();
  if (!value) fail(`N4_13_${name}_REQUIRED`);
  return value;
}

function parseDatabaseUrl(value, name) {
  let url;
  try { url = new URL(value); } catch { fail(`N4_13_${name}_INVALID`); }
  if (!/^postgres(?:ql)?:$/u.test(url.protocol) || url.hostname !== DATABASE_HOST
    || url.port !== DATABASE_PORT || url.pathname !== `/${DATABASE_NAME}`
    || !url.username || !url.password) fail(`N4_13_${name}_TARGET_INVALID`);
  return url;
}

function sameDatabase(left, right) {
  return left.hostname.toLowerCase() === right.hostname.toLowerCase()
    && (left.port || "5432") === (right.port || "5432") && left.pathname === right.pathname;
}

function createClient(connectionString, ca, applicationName) {
  return new Client({ connectionString, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 5_000, query_timeout: 10_000, application_name: applicationName });
}

async function closeQuietly(client, connected) {
  if (connected) await client.end().catch(() => undefined);
}

async function main() {
  const adminUrl = parseDatabaseUrl(required("N4_13_ADMIN_DATABASE_URL"), "ADMIN_DATABASE_URL");
  const serviceUrl = parseDatabaseUrl(required("N4_13_DATABASE_URL"), "DATABASE_URL");
  const servingUrls = [required("WEB_DATABASE_URL"), required("WORKER_DATABASE_URL")].map((value) => {
    try { return new URL(value); } catch { fail("N4_13_SERVING_DATABASE_URL_INVALID"); }
  });
  if (servingUrls.some((url) => sameDatabase(adminUrl, url) || sameDatabase(serviceUrl, url))) {
    fail("N4_13_DATABASE_MUST_BE_INDEPENDENT");
  }
  if (decodeURIComponent(adminUrl.username) !== "postgres"
    || decodeURIComponent(serviceUrl.username) !== SERVICE_ROLE) fail("N4_13_DATABASE_ROLE_TARGET_INVALID");

  const caFile = required("N4_13_DATABASE_CA_FILE");
  const ca = await readFile(caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) fail("N4_13_DATABASE_CA_INVALID");

  const directory = resolve("services/n4-13/migrations");
  const files = (await readdir(directory)).filter((name) => /^\d{3}_[a-z0-9_]+\.sql$/u.test(name)).sort();
  if (files.length !== 7) fail("N4_13_MIGRATION_SET_UNEXPECTED");
  const expected = new Map();
  for (const filename of files) {
    const source = await readFile(resolve(directory, filename));
    expected.set(filename, createHash("sha256").update(source).digest("hex"));
  }

  const admin = createClient(adminUrl.href, ca, "noitra-n4-13-local-deployment-audit");
  let adminConnected = false;
  let audit;
  try {
    await admin.connect(); adminConnected = true;
    await admin.query("BEGIN READ ONLY");
    const target = await admin.query(`SELECT current_database() AS database_name, current_user AS database_role,
      current_setting('server_version_num')::integer AS server_version_num,
      EXISTS (SELECT 1 FROM pg_catalog.pg_stat_ssl WHERE pid = pg_backend_pid() AND ssl) AS strict_tls`);
    const targetRow = target.rows[0];
    if (targetRow?.database_name !== DATABASE_NAME || targetRow.database_role !== "postgres"
      || targetRow.server_version_num < 160000 || targetRow.strict_tls !== true) {
      fail("N4_13_DATABASE_TARGET_TLS_OR_VERSION_INVALID");
    }

    const migrations = await admin.query("SELECT version, encode(sha256, 'hex') AS sha256 FROM n4_13.schema_migrations ORDER BY version");
    if (migrations.rows.length !== expected.size) fail("N4_13_MIGRATION_LEDGER_COUNT_MISMATCH");
    for (const row of migrations.rows) {
      if (expected.get(row.version) !== row.sha256) fail("N4_13_MIGRATION_CHECKSUM_MISMATCH");
    }

    const privileges = await admin.query(`
      SELECT service.rolcanlogin, service.rolsuper, service.rolcreatedb, service.rolcreaterole,
        service.rolreplication, service.rolbypassrls, service.rolinherit,
        group_role.rolcanlogin AS group_can_login, group_role.rolsuper AS group_super,
        group_role.rolcreatedb AS group_createdb, group_role.rolcreaterole AS group_createrole,
        group_role.rolreplication AS group_replication, group_role.rolbypassrls AS group_bypassrls,
        membership.inherit_option, membership.set_option, membership.admin_option,
        (SELECT count(*)::integer FROM pg_catalog.pg_auth_members m WHERE m.member = service.oid) AS membership_count,
        pg_catalog.has_schema_privilege(service.oid, 'n4_13', 'USAGE') AS schema_usage,
        NOT EXISTS (
          SELECT 1 FROM pg_catalog.pg_namespace n
          CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(n.nspacl, pg_catalog.acldefault('n', n.nspowner))) a
          WHERE n.nspname = 'n4_13' AND a.grantee = 0
        ) AS no_public_schema_grants,
        NOT EXISTS (
          SELECT 1 FROM pg_catalog.pg_class c
          JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
          CROSS JOIN LATERAL pg_catalog.aclexplode(COALESCE(c.relacl,
            pg_catalog.acldefault(CASE WHEN c.relkind = 'S' THEN 'S'::"char" ELSE 'r'::"char" END, c.relowner))) a
          WHERE n.nspname = 'n4_13' AND c.relkind IN ('r', 'v', 'S') AND a.grantee = 0
        ) AS no_public_table_or_sequence_grants
      FROM pg_catalog.pg_roles service
      JOIN pg_catalog.pg_roles group_role ON group_role.rolname = $2
      LEFT JOIN pg_catalog.pg_auth_members membership ON membership.member = service.oid AND membership.roleid = group_role.oid
      WHERE service.rolname = $1`, [SERVICE_ROLE, SERVICE_GROUP]);
    const role = privileges.rows[0];
    const leastPrivilege = !!role && role.rolcanlogin && role.rolinherit
      && !role.rolsuper && !role.rolcreatedb && !role.rolcreaterole && !role.rolreplication && !role.rolbypassrls
      && !role.group_can_login && !role.group_super && !role.group_createdb && !role.group_createrole
      && !role.group_replication && !role.group_bypassrls
      && role.membership_count === 1 && role.inherit_option && !role.set_option && !role.admin_option
      && role.schema_usage && role.no_public_schema_grants && role.no_public_table_or_sequence_grants;
    if (!leastPrivilege) fail("N4_13_SERVICE_ROLE_BOUNDARY_FAILED");

    const rls = await admin.query(`SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
      FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'n4_13' AND c.relkind = 'r' ORDER BY c.relname`);
    const rlsByTable = new Map(rls.rows.map((row) => [row.relname, row]));
    if (FORCED_RLS_TABLES.some((name) => !rlsByTable.get(name)?.relrowsecurity || !rlsByTable.get(name)?.relforcerowsecurity)
      || !rlsByTable.get("principals")?.relrowsecurity) fail("N4_13_RLS_BOUNDARY_FAILED");

    const immutable = await admin.query(`SELECT
      EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid = 'n4_13.events'::regclass
        AND tgname = 'events_immutable' AND NOT tgisinternal) AS human_event_guard,
      EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid = 'n4_13.machine_events'::regclass
        AND tgname = 'machine_events_immutable' AND NOT tgisinternal) AS machine_event_guard,
      EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid = 'n4_13.studies'::regclass
        AND tgname = 'studies_registration_immutable' AND NOT tgisinternal) AS registration_guard,
      EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid = 'n4_13.grade_packets'::regclass
        AND tgname = 'grade_packets_immutable' AND NOT tgisinternal) AS grade_packet_guard,
      EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid = 'n4_13.grades'::regclass
        AND tgname = 'grades_immutable' AND NOT tgisinternal) AS grade_record_guard,
      EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid = 'n4_13.grade_packets'::regclass
        AND tgname = 'grade_packets_source_guard' AND NOT tgisinternal) AS grade_packet_source_guard,
      EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid = 'n4_13.grade_rights_epochs'::regclass
        AND tgname = 'grade_rights_epoch_advance_only' AND NOT tgisinternal) AS rights_epoch_guard,
      EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid = 'n4_13.grade_reviewer_assignments'::regclass
        AND tgname = 'grade_reviewer_assignments_revoke_only' AND NOT tgisinternal) AS reviewer_assignment_guard,
      EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid = 'n4_13.grade_signing_keys'::regclass
        AND tgname = 'grade_signing_keys_revoke_only' AND NOT tgisinternal) AS signing_key_guard,
      EXISTS (SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid = 'n4_13.grades'::regclass
        AND tgname = 'grades_revision_guard' AND NOT tgisinternal) AS grade_revision_guard`);
    if (immutable.rows[0]?.human_event_guard !== true || immutable.rows[0]?.machine_event_guard !== true
      || immutable.rows[0]?.registration_guard !== true || immutable.rows[0]?.grade_packet_guard !== true
      || immutable.rows[0]?.grade_record_guard !== true || immutable.rows[0]?.grade_packet_source_guard !== true
      || immutable.rows[0]?.rights_epoch_guard !== true || immutable.rows[0]?.reviewer_assignment_guard !== true
      || immutable.rows[0]?.signing_key_guard !== true || immutable.rows[0]?.grade_revision_guard !== true) {
      fail("N4_13_IMMUTABILITY_OR_GRADE_AUTHORITY_BOUNDARY_FAILED");
    }

    const counts = await admin.query(`SELECT
      (SELECT count(*)::integer FROM n4_13.principals) AS human_principals,
      (SELECT count(*)::integer FROM n4_13.deployment_authentications) AS machine_authentications,
      (SELECT count(*)::integer FROM n4_13.studies) AS studies,
      (SELECT count(*)::integer FROM n4_13.trials) AS trials,
      (SELECT count(*)::integer FROM n4_13.grade_packets) AS grade_packets,
      (SELECT count(*)::integer FROM n4_13.grades) AS grades`);
    audit = { target: { database: targetRow.database_name, postgresMajor: Math.floor(targetRow.server_version_num / 10000), strictTls: true },
      migrations: { applied: migrations.rows.length, checksumsMatch: true }, serviceLogin: { role: SERVICE_ROLE,
        leastPrivilege: true, setRoleAllowed: false, adminOption: false },
      rls: { forcedTables: FORCED_RLS_TABLES, tenantPrincipalRlsEnabled: true },
      immutableTriggers: immutable.rows[0], currentRecords: counts.rows[0] };
    await admin.query("ROLLBACK");
  } finally { await closeQuietly(admin, adminConnected); }

  const service = createClient(serviceUrl.href, ca, "noitra-n4-13-local-service-login-audit");
  let serviceConnected = false;
  try {
    await service.connect(); serviceConnected = true;
    const result = await service.query(`SELECT current_user AS database_role,
      NOT role.rolsuper AND NOT role.rolcreatedb AND NOT role.rolcreaterole
        AND NOT role.rolreplication AND NOT role.rolbypassrls AS role_is_restricted,
      pg_catalog.has_schema_privilege(current_user, 'n4_13', 'USAGE') AS schema_usage,
      pg_catalog.pg_has_role(current_user, $1, 'USAGE') AS group_membership,
      (SELECT count(*)::integer FROM n4_13.authenticated_principals) AS visible_human_principals
      FROM pg_catalog.pg_roles role WHERE role.rolname = current_user`, [SERVICE_GROUP]);
    const row = result.rows[0];
    if (!row || row.database_role !== SERVICE_ROLE || !row.role_is_restricted || !row.schema_usage || !row.group_membership) {
      fail("N4_13_SERVICE_LOGIN_RUNTIME_CHECK_FAILED");
    }
    audit.serviceLogin.runtimeConnection = "passed";
    audit.serviceLogin.visibleHumanPrincipals = row.visible_human_principals;
  } finally { await closeQuietly(service, serviceConnected); }

  process.stdout.write(`${JSON.stringify({ readOnly: true, ...audit })}\n`);
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : "N4_13_LOCAL_DEPLOYMENT_AUDIT_FAILED";
  const code = /^N4_13_[A-Z0-9_]+$/u.test(message) ? message
    : error && typeof error === "object" && "code" in error && typeof error.code === "string"
      && /^[0-9A-Z]{5}$/u.test(error.code) ? `N4_13_LOCAL_AUDIT_SQL_${error.code}` : "N4_13_LOCAL_DEPLOYMENT_AUDIT_FAILED";
  process.stderr.write(`${code}\n`);
  process.exitCode = 1;
});
