import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import pg from "pg";
import { compilePlanningCatalogBundleV1 } from "../packages/planning/src/catalog-bundle.ts";

const { Client } = pg;
const CONFIRMATION = "I_REVIEWED_AND_APPROVE_THIS_CATALOG";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const DIGEST = /^[0-9a-f]{64}$/u;
const REASON = /^[A-Z][A-Z0-9_]{0,63}$/u;

type Options = {
  help: boolean;
  bundlePath?: string;
  workspaceId?: string;
  actorId?: string;
  reasonCode?: string;
  confirmation?: string;
};

function fail(code: string): never {
  throw new Error(code);
}

function parseArguments(args: string[]): Options {
  if (args.length === 1 && args[0] === "--help") return { help: true };
  const bundlePath = args[0];
  if (!bundlePath || bundlePath.startsWith("--")) fail("AUTHORED_BUNDLE_PATH_REQUIRED");
  const options = new Map<string, string>();
  for (let index = 1; index < args.length; index += 2) {
    const name = args[index];
    const value = args[index + 1];
    if (!name || !["--workspace-id", "--actor-id", "--reason-code", "--confirmation"].includes(name)
      || options.has(name) || !value || value.startsWith("--")) fail("ARGUMENTS_INVALID");
    options.set(name, value);
  }
  const workspaceId = options.get("--workspace-id");
  const actorId = options.get("--actor-id");
  const reasonCode = options.get("--reason-code");
  const confirmation = options.get("--confirmation");
  if (!workspaceId || !UUID.test(workspaceId)) fail("WORKSPACE_ID_INVALID");
  if (!actorId || !UUID.test(actorId)) fail("ACTOR_ID_INVALID");
  if (!reasonCode || !REASON.test(reasonCode)) fail("REASON_CODE_INVALID");
  if (confirmation !== CONFIRMATION) fail("EXPLICIT_CATALOG_REVIEW_CONFIRMATION_REQUIRED");
  return { help: false, bundlePath: resolve(bundlePath), workspaceId, actorId, reasonCode, confirmation };
}

function validateTarget(): { projectRef: string; databaseUrl: string; caFile: string } {
  const projectRef = process.env.SUPABASE_PROJECT_REF;
  if (!projectRef || !/^[a-z0-9]{20}$/u.test(projectRef)
    || process.env.NOITRA_HOSTED_PROJECT_REF !== projectRef) fail("PROJECT_CONFIRMATION_MISMATCH");
  const databaseUrl = process.env.REGISTRY_OPERATOR_DATABASE_URL;
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (!databaseUrl || !caFile) fail("RESTRICTED_OPERATOR_DATABASE_CONFIGURATION_REQUIRED");
  const url = new URL(databaseUrl);
  const username = decodeURIComponent(url.username).toLowerCase();
  const direct = url.hostname === `db.${projectRef}.supabase.co` && username === "noitra_registry_operator_login";
  const pooler = url.hostname.endsWith(".pooler.supabase.com")
    && username === `noitra_registry_operator_login.${projectRef}` && url.port === "5432";
  if (!(url.protocol === "postgres:" || url.protocol === "postgresql:")
    || url.pathname !== "/postgres" || !(direct || pooler)) fail("DATABASE_URL_PROJECT_REF_MISMATCH");
  return { projectRef, databaseUrl, caFile };
}

function safeError(error: unknown): string {
  if (error instanceof Error && /^[A-Z][A-Z0-9_]{0,100}$/u.test(error.message)) return error.message;
  if (typeof error === "object" && error !== null && "code" in error
    && typeof error.code === "string" && /^\d{5}$/u.test(error.code)) return error.code;
  return "REVIEWED_PLANNING_CATALOG_IMPORT_FAILED";
}

