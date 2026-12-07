import { readFile } from "node:fs/promises";
import pg from "pg";

const { Client } = pg;
const projectRef = process.env.SUPABASE_PROJECT_REF;
const expectedProjectRef = process.env.NOITRA_HOSTED_PROJECT_REF;
const databaseUrl = process.env.REGISTRY_OPERATOR_DATABASE_URL;
const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
const LOGIN = "noitra_registry_operator_login";
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const statuses = new Set(["available", "credential_stale", "account_model_unavailable", "registry_review_required"]);

function requireValue(value, name) {
  if (typeof value !== "string" || value.length === 0) throw new Error(`${name}_REQUIRED`);
  return value;
}

function safeCode(error) {
  if (error instanceof Error && /^[A-Z][A-Z0-9_]{0,100}$/u.test(error.message)) return error.message;
  const code = typeof error === "object" && error !== null && "code" in error
    && typeof error.code === "string" ? error.code : "";
  if (/^[0-9A-Z]{5}$/u.test(code) || ["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ETIMEDOUT",
    "ECONNRESET", "CERT_HAS_EXPIRED", "UNABLE_TO_VERIFY_LEAF_SIGNATURE"].includes(code)) return code;
  return "BYOK_ROUTE_REVIEW_QUEUE_FAILED";
}

function parseArguments(args) {
  const options = new Map();
  for (let index = 0; index < args.length; index += 1) {
    const key = args[index];
    if (key === "--help") return { help: true };
    if (!["--limit", "--after-requested-at", "--after-request-id"].includes(key)
      || options.has(key) || typeof args[index + 1] !== "string" || args[index + 1].startsWith("--")) {
      throw new Error("ARGUMENTS_INVALID");
    }
    options.set(key, args[index + 1]);
    index += 1;
  }
  const afterRequestedAt = options.get("--after-requested-at") ?? null;
  const afterRequestId = options.get("--after-request-id") ?? null;
  if ((afterRequestedAt === null) !== (afterRequestId === null)) throw new Error("CURSOR_ARGUMENTS_INCOMPLETE");
  if (afterRequestedAt !== null && !Number.isFinite(Date.parse(afterRequestedAt))) throw new Error("CURSOR_TIMESTAMP_INVALID");
  if (afterRequestId !== null && !uuidPattern.test(afterRequestId)) throw new Error("CURSOR_REQUEST_ID_INVALID");
  const limitText = options.get("--limit") ?? "50";
  if (!/^(?:[1-9][0-9]?|100)$/u.test(limitText)) throw new Error("LIMIT_INVALID");
  return { help: false, limit: Number(limitText), afterRequestedAt, afterRequestId };
}

function validateTarget() {
  const ref = requireValue(projectRef, "SUPABASE_PROJECT_REF");
  if (!/^[a-z0-9]{20}$/u.test(ref) || requireValue(expectedProjectRef, "NOITRA_HOSTED_PROJECT_REF") !== ref) {
    throw new Error("PROJECT_CONFIRMATION_MISMATCH");
  }
  const url = new URL(requireValue(databaseUrl, "REGISTRY_OPERATOR_DATABASE_URL"));
  const username = decodeURIComponent(url.username).toLowerCase();
  const direct = url.hostname === `db.${ref}.supabase.co` && username === LOGIN;
  const pooler = url.hostname.endsWith(".pooler.supabase.com") && username === `${LOGIN}.${ref}`;
  if (!(["postgres:", "postgresql:"].includes(url.protocol)) || url.pathname !== "/postgres"
    || !(direct || pooler) || pooler && url.port !== "5432") throw new Error("DATABASE_URL_PROJECT_REF_MISMATCH");
  return ref;
}

function validateQueue(payload) {
  if (!payload || payload.schemaVersion !== 1 || !Array.isArray(payload.requests)
    || payload.requests.length > 100 || typeof payload.hasMore !== "boolean"
    || !(payload.nextCursor === null || payload.nextCursor && typeof payload.nextCursor === "object")) {
    throw new Error("QUEUE_RESPONSE_INVALID");
  }
  for (const item of payload.requests) {
    if (!item || !uuidPattern.test(item.workspaceId) || !uuidPattern.test(item.requestId)
      || !uuidPattern.test(item.requesterId) || !uuidPattern.test(item.credentialHandleId)
      || typeof item.modelId !== "string" || typeof item.providerKey !== "string"
      || !statuses.has(item.routeStatus) || item.triageOnly !== true
      || Object.keys(item).some((key) => /secret|api.?key|prompt|requestbody/iu.test(key))) {
      throw new Error("QUEUE_ITEM_INVALID");
    }
  }
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  if (options.help) {
    process.stdout.write("Usage: pnpm db:list-byok-route-reviews [--limit 1-100] [--after-requested-at ISO --after-request-id UUID]\n");
    return;
  }

  const ref = validateTarget();
  const ca = await readFile(requireValue(caFile, "NOITRA_DB_SSL_CA_FILE"), "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) throw new Error("DATABASE_CA_CERTIFICATE_INVALID");

  const client = new Client({ connectionString: databaseUrl, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 8_000, query_timeout: 10_000,
    application_name: "noitra-byok-route-review-queue" });
  let connected = false;
  let transaction = false;
  try {
    await client.connect();
    connected = true;
    const server = await client.query(`select current_database() as database_name,
      current_user as database_role, current_setting('server_version_num')::integer as server_version_num`);
    if (server.rows[0]?.database_name !== "postgres"
      || ![LOGIN, `${LOGIN}.${ref}`].includes(server.rows[0]?.database_role)
      || Number(server.rows[0]?.server_version_num) < 170000) {
      throw new Error("HOSTED_POSTGRES_17_OPERATOR_CONNECTION_REQUIRED");
    }

    await client.query("begin read only");
    transaction = true;
    const result = await client.query(
      `select private.list_byok_route_review_queue_v1($1::timestamptz, $2::uuid, $3::integer) as queue`,
      [options.afterRequestedAt, options.afterRequestId, options.limit],
    );
    const queue = result.rows[0]?.queue;
    validateQueue(queue);
    await client.query("rollback");
    transaction = false;
    process.stdout.write(`${JSON.stringify({ projectRef: ref, ...queue })}\n`);
  } finally {
    if (transaction) await client.query("rollback").catch(() => undefined);
    if (connected) await client.end().catch(() => undefined);
  }
}

await main().catch((error) => {
  process.stderr.write(`${safeCode(error)}\n`);
  process.exitCode = 1;
});
