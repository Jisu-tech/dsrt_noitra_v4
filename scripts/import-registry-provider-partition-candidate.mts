import { createHash } from "node:crypto";
import { open, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { canonicalJson } from "../packages/admission/src/canonical.js";
import { createRegistryProviderPartitionCandidateBundleV1 } from "../packages/registry/src/index.js";

const { Client } = pg;
const CONFIRMATION = "I_AUTHORIZE_EXACT_MODEL_CANDIDATE_IMPORT";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const DIGEST = /^[0-9a-f]{64}$/u;
const MAX_BUNDLE_BYTES = 16 * 1024 * 1024;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

type Options = {
  bundlePath: string;
  workspaceId: string;
  actorId: string;
  syncJobId: string;
  scanFence: string;
  sourceManifestId: string;
  reasonCode: string;
  confirmation: string;
};

function fail(code: string): never { throw new Error(code); }

function parseArgs(args: string[]): Options | { help: true } {
  if (args.length === 1 && args[0] === "--help") return { help: true };
  if (args.length < 16 || args.length % 2 !== 0) fail("ARGUMENTS_REQUIRED");
  const allowed = new Set(["--bundle", "--workspace-id", "--actor-id", "--sync-job-id", "--scan-fence",
    "--source-manifest-id", "--reason-code", "--confirmation"]);
  const values = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i]; const value = args[i + 1];
    if (!key || !allowed.has(key) || values.has(key) || !value || value.startsWith("--")) fail("ARGUMENTS_INVALID");
    values.set(key, value);
  }
  const bundlePath = values.get("--bundle");
  const workspaceId = values.get("--workspace-id");
  const actorId = values.get("--actor-id");
  const syncJobId = values.get("--sync-job-id");
  const scanFence = values.get("--scan-fence");
  const sourceManifestId = values.get("--source-manifest-id");
  const reasonCode = values.get("--reason-code");
  const confirmation = values.get("--confirmation");
  if (!bundlePath || !path.isAbsolute(bundlePath)) fail("BUNDLE_PATH_MUST_BE_ABSOLUTE");
  for (const value of [workspaceId, actorId, syncJobId, sourceManifestId]) {
    if (!value || !UUID.test(value)) fail("IDENTIFIER_INVALID");
  }
  if (!scanFence || !/^[1-9][0-9]{0,18}$/u.test(scanFence) || BigInt(scanFence) > 9_223_372_036_854_775_807n) {
    fail("SCAN_FENCE_INVALID");
  }
  if (!reasonCode || !/^[A-Z][A-Z0-9_]{0,63}$/u.test(reasonCode)) fail("REASON_CODE_INVALID");
  if (confirmation !== CONFIRMATION) fail("EXACT_MODEL_IMPORT_CONFIRMATION_REQUIRED");
  return { bundlePath: path.resolve(bundlePath), workspaceId: workspaceId!, actorId: actorId!,
    syncJobId: syncJobId!, scanFence: scanFence!, sourceManifestId: sourceManifestId!, reasonCode: reasonCode!, confirmation };
}

function validateTarget(): { projectRef: string; databaseUrl: string; caFile: string } {
  const projectRef = process.env.SUPABASE_PROJECT_REF;
  if (!projectRef || !/^[a-z0-9]{20}$/u.test(projectRef) || process.env.NOITRA_HOSTED_PROJECT_REF !== projectRef) {
    fail("PROJECT_CONFIRMATION_MISMATCH");
  }
  const databaseUrl = process.env.REGISTRY_OPERATOR_DATABASE_URL;
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (!databaseUrl || !caFile) fail("RESTRICTED_OPERATOR_DATABASE_CONFIGURATION_REQUIRED");
  const url = new URL(databaseUrl);
  const username = decodeURIComponent(url.username).toLowerCase();
  const direct = url.hostname === `db.${projectRef}.supabase.co` && username === "noitra_registry_operator_login";
  const pooler = url.hostname.endsWith(".pooler.supabase.com")
    && username === `noitra_registry_operator_login.${projectRef}` && url.port === "5432";
  if (!(url.protocol === "postgres:" || url.protocol === "postgresql:") || url.pathname !== "/postgres" || !(direct || pooler)) {
    fail("DATABASE_URL_PROJECT_REF_MISMATCH");
  }
  return { projectRef, databaseUrl, caFile };
}

function validateReceipt(value: unknown, expected: { bundleDigest: string; routeCount: number }): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail("IMPORT_RECEIPT_INVALID");
  const receipt = value as Record<string, unknown>;
  if (receipt.schemaVersion !== 1 || !["imported", "already_imported"].includes(String(receipt.status))
    || !UUID.test(String(receipt.importId)) || !UUID.test(String(receipt.partitionId))
    || receipt.bundleDigest !== expected.bundleDigest || receipt.routeAuthority !== "candidate_only_no_route_authority"
    || receipt.published !== false || receipt.routeCandidateCount !== expected.routeCount) fail("IMPORT_RECEIPT_INVALID");
  return receipt;
}

