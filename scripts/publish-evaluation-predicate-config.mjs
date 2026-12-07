import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import pg from "pg";

const admissionRequire = createRequire(new URL("../packages/admission/package.json", import.meta.url));
const { canonicalize } = admissionRequire("json-canonicalize");

const { Client } = pg;
const databaseUrl = process.env.SUPABASE_DB_URL;
const projectRef = process.env.SUPABASE_PROJECT_REF;
const expectedProjectRef = process.env.NOITRA_HOSTED_PROJECT_REF;
const configFile = process.env.NOITRA_EVALUATION_PREDICATE_CONFIG_FILE;
const actorId = process.env.NOITRA_EVALUATION_CONFIG_ACTOR_ID;
const reasonCode = process.env.NOITRA_EVALUATION_CONFIG_REASON;
const confirmation = process.env.NOITRA_EVALUATION_CONFIG_CONFIRM;
const digestPattern = /^[0-9a-f]{64}$/;
const idPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function requireValue(value, name) {
  if (typeof value !== "string" || value.length === 0) throw new Error(`${name}_REQUIRED`);
  return value;
}

function validateProjectTarget() {
  const ref = requireValue(projectRef, "SUPABASE_PROJECT_REF");
  if (!/^[a-z0-9]{20}$/.test(ref) || requireValue(expectedProjectRef, "NOITRA_HOSTED_PROJECT_REF") !== ref) {
    throw new Error("PROJECT_CONFIRMATION_MISMATCH");
  }
  const parsed = new URL(requireValue(databaseUrl, "SUPABASE_DB_URL"));
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") throw new Error("DATABASE_URL_SCHEME_INVALID");
  const host = parsed.hostname.toLowerCase();
  const username = decodeURIComponent(parsed.username).toLowerCase();
  if (parsed.pathname !== "/postgres" || !(host === `db.${ref}.supabase.co`
    || host.endsWith(".pooler.supabase.com") && username === `postgres.${ref}`)) {
    throw new Error("DATABASE_URL_PROJECT_REF_MISMATCH");
  }
  return { ref, parsed };
}

async function readConfig() {
  const filename = requireValue(configFile, "NOITRA_EVALUATION_PREDICATE_CONFIG_FILE");
  const bytes = await readFile(filename);
  if (bytes.byteLength < 2 || bytes.byteLength > 1_048_576) throw new Error("CONFIG_FILE_SIZE_INVALID");
  let config;
  try { config = JSON.parse(bytes.toString("utf8")); }
  catch { throw new Error("CONFIG_FILE_JSON_INVALID"); }
  const canonical = canonicalize(config);
  if (canonical === undefined) throw new Error("CONFIG_NOT_CANONICALIZABLE");
  const canonicalBytes = Buffer.from(canonical, "utf8");
  const configDigest = createHash("sha256").update(canonicalBytes).digest("hex");
  if (!config || typeof config !== "object" || Array.isArray(config)
    || config.schemaVersion !== 1 || typeof config.kind !== "string" || !idPattern.test(config.predicateRevision)) {
    throw new Error("CONFIG_BODY_INVALID");
  }
  return { config, canonicalBytes, configDigest };
}

async function main() {
  const target = validateProjectTarget();
  const { config, canonicalBytes, configDigest } = await readConfig();
  if (process.argv.includes("--preview")) {
    process.stdout.write(`${JSON.stringify({ configDigest, predicateKind: config.kind,
      predicateRevision: config.predicateRevision, projectRef: target.ref })}\n`);
    return;
  }

  if (!uuidPattern.test(requireValue(actorId, "NOITRA_EVALUATION_CONFIG_ACTOR_ID"))) {
    throw new Error("ACTOR_ID_INVALID");
  }
  if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(requireValue(reasonCode, "NOITRA_EVALUATION_CONFIG_REASON"))) {
    throw new Error("REASON_CODE_INVALID");
  }
  if (confirmation !== `PUBLISH_EVALUATION_PREDICATE_CONFIG:${target.ref}:${configDigest}`) {
    throw new Error("EXPLICIT_PROJECT_AND_CONFIG_CONFIRMATION_REQUIRED");
  }

  const client = new Client({ connectionString: databaseUrl,
    application_name: "noitra-evaluation-predicate-config-publisher", connectionTimeoutMillis: 5_000 });
  await client.connect();
  try {
    const server = await client.query(`select current_database() as database_name,
      current_user as database_role, current_setting('server_version_num')::integer as server_version_num`);
    if (server.rows[0]?.database_name !== "postgres" || server.rows[0]?.database_role !== "postgres"
      || Number(server.rows[0]?.server_version_num) < 170000) {
      throw new Error("HOSTED_POSTGRES_17_ADMIN_CONNECTION_REQUIRED");
    }
    const actor = await client.query(
      "select 1 from auth.users where id=$1::uuid and email_confirmed_at is not null",
      [actorId],
    );
    if (!actor.rowCount) throw new Error("CONFIRMED_AUTH_OPERATOR_NOT_FOUND");
    const published = await client.query(
      `select private.publish_evaluation_predicate_config_v1($1::jsonb,$2::bytea,$3::text,$4::uuid,$5::text) as result`,
      [JSON.stringify(config), canonicalBytes, configDigest, actorId, reasonCode],
    );
    const result = published.rows[0]?.result;
    if (!result || result.configDigest !== configDigest || result.predicateKind !== config.kind
      || result.predicateRevision !== config.predicateRevision || typeof result.replayed !== "boolean") {
      throw new Error("PREDICATE_CONFIG_PUBLISH_ACK_INVALID");
    }
    process.stdout.write(`${JSON.stringify({ configDigest, predicateKind: config.kind,
      predicateRevision: config.predicateRevision, replayed: result.replayed, projectRef: target.ref })}\n`);
  } finally {
    await client.end();
  }
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : "PREDICATE_CONFIG_PUBLISH_FAILED"}\n`);
  process.exitCode = 1;
});
