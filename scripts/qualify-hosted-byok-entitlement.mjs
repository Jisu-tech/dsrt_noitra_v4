import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import pg from "pg";

const { Client } = pg;
const projectRef = "moikmkmowvizespxikas";
const baselineCount = 164;
const baselineVersion = "20261127000001";
const migrationName = "20261127000002_byok_entitlement_issuance.sql";
const signature = "private.issue_byok_credential_entitlement_v1(uuid,uuid,uuid,uuid,uuid,integer)";
let qualificationStage = "start";

function target() {
  const ref = process.env.SUPABASE_PROJECT_REF;
  const confirmedRef = process.argv[2] ?? process.env.NOITRA_HOSTED_PROJECT_REF;
  const databaseUrl = process.env.SUPABASE_DB_ADMIN_URL;
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (ref !== projectRef || confirmedRef !== projectRef) throw new Error("PROJECT_CONFIRMATION_MISMATCH");
  if (!databaseUrl) throw new Error("SUPABASE_DB_ADMIN_URL_REQUIRED");
  if (!caFile) throw new Error("NOITRA_DB_SSL_CA_FILE_REQUIRED");
  const parsed = new URL(databaseUrl);
  const username = decodeURIComponent(parsed.username).toLowerCase();
  const allowedHost = parsed.hostname === `db.${ref}.supabase.co`
    || parsed.hostname.endsWith(".pooler.supabase.com") && username === `postgres.${ref}`;
  if (!["postgres:", "postgresql:"].includes(parsed.protocol) || parsed.pathname !== "/postgres"
    || !allowedHost || parsed.hostname.endsWith(".pooler.supabase.com") && parsed.port !== "5432") {
    throw new Error("DATABASE_URL_PROJECT_REF_MISMATCH");
  }
  return { ref, databaseUrl, caFile };
}

function bodyOf(source) {
  const lines = source.replace(/^\uFEFF/u, "").split(/\r?\n/u);
  const meaningful = lines.map((line, index) => ({ line: line.trim().toLowerCase(), index }))
    .filter(({ line }) => line && !line.startsWith("--"));
  if (meaningful[0]?.line !== "begin;" || meaningful.at(-1)?.line !== "commit;") {
    throw new Error("MIGRATION_BOUNDARY_INVALID");
  }
  lines.splice(meaningful.at(-1).index, 1);
  lines.splice(meaningful[0].index, 1);
  return lines.join("\n");
}

