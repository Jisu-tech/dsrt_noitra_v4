import { readFile } from "node:fs/promises";
import pg from "pg";

const { Client } = pg;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const DIGEST = /^[0-9a-f]{64}$/u;
const REASON = /^[A-Z][A-Z0-9_]{0,63}$/u;
const CONFIRMATION = {
  activate: "I_REVIEWED_AND_APPROVE_CATALOG_ACTIVATION",
  deactivate: "I_REVIEWED_AND_APPROVE_CATALOG_DEACTIVATION",
  revoke: "I_REVIEWED_AND_APPROVE_CATALOG_REVOCATION",
} as const;
type Action = keyof typeof CONFIRMATION;

function fail(code: string): never {
  throw new Error(code);
}

function parseArguments(args: string[]) {
  if (args.length === 1 && args[0] === "--help") return { help: true as const };
  const options = new Map<string, string>();
  for (let index = 0; index < args.length; index += 2) {
    const name = args[index];
    const value = args[index + 1];
    if (
      !name ||
      ![
        "--action",
        "--catalog-revision-id",
        "--catalog-digest",
        "--workspace-id",
        "--actor-id",
        "--expected-catalog-epoch",
        "--request-id",
        "--reason-code",
        "--confirmation",
      ].includes(name) ||
      options.has(name) ||
      !value ||
      value.startsWith("--")
    ) {
      fail("ARGUMENTS_INVALID");
    }
    options.set(name, value);
  }

  const action = options.get("--action");
  const catalogRevisionId = options.get("--catalog-revision-id");
  const catalogDigest = options.get("--catalog-digest");
  const workspaceId = options.get("--workspace-id");
  const actorId = options.get("--actor-id");
  const expectedCatalogEpoch = options.get("--expected-catalog-epoch");
  const requestId = options.get("--request-id");
  const reasonCode = options.get("--reason-code");
  const confirmation = options.get("--confirmation");
  if (!action || !(action in CONFIRMATION)) fail("ACTION_INVALID");
  if (!catalogRevisionId || !UUID.test(catalogRevisionId)) fail("CATALOG_REVISION_ID_INVALID");
  if (!catalogDigest || !DIGEST.test(catalogDigest)) fail("CATALOG_DIGEST_INVALID");
  if (!workspaceId || !UUID.test(workspaceId)) fail("WORKSPACE_ID_INVALID");
  if (!actorId || !UUID.test(actorId)) fail("ACTOR_ID_INVALID");
  if (!expectedCatalogEpoch || !/^[1-9][0-9]{0,17}$/u.test(expectedCatalogEpoch)) fail("CATALOG_EPOCH_INVALID");
  if (!requestId || !UUID.test(requestId)) fail("REQUEST_ID_INVALID");
  if (!reasonCode || !REASON.test(reasonCode)) fail("REASON_CODE_INVALID");
  if (confirmation !== CONFIRMATION[action as Action]) fail("EXPLICIT_TRANSITION_CONFIRMATION_REQUIRED");
  return {
    help: false as const,
    action: action as Action,
    catalogRevisionId: catalogRevisionId.toLowerCase(),
    catalogDigest,
    workspaceId: workspaceId.toLowerCase(),
    actorId: actorId.toLowerCase(),
    expectedCatalogEpoch,
    requestId: requestId.toLowerCase(),
    reasonCode,
    confirmation,
  };
}

function validateTarget() {
  const projectRef = process.env.SUPABASE_PROJECT_REF;
  if (
    !projectRef ||
    !/^[a-z0-9]{20}$/u.test(projectRef) ||
    process.env.NOITRA_HOSTED_PROJECT_REF !== projectRef
  ) {
    fail("PROJECT_CONFIRMATION_MISMATCH");
  }
  const databaseUrl = process.env.REGISTRY_OPERATOR_DATABASE_URL;
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (!databaseUrl || !caFile) fail("RESTRICTED_OPERATOR_DATABASE_CONFIGURATION_REQUIRED");
  const url = new URL(databaseUrl);
  const username = decodeURIComponent(url.username).toLowerCase();
  const direct = url.hostname === `db.${projectRef}.supabase.co` && username === "noitra_registry_operator_login";
  const pooler =
    url.hostname.endsWith(".pooler.supabase.com") &&
    username === `noitra_registry_operator_login.${projectRef}` &&
    url.port === "5432";
  if (
    !(url.protocol === "postgres:" || url.protocol === "postgresql:") ||
    url.pathname !== "/postgres" ||
    !(direct || pooler)
  ) {
    fail("DATABASE_URL_PROJECT_REF_MISMATCH");
  }
  return { projectRef, databaseUrl, caFile };
}

