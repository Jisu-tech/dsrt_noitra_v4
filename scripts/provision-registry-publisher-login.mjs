import { randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import pg from "pg";

const { Client } = pg;
const REF = "moikmkmowvizespxikas";
const LOGIN = "noitra_registry_publisher_login";
const CAPABILITY = "noitra_registry_publisher";

function connectionConfig() {
  const confirmation = process.argv[2] ?? process.env.NOITRA_HOSTED_PROJECT_REF;
  const urlText = process.env.SUPABASE_DB_ADMIN_URL;
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (process.env.SUPABASE_PROJECT_REF !== REF || confirmation !== REF) throw new Error("PROJECT_CONFIRMATION_MISMATCH");
  if (!urlText || !caFile) throw new Error("PUBLISHER_LOGIN_PROVISION_CONFIG_REQUIRED");
  const url = new URL(urlText);
  const user = decodeURIComponent(url.username).toLowerCase();
  if ((url.protocol !== "postgres:" && url.protocol !== "postgresql:") || url.pathname !== "/postgres"
    || !(url.hostname === `db.${REF}.supabase.co` || (url.hostname.endsWith(".pooler.supabase.com")
      && user === `postgres.${REF}` && url.port === "5432"))) throw new Error("DATABASE_URL_PROJECT_REF_MISMATCH");
  return { urlText, caFile };
}

async function setEnvLine(envPath, key, value) {
  const source = await readFile(envPath, "utf8");
  const rows = source.replace(/^\uFEFF/u, "").split(/\r?\n/u);
  const replacement = `${key}=${JSON.stringify(value)}`;
  let replaced = false;
  const next = rows.map((line) => {
    if (!new RegExp(`^\\s*(?:export\\s+)?${key}\\s*=`).test(line)) return line;
    if (replaced) throw new Error("PUBLISHER_ENV_DUPLICATE_KEY");
    replaced = true;
    return replacement;
  });
  if (!replaced) next.push(replacement);
  await writeFile(envPath, `${next.filter((line, index, all) => index < all.length - 1 || line !== "").join("\n")}\n`, "utf8");
}

async function main() {
  const { urlText, caFile } = connectionConfig();
  const ca = await readFile(caFile, "utf8");
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) throw new Error("DATABASE_CA_CERTIFICATE_INVALID");
  const admin = new Client({ connectionString: urlText, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: "noitra-registry-publisher-login-provisioning" });
  let connected = false;
  let transactionOpen = false;
  try {
    await admin.connect(); connected = true;
    const roleCheck = await admin.query(`select current_user as current_user,
      (select rolsuper or rolcreaterole from pg_catalog.pg_roles where rolname=current_user) as may_manage_roles,
      exists(select 1 from pg_catalog.pg_roles where rolname=$1) as capability_present,
      exists(select 1 from pg_catalog.pg_roles where rolname=$2) as login_present`, [CAPABILITY, LOGIN]);
    const adminInfo = roleCheck.rows[0];
    if (adminInfo.current_user !== "postgres" || adminInfo.may_manage_roles !== true || adminInfo.capability_present !== true) {
      throw new Error("PUBLISHER_ROLE_AUTHORITY_UNAVAILABLE");
    }
    const secret = randomBytes(32).toString("base64url");
    await admin.query("begin"); transactionOpen = true;
    const memberships = await admin.query(`select parent.rolname, m.inherit_option, m.set_option, m.admin_option
      from pg_catalog.pg_auth_members m join pg_catalog.pg_roles member on member.oid=m.member
      join pg_catalog.pg_roles parent on parent.oid=m.roleid where member.rolname=$1`, [LOGIN]);
    if (memberships.rows.some((row) => row.rolname !== CAPABILITY)) throw new Error("PUBLISHER_LOGIN_HAS_UNEXPECTED_MEMBERSHIP");
    const quoted = await admin.query("select pg_catalog.quote_literal($1) as value", [secret]);
    const ddl = adminInfo.login_present
      ? `alter role ${LOGIN} with login inherit connection limit 4 password ${quoted.rows[0].value}`
      : `create role ${LOGIN} with login inherit connection limit 4 password ${quoted.rows[0].value}`;
    await admin.query(ddl);
    await admin.query(`grant ${CAPABILITY} to ${LOGIN} with inherit true, set false`);
    const publisherUrl = new URL(urlText);
    publisherUrl.username = `${LOGIN}.${REF}`;
    publisherUrl.password = secret;
    const roleState = await admin.query(`select r.rolcanlogin, r.rolinherit, r.rolcreatedb, r.rolcreaterole,
      r.rolreplication, r.rolbypassrls,
      (select count(*)::integer from pg_catalog.pg_auth_members m join pg_catalog.pg_roles parent on parent.oid=m.roleid
       where m.member=r.oid and parent.rolname=$2 and m.inherit_option and not m.set_option and not m.admin_option) as capability_membership,
      has_function_privilege(r.rolname,$3,'EXECUTE') as can_claim,
      not has_function_privilege(r.rolname,$4,'EXECUTE') as cannot_review
      from pg_catalog.pg_roles r where r.rolname=$1`, [LOGIN, CAPABILITY,
      "private.claim_registry_publication_job_v1(uuid,integer)",
      "private.review_registry_publication_candidate_v1(uuid,text,bigint,text,timestamptz,uuid,uuid[],text,uuid,text)"]);
    const state = roleState.rows[0];
    if (!state || state.rolcanlogin !== true || state.rolinherit !== true || state.rolcreatedb !== false
      || state.rolcreaterole !== false || state.rolreplication !== false || state.rolbypassrls !== false
      || Number(state.capability_membership) !== 1 || state.can_claim !== true || state.cannot_review !== true) {
      throw new Error("PUBLISHER_LOGIN_PRIVILEGE_POSTCONDITION_FAILED");
    }
    if (!process.env.NEXT_PUBLIC_SUPABASE_URL || !process.env.NOITRA_DB_SSL_CA_FILE) {
      throw new Error("PUBLISHER_RUNTIME_CONFIGURATION_REQUIRED");
    }
    await setEnvLine(".env.worker", "NEXT_PUBLIC_SUPABASE_URL", process.env.NEXT_PUBLIC_SUPABASE_URL);
    await setEnvLine(".env.worker", "NOITRA_DB_SSL_CA_FILE", process.env.NOITRA_DB_SSL_CA_FILE);
    await setEnvLine(".env.worker", "PUBLISHER_DATABASE_URL", publisherUrl.toString());
    await admin.query("commit"); transactionOpen = false;
    const publisher = new Client({ connectionString: publisherUrl.toString(), ssl: { ca, rejectUnauthorized: true },
      connectionTimeoutMillis: 10_000, application_name: "noitra-registry-publisher-login-verification" });
    let publisherConnected = false;
    try {
      await publisher.connect(); publisherConnected = true;
      const verified = await publisher.query(`select current_database() as db,current_user as db_role,
        has_function_privilege(current_user,'private.claim_registry_publication_job_v1(uuid,integer)','EXECUTE') as can_claim,
        has_function_privilege(current_user,'private.read_registry_publication_review_v1(uuid,uuid,bigint)','EXECUTE') as can_read,
        has_function_privilege(current_user,'private.publish_registry_capture_catalog_v1(uuid,uuid,bigint,text,bigint,text,timestamptz,uuid,uuid[])','EXECUTE') as can_publish,
        not has_function_privilege(current_user,'private.review_registry_publication_candidate_v1(uuid,text,bigint,text,timestamptz,uuid,uuid[],text,uuid,text)','EXECUTE') as cannot_review`);
      const result = verified.rows[0];
      if (result.db !== "postgres" || ![LOGIN, `${LOGIN}.${REF}`].includes(result.db_role) || result.can_claim !== true
        || result.can_read !== true || result.can_publish !== true || result.cannot_review !== true) {
        throw new Error("PUBLISHER_CONNECTION_POSTCONDITION_FAILED");
      }
      process.stdout.write(`${JSON.stringify({ projectRef: REF, role: LOGIN, strictTls: true,
        capabilityMembership: true, publisherClaimReadPublish: true, operatorReviewDenied: true,
        databaseUrlStoredInIgnoredEnvWorker: true })}\n`);
    } finally { if (publisherConnected) await publisher.end(); }
  } finally {
    if (transactionOpen) { try { await admin.query("rollback"); } catch { /* preserve original error */ } }
    if (connected) await admin.end();
  }
}

main().catch((error) => {
  const message = error instanceof Error && /^[A-Z][A-Z0-9_]{0,100}$/u.test(error.message)
    ? error.message
    : typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
      && /^(?:[0-9A-Z]{5}|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ETIMEDOUT|ECONNRESET|CERT_HAS_EXPIRED|UNABLE_TO_VERIFY_LEAF_SIGNATURE)$/u.test(error.code)
      ? error.code : "PUBLISHER_LOGIN_PROVISION_FAILED";
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
});