async function main() {
  const { ref, databaseUrl, caFile } = target();
  const ca = await readFile(caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) throw new Error("DATABASE_CA_CERTIFICATE_INVALID");
  const source = await readFile(resolve("supabase/migrations", migrationName), "utf8");
  const client = new Client({ connectionString: databaseUrl, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: "noitra-byok-entitlement-qualification" });
  let connected = false;
  let transaction = false;
  qualificationStage = "connect";
  try {
    await client.connect();
    connected = true;
    const before = await client.query(`select current_database() as db, current_user as role,
      current_setting('server_version') as server_version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as ledger_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as ledger_version,
      to_regprocedure($1) is null as function_absent`, [signature]);
    const baseline = before.rows[0];
    if (baseline.db !== "postgres" || baseline.role !== "postgres"
      || Number(String(baseline.server_version).split(".", 1)[0]) !== 17
      || Number(baseline.ledger_count) !== baselineCount || baseline.ledger_version !== baselineVersion
      || baseline.function_absent !== true) throw new Error("HOSTED_MIGRATION_BASELINE_MISMATCH");

    await client.query("begin");
    transaction = true;
    qualificationStage = "migration";
    await client.query("set local lock_timeout='5s'; set local statement_timeout='90s'; set local idle_in_transaction_session_timeout='120s'");
    await client.query("select pg_advisory_xact_lock(hashtextextended('noitra:hosted:byok-entitlement-qualification',0))");
    await client.query(bodyOf(source));

    qualificationStage = "privilege-check";
    const post = await client.query(`select to_regprocedure($1) is not null as present,
      pg_catalog.pg_get_userbyid(p.proowner) = 'noitra_rpc_owner' as expected_owner,
      has_function_privilege('postgres',$1,'EXECUTE') as admin_execute,
      has_function_privilege('noitra_registry_operator',$1,'EXECUTE') as operator_execute,
      not has_function_privilege('noitra_web',$1,'EXECUTE') as web_denied,
      not has_function_privilege('noitra_worker',$1,'EXECUTE') as worker_denied,
      not has_function_privilege('authenticated',$1,'EXECUTE') as authenticated_denied,
      position('secret_ref' in pg_catalog.pg_get_functiondef(p.oid)) = 0 as no_secret_ref_read
      from pg_catalog.pg_proc p where p.oid=to_regprocedure($1)`, [signature]);
    const access = post.rows[0];
    if (!access || Object.values(access).some((value) => value !== true)) {
      throw new Error("HOSTED_MIGRATION_PRIVILEGE_POSTCONDITION_FAILED");
    }

    qualificationStage = "function-call";
    await client.query(`do $qualification$
      begin
        perform private.issue_byok_credential_entitlement_v1(
          '00000000-0000-4000-8000-000000000001',
          '00000000-0000-4000-8000-000000000002',
          '00000000-0000-4000-8000-000000000003',
          '00000000-0000-4000-8000-000000000004',
          '00000000-0000-4000-8000-000000000005', 300);
        raise exception 'QUALIFIER_EXPECTED_ROUTE_NOT_READY';
      exception when sqlstate 'P0001' then
        if sqlerrm <> 'BYOK_ENTITLEMENT_ROUTE_NOT_READY' then raise; end if;
      end
      $qualification$`);

    qualificationStage = "rollback-check";
    await client.query("reset role");
    const ledger = await client.query(`select current_user as role,
      (select count(*)::integer from supabase_migrations.schema_migrations) as ledger_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as ledger_version`);
    if (ledger.rows[0]?.role !== "postgres" || Number(ledger.rows[0]?.ledger_count) !== baselineCount
      || ledger.rows[0]?.ledger_version !== baselineVersion) throw new Error("HOSTED_MIGRATION_TRANSACTION_STATE_CHANGED");
    await client.query("rollback");
    transaction = false;

    const after = await client.query(`select
      (select count(*)::integer from supabase_migrations.schema_migrations) as ledger_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as ledger_version,
      to_regprocedure($1) is null as function_absent`, [signature]);
    if (Number(after.rows[0]?.ledger_count) !== baselineCount || after.rows[0]?.ledger_version !== baselineVersion
      || after.rows[0]?.function_absent !== true) throw new Error("HOSTED_MIGRATION_ROLLBACK_POSTCONDITION_FAILED");
    process.stdout.write(`${JSON.stringify({ projectRef: ref, serverVersion: baseline.server_version,
      qualifiedMigration: migrationName, functionOwnerAndGrantsVerified: true,
      missingRouteFailsClosed: true, transaction: "rolled_back", ledgerUnchanged: true })}\n`);
  } finally {
    if (transaction) await client.query("rollback").catch(() => undefined);
    if (connected) await client.end().catch(() => undefined);
  }
}

await main().catch((error) => {
  const message = error instanceof Error ? error.message : "HOSTED_MIGRATION_QUALIFICATION_FAILED";
  if (/^[A-Z][A-Z0-9_]{0,100}$/u.test(message)) process.stderr.write(`${message}\n`);
  else {
    const code = typeof error === "object" && error !== null && "code" in error
      && typeof error.code === "string" && /^[A-Z0-9_]{1,32}$/u.test(error.code) ? error.code : null;
    const safe = message.replace(/postgres(?:ql)?:\/\/[^\s]*/giu, "[redacted]")
      .replace(/[^A-Za-z0-9_.: -]/gu, " ").slice(0, 140).trim();
    process.stderr.write(`${code ? `QUALIFICATION_ERROR:${code}` : "HOSTED_MIGRATION_QUALIFICATION_FAILED"}:${qualificationStage}:${safe || "UNKNOWN"}\n`);
  }
  process.exitCode = 1;
});
