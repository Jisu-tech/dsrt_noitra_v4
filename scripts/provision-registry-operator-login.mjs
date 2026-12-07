import { randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import pg from "pg";

const { Client } = pg;
const REF = "moikmkmowvizespxikas";
const LOGIN = "noitra_registry_operator_login";
const CAPABILITY = "noitra_registry_operator";
const ENV_PATH = path.resolve(".env.operator");

function fail(code) { throw new Error(code); }

function target() {
  const ref = process.env.SUPABASE_PROJECT_REF;
  const confirmation = process.argv[2] ?? process.env.NOITRA_HOSTED_PROJECT_REF;
  const urlText = process.env.SUPABASE_DB_ADMIN_URL;
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (ref !== REF || confirmation !== ref || process.env.NOITRA_HOSTED_PROJECT_REF !== ref)
    fail("PROJECT_CONFIRMATION_MISMATCH");
  if (!urlText || !caFile) fail("OPERATOR_LOGIN_PROVISION_CONFIG_REQUIRED");
  const url = new URL(urlText);
  const username = decodeURIComponent(url.username).toLowerCase();
  if ((url.protocol !== "postgres:" && url.protocol !== "postgresql:") || url.pathname !== "/postgres"
    || !(url.hostname === `db.${ref}.supabase.co` || (url.hostname.endsWith(".pooler.supabase.com")
      && username === `postgres.${ref}` && url.port === "5432"))) fail("DATABASE_URL_PROJECT_REF_MISMATCH");
  return { urlText, caFile };
}

function updateEnv(source, values) {
  const rows = source.replace(/^\uFEFF/u, "").split(/\r?\n/u);
  for (const [key, value] of Object.entries(values)) {
    const matches = rows.flatMap((line, index) => new RegExp(`^\\s*(?:export\\s+)?${key}\\s*=`).test(line) ? [index] : []);
    if (matches.length > 1) fail("OPERATOR_ENV_DUPLICATE_KEY");
    const replacement = `${key}=${JSON.stringify(value)}`;
    if (matches.length === 1) rows[matches[0]] = replacement;
    else rows.push(replacement);
  }
  return `${rows.filter((line, index, all) => index < all.length - 1 || line !== "").join("\n")}\n`;
}

async function persistEnv(values) {
  let source = "# Restricted registry operator connection. Do not commit this file.\n";
  try { source = await readFile(ENV_PATH, "utf8"); }
  catch (error) { if (!error || typeof error !== "object" || !("code" in error) || error.code !== "ENOENT") throw error; }
  await writeFile(ENV_PATH, updateEnv(source, values), { encoding: "utf8", mode: 0o600 });
}

let stage = "validate_target";

async function main() {
  const { urlText, caFile } = target();
  stage = "read_database_ca";
  const ca = await readFile(caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) fail("DATABASE_CA_CERTIFICATE_INVALID");
  const secret = randomBytes(32).toString("base64url");
  const operatorUrl = new URL(urlText);
  operatorUrl.username = `${LOGIN}.${REF}`;
  operatorUrl.password = secret;
  const admin = new Client({ connectionString: urlText, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: "noitra-registry-operator-login-provisioning" });
  let connected = false;
  let transactionOpen = false;
  try {
    stage = "connect_admin";
    await admin.connect(); connected = true;
    stage = "verify_admin_authority";
    const authority = await admin.query(`select current_user as role,
      coalesce((select rolsuper or rolcreaterole from pg_catalog.pg_roles where rolname=current_user),false) as can_manage_roles,
      exists(select 1 from pg_catalog.pg_roles where rolname=$1) as capability_present,
      exists(select 1 from pg_catalog.pg_roles where rolname=$2) as login_present`, [CAPABILITY, LOGIN]);
    if (authority.rows[0]?.role !== "postgres" || authority.rows[0]?.can_manage_roles !== true
      || authority.rows[0]?.capability_present !== true) fail("OPERATOR_ROLE_AUTHORITY_UNAVAILABLE");

    stage = "configure_operator_login";
    await admin.query("begin"); transactionOpen = true;
    await admin.query("set transaction isolation level serializable");
    const existingMemberships = await admin.query(`select parent.rolname, membership.inherit_option,
      membership.set_option, membership.admin_option
      from pg_catalog.pg_auth_members membership
      join pg_catalog.pg_roles member on member.oid=membership.member
      join pg_catalog.pg_roles parent on parent.oid=membership.roleid
      where member.rolname=$1`, [LOGIN]);
    if (existingMemberships.rows.some((row) => row.rolname !== CAPABILITY
      || row.inherit_option !== true || row.set_option !== false || row.admin_option !== false)) {
      fail("OPERATOR_LOGIN_HAS_UNEXPECTED_MEMBERSHIP");
    }
    const quoted = await admin.query("select pg_catalog.quote_literal($1) as password", [secret]);
    const roleDdl = authority.rows[0].login_present
      ? `alter role ${LOGIN} with login inherit nosuperuser nocreatedb nocreaterole noreplication nobypassrls connection limit 2 password ${quoted.rows[0].password}`
      : `create role ${LOGIN} with login inherit nosuperuser nocreatedb nocreaterole noreplication nobypassrls connection limit 2 password ${quoted.rows[0].password}`;
    stage = "create_or_rotate_operator_login";
    await admin.query(roleDdl);
    stage = "grant_operator_capability";
    await admin.query(`grant ${CAPABILITY} to ${LOGIN} with inherit true, set false`);
    stage = "verify_operator_role_postconditions";
    const granted = await admin.query(`select r.rolcanlogin, r.rolsuper, r.rolcreatedb, r.rolcreaterole,
      r.rolreplication, r.rolbypassrls,
      (select count(*)::integer from pg_catalog.pg_auth_members membership
       join pg_catalog.pg_roles parent on parent.oid=membership.roleid
       where membership.member=r.oid and parent.rolname=$2 and membership.inherit_option
         and not membership.set_option and not membership.admin_option) as capability_membership
      from pg_catalog.pg_roles r where r.rolname=$1`, [LOGIN, CAPABILITY]);
    const role = granted.rows[0];
    if (!role || role.rolcanlogin !== true || role.rolsuper !== false || role.rolcreatedb !== false
      || role.rolcreaterole !== false || role.rolreplication !== false || role.rolbypassrls !== false
      || role.capability_membership !== 1 || existingMemberships.rows.length > 1) fail("OPERATOR_LOGIN_POSTCONDITION_FAILED");
    await admin.query("commit"); transactionOpen = false;
  } catch (error) {
    if (transactionOpen) await admin.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    if (connected) await admin.end();
  }

    stage = "verify_operator_login_connection";
    const operator = new Client({ connectionString: operatorUrl.toString(), ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: "noitra-registry-operator-login-verification" });
  let operatorConnected = false;
  try {
    await operator.connect(); operatorConnected = true;
    const result = await operator.query(`select current_database() as database_name, current_user as database_role,
      current_setting('server_version_num')::integer as server_version,
      has_function_privilege(current_user,'private.list_byok_route_review_queue_v1(timestamptz,uuid,integer)','EXECUTE') as can_list_route_reviews,
      has_function_privilege(current_user,'private.set_registry_route_control(uuid,bigint,text,text,uuid)','EXECUTE') as can_set_route_control,
      has_function_privilege(current_user,'private.publish_byok_effective_route_binding(uuid,jsonb,bytea)','EXECUTE') as can_publish_byok_binding,
      has_function_privilege(current_user,'private.issue_byok_credential_entitlement_v1(uuid,uuid,uuid,uuid,uuid,integer)','EXECUTE') as can_issue_byok_entitlement`);
    const row = result.rows[0];
    if (row?.database_name !== "postgres" || ![LOGIN, `${LOGIN}.${REF}`].includes(row.database_role)
      || Number(row.server_version) < 170000 || row.can_list_route_reviews !== true
      || row.can_set_route_control !== true || row.can_publish_byok_binding !== true
      || row.can_issue_byok_entitlement !== true) fail("OPERATOR_LOGIN_FUNCTION_GRANTS_INVALID");
    stage = "persist_ignored_operator_env";
    await persistEnv({ SUPABASE_PROJECT_REF: REF, NOITRA_HOSTED_PROJECT_REF: REF,
      REGISTRY_OPERATOR_DATABASE_URL: operatorUrl.toString(), NOITRA_DB_SSL_CA_FILE: caFile });
    process.stdout.write(`${JSON.stringify({ projectRef: REF, role: LOGIN, capability: CAPABILITY,
      strictTls: true, leastPrivilegeAttributes: true, routeReviewList: true,
      routeControl: true, byokBindingPublication: true, entitlementIssuance: true,
      connectionSavedToIgnoredEnv: true, secretOutput: false })}\n`);
  } finally { if (operatorConnected) await operator.end(); }
}

main().catch((error) => {
  const code = typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    && /^[A-Z0-9_]{1,40}$/u.test(error.code) ? error.code : undefined;
  const message = error instanceof Error && /^[A-Z][A-Z0-9_]{0,100}$/u.test(error.message) ? error.message : undefined;
  process.stderr.write(`${message ?? "OPERATOR_LOGIN_PROVISION_FAILED"}:${stage}:${code ?? "UNCLASSIFIED"}\n`);
  process.exitCode = 1;
});
