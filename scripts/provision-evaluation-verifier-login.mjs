import { randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import pg from "pg";

const { Client } = pg;
const REF = "moikmkmowvizespxikas";
const LOGIN = "noitra_verifier_login";
const CAPABILITY = "noitra_verifier";
const ENV_PATH = path.resolve(".env.verifier");
const WORKER_ENV_PATH = path.resolve(".env.worker");
let phase = "configuration";
let safeDetails;

function fail(code) { throw new Error(code); }

function readEnvValue(source, key) {
  const rows = source.replace(/^\uFEFF/u, "").split(/\r?\n/u);
  const matches = rows.filter((line) => new RegExp(`^\\s*(?:export\\s+)?${key}\\s*=`).test(line));
  if (matches.length > 1) fail("VERIFIER_ENV_DUPLICATE_KEY");
  if (matches.length === 0) return "";
  const raw = matches[0].slice(matches[0].indexOf("=") + 1).trim();
  if (raw.startsWith('"')) {
    try { return JSON.parse(raw); } catch { fail("VERIFIER_ENV_VALUE_INVALID"); }
  }
  if (raw.startsWith("'")) return raw.slice(1, raw.lastIndexOf("'"));
  return raw.replace(/\s+#.*$/u, "").trim();
}

function updateEnv(source, values) {
  const rows = source.replace(/^\uFEFF/u, "").split(/\r?\n/u);
  for (const [key, value] of Object.entries(values)) {
    const matches = rows.flatMap((line, index) => new RegExp(`^\\s*(?:export\\s+)?${key}\\s*=`).test(line) ? [index] : []);
    if (matches.length > 1) fail("VERIFIER_ENV_DUPLICATE_KEY");
    const replacement = `${key}=${JSON.stringify(value)}`;
    if (matches.length === 1) rows[matches[0]] = replacement;
    else rows.push(replacement);
  }
  return `${rows.filter((line, index, all) => index < all.length - 1 || line !== "").join("\n")}\n`;
}

async function readFileOrEmpty(file) {
  try { return await readFile(file, "utf8"); }
  catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return "";
    throw error;
  }
}

async function persistFile(file, source, values) {
  await writeFile(file, updateEnv(source, values), { encoding: "utf8", mode: 0o600 });
}

function target() {
  const projectRef = process.env.SUPABASE_PROJECT_REF;
  const confirmation = process.argv[2] ?? process.env.NOITRA_HOSTED_PROJECT_REF;
  const adminUrlText = process.env.SUPABASE_DB_ADMIN_URL;
  const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
  if (projectRef !== REF || confirmation !== REF || process.env.NOITRA_HOSTED_PROJECT_REF !== REF)
    fail("PROJECT_CONFIRMATION_MISMATCH");
  if (!adminUrlText || !caFile) fail("VERIFIER_LOGIN_PROVISION_CONFIG_REQUIRED");
  const adminUrl = new URL(adminUrlText);
  const username = decodeURIComponent(adminUrl.username).toLowerCase();
  if ((adminUrl.protocol !== "postgres:" && adminUrl.protocol !== "postgresql:")
    || adminUrl.pathname !== "/postgres"
    || !(adminUrl.hostname === `db.${REF}.supabase.co`
      || (adminUrl.hostname.endsWith(".pooler.supabase.com")
        && username === `postgres.${REF}` && adminUrl.port === "5432"))) {
    fail("DATABASE_URL_PROJECT_REF_MISMATCH");
  }
  return { adminUrlText, caFile };
}

async function main() {
  const { adminUrlText, caFile } = target();
  const [ca, rootEnv, workerEnv, verifierEnv] = await Promise.all([
    readFile(caFile, "utf8"), readFileOrEmpty(path.resolve(".env")), readFileOrEmpty(WORKER_ENV_PATH),
    readFileOrEmpty(ENV_PATH),
  ]);
  if (!ca.includes("-----BEGIN CERTIFICATE-----")) fail("DATABASE_CA_CERTIFICATE_INVALID");
  const supabaseUrl = readEnvValue(rootEnv, "NEXT_PUBLIC_SUPABASE_URL");
  if (new URL(supabaseUrl).hostname !== `${REF}.supabase.co`) fail("SUPABASE_URL_PROJECT_REF_MISMATCH");

  const existingVerifierToken = readEnvValue(workerEnv, "NOITRA_VERIFIER_STORAGE_BROKER_TOKEN");
  if (existingVerifierToken && Buffer.byteLength(existingVerifierToken, "utf8") < 32)
    fail("VERIFIER_BROKER_TOKEN_TOO_SHORT");
  const verifierToken = existingVerifierToken || randomBytes(32).toString("base64url");
  const workerHost = readEnvValue(workerEnv, "NOITRA_STORAGE_BROKER_HOST") || "127.0.0.1";
  const workerPort = readEnvValue(workerEnv, "NOITRA_STORAGE_BROKER_PORT");
  if (!/^\d{1,5}$/u.test(workerPort) || Number(workerPort) < 1 || Number(workerPort) > 65535)
    fail("STORAGE_BROKER_PORT_INVALID");
  const brokerHost = workerHost === "0.0.0.0" || workerHost === "::" ? "127.0.0.1" : workerHost;
  const brokerUrl = `http://${brokerHost.includes(":") ? `[${brokerHost}]` : brokerHost}:${workerPort}`;

  let verifierUrl;
  const admin = new Client({ connectionString: adminUrlText, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: "noitra-evaluation-verifier-login-provisioning" });
  let connected = false;
  let transactionOpen = false;
  try {
    phase = "admin_database_connect";
    await admin.connect(); connected = true;
    phase = "admin_authority_check";
    const authority = await admin.query(`select current_user as role,
      coalesce((select rolsuper or rolcreaterole from pg_catalog.pg_roles where rolname=current_user),false) as can_manage_roles,
      coalesce((select rolsuper from pg_catalog.pg_roles where rolname=current_user),false) as current_role_superuser,
      coalesce((select rolcreaterole from pg_catalog.pg_roles where rolname=current_user),false) as current_role_can_create_roles,
      current_setting('server_version_num')::integer as server_version,
      exists(select 1 from pg_catalog.pg_roles where rolname=$1 and not rolcanlogin and not rolinherit) as capability_valid,
      exists(select 1 from pg_catalog.pg_roles where rolname=$2) as login_present`, [CAPABILITY, LOGIN]);
    const state = authority.rows[0];
    safeDetails = { adminRoleIsProjectPostgres: state?.role === "postgres",
      adminRoleSuperuser: state?.current_role_superuser === true,
      adminRoleCanCreateRoles: state?.current_role_can_create_roles === true,
      verifierCapabilityRoleValid: state?.capability_valid === true,
      verifierLoginAlreadyExists: state?.login_present === true };
    if (state?.role !== "postgres" || state.can_manage_roles !== true || Number(state.server_version) < 170000
      || state.capability_valid !== true) fail("VERIFIER_ROLE_AUTHORITY_UNAVAILABLE");
    if (state.login_present) {
      phase = "validate_existing_verifier_database_url";
      const existingVerifierUrl = readEnvValue(verifierEnv, "VERIFIER_DATABASE_URL");
      if (!existingVerifierUrl) fail("EXISTING_VERIFIER_LOGIN_CONFIG_REQUIRED");
      verifierUrl = new URL(existingVerifierUrl);
      if ((verifierUrl.protocol !== "postgres:" && verifierUrl.protocol !== "postgresql:")
        || verifierUrl.pathname !== "/postgres" || verifierUrl.hostname !== new URL(adminUrlText).hostname
        || verifierUrl.port !== "5432" || decodeURIComponent(verifierUrl.username) !== `${LOGIN}.${REF}`
        || !verifierUrl.password) fail("EXISTING_VERIFIER_DATABASE_URL_INVALID");
    } else {
      const secret = randomBytes(32).toString("base64url");
      verifierUrl = new URL(adminUrlText);
      verifierUrl.username = `${LOGIN}.${REF}`;
      verifierUrl.password = secret;
    }
    phase = "create_verifier_login_transaction";
    await admin.query("begin"); transactionOpen = true;
    await admin.query("set transaction isolation level serializable");
    let existingMemberships = { rows: [] };
    let existingRoleSafe = true;
    if (state.login_present) {
      phase = "inspect_existing_verifier_login";
      existingMemberships = await admin.query(`select parent.rolname, m.inherit_option, m.set_option, m.admin_option
        from pg_catalog.pg_auth_members m
        join pg_catalog.pg_roles member on member.oid=m.member
        join pg_catalog.pg_roles parent on parent.oid=m.roleid
        where member.rolname=$1`, [LOGIN]);
      const childMembers = await admin.query(`select member.rolname, m.inherit_option, m.set_option, m.admin_option
        from pg_catalog.pg_auth_members m
        join pg_catalog.pg_roles member on member.oid=m.member
        join pg_catalog.pg_roles parent on parent.oid=m.roleid
        where parent.rolname=$1 order by member.rolname`, [LOGIN]);
      const existingRole = await admin.query(`select r.rolcanlogin, r.rolsuper, r.rolcreatedb, r.rolcreaterole,
          r.rolreplication, r.rolbypassrls,
          exists(select 1 from pg_catalog.pg_auth_members m where m.member=r.oid) as has_parent_membership,
          exists(select 1 from pg_catalog.pg_auth_members m where m.roleid=r.oid) as has_child_members,
          exists(select 1 from pg_catalog.pg_class c where c.relowner=r.oid) as owns_relations,
          exists(select 1 from pg_catalog.pg_namespace n where n.nspowner=r.oid) as owns_schemas,
          exists(select 1 from pg_catalog.pg_database d where d.datdba=r.oid) as owns_databases
        from pg_catalog.pg_roles r where r.rolname=$1`, [LOGIN]);
      const role = existingRole.rows[0];
      safeDetails = {
        loginRoleExists: Boolean(role),
        canLogin: role?.rolcanlogin === true,
        privilegedRoleFlagsAbsent: role?.rolsuper === false && role?.rolcreatedb === false
          && role?.rolcreaterole === false && role?.rolreplication === false && role?.rolbypassrls === false,
        hasChildMembers: role?.has_child_members === true,
        childMembers: childMembers.rows.map((membership) => ({
          role: membership.rolname,
          inherit: membership.inherit_option,
          maySetRole: membership.set_option,
          mayGrant: membership.admin_option,
        })),
        ownsRelations: role?.owns_relations === true,
        ownsSchemas: role?.owns_schemas === true,
        ownsDatabases: role?.owns_databases === true,
        memberships: existingMemberships.rows.map((membership) => ({
          role: membership.rolname,
          inherit: membership.inherit_option,
          maySetRole: membership.set_option,
          mayGrant: membership.admin_option,
        })),
      };
      const adminMembershipSafe = childMembers.rows.every((membership) => membership.rolname === "postgres"
        && membership.inherit_option === false && membership.set_option === false
        && membership.admin_option === true);
      existingRoleSafe = Boolean(role) && role.rolsuper === false && role.rolcreatedb === false
        && role.rolcreaterole === false && role.rolreplication === false && role.rolbypassrls === false
        && adminMembershipSafe && role.owns_relations === false
        && role.owns_schemas === false && role.owns_databases === false
        && existingMemberships.rows.length <= 1
        && existingMemberships.rows.every((membership) => membership.rolname === CAPABILITY
          && membership.inherit_option === true && membership.set_option === false
          && membership.admin_option === false);
      if (!existingRoleSafe) fail("EXISTING_VERIFIER_LOGIN_NOT_ISOLATED");
    }
    if (!state.login_present) {
      const secret = decodeURIComponent(verifierUrl.password);
      const quoted = await admin.query("select pg_catalog.quote_literal($1) as password", [secret]);
      phase = "create_verifier_login_role";
      await admin.query(`create role ${LOGIN} with login inherit nosuperuser nocreatedb nocreaterole noreplication nobypassrls connection limit 2 password ${quoted.rows[0].password}`);
    }
    if (existingMemberships.rows.length === 0) {
      phase = "grant_verifier_capability";
      await admin.query(`grant ${CAPABILITY} to ${LOGIN} with inherit true, set false`);
    }
    phase = "verify_verifier_grants";
    const result = await admin.query(`select r.rolcanlogin, r.rolsuper, r.rolcreatedb, r.rolcreaterole,
      r.rolreplication, r.rolbypassrls,
      (select count(*)::integer from pg_catalog.pg_auth_members m
       join pg_catalog.pg_roles parent on parent.oid=m.roleid
       where m.member=r.oid and parent.rolname=$2 and m.inherit_option and not m.set_option and not m.admin_option) as capability_membership,
      not exists(select 1 from pg_catalog.pg_auth_members m
        join pg_catalog.pg_roles member on member.oid=m.member
        where m.roleid=r.oid and not (member.rolname='postgres'
          and not m.inherit_option and not m.set_option and m.admin_option)) as no_unexpected_child_members,
      not exists(select 1 from pg_catalog.pg_class c where c.relowner=r.oid) as owns_no_relations,
      not exists(select 1 from pg_catalog.pg_namespace n where n.nspowner=r.oid) as owns_no_schemas,
      has_function_privilege($1,'private.resolve_evaluation_verifier_secret(text)','EXECUTE') as can_resolve_secret,
      has_function_privilege($1,'private.claim_evaluation_verifier_job_v1(integer)','EXECUTE') as can_claim_job,
      has_function_privilege($1,'private.persist_authorized_evaluation_verifier_assessment_v1(uuid,bigint,uuid,uuid,jsonb,bytea,text,jsonb,bytea,bytea,bytea[],text,jsonb,bytea[])','EXECUTE') as can_persist_assessment,
      not has_table_privilege($1,'vault.decrypted_secrets','SELECT') as no_direct_vault_read,
      not pg_has_role($1,$2,'SET') as cannot_switch_to_capability
      from pg_catalog.pg_roles r where r.rolname=$1`, [LOGIN, CAPABILITY]);
    const role = result.rows[0];
    if (!role || role.rolcanlogin !== true || role.rolsuper !== false || role.rolcreatedb !== false
      || role.rolcreaterole !== false || role.rolreplication !== false || role.rolbypassrls !== false
      || role.capability_membership !== 1 || role.no_unexpected_child_members !== true || role.owns_no_relations !== true
      || role.owns_no_schemas !== true || role.can_resolve_secret !== true || role.can_claim_job !== true
      || role.can_persist_assessment !== true || role.no_direct_vault_read !== true
      || role.cannot_switch_to_capability !== true) fail("VERIFIER_LOGIN_GRANT_POSTCONDITION_FAILED");
    phase = "commit_verifier_login";
    await admin.query("commit"); transactionOpen = false;
  } catch (error) {
    if (transactionOpen) await admin.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    if (connected) await admin.end();
  }

  phase = "save_verifier_environment";
  await persistFile(WORKER_ENV_PATH, workerEnv, { NOITRA_VERIFIER_STORAGE_BROKER_TOKEN: verifierToken });
  await persistFile(ENV_PATH, verifierEnv, {
    NOITRA_PRODUCT_PROFILE: "live",
    NODE_ENV: "production",
    NEXT_PUBLIC_SUPABASE_URL: supabaseUrl,
    VERIFIER_DATABASE_URL: verifierUrl.toString(),
    NOITRA_STORAGE_BROKER_URL: brokerUrl,
    NOITRA_VERIFIER_STORAGE_BROKER_TOKEN: verifierToken,
    NOITRA_DB_SSL_CA_FILE: caFile,
  });

  const verifier = new Client({ connectionString: verifierUrl.toString(), ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 10_000, application_name: "noitra-evaluation-verifier-login-verification" });
  let verifierConnected = false;
  try {
    phase = "verify_verifier_connection";
    await verifier.connect(); verifierConnected = true;
    const identity = await verifier.query(`select current_database() as database_name,
      session_user::text as login, current_user::text as effective_role,
      pg_catalog.pg_has_role(session_user,'${CAPABILITY}','member') as verifier_membership,
      pg_catalog.pg_has_role(session_user,'noitra_worker','member') as worker_membership,
      pg_catalog.pg_has_role(session_user,'noitra_web','member') as web_membership,
      has_function_privilege(session_user,'private.resolve_evaluation_verifier_secret(text)','execute') as can_resolve_verifier_secret,
      has_function_privilege(session_user,'private.persist_evaluation_assessment_with_attestations(uuid,jsonb,bytea,text,jsonb,bytea,bytea,bytea[],text,jsonb,bytea[])','execute') as can_persist_signed_assessment,
      has_function_privilege(session_user,'private.claim_evaluation_verifier_job_v1(integer)','execute') as can_claim_evaluation_verifier_job,
      has_function_privilege(session_user,'private.renew_evaluation_verifier_job_v1(uuid,bigint,integer)','execute') as can_renew_evaluation_verifier_job,
      has_function_privilege(session_user,'private.authorize_evaluation_verifier_assessment_v1(uuid,bigint,text,text,text)','execute') as can_authorize_evaluation_verifier_assessment,
      has_function_privilege(session_user,'private.persist_authorized_evaluation_verifier_assessment_v1(uuid,bigint,uuid,uuid,jsonb,bytea,text,jsonb,bytea,bytea,bytea[],text,jsonb,bytea[])','execute') as can_persist_authorized_evaluation_verifier_assessment,
      has_function_privilege(session_user,'private.read_evaluation_gate_policy(text,text)','execute') as can_read_evaluation_gate_policy,
      has_function_privilege(session_user,'private.read_evaluation_predicate_configs_v1(text[])','execute') as can_read_evaluation_predicate_configs,
      has_function_privilege(session_user,'private.read_evaluation_deliverable_sources_v1(uuid,uuid,uuid)','execute') as can_read_evaluation_deliverable_sources,
      has_function_privilege(session_user,'private.read_evaluation_verifier_revision_bindings_v1(jsonb)','execute') as can_read_evaluation_verifier_revision_bindings,
      exists(select 1 from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid=c.relnamespace
        where n.nspname='vault' and c.relname='decrypted_secrets') as vault_secret_relation_exists,
      coalesce((select has_table_privilege(session_user,c.oid,'select')
        from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid=c.relnamespace
        where n.nspname='vault' and c.relname='decrypted_secrets' limit 1),false) as direct_vault_read,
      has_function_privilege('noitra_worker_login','private.request_evaluation_verifier_job_v1(uuid,uuid,uuid)','execute') as worker_can_request_evaluation_verifier_job,
      has_function_privilege('noitra_worker_login','private.persist_evaluation_assessment_with_attestations(uuid,jsonb,bytea,text,jsonb,bytea,bytea,bytea[],text,jsonb,bytea[])','execute') as worker_can_persist_signed_assessment,
      current_setting('server_version_num')::integer as server_version`);
    const row = identity.rows[0];
    safeDetails = {
      login: row?.login,
      effectiveRole: row?.effective_role,
      verifierMembership: row?.verifier_membership,
      workerMembership: row?.worker_membership,
      webMembership: row?.web_membership,
      canResolveVerifierSecret: row?.can_resolve_verifier_secret,
      canPersistSignedAssessment: row?.can_persist_signed_assessment,
      canClaimVerifierJob: row?.can_claim_evaluation_verifier_job,
      canRenewVerifierJob: row?.can_renew_evaluation_verifier_job,
      canAuthorizeAssessment: row?.can_authorize_evaluation_verifier_assessment,
      canPersistAuthorizedAssessment: row?.can_persist_authorized_evaluation_verifier_assessment,
      canReadGatePolicy: row?.can_read_evaluation_gate_policy,
      canReadPredicateConfigs: row?.can_read_evaluation_predicate_configs,
      canReadDeliverableSources: row?.can_read_evaluation_deliverable_sources,
      canReadRevisionBindings: row?.can_read_evaluation_verifier_revision_bindings,
      vaultSecretRelationExists: row?.vault_secret_relation_exists,
      directVaultRead: row?.direct_vault_read,
      workerCanRequestVerifierJob: row?.worker_can_request_evaluation_verifier_job,
      workerCanPersistSignedAssessment: row?.worker_can_persist_signed_assessment,
      serverVersion: row?.server_version,
    };
    if (row?.database_name !== "postgres" || row.login !== LOGIN
      || row.effective_role !== row.login || row.verifier_membership !== true
      || row.worker_membership !== false || row.web_membership !== false
      || row.can_resolve_verifier_secret !== true || row.can_persist_signed_assessment !== false
      || row.can_claim_evaluation_verifier_job !== true || row.can_renew_evaluation_verifier_job !== true
      || row.can_authorize_evaluation_verifier_assessment !== true
      || row.can_persist_authorized_evaluation_verifier_assessment !== true
      || row.can_read_evaluation_gate_policy !== true || row.can_read_evaluation_predicate_configs !== true
      || row.can_read_evaluation_deliverable_sources !== true
      || row.can_read_evaluation_verifier_revision_bindings !== true || row.direct_vault_read !== false
      || row.vault_secret_relation_exists !== true
      || row.worker_can_request_evaluation_verifier_job !== true
      || row.worker_can_persist_signed_assessment !== false
      || Number(row.server_version) < 170000) fail("VERIFIER_LOGIN_IDENTITY_CHECK_FAILED");
  } finally {
    if (verifierConnected) await verifier.end();
  }

  process.stdout.write(`${JSON.stringify({ projectRef: REF, role: LOGIN, capability: CAPABILITY,
    strictTls: true, leastPrivilegeVerified: true, verifierDatabaseConnection: true,
    verifierBrokerTokenProvisioned: true, connectionSavedToIgnoredEnv: true, secretOutput: false })}\n`);
}

main().catch((error) => {
  const code = typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
    && /^[0-9A-Z]{5}$/u.test(error.code) ? error.code : undefined;
  const pgDiagnostic = typeof error === "object" && error !== null
    ? Object.fromEntries(["routine", "schema", "table", "column", "position"]
      .flatMap((key) => key in error && (typeof error[key] === "string" || typeof error[key] === "number")
        ? [[key, error[key]]] : []))
    : {};
  const message = error instanceof Error && /^[A-Z][A-Z0-9_]{0,100}$/u.test(error.message)
    ? error.message : undefined;
  process.stderr.write(`${JSON.stringify({ event: "verifier_login_provision_failed", phase,
    reason: message ?? code ?? "VERIFIER_LOGIN_PROVISION_FAILED", ...(safeDetails ? { details: safeDetails } : {}),
    ...(Object.keys(pgDiagnostic).length ? { databaseDiagnostic: pgDiagnostic } : {}) })}\n`);
  process.exitCode = 1;
});