function safeError(error: unknown): string {
  if (error instanceof Error && /^[A-Z][A-Z0-9_]{0,100}$/u.test(error.message)) return error.message;
  if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" && /^\d{5}$/u.test(error.code)) {
    return error.code;
  }
  return "PLANNING_CATALOG_TRANSITION_FAILED";
}

async function main(): Promise<void> {
  const options = parseArguments(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(
      "Usage: pnpm planning:transition-catalog -- --action activate|deactivate|revoke --catalog-revision-id UUID --catalog-digest SHA256 --workspace-id UUID --actor-id UUID --expected-catalog-epoch N --request-id UUID --reason-code CODE --confirmation ACTION_CONFIRMATION\n" +
        "Runs one strict-TLS transition through the restricted catalog RPC. The actor must be an active workspace owner; all recipe/template statuses change atomically.\n",
    );
    return;
  }

  const target = validateTarget();
  const ca = await readFile(target.caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) fail("DATABASE_CA_CERTIFICATE_INVALID");
  const client = new Client({
    connectionString: target.databaseUrl,
    ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000,
    application_name: "noitra-reviewed-planning-catalog-transition",
  });
  let connected = false;
  let transactionOpen = false;
  try {
    await client.connect();
    connected = true;
    const identity = await client.query(
      "select current_database() as database_name, current_user as database_role, current_setting('server_version_num')::integer as server_version_num",
    );
    const row = identity.rows[0];
    const expectedRole = `noitra_registry_operator_login.${target.projectRef}`;
    if (
      row?.database_name !== "postgres" ||
      !["noitra_registry_operator_login", expectedRole].includes(row.database_role) ||
      Number(row.server_version_num) < 170000
    ) {
      fail("HOSTED_POSTGRES_17_OPERATOR_CONNECTION_REQUIRED");
    }

    await client.query("begin");
    transactionOpen = true;
    await client.query("set transaction isolation level serializable");
    await client.query("set local lock_timeout = '5s'; set local statement_timeout = '30s'");
    const result = await client.query(
      "select private.transition_reviewed_planning_catalog_v1($1::uuid,$2::uuid,$3::uuid,$4::text,$5::bigint,$6::uuid,$7::text,$8::text,$9::text) as receipt",
      [
        options.actorId,
        options.workspaceId,
        options.catalogRevisionId,
        options.catalogDigest,
        options.expectedCatalogEpoch,
        options.requestId,
        options.action,
        options.reasonCode,
        options.confirmation,
      ],
    );
    const receipt = result.rows[0]?.receipt as Record<string, unknown> | undefined;
    if (
      !receipt ||
      receipt.schemaVersion !== 1 ||
      !["transitioned", "replayed"].includes(String(receipt.status)) ||
      receipt.requestId !== options.requestId ||
      receipt.catalogRevisionId !== options.catalogRevisionId ||
      receipt.catalogDigest !== options.catalogDigest ||
      receipt.action !== options.action ||
      typeof receipt.catalogEpoch !== "number" ||
      !Number.isSafeInteger(receipt.catalogEpoch) ||
      typeof receipt.recipeCount !== "number" ||
      typeof receipt.templateCount !== "number"
    ) {
      fail("PLANNING_CATALOG_TRANSITION_RECEIPT_INVALID");
    }
    await client.query("commit");
    transactionOpen = false;
    process.stdout.write(
      `${JSON.stringify({
        projectRef: target.projectRef,
        ...receipt,
        strictTls: true,
        secretOutput: false,
      })}\n`,
    );
  } finally {
    if (transactionOpen) await client.query("rollback").catch(() => undefined);
    if (connected) await client.end().catch(() => undefined);
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`${safeError(error)}\n`);
  process.exitCode = 1;
});
