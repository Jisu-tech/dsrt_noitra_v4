import { readFile } from "node:fs/promises";
import pg from "pg";

const { Client } = pg;
const REF = "moikmkmowvizespxikas";
const LOGIN = "noitra_registry_operator_login";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const REASONS = new Set(["RECOVERED_DEPENDENCY", "SOURCE_CORRECTED", "POLICY_CORRECTED", "OTHER_REVIEWED"]);
const FAILURE_CODES = {
  verifier: new Set(["VERIFIER_CANDIDATE_UNAVAILABLE", "VERIFIER_EVALUATION_UNAVAILABLE", "VERIFIER_LEASE_EXPIRED"]),
  bootstrap: new Set(["BOOTSTRAP_SOURCE_UNAVAILABLE", "BOOTSTRAP_SOURCE_INVALID", "BOOTSTRAP_CANDIDATE_UNAVAILABLE",
    "BOOTSTRAP_POLICY_UNAVAILABLE", "BOOTSTRAP_POLICY_INVALID", "BOOTSTRAP_SEED_UNAVAILABLE",
    "BOOTSTRAP_PERSISTENCE_UNAVAILABLE", "BOOTSTRAP_ACK_INVALID"]),
};

function usage() {
  return "Usage:\n  node --env-file-if-exists=.env.operator scripts/evaluation-verifier-recovery.mjs list <verifier|bootstrap> [limit]\n"
    + "  node --env-file-if-exists=.env.operator scripts/evaluation-verifier-recovery.mjs retry <verifier|bootstrap> <job-uuid> <expected-failure-code> <reason-code> <ticket-reference>\n";
}

function parseArgs(args) {
  const [action, queue, ...rest] = args;
  if (action === "--help" || action === "-h" || action === undefined) return { help: true };
  if (!Object.hasOwn(FAILURE_CODES, queue)) throw new Error("QUEUE_KIND_INVALID");
  if (action === "list") {
    if (rest.length > 1 || rest[0] !== undefined
      && (!/^(?:[1-9][0-9]?)$/u.test(rest[0]) || Number(rest[0]) > 50)) throw new Error("ARGUMENTS_INVALID");
    return { help: false, action, queue, limit: Number(rest[0] ?? 50) };
  }
  if (action === "retry") {
    const [jobId, failureCode, reasonCode, reference, ...extra] = rest;
    if (extra.length || !UUID.test(jobId ?? "") || !FAILURE_CODES[queue].has(failureCode)
      || !REASONS.has(reasonCode) || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{2,95}$/u.test(reference ?? "")) {
      throw new Error("ARGUMENTS_INVALID");
    }
    return { help: false, action, queue, jobId, failureCode, reasonCode, reference };
  }
  throw new Error("ACTION_INVALID");
}

function validateTarget() {
  if (process.env.SUPABASE_PROJECT_REF !== REF || process.env.NOITRA_HOSTED_PROJECT_REF !== REF) {
    throw new Error("PROJECT_CONFIRMATION_MISMATCH");
  }
  const databaseUrl = process.env.REGISTRY_OPERATOR_DATABASE_URL;
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (!databaseUrl || !caFile) throw new Error("OPERATOR_DATABASE_CONFIGURATION_REQUIRED");
  const url = new URL(databaseUrl);
  const username = decodeURIComponent(url.username).toLowerCase();
  const direct = url.hostname === `db.${REF}.supabase.co` && username === LOGIN;
  const pooler = url.hostname.endsWith(".pooler.supabase.com") && username === `${LOGIN}.${REF}` && url.port === "5432";
  if (!(["postgres:", "postgresql:"].includes(url.protocol)) || url.pathname !== "/postgres" || !(direct || pooler)) {
    throw new Error("DATABASE_URL_PROJECT_REF_MISMATCH");
  }
  return { databaseUrl, caFile };
}