async function readBoundedBundle(filePath: string): Promise<{ input: Record<string, unknown>; bytes: Buffer }> {
  const relative = path.relative(ROOT, filePath);
  if (relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))) fail("BUNDLE_MUST_BE_OUTSIDE_REPOSITORY");
  const resolved = await realpath(filePath);
  const resolvedRelative = path.relative(ROOT, resolved);
  if (resolvedRelative === "" || (!resolvedRelative.startsWith("..") && !path.isAbsolute(resolvedRelative))) {
    fail("BUNDLE_MUST_BE_OUTSIDE_REPOSITORY");
  }
  const fileStat = await stat(resolved);
  if (!fileStat.isFile() || fileStat.size < 1 || fileStat.size > MAX_BUNDLE_BYTES) fail("BUNDLE_SIZE_INVALID");
  const file = await open(resolved, "r");
  try {
    const buffer = Buffer.alloc(fileStat.size);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
    if (bytesRead !== fileStat.size) fail("BUNDLE_READ_INCOMPLETE");
    let parsed: unknown;
    try { parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer)); }
    catch { fail("BUNDLE_JSON_INVALID"); }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) fail("BUNDLE_JSON_INVALID");
    return { input: parsed as Record<string, unknown>, bytes: buffer };
  } finally {
    await file.close();
  }
}

function safeError(error: unknown): string {
  if (error instanceof Error && /^[A-Z][A-Z0-9_]{0,100}$/u.test(error.message)) return error.message;
  if (typeof error === "object" && error !== null && "code" in error
    && typeof error.code === "string" && /^\d{5}$/u.test(error.code)) return error.code;
  return "REGISTRY_PARTITION_CANDIDATE_IMPORT_FAILED";
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  if ("help" in options) {
    process.stdout.write("Usage: pnpm registry:import-partition-candidate -- <options>\n"
      + "Requires an absolute one-model bundle, the active owner's fresh verified BYOK model request, and a completed source scan.\n"
      + "It writes candidate revisions only. It does not approve endpoint/route facts, publish a catalog, or authorize model sends.\n");
    return;
  }
  const { input } = await readBoundedBundle(options.bundlePath);
  const structural = createRegistryProviderPartitionCandidateBundleV1(input);
  if (!structural.ok) fail(`CANDIDATE_BUNDLE_${structural.reason}`);
  const bundleDigest = createHash("sha256").update(canonicalJson(input), "utf8").digest("hex");
  const canonicalBundle = Buffer.from(canonicalJson(input), "utf8");
  const chargeRulesCanonical: Record<string, string> = {};
  for (const route of input.routeCandidates as Array<{ tariff: { id: string }; chargeRules: Record<string, unknown> }>) {
    const { digest: _digest, ...body } = route.chargeRules;
    chargeRulesCanonical[route.tariff.id] = canonicalJson(body);
  }

  const target = validateTarget();
  const ca = await import("node:fs/promises").then(({ readFile }) => readFile(target.caFile, "utf8"));
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) fail("DATABASE_CA_CERTIFICATE_INVALID");
  const client = new Client({ connectionString: target.databaseUrl, ssl: { ca, rejectUnauthorized: true },
    application_name: "noitra-registry-candidate-import", connectionTimeoutMillis: 10_000 });
  let connected = false; let transactionOpen = false;
  try {
    await client.connect(); connected = true;
    const identity = await client.query("select current_database() as db,current_user as role,current_setting('server_version_num')::int as version");
    const row = identity.rows[0];
    const expectedRole = `noitra_registry_operator_login.${target.projectRef}`;
    if (row?.db !== "postgres" || !["noitra_registry_operator_login", expectedRole].includes(row.role)
      || Number(row.version) < 170000) fail("HOSTED_POSTGRES_17_OPERATOR_CONNECTION_REQUIRED");
    await client.query("begin"); transactionOpen = true;
    await client.query("set transaction isolation level serializable");
    await client.query("set local lock_timeout='5s'; set local statement_timeout='60s'");
    const result = await client.query(
      "select private.import_registry_provider_partition_candidate_v1($1::uuid,$2::uuid,$3::uuid,$4::bigint,$5::uuid,$6::jsonb,$7::bytea,$8::jsonb,$9::text,$10::text) as receipt",
      [options.workspaceId, options.actorId, options.syncJobId, options.scanFence, options.sourceManifestId,
        JSON.stringify(input), canonicalBundle, JSON.stringify(chargeRulesCanonical), bundleDigest, options.reasonCode],
    );
    const receipt = validateReceipt(result.rows[0]?.receipt, {
      bundleDigest, routeCount: structural.bundle.routeCandidateCount,
    });
    await client.query("commit"); transactionOpen = false;
    process.stdout.write(`${JSON.stringify({ projectRef: target.projectRef, status: receipt.status,
      providerId: receipt.providerId, syncJobId: receipt.syncJobId, scanFence: receipt.scanFence,
      importId: receipt.importId, partitionId: receipt.partitionId,
      expectedModelCount: receipt.expectedModelCount, routeCandidateCount: receipt.routeCandidateCount,
      routeAuthority: receipt.routeAuthority, published: receipt.published, strictTls: true })}\n`);
  } finally {
    if (transactionOpen) await client.query("rollback").catch(() => undefined);
    if (connected) await client.end().catch(() => undefined);
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`${safeError(error)}\n`);
  process.exitCode = 1;
});
