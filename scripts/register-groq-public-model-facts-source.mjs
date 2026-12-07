import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { canonicalize } from "../packages/admission/node_modules/json-canonicalize/dist/index.mjs";
import pg from "pg";

const { Client } = pg;
const PROJECT_REF = "moikmkmowvizespxikas";
const MANIFEST_PATH = resolve("docs/registry-sources/groq-public-model-facts-manifest.json");
const REVIEW_PATH = resolve("docs/registry-sources/groq-model-facts-review.md");
const CAPTURE_PATH = "C:\\Users\\jisum\\Documents\\Codex\\_noitra-codex-cache\\groq-public-evidence\\gpt-oss-20b.html";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const DIGEST = /^[0-9a-f]{64}$/u;

function fail(code) { throw new Error(code); }
function parseArgs(args) {
  if (args.length !== 2 || args[0] !== "--workspace-id" || !UUID.test(args[1] ?? "")) fail("WORKSPACE_ID_REQUIRED");
  return args[1];
}
function slotAt(now = new Date()) {
  const hour = Math.floor(now.getUTCHours() / 6) * 6;
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), hour)).toISOString();
}
function databaseTarget() {
  const ref = process.env.SUPABASE_PROJECT_REF;
  const expected = process.env.NOITRA_HOSTED_PROJECT_REF;
  const urlText = process.env.SUPABASE_DB_ADMIN_URL;
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (ref !== PROJECT_REF || expected !== PROJECT_REF || !urlText || !caFile) fail("HOSTED_DATABASE_CONFIGURATION_REQUIRED");
  const url = new URL(urlText);
  const user = decodeURIComponent(url.username).toLowerCase();
  if ((url.protocol !== "postgres:" && url.protocol !== "postgresql:") || url.pathname !== "/postgres"
    || !(url.hostname === `db.${PROJECT_REF}.supabase.co`
      || (url.hostname.endsWith(".pooler.supabase.com") && user === `postgres.${PROJECT_REF}` && url.port === "5432"))) {
    fail("DATABASE_URL_PROJECT_REF_MISMATCH");
  }
  return { urlText, caFile };
}

async function main() {
  const workspaceId = parseArgs(process.argv.slice(2));
  const { urlText, caFile } = databaseTarget();
  const manifest = JSON.parse(await readFile(MANIFEST_PATH, "utf8"));
  const review = await readFile(REVIEW_PATH, "utf8");
  const captureBytes = await readFile(CAPTURE_PATH);
  const capturedDigest = createHash("sha256").update(captureBytes).digest("hex");
  const expectedDigest = review.match(/SHA-256 of the exact response bytes: `([0-9a-f]{64})`/u)?.[1];
  const { manifestDigest, ...manifestBody } = manifest;
  if (manifest.approvalState !== "approved" || manifest.credentialRole !== null
    || manifest.sourceKey !== "groq.public-model-facts" || manifest.host !== "console.groq.com"
    || JSON.stringify(manifest.paths) !== JSON.stringify(["/docs/model/openai/gpt-oss-20b"])
    || manifestDigest !== createHash("sha256").update(canonicalize(manifestBody), "utf8").digest("hex")
    || !DIGEST.test(capturedDigest) || expectedDigest !== capturedDigest) fail("SOURCE_MANIFEST_OR_CAPTURE_MISMATCH");

  const ca = await readFile(caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) fail("DATABASE_CA_CERTIFICATE_INVALID");
  const client = new Client({ connectionString: urlText, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: "noitra-groq-public-source-registration-preflight" });
  let connected = false;
  let actorId;
  try {
    await client.connect(); connected = true;
    const state = await client.query(`select current_database() as db,current_user as role,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as migration_head,
      (select id from public.registry_providers where provider_key='groq') as groq_provider_id,
      (select array_agg(user_id::text order by user_id) from public.memberships
        where workspace_id=$1 and role='owner' and state='active') as owner_ids,
      exists(select 1 from public.workspaces where id=$1 and state='active') as workspace_active,
      to_regclass('public.registry_groq_model_facts_candidates') is not null as candidate_table`, [workspaceId]);
    const row = state.rows[0];
    if (!row || row.db !== "postgres" || row.role !== "postgres" || Number(row.migration_count) !== 261
      || row.migration_head !== "20261206000006" || row.groq_provider_id !== manifest.providerId
      || row.workspace_active !== true || row.candidate_table !== true
      || !Array.isArray(row.owner_ids) || row.owner_ids.length !== 1 || !UUID.test(row.owner_ids[0])) {
      fail("SOURCE_REGISTRATION_PRECONDITION_FAILED");
    }
    actorId = row.owner_ids[0];
  } finally {
    if (connected) await client.end();
  }

  const args = ["scripts/register-registry-source-manifest.mjs", "--manifest", MANIFEST_PATH,
    "--actor-id", actorId, "--reason-code", "OWNER_APPROVED_PUBLIC_DOCS_CAPTURE",
    "--evidence-digest", capturedDigest, "--slot-at", slotAt()];
  const result = execFileSync(process.execPath, args, { cwd: process.cwd(), encoding: "utf8", windowsHide: true,
    timeout: 90_000, maxBuffer: 1024 * 1024, env: process.env });
  process.stdout.write(result);
}

main().catch((error) => {
  const message = error instanceof Error && /^[A-Z][A-Z0-9_]{0,100}$/u.test(error.message)
    ? error.message : typeof error === "object" && error !== null && "code" in error
      && typeof error.code === "string" && /^\d{5}$/u.test(error.code) ? error.code : "REGISTRY_SOURCE_REGISTRATION_FAILED";
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
});