function validateReceipt(value: unknown, expected: {
  revision: string;
  catalogDigest: string;
  bundleDigest: string;
  recipes: number;
  schemas: number;
  steps: number;
  templates: number;
}): { status: "imported" | "already_imported"; reviewEventId: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail("IMPORT_RECEIPT_INVALID");
  const receipt = value as Record<string, unknown>;
  if (receipt.schemaVersion !== 1 || !["imported", "already_imported"].includes(String(receipt.status))
    || receipt.catalogRevision !== expected.revision || receipt.catalogDigest !== expected.catalogDigest
    || typeof receipt.bundleDigest !== "string" || !DIGEST.test(receipt.bundleDigest) || receipt.activated !== false
    || typeof receipt.reviewEventId !== "string" || !UUID.test(receipt.reviewEventId)) fail("IMPORT_RECEIPT_INVALID");
  if (receipt.status === "imported" && (receipt.schemaCount !== expected.schemas
    || receipt.recipeCount !== expected.recipes || receipt.stepCount !== expected.steps
    || receipt.templateCount !== expected.templates)) fail("IMPORT_RECEIPT_COUNTS_MISMATCH");
  return { status: receipt.status as "imported" | "already_imported", reviewEventId: receipt.reviewEventId };
}

async function main(): Promise<void> {
  const options = parseArguments(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(
      "Usage: pnpm planning:import-reviewed-catalog -- <authored-bundle.json> --workspace-id UUID --actor-id UUID --reason-code CODE --confirmation I_REVIEWED_AND_APPROVE_THIS_CATALOG\n"
      + "Compiles authored catalog content, then imports it through the restricted operator RPC over strict TLS.\n"
      + "The actor must be an active workspace owner. Importing approves the reviewed revisions but does not activate them.\n",
    );
    return;
  }

  const sourceText = await readFile(options.bundlePath!, "utf8");
  let source: unknown;
  try { source = JSON.parse(sourceText) as unknown; }
  catch { fail("AUTHORED_BUNDLE_JSON_INVALID"); }
  const compiled = compilePlanningCatalogBundleV1(source);
  if (!compiled.ok) fail(`CATALOG_${compiled.reason}`);
  const { bundle } = compiled;
  const target = validateTarget();
  const ca = await readFile(target.caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) fail("DATABASE_CA_CERTIFICATE_INVALID");

  const client = new Client({ connectionString: target.databaseUrl,
    ssl: { ca, rejectUnauthorized: true }, connectionTimeoutMillis: 10_000,
    application_name: "noitra-reviewed-planning-catalog-import" });
  let connected = false;
  let transactionOpen = false;
  try {
    await client.connect();
    connected = true;
    const identity = await client.query(`select current_database() as database_name,
      current_user as database_role, current_setting('server_version_num')::integer as server_version_num`);
    const row = identity.rows[0];
    const expectedRole = `noitra_registry_operator_login.${target.projectRef}`;
    if (row?.database_name !== "postgres"
      || !["noitra_registry_operator_login", expectedRole].includes(row.database_role)
      || Number(row.server_version_num) < 170000) fail("HOSTED_POSTGRES_17_OPERATOR_CONNECTION_REQUIRED");

    await client.query("begin");
    transactionOpen = true;
    await client.query("set transaction isolation level serializable");
    await client.query("set local lock_timeout = '5s'; set local statement_timeout = '60s'");
    const bundleJson = JSON.stringify(bundle);
    const result = await client.query(
      "select private.import_reviewed_planning_catalog_v1($1::uuid,$2::uuid,$3::jsonb,$4::text,$5::text) as receipt",
      [options.actorId, options.workspaceId, bundleJson, options.reasonCode, options.confirmation],
    );
    const receipt = validateReceipt(result.rows[0]?.receipt, {
      revision: bundle.catalog.revision,
      catalogDigest: bundle.catalog.digest,
      recipes: bundle.recipes.length,
      schemas: bundle.schemas.length,
      steps: bundle.recipes.reduce((sum, recipe) => sum + recipe.steps.length, 0),
      templates: bundle.recipes.reduce((sum, recipe) => sum + recipe.templates.length, 0),
    });
    await client.query("commit");
    transactionOpen = false;
    process.stdout.write(`${JSON.stringify({ projectRef: target.projectRef,
      catalogRevision: bundle.catalog.revision, catalogDigest: bundle.catalog.digest,
      status: receipt.status, reviewEventId: receipt.reviewEventId, activated: false,
      approvedRecipes: bundle.recipes.length, approvedSchemas: bundle.schemas.length,
      strictTls: true, secretOutput: false })}\n`);
  } finally {
    if (transactionOpen) await client.query("rollback").catch(() => undefined);
    if (connected) await client.end().catch(() => undefined);
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`${safeError(error)}\n`);
  process.exitCode = 1;
});