function validateListPayload(value, queue) {
  if (!value || value.schemaVersion !== 1 || value.queueKind !== queue || !Array.isArray(value.items)
    || value.items.length > 50 || value.items.some((item) => !item || item.schemaVersion !== 1
      || item.queueKind !== queue || !UUID.test(item.jobId) || !UUID.test(item.workspaceId)
      || !UUID.test(item.attemptId) || !FAILURE_CODES[queue].has(item.failureCode)
      || !Number.isInteger(item.attemptCount) || item.attemptCount < 1
      || !Number.isInteger(item.operatorRecoveryCount) || item.operatorRecoveryCount < 0 || item.operatorRecoveryCount > 3
      || typeof item.recoveryAvailable !== "boolean" || item.recoveryAvailable !== (item.operatorRecoveryCount < 3)
      || !Array.isArray(item.recoveryEvents) || item.recoveryEvents.length !== item.operatorRecoveryCount
      || item.recoveryEvents.some((event) => !event || !UUID.test(event.recoveryEventId)
        || typeof event.actorLogin !== "string" || !/^noitra_registry_operator_login(?:\.[a-z0-9]{20})?$/u.test(event.actorLogin)
        || !REASONS.has(event.reasonCode) || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{2,95}$/u.test(event.reference)
        || !Number.isFinite(Date.parse(event.occurredAtUtc))))) {
    throw new Error("RECOVERY_CANDIDATE_PROJECTION_INVALID");
  }
  return value;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) { process.stdout.write(usage()); return; }
  const { databaseUrl, caFile } = validateTarget();
  const ca = await readFile(caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) throw new Error("DATABASE_CA_CERTIFICATE_INVALID");
  const client = new Client({ connectionString: databaseUrl, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 8_000, query_timeout: 15_000, application_name: "noitra-evaluation-verifier-recovery" });
  let connected = false;
  try {
    await client.connect(); connected = true;
    const identity = await client.query(`select current_database() as database_name,current_user as database_role,
      current_setting('server_version_num')::integer as server_version,
      pg_catalog.pg_has_role(session_user,'noitra_registry_operator','member') as operator_member,
      pg_catalog.pg_has_role(session_user,'noitra_worker','member') as worker_member,
      pg_catalog.pg_has_role(session_user,'noitra_verifier','member') as verifier_member,
      pg_catalog.pg_has_role(session_user,'noitra_web','member') as web_member`);
    const row = identity.rows[0];
    if (row?.database_name !== "postgres" || ![LOGIN, `${LOGIN}.${REF}`].includes(row.database_role)
      || Number(row.server_version) < 170000 || row.operator_member !== true
      || row.worker_member !== false || row.verifier_member !== false || row.web_member !== false) {
      throw new Error("RESTRICTED_OPERATOR_IDENTITY_REQUIRED");
    }

    if (args.action === "list") {
      const result = await client.query("select private.list_evaluation_verifier_recovery_candidates_v1($1::text,$2::integer) as result",
        [args.queue, args.limit]);
      process.stdout.write(`${JSON.stringify(validateListPayload(result.rows[0]?.result, args.queue))}\n`);
      return;
    }
    const functionName = args.queue === "verifier"
      ? "private.recover_evaluation_verifier_job_v1" : "private.recover_evaluation_verifier_bootstrap_job_v1";
    const result = await client.query(`select ${functionName}($1::uuid,$2::text,$3::text,$4::text) as result`,
      [args.jobId, args.failureCode, args.reasonCode, args.reference]);
    const ack = result.rows[0]?.result;
    if (!ack || ack.schemaVersion !== 1 || ack.queueKind !== args.queue || ack.jobId !== args.jobId
      || ack.state !== "queued" || !UUID.test(ack.recoveryEventId) || !Number.isInteger(ack.recoveryOrdinal)
      || ack.recoveryOrdinal < 1 || ack.recoveryOrdinal > 3) throw new Error("RECOVERY_ACK_INVALID");
    process.stdout.write(`${JSON.stringify(ack)}\n`);
  } finally {
    if (connected) await client.end();
  }
}

try {
  await main();
} catch (error) {
  const message = error instanceof Error && /^[A-Z][A-Z0-9_]{0,95}$/u.test(error.message)
    ? error.message : "EVALUATION_VERIFIER_RECOVERY_FAILED";
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
}
