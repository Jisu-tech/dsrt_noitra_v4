import { randomBytes } from "node:crypto";
import { open, readFile, rename, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "pg";

const ROLE = "noitra_n4_13_service_login";
const GROUP = "noitra_n4_13_service";
const fail = (code) => { throw new Error(code); };
const required = (key) => {
  const value = process.env[key]?.trim();
  if (!value) fail(`N4_13_${key}_REQUIRED`);
  return value;
};

function parseTarget(value, name) {
  let url;
  try { url = new URL(value); } catch { fail(`N4_13_${name}_INVALID`); }
  if (!/^postgres(?:ql)?:$/u.test(url.protocol) || !/^\/[A-Za-z0-9_.-]{1,63}$/u.test(url.pathname)
    || !url.hostname || !url.username || !url.password) fail(`N4_13_${name}_INVALID`);
  return url;
}

function sameDatabase(left, right) {
  return left.hostname.toLowerCase() === right.hostname.toLowerCase()
    && (left.port || "5432") === (right.port || "5432") && left.pathname === right.pathname;
}

async function main() {
  const adminUrl = parseTarget(required("N4_13_ADMIN_DATABASE_URL"), "ADMIN_DATABASE_URL");
  const servingTargets = [parseTarget(required("WEB_DATABASE_URL"), "WEB_DATABASE_URL"),
    parseTarget(required("WORKER_DATABASE_URL"), "WORKER_DATABASE_URL")];
  if (servingTargets.some((target) => sameDatabase(adminUrl, target))) fail("N4_13_DATABASE_MUST_BE_INDEPENDENT");
  const ca = await readFile(required("N4_13_DATABASE_CA_FILE"), "utf8");
  const client = new Client({ connectionString: adminUrl.href, ssl: { ca, rejectUnauthorized: true }, connectionTimeoutMillis: 5000 });
  const password = randomBytes(32).toString("base64url");
  const credentialPath = resolve(".env.n4-13.credentials");
  const temporaryPath = `${credentialPath}.${randomBytes(8).toString("hex")}.tmp`;
  const serviceUrl = new URL(adminUrl.href);
  const adminUsername = decodeURIComponent(serviceUrl.username);
  serviceUrl.username = serviceUrl.hostname.endsWith(".pooler.supabase.com") && adminUsername.includes(".")
    ? `${ROLE}.${adminUsername.split(".").slice(1).join(".")}` : ROLE;
  serviceUrl.password = password;
  const credentialContents = `N4_13_DATABASE_URL=${serviceUrl.href}\n`;
  const temp = await open(temporaryPath, "wx", 0o600);
  await temp.writeFile(credentialContents, "utf8");
  await temp.sync();
  await temp.close();

  let connected = false;
  let databaseCommitted = false;
  try {
    await client.connect();
    connected = true;
    const authority = await client.query(
      `SELECT current_user, role.rolsuper OR role.rolcreaterole AS can_create_login,
        to_regclass('n4_13.schema_migrations') IS NOT NULL AS ledger_ready,
        EXISTS (SELECT 1 FROM n4_13.schema_migrations WHERE version = '002_service_grants.sql') AS grants_ready
       FROM pg_catalog.pg_roles role WHERE role.rolname = current_user`);
    const admin = authority.rows[0];
    if (!admin?.can_create_login || !admin.ledger_ready || !admin.grants_ready) fail("N4_13_ADMIN_OR_SCHEMA_NOT_READY");
    const group = await client.query(
      `SELECT rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls
       FROM pg_catalog.pg_roles WHERE rolname = $1`, [GROUP]);
    if (!group.rowCount || group.rows[0].rolcanlogin || group.rows[0].rolsuper || group.rows[0].rolcreatedb
      || group.rows[0].rolcreaterole || group.rows[0].rolreplication || group.rows[0].rolbypassrls) {
      fail("N4_13_SERVICE_GROUP_ROLE_UNSAFE");
    }

    await client.query("BEGIN");
    try {
      const existing = await client.query(
        `SELECT oid, rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls, rolinherit
         FROM pg_catalog.pg_roles WHERE rolname = $1`, [ROLE]);
      if (existing.rowCount) {
        const current = existing.rows[0];
        const memberships = await client.query(
          `SELECT role.rolname FROM pg_catalog.pg_auth_members membership
           JOIN pg_catalog.pg_roles member ON member.oid = membership.member
           JOIN pg_catalog.pg_roles role ON role.oid = membership.roleid
           WHERE member.oid = $1`, [current.oid]);
        if (!current.rolcanlogin || current.rolsuper || current.rolcreatedb || current.rolcreaterole
          || current.rolreplication || current.rolbypassrls || !current.rolinherit
          || memberships.rows.some((row) => row.rolname !== GROUP)) fail("N4_13_EXISTING_LOGIN_ROLE_UNSAFE");
        await executeFormatted(client,
          "ALTER ROLE %I WITH LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD %L",
          [ROLE, password]);
      } else {
        await executeFormatted(client,
          "CREATE ROLE %I LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD %L",
          [ROLE, password]);
      }
      await client.query(`GRANT ${GROUP} TO ${ROLE} WITH INHERIT TRUE, SET FALSE, ADMIN FALSE`);
      await client.query("COMMIT");
      databaseCommitted = true;
    } catch (error) {
      try { await client.query("ROLLBACK"); }
      catch (rollbackError) { throw new AggregateError([error, rollbackError], "N4_13_LOGIN_PROVISION_AND_ROLLBACK_FAILED"); }
      throw error;
    }
    await rename(temporaryPath, credentialPath);
    process.stdout.write(`${JSON.stringify({ event: "n4_13_service_login_provisioned", role: ROLE, credentialFile: ".env.n4-13.credentials" })}\n`);
  } catch (error) {
    if (databaseCommitted) {
      process.stderr.write(`${JSON.stringify({ event: "n4_13_credentials_file_pending", path: temporaryPath })}\n`);
    } else {
      await rm(temporaryPath, { force: true });
    }
    throw error;
  } finally {
    if (connected) await client.end();
  }
}

async function executeFormatted(client, format, values) {
  const statement = await client.query("SELECT format($1::text, $2::text, $3::text) AS sql", [format, ...values]);
  await client.query(statement.rows[0].sql);
}

main().catch((error) => {
  const code = error instanceof Error && /^N4_13_[A-Z0-9_]+$/u.test(error.message)
    ? error.message : "N4_13_SERVICE_LOGIN_PROVISION_FAILED";
  const sqlState = error && typeof error === "object" && "code" in error
    && typeof error.code === "string" && /^[0-9A-Z]{5}$/u.test(error.code) ? error.code : undefined;
  const errorKind = error instanceof AggregateError ? "AggregateError" : error instanceof Error ? "Error" : "UnknownError";
  process.stderr.write(`${JSON.stringify({ event: "n4_13_service_login_failed", code, errorKind, ...(sqlState ? { sqlState } : {}) })}\n`);
  process.exitCode = 1;
});
