import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import pg from "pg";

const { Client } = pg;
const REF = "moikmkmowvizespxikas";
const BASELINE_COUNT = 204;
const BASELINE_VERSION = "20261129000004";
const VERSION = "20261129000005";
const NAME = `${VERSION}_execution_fireworks_xai_sql_gate_support.sql`;
const MIGRATION = `supabase/migrations/${NAME}`;
const CACHE = "C:\\Users\\jisum\\Documents\\Codex\\_noitra-codex-cache\\supabase";
const FUNCTIONS = [
  ["private.issue_byok_credential_entitlement_v1(uuid,uuid,uuid,uuid,uuid,integer)", "issue_byok_credential_entitlement_v1"],
  ["private.issue_execution_send_permit_with_execution_fit_v2(uuid,uuid,uuid,bigint,uuid,text)", "issue_execution_send_permit_with_execution_fit_v2"],
  ["private.list_byok_execution_route_options(uuid,uuid,uuid)", "list_byok_execution_route_options"],
  ["private.read_execution_token_fit_calibration_v2(uuid,uuid,uuid,bigint,jsonb,bytea,text)", "read_execution_token_fit_calibration_v2"],
  ["private.read_routing_token_fit_calibration_v2(uuid,uuid,uuid,bigint,jsonb,bytea,text)", "read_routing_token_fit_calibration_v2"],
  ["private.read_work_byok_baseline_route_source_v1(uuid,uuid,uuid,bigint)", "read_work_byok_baseline_route_source_v1"],
  ["private.record_execution_attempt_token_fit_v2(uuid,uuid,uuid,bigint,uuid,text,jsonb,text,bytea,jsonb,text,bytea,jsonb,text,bytea,jsonb,bytea)", "record_execution_attempt_token_fit_v2"],
  ["private.record_execution_token_fit_calibration_sample(uuid,uuid,uuid,bigint,uuid,jsonb,text,bytea,jsonb,text,bytea)", "record_execution_token_fit_calibration_sample"],
];
const EXPECTED_HASHES = new Map([
  ["issue_byok_credential_entitlement_v1", "19c6fb42854148fb471456b3d36858940623c1c284ecc5a4bf5cfe84db9591e3"],
  ["issue_execution_send_permit_with_execution_fit_v2", "b9e2ca803f7239fb96df386210022aac8203e384749c2d4eecfa0a8bc8aeda94"],
  ["list_byok_execution_route_options", "f63ebaba6ec1f0f9344ab28bc2f9fc2fe9cb8b9ab6f5d85e9ede5d6ed1c7b23d"],
  ["read_execution_token_fit_calibration_v2", "2aeb4b6945c427f1eb1584634cda3ca17a92d28a676e7a75a4d4fe349cc88c4e"],
  ["read_routing_token_fit_calibration_v2", "4d5de90267dbfeb8a10935fcce1349268eef3b67be2250533f22d2d578524cdc"],
  ["read_work_byok_baseline_route_source_v1", "9cba51867d12b1c22a0e6ee5077a041e78f7f5a79538d3024877a6887effb7e9"],
  ["record_execution_attempt_token_fit_v2", "dde921301fa4e52e24264c0fbfbb34025ead6229651aaa72236a5fcbd94bea72"],
  ["record_execution_token_fit_calibration_sample", "861b2cf9a081012d719e2116b58395ebe690e5784f347edfb86e2eb2cc464945"],
]);
function fail(code) { throw new Error(code); }
function splitSql(source) {
  const statements = [];
  let start = 0, index = 0, quote = "", dollar = "", lineComment = false, blockDepth = 0;
  while (index < source.length) {
    const char = source[index], next = source[index + 1];
    if (lineComment) { if (char === "\n") lineComment = false; index += 1; continue; }
    if (blockDepth) { if (char === "/" && next === "*") { blockDepth += 1; index += 2; continue; } if (char === "*" && next === "/") { blockDepth -= 1; index += 2; continue; } index += 1; continue; }
    if (dollar) { if (source.startsWith(dollar, index)) { index += dollar.length; dollar = ""; } else index += 1; continue; }
    if (quote) { if (char === quote && next === quote) { index += 2; continue; } if (char === quote) quote = ""; index += 1; continue; }
    if (char === "-" && next === "-") { lineComment = true; index += 2; continue; }
    if (char === "/" && next === "*") { blockDepth = 1; index += 2; continue; }
    if (char === "'" || char === '"') { quote = char; index += 1; continue; }
    if (char === "$") { const tag = source.slice(index).match(/^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/u)?.[0]; if (tag) { dollar = tag; index += tag.length; continue; } }
    if (char === ";") { const statement = source.slice(start, index + 1).trim(); if (statement) statements.push(statement); start = index + 1; }
    index += 1;
  }
  const tail = source.slice(start).trim(); if (tail) statements.push(tail);
  return statements;
}
function target() {
  const ref = process.env.SUPABASE_PROJECT_REF;
  const confirm = process.argv[2] ?? process.env.NOITRA_HOSTED_PROJECT_REF;
  const urlText = process.env.SUPABASE_DB_ADMIN_URL;
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (ref !== REF || confirm !== REF || !urlText || !caFile) fail("HOSTED_DATABASE_CONFIGURATION_REQUIRED");
  const url = new URL(urlText), username = decodeURIComponent(url.username).toLowerCase();
  if ((url.protocol !== "postgres:" && url.protocol !== "postgresql:") || url.pathname !== "/postgres"
    || !(url.hostname === `db.${ref}.supabase.co` || (url.hostname.endsWith(".pooler.supabase.com") && username === `postgres.${ref}` && url.port === "5432"))) fail("DATABASE_URL_PROJECT_REF_MISMATCH");
  return { urlText, caFile };
}
function runCli(args, urlText) {
  const result = spawnSync(process.execPath, [resolve("node_modules/supabase/dist/supabase.js"), ...args,
    "--workdir", process.cwd(), "--db-url", urlText, "--skip-vault", "--yes"], {
    cwd: process.cwd(), encoding: "utf8", timeout: 120_000, windowsHide: true,
    env: { ...process.env, SUPABASE_TELEMETRY_DISABLED: "1", SUPABASE_NO_UPDATE_NOTIFIER: "1", SUPABASE_HOME: CACHE },
  });
  if (result.error || result.status !== 0) fail(args.includes("--dry-run") ? "SUPABASE_DRY_RUN_FAILED" : "SUPABASE_PUSH_FAILED");
  const names = [...new Set(`${result.stdout ?? ""}\n${result.stderr ?? ""}`.match(/\b\d{14}_[a-z0-9_-]+\.sql\b/giu) ?? [])];
  if (names.length !== 1 || names[0] !== NAME) fail("UNEXPECTED_MIGRATION_SET");
}
async function connect(urlText, ca) {
  const client = new Client({ connectionString: urlText, ssl: { ca, rejectUnauthorized: true }, connectionTimeoutMillis: 10_000, application_name: "noitra-provider-surface-gate-migration" });
  await client.connect(); return client;
}
async function definitionSnapshot(client) {
  const result = await client.query(`select p.proname, pg_catalog.pg_get_functiondef(p.oid) as definition,
    pg_catalog.pg_get_userbyid(p.proowner) as owner, coalesce(p.proacl::text,'') as acl,
    p.prosecdef as security_definer, p.proconfig::text as function_config
    from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid=p.pronamespace
    where n.nspname='private' and p.proname=any($1::text[])`, [[...EXPECTED_HASHES.keys()]]);
  const rows = new Map(result.rows.map((row) => [row.proname, row]));
  if (rows.size !== FUNCTIONS.length) fail("FUNCTION_SET_MISMATCH");
  return rows;
}
function checkProviderPairs(rows) {
  const needs = {
    issue_byok_credential_entitlement_v1: ["fireworks_chat_completions_sse_v1", "xai_responses_sse_v1"],
    issue_execution_send_permit_with_execution_fit_v2: ["noitra.fireworks.chat-completions-sse.v1", "noitra.xai.responses-sse.v1"],
    list_byok_execution_route_options: ["/inference/v1/chat/completions", "/v1/responses"],
    read_execution_token_fit_calibration_v2: ["noitra.fireworks.chat-completions-sse.v1", "noitra.xai.responses-sse.v1"],
    read_routing_token_fit_calibration_v2: ["noitra.fireworks.chat-completions-sse.v1", "noitra.xai.responses-sse.v1"],
    read_work_byok_baseline_route_source_v1: ["noitra.fireworks.chat-completions-sse.v1", "noitra.xai.responses-sse.v1"],
    record_execution_attempt_token_fit_v2: ["noitra.fireworks.chat-completions-sse.v1", "noitra.xai.responses-sse.v1"],
    record_execution_token_fit_calibration_sample: ["noitra.fireworks.chat-completions-sse.v1", "noitra.xai.responses-sse.v1"],
  };
  for (const [name, terms] of Object.entries(needs)) {
    const row = rows.get(name);
    if (row.owner !== "noitra_rpc_owner" || row.security_definer !== true || !row.definition.includes("SET search_path TO ''" )) fail(`FUNCTION_BOUNDARY_CHANGED:${name}`);
    if (terms.some((term) => !row.definition.includes(term))) fail(`PROVIDER_PAIR_MISSING:${name}`);
  }
}
async function main() {
  const { urlText, caFile } = target();
  const ca = await readFile(caFile, "utf8"); if (!ca.includes("-----BEGIN CERTIFICATE-----")) fail("DATABASE_CA_CERTIFICATE_INVALID");
  const migration = await readFile(MIGRATION, "utf8"), statements = splitSql(migration);
  if (statements.length < 12 || !/\bbegin;\s*$/iu.test(statements[0]) || !/^commit;$/iu.test(statements.at(-1))) fail("MIGRATION_SHAPE_INVALID");
  const client = await connect(urlText, ca); let transaction = false; let baselineAcl;
  try {
    const baseline = (await client.query(`select current_user role,current_setting('server_version') server_version,
      (select count(*)::integer from supabase_migrations.schema_migrations) migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) latest_version`)).rows[0];
    if (baseline.role !== "postgres" || Number(String(baseline.server_version).split(".",1)[0]) !== 17
      || Number(baseline.migration_count) !== BASELINE_COUNT || baseline.latest_version !== BASELINE_VERSION) fail("HOSTED_MIGRATION_BASELINE_MISMATCH");
    const before = await definitionSnapshot(client);
    for (const [name,row] of before) {
      const hash = await client.query("select encode(extensions.digest(convert_to($1,'UTF8'),'sha256'),'hex') hash", [row.definition]);
      if (hash.rows[0].hash !== EXPECTED_HASHES.get(name)) fail(`HOSTED_FUNCTION_BASELINE_MISMATCH:${name}`);
    }
    baselineAcl = new Map([...before].map(([name,row]) => [name, `${row.owner}|${row.acl}|${row.security_definer}|${row.function_config}`]));
    await client.query("begin"); transaction = true;
    await client.query("set local lock_timeout='5s'; set local statement_timeout='60s'; set local idle_in_transaction_session_timeout='90s'");
    for (const statement of statements.slice(1,-1)) await client.query(statement);
    const changed = await definitionSnapshot(client); checkProviderPairs(changed);
    for (const [name,row] of changed) if (baselineAcl.get(name) !== `${row.owner}|${row.acl}|${row.security_definer}|${row.function_config}`) fail(`FUNCTION_ACL_OR_OWNER_CHANGED:${name}`);
    await client.query("rollback"); transaction = false;
  } finally { if (transaction) await client.query("rollback").catch(()=>{}); await client.end(); }
  runCli(["db","push","--dry-run"],urlText);
  runCli(["db","push"],urlText);
  const verify = await connect(urlText,ca);
  try {
    const state=(await verify.query(`select current_user role,current_setting('server_version') server_version,
      (select count(*)::integer from supabase_migrations.schema_migrations) migration_count,
      (select version from supabase_migrations.schema_migrations order by version desc limit 1) latest_version,
      exists(select 1 from supabase_migrations.schema_migrations where version=$1) applied`,[VERSION])).rows[0];
    if(state.role!=="postgres"||Number(String(state.server_version).split(".",1)[0])!==17||Number(state.migration_count)!==BASELINE_COUNT+1||state.latest_version!==VERSION||state.applied!==true) fail("HOSTED_MIGRATION_POSTCONDITION_FAILED");
    const after=await definitionSnapshot(verify); checkProviderPairs(after);
    for(const [name,row] of after) if(baselineAcl.get(name)!==`${row.owner}|${row.acl}|${row.security_definer}|${row.function_config}`) fail(`FUNCTION_ACL_OR_OWNER_CHANGED:${name}`);
    process.stdout.write(`${JSON.stringify({projectRef:REF,migration:NAME,migrationCount:Number(state.migration_count),serverVersion:state.server_version,functionsUpdated:after.size,fireworksAndXaiGatePairs:true,ownersAndAclsPreserved:true,strictTls:true})}\n`);
  } finally { await verify.end(); }
}
main().catch((error)=>{ process.stderr.write(`${error instanceof Error?error.message:"PROVIDER_SURFACE_MIGRATION_FAILED"}\n`); process.exitCode=1; });


