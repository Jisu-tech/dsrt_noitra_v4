import { mkdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import pg from "pg";

const { Client } = pg;
const REF = "moikmkmowvizespxikas";
const BASELINE_COUNT = 229;
const BASELINE_VERSION = "20261130000024";
const VERSION = "20261130000025";
const NAME = `${VERSION}_mistral_chat_completions_execution_surface.sql`;
const MIGRATION = `supabase/migrations/${NAME}`;
const CACHE = "C:\\Users\\jisum\\Documents\\Codex\\_noitra-codex-cache\\supabase";
const FUNCTIONS = [
  ["private.issue_byok_credential_entitlement_v1(uuid,uuid,uuid,uuid,uuid,integer)", "issue_byok_credential_entitlement_v1", "51fab7c131d12d2e03347ea738bdd2cc73fcea6b56c022e29d7eb103dd874309"],
  ["private.issue_execution_send_permit_with_execution_fit_v2(uuid,uuid,uuid,bigint,uuid,text)", "issue_execution_send_permit_with_execution_fit_v2", "72dda9a25f400115a6f82ea678c96d4974a253cfb7c159d23d79fe94c5c0b24c"],
  ["private.list_byok_execution_route_options(uuid,uuid,uuid)", "list_byok_execution_route_options", "02658830947e019f81292d7ca4099880d055fc6bd1ef828e2901a357740d8652"],
  ["private.read_execution_token_fit_calibration_v2(uuid,uuid,uuid,bigint,jsonb,bytea,text)", "read_execution_token_fit_calibration_v2", "421512381fbced76522c7c688423cf13ac9f778c09e2daf5855efe37967916e0"],
  ["private.read_routing_token_fit_calibration_v2(uuid,uuid,uuid,bigint,jsonb,bytea,text)", "read_routing_token_fit_calibration_v2", "dd9c2b6d7701d408f8d32d0e4c6c91ea880a78bad64876e16f347c7494b0b919"],
  ["private.read_work_byok_baseline_route_source_v1(uuid,uuid,uuid,bigint)", "read_work_byok_baseline_route_source_v1", "008b38d8d06bf2c10b7a2323b00fc97b96fcd6241fbefa16a11a8bf0859f2c1d"],
  ["private.record_execution_attempt_token_fit_v2(uuid,uuid,uuid,bigint,uuid,text,jsonb,text,bytea,jsonb,text,bytea,jsonb,text,bytea,jsonb,bytea)", "record_execution_attempt_token_fit_v2", "115bddaf72097e6b07e362f98ed22a93a4d6be1a53e76ffc3a37a3d5406a3503"],
  ["private.record_execution_token_fit_calibration_sample(uuid,uuid,uuid,bigint,uuid,jsonb,text,bytea,jsonb,text,bytea)", "record_execution_token_fit_calibration_sample", "71ad740f39794f4abd68097286f18212bdf4903a5add13a59f29c6a6cf35e4ce"],
];
let phase = "target_validation";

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
    if (char === ";") {
      const statement = source.slice(start, index + 1).trim();
      if (statement) statements.push(statement);
      start = index + 1;
    }
    index += 1;
  }
  const tail = source.slice(start).trim();
  if (tail) statements.push(tail);
  return statements;
}

function databaseUrl(value) {
  if (!value) fail("SUPABASE_DB_ADMIN_URL_REQUIRED");
  const url = new URL(value);
  const username = decodeURIComponent(url.username).toLowerCase();
  if ((url.protocol !== "postgres:" && url.protocol !== "postgresql:") || url.pathname !== "/postgres"
    || !(url.hostname === `db.${REF}.supabase.co`
      || url.hostname.endsWith(".pooler.supabase.com") && username === `postgres.${REF}` && url.port === "5432")) {
    fail("DATABASE_URL_TARGET_INVALID");
  }
  return value;
}

async function connect(url, ca, applicationName) {
  const client = new Client({ connectionString: url, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: applicationName });
  await client.connect();
  return client;
}

function runCli(args, adminUrl) {
  const result = spawnSync(process.execPath, [resolve("node_modules/supabase/dist/supabase.js"), ...args,
    "--workdir", process.cwd(), "--db-url", adminUrl, "--skip-vault", "--yes"], {
    cwd: process.cwd(), encoding: "utf8", timeout: 120_000, windowsHide: true,
    env: { ...process.env, SUPABASE_TELEMETRY_DISABLED: "1", SUPABASE_NO_UPDATE_NOTIFIER: "1", SUPABASE_HOME: CACHE },
  });
  if (result.error || result.status !== 0) fail(args.includes("--dry-run") ? "SUPABASE_DRY_RUN_FAILED" : "SUPABASE_PUSH_FAILED");
  const names = [...new Set(`${result.stdout ?? ""}\n${result.stderr ?? ""}`
    .match(/\b\d{14}_[a-z0-9_-]+\.sql\b/giu) ?? [])];
  if (names.length !== 1 || names[0] !== NAME) fail("UNEXPECTED_MIGRATION_SET");
}

