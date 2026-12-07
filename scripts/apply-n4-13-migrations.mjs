import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "pg";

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
  const servingTargets = [
    parseTarget(required("WEB_DATABASE_URL"), "WEB_DATABASE_URL"),
    parseTarget(required("WORKER_DATABASE_URL"), "WORKER_DATABASE_URL"),
  ];
  if (servingTargets.some((target) => sameDatabase(adminUrl, target))) fail("N4_13_DATABASE_MUST_BE_INDEPENDENT");
  const ca = await readFile(required("N4_13_DATABASE_CA_FILE"), "utf8");
  const client = new Client({ connectionString: adminUrl.href, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 5000, statement_timeout: 30_000, lock_timeout: 3000 });

  await client.connect();
  let locked = false;
  try {
    const target = await client.query(
      `SELECT current_database() AS database_name, current_user AS database_role,
        current_setting('server_version_num')::integer AS server_version_num,
        role.rolsuper OR role.rolcreaterole AS can_provision_service_group
       FROM pg_catalog.pg_roles role WHERE role.rolname = current_user`);
    const row = target.rows[0];
    if (!row || row.server_version_num < 160000 || !row.can_provision_service_group) fail("N4_13_ADMIN_DATABASE_ROLE_OR_VERSION_INVALID");
    await client.query("SELECT pg_advisory_lock(hashtextextended(current_database(), 13013))");
    locked = true;

    const state = await client.query(
      `SELECT to_regclass('n4_13.schema_migrations') IS NOT NULL AS ledger_ready,
        to_regnamespace('n4_13') IS NOT NULL AS schema_already_exists`);
    if (!state.rows[0]?.ledger_ready) {
      if (state.rows[0]?.schema_already_exists) fail("N4_13_UNTRACKED_SCHEMA_REQUIRES_MANUAL_REVIEW");
      await client.query("BEGIN");
      await client.query("CREATE SCHEMA n4_13");
      await client.query(`CREATE TABLE n4_13.schema_migrations (
        version text PRIMARY KEY,
        sha256 bytea NOT NULL CHECK (octet_length(sha256) = 32),
        applied_at_utc timestamptz NOT NULL DEFAULT clock_timestamp()
      )`);
      await client.query("COMMIT");
    }

    const directory = resolve("services/n4-13/migrations");
    const files = (await readdir(directory)).filter((name) => /^\d{3}_[a-z0-9_]+\.sql$/u.test(name)).sort();
    if (files.length === 0 || files.some((name, index) => Number(name.slice(0, 3)) !== index + 1)) {
      fail("N4_13_MIGRATION_SEQUENCE_INVALID");
    }
    const applied = await client.query("SELECT version, encode(sha256, 'hex') AS sha256 FROM n4_13.schema_migrations ORDER BY version");
    const expectedVersions = new Set(files);
    for (const migration of applied.rows) {
      if (!expectedVersions.has(migration.version)) fail("N4_13_UNKNOWN_APPLIED_MIGRATION");
    }

    for (const file of files) {
      const source = await readFile(resolve(directory, file), "utf8");
      const checksum = createHash("sha256").update(source, "utf8").digest();
      const previous = applied.rows.find((row) => row.version === file);
      if (previous) {
        if (previous.sha256 !== checksum.toString("hex")) fail("N4_13_APPLIED_MIGRATION_CHECKSUM_MISMATCH");
        continue;
      }
      const sql = source.replace(/^\s*BEGIN;\s*/iu, "").replace(/\s*COMMIT;\s*$/iu, "");
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query("INSERT INTO n4_13.schema_migrations (version, sha256) VALUES ($1, $2)", [file, checksum]);
        await client.query("COMMIT");
      } catch (error) {
        try { await client.query("ROLLBACK"); }
        catch (rollbackError) { throw new AggregateError([error, rollbackError], "N4_13_MIGRATION_AND_ROLLBACK_FAILED"); }
        throw error;
      }
      process.stdout.write(`${JSON.stringify({ event: "n4_13_migration_applied", migration: file })}\n`);
    }
    process.stdout.write(`${JSON.stringify({ event: "n4_13_migrations_current", count: files.length, databaseName: row.database_name })}\n`);
  } finally {
    if (locked) await client.query("SELECT pg_advisory_unlock(hashtextextended(current_database(), 13013))");
    await client.end();
  }
}

main().catch((error) => {
  const code = error instanceof Error && /^N4_13_[A-Z0-9_]+$/u.test(error.message)
    ? error.message : "N4_13_MIGRATION_FAILED";
  const sqlState = error && typeof error === "object" && "code" in error
    && typeof error.code === "string" && /^[0-9A-Z]{5}$/u.test(error.code) ? error.code : undefined;
  const errorKind = error instanceof AggregateError ? "AggregateError" : error instanceof Error ? "Error" : "UnknownError";
  process.stderr.write(`${JSON.stringify({ event: "n4_13_migration_failed", code, errorKind, ...(sqlState ? { sqlState } : {}) })}\n`);
  process.exitCode = 1;
});
