import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import pg from "pg";

const { Client } = pg;
const REF = "moikmkmowvizespxikas";
const SIGNAL = "private.read_worker_availability_v1()";

function databaseUrl(value, service) {
  if (!value) throw new Error(`${service.toUpperCase()}_DATABASE_URL_REQUIRED`);
  const url = new URL(value);
  const username = decodeURIComponent(url.username).toLowerCase();
  if ((url.protocol !== "postgres:" && url.protocol !== "postgresql:") || url.pathname !== "/postgres"
    || !url.hostname.endsWith(".pooler.supabase.com") || url.port !== "5432"
    || username !== `noitra_${service}_login.${REF}`) throw new Error("RESTRICTED_DATABASE_TARGET_INVALID");
  return value;
}

async function main() {
  if (process.env.SUPABASE_PROJECT_REF !== REF || (process.argv[2] ?? process.env.NOITRA_HOSTED_PROJECT_REF) !== REF) {
    throw new Error("PROJECT_CONFIRMATION_MISMATCH");
  }
  const caPath = process.env.NOITRA_DB_SSL_CA_FILE;
  if (!caPath) throw new Error("DATABASE_CA_FILE_REQUIRED");
  const ca = await readFile(caPath, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) throw new Error("DATABASE_CA_CERTIFICATE_INVALID");
  const web = new Client({ connectionString: databaseUrl(process.env.WEB_DATABASE_URL, "web"),
    ssl: { ca, rejectUnauthorized: true }, connectionTimeoutMillis: 10_000,
    application_name: "noitra-worker-presence-web-check" });
  const worker = new Client({ connectionString: databaseUrl(process.env.WORKER_DATABASE_URL, "worker"),
    ssl: { ca, rejectUnauthorized: true }, connectionTimeoutMillis: 10_000,
    application_name: "noitra-worker-presence-worker-check" });
  let webConnected = false, workerConnected = false, presenceId;
  try {
    await Promise.all([web.connect().then(() => { webConnected = true; }), worker.connect().then(() => { workerConnected = true; })]);
    const roles = await Promise.all([
      web.query("select current_user as role"), worker.query("select current_user as role"),
    ]);
    if (roles[0].rows[0]?.role !== "noitra_web_login" || roles[1].rows[0]?.role !== "noitra_worker_login") {
      throw new Error("RESTRICTED_DATABASE_ROLE_MISMATCH");
    }

    presenceId = randomUUID();
    const heartbeat = await worker.query("select private.heartbeat_worker_presence_v1($1::uuid) as receipt", [presenceId]);
    const heartbeatReceipt = heartbeat.rows[0]?.receipt;
    if (heartbeatReceipt?.schemaVersion !== 1 || heartbeatReceipt.workerId !== presenceId
      || heartbeatReceipt.leaseSeconds !== 45 || typeof heartbeatReceipt.heartbeatAtUtc !== "string"
      || Number.isNaN(Date.parse(heartbeatReceipt.heartbeatAtUtc))) throw new Error("WORKER_HEARTBEAT_RECEIPT_INVALID");

    const availability = await web.query(`select ${SIGNAL} as result`);
    if (availability.rows[0]?.result?.schemaVersion !== 1
      || !["available", "unavailable"].includes(availability.rows[0]?.result?.availability)
      || availability.rows[0]?.result?.availability !== "available") throw new Error("WEB_WORKER_AVAILABILITY_READ_FAILED");

    let workerReadDenied = false;
    try { await worker.query(`select ${SIGNAL} as result`); }
    catch (error) { workerReadDenied = error && typeof error === "object" && "code" in error && error.code === "42501"; }
    if (!workerReadDenied) throw new Error("WORKER_READ_BOUNDARY_FAILED");

    const release = await worker.query("select private.release_worker_presence_v1($1::uuid) as receipt", [presenceId]);
    if (release.rows[0]?.receipt?.schemaVersion !== 1 || release.rows[0]?.receipt?.workerId !== presenceId
      || release.rows[0]?.receipt?.released !== true) throw new Error("WORKER_RELEASE_RECEIPT_INVALID");
    process.stdout.write(`${JSON.stringify({ projectRef: REF, strictTls: true,
      webRole: "noitra_web_login", workerRole: "noitra_worker_login", heartbeat: "passed",
      webAvailabilityRead: "passed", workerReadDenied: true, release: "passed", secretOutput: false })}\n`);
  } finally {
    if (presenceId && workerConnected) {
      await worker.query("select private.release_worker_presence_v1($1::uuid)", [presenceId]).catch(() => undefined);
    }
    if (workerConnected) await worker.end();
    if (webConnected) await web.end();
  }
}

main().catch((error) => {
  const message = error instanceof Error && /^[A-Z][A-Z0-9_]{0,100}$/u.test(error.message)
    ? error.message : "WORKER_PRESENCE_CHECK_FAILED";
  const code = error && typeof error === "object" && "code" in error && typeof error.code === "string"
    && /^[0-9A-Z]{5}$/u.test(error.code) ? error.code : undefined;
  process.stderr.write(`${JSON.stringify({ message, ...(code ? { databaseCode: code } : {}) })}\n`);
  process.exitCode = 1;
});