async function functionSnapshot(client) {
  const { rows } = await client.query(`select p.proname,
      pg_catalog.pg_get_userbyid(p.proowner) as owner, coalesce(p.proacl::text,'') as acl,
      p.prosecdef as security_definer, p.proconfig::text as function_config,
      pg_catalog.pg_get_functiondef(p.oid) as definition
    from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid=p.pronamespace
    where n.nspname='private' and p.proname=any($1::text[])`, [FUNCTIONS.map(([, name]) => name)]);
  const result = new Map(rows.map((row) => [row.proname, row]));
  if (result.size !== FUNCTIONS.length) fail("FUNCTION_SET_MISMATCH");
  return result;
}

function checkFunctionBoundaries(rows, mistralExpected) {
  const required = {
    issue_byok_credential_entitlement_v1: ["cohere_chat_v2_sse_v1", "mistral_chat_completions_sse_v1"],
    issue_execution_send_permit_with_execution_fit_v2: ["noitra.cohere.chat-v2-sse.v1", "cohere_chat_v2_sse_v1", "noitra.mistral.chat-completions-sse.v1", "mistral_chat_completions_sse_v1"],
    list_byok_execution_route_options: ["cohere_chat_v2_sse_v1", "/v2/chat", "mistral_chat_completions_sse_v1", "/v1/chat/completions"],
    read_execution_token_fit_calibration_v2: ["noitra.cohere.chat-v2-sse.v1", "noitra.mistral.chat-completions-sse.v1", "tiktoken-1.0.22:cl100k_base:cross_provider_proxy_tiktoken"],
    read_routing_token_fit_calibration_v2: ["noitra.cohere.chat-v2-sse.v1", "noitra.mistral.chat-completions-sse.v1", "tiktoken-1.0.22:cl100k_base:cross_provider_proxy_tiktoken"],
    read_work_byok_baseline_route_source_v1: ["cohere_chat_v2_sse_v1", "noitra.cohere.chat-v2-sse.v1", "mistral_chat_completions_sse_v1", "noitra.mistral.chat-completions-sse.v1"],
    record_execution_attempt_token_fit_v2: ["noitra.cohere.chat-v2-sse.v1", "noitra.mistral.chat-completions-sse.v1", "tiktoken-1.0.22:cl100k_base:cross_provider_proxy_tiktoken"],
    record_execution_token_fit_calibration_sample: ["cohere_chat_v2_sse_v1", "noitra.cohere.chat-v2-sse.v1", "mistral_chat_completions_sse_v1", "noitra.mistral.chat-completions-sse.v1"],
  };
  for (const [signature, name] of FUNCTIONS) {
    const row = rows.get(name);
    if (row.owner !== "noitra_rpc_owner" || row.security_definer !== true
      || !row.definition.includes("SET search_path TO ''")) fail(`FUNCTION_BOUNDARY_CHANGED:${name}`);
    if (mistralExpected) {
      if (required[name].some((term) => !row.definition.includes(term))) fail(`MISTRAL_SURFACE_INCOMPLETE:${name}`);
    } else if (createHash("sha256").update(row.definition).digest("hex") !== FUNCTIONS.find((item) => item[1] === name)[2]) {
      fail(`HOSTED_FUNCTION_BASELINE_MISMATCH:${name}`);
    }
    if (!signature.startsWith(`private.${name}(`)) fail("FUNCTION_SIGNATURE_INVALID");
  }
}

async function hostedState(client) {
  return (await client.query(`select current_user as role,current_setting('server_version') as server_version,
    (select count(*)::integer from supabase_migrations.schema_migrations) as migration_count,
    (select version from supabase_migrations.schema_migrations order by version desc limit 1) as latest_version,
    exists(select 1 from supabase_migrations.schema_migrations where version=$1) as migration_applied`, [VERSION])).rows[0];
}

