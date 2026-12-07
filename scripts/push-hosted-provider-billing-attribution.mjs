import { readFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import pg from "pg";

const { Client } = pg;
const REF = "moikmkmowvizespxikas";
const VERSION = "20261130000001";
const NAME = `${VERSION}_provider_billing_attribution_owner_attestation.sql`;
const MIGRATION = `supabase/migrations/${NAME}`;
const CACHE = "C:\\Users\\jisum\\Documents\\Codex\\_noitra-codex-cache\\supabase";
const LIST = "private.get_provider_billing_attributions_for_owner_v1(uuid,uuid)";
const ATTEST = "private.attest_provider_billing_attribution_for_owner_v1(uuid,uuid,jsonb)";
const REVOKE = "private.revoke_provider_billing_attribution_for_owner_v1(uuid,uuid,uuid,text)";
function fail(code) { throw new Error(code); }

function splitSql(source) {
  const statements = [];
  let start = 0, index = 0, quote = "", dollar = "", lineComment = false, blockDepth = 0;
  while (index < source.length) {
    const char = source[index], next = source[index + 1];
    if (lineComment) { if (char === "\n") lineComment = false; index += 1; continue; }
    if (blockDepth) {
      if (char === "/" && next === "*") { blockDepth += 1; index += 2; continue; }
      if (char === "*" && next === "/") { blockDepth -= 1; index += 2; continue; }
      index += 1; continue;
    }
    if (dollar) { if (source.startsWith(dollar, index)) { index += dollar.length; dollar = ""; } else index += 1; continue; }
    if (quote) {
      if (char === quote && next === quote) { index += 2; continue; }
      if (char === quote) quote = "";
      index += 1; continue;
    }
    if (char === "-" && next === "-") { lineComment = true; index += 2; continue; }
    if (char === "/" && next === "*") { blockDepth = 1; index += 2; continue; }
    if (char === "'" || char === '"') { quote = char; index += 1; continue; }
    if (char === "$") {
      const tag = source.slice(index).match(/^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/u)?.[0];
      if (tag) { dollar = tag; index += tag.length; continue; }
    }
    if (char === ";") { const statement = source.slice(start, index + 1).trim(); if (statement) statements.push(statement); start = index + 1; }
    index += 1;
  }
  const tail = source.slice(start).trim();
  if (tail) statements.push(tail);
  if (quote || dollar || blockDepth) fail("MIGRATION_LEXICAL_BOUNDARY_INVALID");
  return statements;
}

function target() {
  if (process.env.SUPABASE_PROJECT_REF !== REF || process.env.NOITRA_HOSTED_PROJECT_REF !== REF) {
    fail("HOSTED_PROJECT_CONFIRMATION_MISMATCH");
  }
  const connectionString = process.env.SUPABASE_DB_ADMIN_URL;
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (!connectionString || !caFile) fail("HOSTED_DB_CONFIGURATION_REQUIRED");
  const url = new URL(connectionString);
  const username = decodeURIComponent(url.username).toLowerCase();
  if ((url.protocol !== "postgres:" && url.protocol !== "postgresql:") || url.pathname !== "/postgres"
    || !(url.hostname === `db.${REF}.supabase.co`
      || (url.hostname.endsWith(".pooler.supabase.com") && username === `postgres.${REF}` && url.port === "5432"))) {
    fail("DATABASE_URL_TARGET_INVALID");
  }
  return { connectionString, caFile };
}

function runCli(args, connectionString) {
  const result = spawnSync(process.execPath, [resolve("node_modules/supabase/dist/supabase.js"), ...args,
    "--workdir", process.cwd(), "--db-url", connectionString, "--skip-vault", "--yes"], {
    cwd: process.cwd(), encoding: "utf8", timeout: 120_000, windowsHide: true,
    env: { ...process.env, SUPABASE_TELEMETRY_DISABLED: "1", SUPABASE_NO_UPDATE_NOTIFIER: "1", SUPABASE_HOME: CACHE },
  });
  if (result.error || result.status !== 0) fail(args.includes("--dry-run") ? "SUPABASE_DRY_RUN_FAILED" : "SUPABASE_PUSH_FAILED");
  const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  const migrations = [...new Set(output.match(/\b\d{14}_[a-z0-9_-]+\.sql\b/giu) ?? [])];
  if (migrations.length !== 1 || migrations[0] !== NAME) fail("UNEXPECTED_MIGRATION_SET");
}

function assertAllTrue(row, code) {
  if (!row || Object.values(row).some((value) => value !== true)) fail(code);
}

async function main() {
  const { connectionString, caFile } = target();
  const ca = await readFile(caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) fail("DATABASE_CA_CERTIFICATE_INVALID");
  const source = await readFile(MIGRATION, "utf8");
  const statements = splitSql(source);
  if (statements.length < 8 || !/\bbegin;\s*$/iu.test(statements[0]) || !/\bcommit;$/iu.test(statements.at(-1))) {
    fail("MIGRATION_SHAPE_INVALID");
  }

  const client = new Client({ connectionString, ssl: { ca, rejectUnauthorized: true }, connectionTimeoutMillis: 10_000,
    application_name: "noitra-provider-billing-attribution-rollback-qualification" });
  let connected = false, transaction = false;
  try {
    await client.connect(); connected = true;
    const baseline = (await client.query(`select current_user as role,current_setting('server_version') as server_version,
      (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
      to_regclass('private.provider_billing_attributions') is null as table_missing,
      to_regprocedure($1) is null as list_missing,to_regprocedure($2) is null as attest_missing,
      to_regprocedure($3) is null as revoke_missing`, [LIST, ATTEST, REVOKE])).rows[0];
    if (!baseline || baseline.role !== "postgres" || Number(String(baseline.server_version).split(".",1)[0]) !== 17
      || Number(baseline.migration_count) !== 205 || baseline.latest_version !== "20261129000005"
      || baseline.table_missing !== true || baseline.list_missing !== true
      || baseline.attest_missing !== true || baseline.revoke_missing !== true) fail("HOSTED_BASELINE_MISMATCH");

    await client.query("begin isolation level serializable"); transaction = true;
    await client.query("set local lock_timeout='5s'; set local statement_timeout='30s'; set local idle_in_transaction_session_timeout='60s'");
    for (const statement of statements.slice(1, -1)) await client.query(statement);

    const boundary = (await client.query(`select
      (select pg_catalog.pg_get_userbyid(p.proowner)='noitra_rpc_owner' from pg_catalog.pg_proc p where p.oid=to_regprocedure($1)) as list_owner,
      (select pg_catalog.pg_get_userbyid(p.proowner)='noitra_rpc_owner' from pg_catalog.pg_proc p where p.oid=to_regprocedure($2)) as attest_owner,
      (select pg_catalog.pg_get_userbyid(p.proowner)='noitra_rpc_owner' from pg_catalog.pg_proc p where p.oid=to_regprocedure($3)) as revoke_owner,
      has_function_privilege('noitra_web',$1,'EXECUTE') as web_list,
      has_function_privilege('noitra_web',$2,'EXECUTE') as web_attest,
      has_function_privilege('noitra_web',$3,'EXECUTE') as web_revoke,
      not has_function_privilege('noitra_worker',$1,'EXECUTE') as worker_denied,
      not has_function_privilege('authenticated',$1,'EXECUTE') as authenticated_denied,
      not has_function_privilege('anon',$1,'EXECUTE') as anon_denied,
      not has_table_privilege('noitra_web','private.provider_billing_attributions','SELECT') as web_table_denied,
      (select relrowsecurity from pg_catalog.pg_class where oid='private.provider_billing_attributions'::regclass) as rls_enabled,
      exists(select 1 from pg_catalog.pg_trigger t where t.tgrelid='private.provider_billing_attributions'::regclass
        and t.tgname='provider_billing_attributions_append_only' and t.tgenabled='O') as row_append_only,
      exists(select 1 from pg_catalog.pg_trigger t where t.tgrelid='private.provider_billing_attribution_events'::regclass
        and t.tgname='provider_billing_attribution_events_append_only' and t.tgenabled='O') as event_append_only`,
      [LIST, ATTEST, REVOKE])).rows[0];
    assertAllTrue(boundary, "FUNCTION_PRIVILEGE_OR_APPEND_ONLY_BOUNDARY_FAILED");

    const owner = (await client.query(`select m.user_id,m.workspace_id from public.memberships m
      join public.workspaces w on w.id=m.workspace_id join auth.users u on u.id=m.user_id
      where m.role='owner' and m.state='active' and w.state='active' and u.email_confirmed_at is not null
      order by m.created_at limit 1`)).rows[0];
    if (!owner) fail("ACTIVE_CONFIRMED_OWNER_NOT_FOUND");
    const handleId = (await client.query(`insert into public.credential_handles(
      workspace_id,id,owner_id,provider_id,secret_ref,epoch,state,allowed_data_classes)
      values($1::uuid,gen_random_uuid(),$2::uuid,'openai','qualification-only-not-a-secret',1,'active',array['workspace_private'])
      returning id`, [owner.workspace_id, owner.user_id])).rows[0]?.id;
    if (!handleId) fail("ROLLBACK_CREDENTIAL_SETUP_FAILED");
    const attributionId = (await client.query("select gen_random_uuid() as id")).rows[0].id;
    const request = { schemaVersion:1, attributionId, credentialHandleId:handleId, credentialEpoch:"1",
      billingAccountRef:"qualification-account", providerScopeKind:"organization", providerScopeRef:"qualification-org",
      confirmation:"I_CONFIRM_PROVIDER_BILLING_ACCOUNT_OWNERSHIP" };

    const listed = (await client.query("select private.get_provider_billing_attributions_for_owner_v1($1::uuid,$2::uuid) as value",
      [owner.user_id, owner.workspace_id])).rows[0]?.value;
    if (listed?.canManage !== true || listed?.settlementEligible !== false
      || listed.credentialHandles?.length !== 1 || listed.credentialHandles[0]?.credentialHandleId !== handleId
      || listed.attributions?.length !== 0) fail("OWNER_ATTRIBUTION_LIST_INVALID");
    const created = (await client.query("select private.attest_provider_billing_attribution_for_owner_v1($1::uuid,$2::uuid,$3::jsonb) as value",
      [owner.user_id, owner.workspace_id, JSON.stringify(request)])).rows[0]?.value;
    if (created?.attributionId !== attributionId || created?.replayed !== false || created?.settlementEligible !== false
      || created?.assertionKind !== "workspace_owner_attestation") fail("OWNER_ATTRIBUTION_RECEIPT_INVALID");
    const replayed = (await client.query("select private.attest_provider_billing_attribution_for_owner_v1($1::uuid,$2::uuid,$3::jsonb) as value",
      [owner.user_id, owner.workspace_id, JSON.stringify(request)])).rows[0]?.value;
    if (replayed?.attributionId !== attributionId || replayed?.replayed !== true) fail("ATTRIBUTION_IDEMPOTENCY_INVALID");

    await client.query("savepoint duplicate_active_mapping");
    let duplicateDenied = false;
    try {
      const duplicate = { ...request, attributionId: (await client.query("select gen_random_uuid() as id")).rows[0].id };
      await client.query("select private.attest_provider_billing_attribution_for_owner_v1($1::uuid,$2::uuid,$3::jsonb)",
        [owner.user_id, owner.workspace_id, JSON.stringify(duplicate)]);
    } catch (error) { duplicateDenied = error instanceof Error && error.message.includes("PROVIDER_BILLING_ATTRIBUTION_EXISTS"); }
    await client.query("rollback to savepoint duplicate_active_mapping");
    if (!duplicateDenied) fail("DUPLICATE_ACTIVE_ATTRIBUTION_NOT_DENIED");

    await client.query("savepoint nonowner_mapping");
    let nonownerDenied = false;
    try {
      await client.query("select private.attest_provider_billing_attribution_for_owner_v1($1::uuid,$2::uuid,$3::jsonb)",
        ["aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", owner.workspace_id, JSON.stringify({ ...request, attributionId: (await client.query("select gen_random_uuid() as id")).rows[0].id })]);
    } catch (error) { nonownerDenied = error instanceof Error && error.message.includes("PROVIDER_BILLING_ATTRIBUTION_FORBIDDEN"); }
    await client.query("rollback to savepoint nonowner_mapping");
    if (!nonownerDenied) fail("NONOWNER_ATTRIBUTION_NOT_DENIED");

    const revoked = (await client.query(`select private.revoke_provider_billing_attribution_for_owner_v1(
      $1::uuid,$2::uuid,$3::uuid,$4::text) as value`, [owner.user_id, owner.workspace_id, attributionId,
      "REVOKE_PROVIDER_BILLING_ATTRIBUTION"])).rows[0]?.value;
    if (revoked?.state !== "revoked" || revoked?.replayed !== false || revoked?.settlementEligible !== false) {
      fail("ATTRIBUTION_REVOCATION_INVALID");
    }
    const afterRevoke = (await client.query("select private.get_provider_billing_attributions_for_owner_v1($1::uuid,$2::uuid) as value",
      [owner.user_id, owner.workspace_id])).rows[0]?.value;
    if (afterRevoke?.attributions?.length !== 1 || afterRevoke.attributions[0]?.state !== "revoked") {
      fail("REVOKED_ATTRIBUTION_HISTORY_INVALID");
    }

    await client.query("rollback"); transaction = false;
  } finally {
    if (connected && transaction) await client.query("rollback").catch(() => {});
    if (connected) await client.end();
  }

  const verify = new Client({ connectionString, ssl: { ca, rejectUnauthorized: true }, connectionTimeoutMillis: 10_000,
    application_name: "noitra-provider-billing-attribution-rollback-postcheck" });
  try {
    await verify.connect();
    const after = (await verify.query(`select (select count(*)::integer from supabase_migrations.schema_migrations) as count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest,
      to_regclass('private.provider_billing_attributions') is null as table_missing,
      to_regprocedure($1) is null as list_missing`, [LIST])).rows[0];
    if (Number(after?.count) !== 205 || after?.latest !== "20261129000005"
      || after?.table_missing !== true || after?.list_missing !== true) fail("ROLLBACK_POSTCHECK_FAILED");
  } finally { await verify.end(); }

  runCli(["db", "push", "--dry-run"], connectionString);
  runCli(["db", "push"], connectionString);

  const final = new Client({ connectionString, ssl: { ca, rejectUnauthorized: true }, connectionTimeoutMillis: 10_000,
    application_name: "noitra-provider-billing-attribution-hosted-postcheck" });
  try {
    await final.connect();
    const state = (await final.query(`select current_user as role,
      (select count(*)::integer from supabase_migrations.schema_migrations) as count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest,
      to_regclass('private.provider_billing_attributions') is not null as table_present,
      to_regprocedure($1) is not null as list_present,to_regprocedure($2) is not null as attest_present,
      to_regprocedure($3) is not null as revoke_present,
      not has_table_privilege('noitra_web','private.provider_billing_attributions','SELECT') as web_table_denied,
      not has_function_privilege('noitra_worker',$1,'EXECUTE') as worker_denied`, [LIST, ATTEST, REVOKE])).rows[0];
    if (!state || state.role !== "postgres" || Number(state.count) !== 206 || state.latest !== VERSION
      || state.table_present !== true || state.list_present !== true || state.attest_present !== true
      || state.revoke_present !== true || state.web_table_denied !== true || state.worker_denied !== true) {
      fail("HOSTED_POSTCHECK_FAILED");
    }
  } finally { await final.end(); }

  process.stdout.write(`${JSON.stringify({ projectRef: REF, migration: NAME, migrationCount: 206,
    rollbackQualification: "passed", ownerOnlyReadAndWrite: true, nonownerDenied: true,
    idempotency: true, duplicateActiveMappingDenied: true, revocationAppendOnly: true,
    settlementEligible: false, strictTls: true, exactSetDryRun: "passed", applied: true,
    transactionRolledBack: true, hostedPostchecks: "passed" })}\n`);
}

main().catch((error) => {
  const sqlState = error && typeof error === "object" && "code" in error && typeof error.code === "string"
    && /^\d{5}$/u.test(error.code) ? error.code : null;
  const code = sqlState ? `POSTGRES_${sqlState}`
    : error instanceof Error && /^[A-Z][A-Z0-9_]{0,100}$/u.test(error.message) ? error.message
      : "PROVIDER_BILLING_ATTRIBUTION_MIGRATION_FAILED";
  process.stderr.write(`${code}\n`);
  process.exitCode = 1;
});
