import { mkdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import pg from "pg";

const { Client } = pg;
const REF = "moikmkmowvizespxikas";
const DEFAULT_MIGRATION = "20261127000006_registry_capture_catalog_publication.sql";
const ALLOWED_MIGRATIONS = new Map([
  ["20261127000006_registry_capture_catalog_publication.sql", 169],
  ["20261127000007_registry_publication_review_leases.sql", 170],
  ["20261127000008_registry_publication_legacy_rpc_revocation.sql", 171],
]);
const MIGRATION = process.argv[3] ?? DEFAULT_MIGRATION;
const EXPECTED_COUNT = ALLOWED_MIGRATIONS.get(MIGRATION);
const VERSION = MIGRATION.slice(0, 14);
const CACHE = "C:\\Users\\jisum\\Documents\\Codex\\_noitra-codex-cache\\supabase";
const SIGNATURE = "private.publish_registry_capture_catalog_v1(uuid,uuid,bigint,text,bigint,text,timestamptz,uuid,uuid[])";

function config() {
  const ref = process.env.SUPABASE_PROJECT_REF;
  const confirmation = process.argv[2] ?? process.env.NOITRA_HOSTED_PROJECT_REF;
  const urlText = process.env.SUPABASE_DB_ADMIN_URL;
  if (ref !== REF || confirmation !== REF) throw new Error("PROJECT_CONFIRMATION_MISMATCH");
  if (!urlText) throw new Error("SUPABASE_DB_ADMIN_URL_REQUIRED");
  const url = new URL(urlText);
  const username = decodeURIComponent(url.username).toLowerCase();
  if ((url.protocol !== "postgres:" && url.protocol !== "postgresql:") || url.pathname !== "/postgres"
    || !(url.hostname === `db.${ref}.supabase.co` || (url.hostname.endsWith(".pooler.supabase.com")
      && username === `postgres.${ref}` && url.port === "5432"))) throw new Error("DATABASE_URL_PROJECT_REF_MISMATCH");
  return { ref, urlText };
}

function cli(args, urlText) {
  const result = spawnSync(process.execPath, [resolve("node_modules/supabase/dist/supabase.js"), ...args,
    "--workdir", process.cwd(), "--db-url", urlText, "--skip-vault", "--yes"],
    { cwd: process.cwd(), encoding: "utf8", timeout: 120_000, windowsHide: true,
      env: { ...process.env, SUPABASE_TELEMETRY_DISABLED: "1", SUPABASE_NO_UPDATE_NOTIFIER: "1", SUPABASE_HOME: CACHE } });
  if (result.error) throw new Error("SUPABASE_CLI_START_FAILED");
  const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  if (result.status !== 0) {
    const password = new URL(urlText).password;
    let safe = output.replace(/postgres(?:ql)?:\/\/[^\s]*/giu, "[redacted]").replaceAll(urlText, "[redacted]");
    if (password) safe = safe.replaceAll(password, "[redacted]").replaceAll(decodeURIComponent(password), "[redacted]");
    const detail = safe.replace(/[^A-Za-z0-9_.: /-]/gu, " ").split(/\r?\n/u).map((line) => line.trim())
      .filter(Boolean).slice(-3).join(" ").slice(0, 180);
    throw new Error(`${args.includes("--dry-run") ? "SUPABASE_DRY_RUN_FAILED" : "SUPABASE_PUSH_FAILED"}${detail ? `:${detail}` : ""}`);
  }
  const found = [...new Set(output.match(/\b\d{14}_[a-z0-9_-]+\.sql\b/giu) ?? [])];
  if (found.length !== 1 || found[0] !== MIGRATION) throw new Error("UNEXPECTED_MIGRATION_SET");
}

async function verify(ref, urlText) {
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (!caFile) throw new Error("NOITRA_DB_SSL_CA_FILE_REQUIRED");
  const ca = await readFile(caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) throw new Error("DATABASE_CA_CERTIFICATE_INVALID");
  const client = new Client({ connectionString: urlText, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: "noitra-registry-catalog-publication-post-push-check" });
  let connected = false;
  try {
    await client.connect(); connected = true;
    const result = await client.query(`select current_database() as db,current_user as role,current_setting('server_version') as server_version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as ledger_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_migration,
      (select pg_catalog.pg_get_userbyid(p.proowner) from pg_catalog.pg_proc p where p.oid=to_regprocedure($1)) as function_owner,
      to_regprocedure($1) is not null as function_present,
      has_function_privilege('noitra_registry_publisher',$1,'EXECUTE') as publisher_allowed,
      not has_function_privilege('noitra_registry_scanner',$1,'EXECUTE') as scanner_denied,
      not has_function_privilege('noitra_worker',$1,'EXECUTE') as worker_denied,
      not has_function_privilege('noitra_web',$1,'EXECUTE') as web_denied,
      not has_function_privilege('noitra_registry_operator',$1,'EXECUTE') as operator_denied,
      not has_function_privilege('authenticated',$1,'EXECUTE') as authenticated_denied,
      not has_function_privilege('public',$1,'EXECUTE') as public_denied,
      exists(select 1 from supabase_migrations.schema_migrations where version=$2) as migration_applied`, [SIGNATURE, VERSION]);
    const row = result.rows[0];
    const checks = ["function_present", "publisher_allowed", "scanner_denied", "worker_denied", "web_denied", "operator_denied", "authenticated_denied", "public_denied", "migration_applied"];
    if (row.db !== "postgres" || row.role !== "postgres" || Number(String(row.server_version).split(".", 1)[0]) !== 17
      || Number(row.ledger_count) !== EXPECTED_COUNT || row.latest_migration !== VERSION || row.function_owner !== "noitra_rpc_owner"
      || checks.some((key) => row[key] !== true)) throw new Error("HOSTED_MIGRATION_POSTCONDITION_FAILED");
    if (MIGRATION === "20261127000007_registry_publication_review_leases.sql") {
      const review = await client.query(`select
        to_regclass('public.registry_publication_reviews') is not null as review_table,
        (select pg_catalog.pg_get_userbyid(p.proowner) from pg_catalog.pg_proc p where p.oid=to_regprocedure($1)) as review_owner,
        has_function_privilege('noitra_registry_operator',$1,'EXECUTE') as operator_review,
        not has_function_privilege('noitra_registry_publisher',$1,'EXECUTE') as publisher_denied_review,
        not has_function_privilege('noitra_worker',$1,'EXECUTE') as worker_denied_review,
        not has_function_privilege('authenticated',$1,'EXECUTE') as authenticated_denied_review,
        has_function_privilege('noitra_registry_publisher',$2,'EXECUTE') as publisher_claim,
        not has_function_privilege('noitra_worker',$2,'EXECUTE') as worker_denied_claim,
        not has_function_privilege('noitra_registry_operator',$2,'EXECUTE') as operator_denied_claim,
        has_function_privilege('noitra_registry_publisher',$3,'EXECUTE') as publisher_renew,
        has_function_privilege('noitra_registry_publisher',$4,'EXECUTE') as publisher_read,
        has_function_privilege('noitra_registry_publisher',$5,'EXECUTE') as publisher_fail,
        exists(select 1 from pg_catalog.pg_trigger where tgname='registry_publications_review_gate' and not tgisinternal) as publication_review_gate`,
        ["private.review_registry_publication_candidate_v1(uuid,text,bigint,text,timestamptz,uuid,uuid[],text,uuid,text)",
          "private.claim_registry_publication_job_v1(uuid,integer)",
          "private.renew_registry_publication_job_v1(uuid,uuid,bigint,integer)",
          "private.read_registry_publication_review_v1(uuid,uuid,bigint)",
          "private.fail_registry_publication_job_v1(uuid,uuid,bigint,text,integer)"]);
      const reviewRow = review.rows[0];
      const reviewChecks = ["review_table", "operator_review", "publisher_denied_review", "worker_denied_review",
        "authenticated_denied_review", "publisher_claim", "worker_denied_claim", "operator_denied_claim",
        "publisher_renew", "publisher_read", "publisher_fail", "publication_review_gate"];
      if (reviewRow.review_owner !== "noitra_rpc_owner" || reviewChecks.some((key) => reviewRow[key] !== true)) {
        throw new Error("HOSTED_PUBLICATION_REVIEW_POSTCONDITION_FAILED");
      }
    }
    if (MIGRATION === "20261127000008_registry_publication_legacy_rpc_revocation.sql") {
      const legacy = await client.query(`select
        to_regprocedure($1) is not null as function_present,
        not has_function_privilege('noitra_registry_publisher',$1,'EXECUTE') as publisher_denied,
        not has_function_privilege('noitra_registry_operator',$1,'EXECUTE') as operator_denied,
        not has_function_privilege('noitra_worker',$1,'EXECUTE') as worker_denied,
        not has_function_privilege('noitra_web',$1,'EXECUTE') as web_denied,
        not has_function_privilege('authenticated',$1,'EXECUTE') as authenticated_denied,
        not has_function_privilege('public',$1,'EXECUTE') as public_denied`,
        ["private.publish_registry_catalog(text,bigint,text,text,timestamptz,uuid,uuid,uuid,bigint,uuid,uuid[])"]);
      const legacyRow = legacy.rows[0];
      if (Object.values(legacyRow).some((value) => value !== true)) {
        throw new Error("HOSTED_LEGACY_PUBLICATION_RPC_REVOCATION_FAILED");
      }
    }
    return { projectRef: ref, serverVersion: row.server_version, migrationCount: Number(row.ledger_count),
      migrationApplied: true, publisherOnlyExecutionGrant: true };
  } finally { if (connected) await client.end(); }
}

async function main() {
  if (EXPECTED_COUNT === undefined) throw new Error("MIGRATION_NOT_ALLOWED");
  const { ref, urlText } = config();
  await readFile(resolve("node_modules/supabase/dist/supabase.js"));
  await mkdir(CACHE, { recursive: true });
  cli(["db", "push", "--dry-run"], urlText);
  cli(["db", "push"], urlText);
  process.stdout.write(`${JSON.stringify(await verify(ref, urlText))}\n`);
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : "HOSTED_REGISTRY_PUBLICATION_PUSH_FAILED";
  process.stderr.write(`${/^[A-Z][A-Z0-9_]{0,100}(?::[A-Za-z0-9_.: /-]{0,180})?$/u.test(message) ? message : "HOSTED_REGISTRY_PUBLICATION_PUSH_FAILED"}\n`);
  process.exitCode = 1;
});