async function main() {
  const ref = process.env.SUPABASE_PROJECT_REF;
  const confirm = process.argv[2] ?? process.env.NOITRA_HOSTED_PROJECT_REF;
  if (ref !== REF || confirm !== REF || !process.env.NOITRA_DB_SSL_CA_FILE) fail("PROJECT_OR_CA_CONFIRMATION_REQUIRED");
  const adminUrl = databaseUrl(process.env.SUPABASE_DB_ADMIN_URL);
  const ca = await readFile(process.env.NOITRA_DB_SSL_CA_FILE, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) fail("DATABASE_CA_CERTIFICATE_INVALID");
  const source = await readFile(MIGRATION, "utf8"), statements = splitSql(source);
  if (statements.length < 12 || !/\bbegin;\s*$/iu.test(statements[0]) || !/^commit;$/iu.test(statements.at(-1))) {
    fail("MIGRATION_SHAPE_INVALID");
  }
  await mkdir(CACHE, { recursive: true });

  const admin = await connect(adminUrl, ca, "noitra-mistral-surface-pre-push");
  let transaction = false;
  let previousBoundaries;
  try {
    const before = await hostedState(admin);
    if (before.role !== "postgres" || Number(String(before.server_version).split(".", 1)[0]) !== 17) fail("HOSTED_TARGET_MISMATCH");
    const alreadyApplied = Number(before.migration_count) === BASELINE_COUNT + 1
      && before.latest_version === VERSION && before.migration_applied === true;
    if (alreadyApplied) {
      const rows = await functionSnapshot(admin);
      checkFunctionBoundaries(rows, true);
      process.stdout.write(`${JSON.stringify({ projectRef: REF, migration: NAME, alreadyApplied: true,
        migrationCount: Number(before.migration_count), serverVersion: before.server_version,
        functionsUpdated: rows.size, strictTls: true })}\n`);
      return;
    }
    if (Number(before.migration_count) !== BASELINE_COUNT || before.latest_version !== BASELINE_VERSION
      || before.migration_applied !== false) fail("HOSTED_MIGRATION_BASELINE_MISMATCH");

    const previous = await functionSnapshot(admin);
    checkFunctionBoundaries(previous, false);
    previousBoundaries = new Map([...previous].map(([name, row]) => [name,
      `${row.owner}|${row.acl}|${row.security_definer}|${row.function_config}`]));

    phase = "rollback_qualification";
    await admin.query("begin"); transaction = true;
    await admin.query("set local lock_timeout='5s'; set local statement_timeout='60s'; set local idle_in_transaction_session_timeout='90s'");
    let statementIndex = 0;
    for (const statement of statements.slice(1, -1)) {
      try { await admin.query(statement); }
      catch (error) {
        const code = typeof error === "object" && error !== null && "code" in error
          && typeof error.code === "string" && /^[A-Z0-9_]{1,16}$/u.test(error.code) ? error.code : "SQL_ERROR";
        fail(`ROLLBACK_SQL_${statementIndex}_${code}`);
      }
      statementIndex += 1;
    }
    const qualified = await functionSnapshot(admin);
    checkFunctionBoundaries(qualified, true);
    for (const [name, row] of qualified) {
      const beforeRow = previous.get(name);
      const changed = [
        beforeRow.owner !== row.owner ? "owner" : null,
        beforeRow.acl !== row.acl ? "acl" : null,
        beforeRow.security_definer !== row.security_definer ? "security_definer" : null,
        beforeRow.function_config !== row.function_config ? "function_config" : null,
      ].filter(Boolean);
      if (changed.length) fail(`FUNCTION_BOUNDARY_CHANGED:${name}:${changed.join(",")}`);
    }
    await admin.query("rollback"); transaction = false;
  } finally {
    if (transaction) await admin.query("rollback").catch(() => {});
    await admin.end();
  }

  phase = "migration_dry_run";
  runCli(["db", "push", "--dry-run"], adminUrl);
  const beforeApply = await connect(adminUrl, ca, "noitra-mistral-surface-pre-apply");
  try {
    const state = await hostedState(beforeApply);
    if (Number(state.migration_count) !== BASELINE_COUNT || state.latest_version !== BASELINE_VERSION
      || state.migration_applied !== false) fail("HOSTED_BASELINE_CHANGED_BEFORE_APPLY");
  } finally { await beforeApply.end(); }
  phase = "migration_apply";
  runCli(["db", "push"], adminUrl);

  phase = "postcondition";
  const after = await connect(adminUrl, ca, "noitra-mistral-surface-post-apply");
  try {
    const state = await hostedState(after);
    if (state.role !== "postgres" || Number(String(state.server_version).split(".", 1)[0]) !== 17
      || Number(state.migration_count) !== BASELINE_COUNT + 1 || state.latest_version !== VERSION
      || state.migration_applied !== true) fail("HOSTED_MIGRATION_POSTCONDITION_FAILED");
    const rows = await functionSnapshot(after);
    checkFunctionBoundaries(rows, true);
    for (const [name, row] of rows) {
      if (previousBoundaries.get(name) !== `${row.owner}|${row.acl}|${row.security_definer}|${row.function_config}`) {
        fail(`FUNCTION_BOUNDARY_CHANGED:${name}`);
      }
    }
    process.stdout.write(`${JSON.stringify({ projectRef: REF, migration: NAME,
      migrationCount: Number(state.migration_count), serverVersion: state.server_version,
      functionsUpdated: rows.size, mistralSurfaceAndAdapterBound: true,
      ownersAndAclsPreserved: true, strictTls: true, applied: true })}\n`);
  } finally { await after.end(); }
}

main().catch((error) => {
  const message = error instanceof Error && /^[A-Z][A-Z0-9_]{0,100}(?::[A-Za-z0-9_.: /-]{0,220})?$/u.test(error.message)
    ? error.message : "COHERE_SURFACE_MIGRATION_FAILED";
  process.stderr.write(`${phase}:${message.replaceAll("COHERE", "MISTRAL")}\n`);
  process.exitCode = 1;
});
