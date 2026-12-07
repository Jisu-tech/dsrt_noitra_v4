import { readFile } from "node:fs/promises";
import pg from "pg";

const { Client } = pg;
const projectRef = process.env.SUPABASE_PROJECT_REF;
const confirmedRef = process.env.NOITRA_HOSTED_PROJECT_REF;
const caFile = process.env.NOITRA_DB_SSL_CA_FILE;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const services = [
  { name: "web", url: process.env.WEB_DATABASE_URL, role: "noitra_web_login" },
  { name: "worker", url: process.env.WORKER_DATABASE_URL, role: "noitra_worker_login" },
];
const adminUrl = process.env.SUPABASE_DB_ADMIN_URL;

function validateProject() {
  if (typeof projectRef !== "string" || !/^[a-z0-9]{20}$/u.test(projectRef)
    || confirmedRef !== projectRef) throw new Error("PROJECT_CONFIRMATION_MISMATCH");
  if (typeof caFile !== "string" || caFile.length === 0) throw new Error("DATABASE_CA_FILE_REQUIRED");
}

function validateDatabaseUrl(value, role) {
  if (typeof value !== "string" || value.length === 0) throw new Error("DATABASE_URL_MISSING");
  const parsed = new URL(value);
  const username = decodeURIComponent(parsed.username).toLowerCase();
  const direct = parsed.hostname === `db.${projectRef}.supabase.co`;
  const pooler = parsed.hostname.endsWith(".pooler.supabase.com");
  const expectedUser = pooler ? `${role}.${projectRef}` : role;
  if ((parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:")
    || parsed.pathname !== "/postgres" || (!direct && !pooler)
    || username !== expectedUser || pooler && parsed.port !== "5432") {
    throw new Error("DATABASE_URL_TARGET_INVALID");
  }
  return value;
}

function safeCode(error) {
  if (error instanceof Error && /^[A-Z][A-Z0-9_]{0,80}$/u.test(error.message)) return error.message;
  const code = typeof error === "object" && error !== null && "code" in error
    && typeof error.code === "string" ? error.code : "";
  // PostgreSQL SQLSTATE values are five alphanumeric characters (for example,
  // 28P01). Preserve only that stable code; never include the raw error text or
  // connection details in the diagnostic result.
  if (/^[0-9A-Z]{5}$/u.test(code)) return code;
  if (["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ETIMEDOUT", "ECONNRESET", "EACCES", "CERT_HAS_EXPIRED", "UNABLE_TO_VERIFY_LEAF_SIGNATURE"].includes(code)) return code;
  return "DATABASE_CONNECTION_FAILED";
}

async function check(service, ca) {
  let url;
  try {
    url = validateDatabaseUrl(service.url, service.role);
  } catch (error) {
    return { service: service.name, connected: false, code: safeCode(error) };
  }
  const client = new Client({ connectionString: url, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 8_000, query_timeout: 5_000,
    application_name: `noitra-hosted-login-check-${service.name}` });
  let connected = false;
  try {
    await client.connect();
    connected = true;
    const result = await client.query(`
      select current_database() as database_name, current_user as database_role,
        current_setting('server_version') as server_version
    `);
    const row = result.rows[0];
    const major = Number.parseInt(String(row?.server_version).split(".", 1)[0] ?? "", 10);
    if (row?.database_name !== "postgres" || row?.database_role !== service.role || major < 17) {
      return { service: service.name, connected: false, code: "DATABASE_IDENTITY_OR_VERSION_MISMATCH" };
    }
    return { service: service.name, connected: true, role: service.role, serverVersion: row.server_version };
  } catch (error) {
    return { service: service.name, connected: false, code: safeCode(error) };
  } finally {
    if (connected) await client.end().catch(() => undefined);
  }
}

function createClient(connectionString, ca, name) {
  return new Client({ connectionString, ssl: { ca, rejectUnauthorized: true },
    connectionTimeoutMillis: 8_000, query_timeout: 5_000, application_name: name });
}

async function activeOwnerWorkspace(ca) {
  const url = validateDatabaseUrl(adminUrl, "postgres");
  const client = createClient(url, ca, "noitra-hosted-login-check-owner-probe");
  let connected = false;
  try {
    await client.connect();
    connected = true;
    const result = await client.query(`
      select m.user_id::text as actor_id, w.id::text as workspace_id
      from public.memberships m
      join public.workspaces w on w.id = m.workspace_id and w.state = 'active'
      join auth.users u on u.id = m.user_id and u.email_confirmed_at is not null
      where m.state = 'active' and m.role = 'owner'
      order by m.user_id, w.id
      limit 1
    `);
    const row = result.rows[0];
    if (!row || !UUID.test(row.actor_id) || !UUID.test(row.workspace_id)) {
      throw new Error("CONFIRMED_OWNER_WORKSPACE_NOT_FOUND");
    }
    return { actorId: row.actor_id, workspaceId: row.workspace_id };
  } finally {
    if (connected) await client.end().catch(() => undefined);
  }
}

async function checkWorkspaceProjection(service, ca, ownerWorkspace) {
  let url;
  try {
    url = validateDatabaseUrl(service.url, service.role);
  } catch (error) {
    return { service: service.name, ready: false, code: safeCode(error),
      errorType: error instanceof Error ? error.name : typeof error };
  }
  const client = createClient(url, ca, "noitra-hosted-workspace-rpc-check");
  let connected = false;
  try {
    await client.connect();
    connected = true;
    const result = await client.query(
      "select private.list_workspaces($1::uuid) as workspaces",
      [ownerWorkspace.actorId],
    );
    const workspaces = result.rows[0]?.workspaces;
    const contractValid = Array.isArray(workspaces) && workspaces.length <= 100
      && workspaces.every((workspace) => workspace !== null && typeof workspace === "object"
        && !Array.isArray(workspace)
        && UUID.test(workspace.workspaceId)
        && typeof workspace.workspaceLabel === "string"
        && Array.isArray(workspace.enabledModes)
        && workspace.enabledModes.every((mode) => ["work", "war_soul", "war_noitra"].includes(mode)));
    const ownerWorkspaceVisible = contractValid && workspaces.some((workspace) => workspace.workspaceId === ownerWorkspace.workspaceId);
    return {
      service: service.name,
      ready: service.role === "noitra_web_login" && ownerWorkspaceVisible,
      workspaceRpc: true,
      workspaceContractValid: contractValid,
      ownerWorkspaceVisible,
      ...(service.role !== "noitra_web_login" ? { code: "WORKSPACE_RPC_REQUIRES_WEB_LOGIN" } : {}),
    };
  } catch (error) {
    return { service: service.name, ready: false, code: safeCode(error) };
  } finally {
    if (connected) await client.end().catch(() => undefined);
  }
}

async function main() {
  try {
    validateProject();
    const ca = await readFile(caFile, "utf8");
    if (!ca.includes("-----BEGIN CERTIFICATE-----")) throw new Error("DATABASE_CA_CERTIFICATE_INVALID");
    const results = [];
    for (const service of services) results.push(await check(service, ca));
    let workspaceProjection = { ready: false, code: "WEB_DATABASE_LOGIN_UNAVAILABLE" };
    if (results.some((result) => result.service === "web" && result.connected)) {
      try {
        const ownerWorkspace = await activeOwnerWorkspace(ca);
        workspaceProjection = await checkWorkspaceProjection(services[0], ca, ownerWorkspace);
      } catch (error) {
        workspaceProjection = { ready: false, code: safeCode(error),
          errorType: error instanceof Error ? error.name : typeof error };
      }
    }
    process.stdout.write(`${JSON.stringify({ projectRef, results, workspaceProjection })}\n`);
    if (results.some((result) => !result.connected) || !workspaceProjection.ready) process.exitCode = 1;
  } catch (error) {
    process.stderr.write(`${safeCode(error)}\n`);
    process.exitCode = 1;
  }
}

await main();
