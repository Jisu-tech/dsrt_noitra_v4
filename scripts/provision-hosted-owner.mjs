import { randomUUID } from "node:crypto";
import pg from "pg";

const { Client } = pg;
const projectRef = process.env.SUPABASE_PROJECT_REF;
const expectedProjectRef = process.env.NOITRA_HOSTED_PROJECT_REF;
const actorId = process.env.NOITRA_HOSTED_OWNER_USER_ID;
const workspaceName = process.env.NOITRA_HOSTED_WORKSPACE_NAME?.trim();
const confirmation = process.env.NOITRA_HOSTED_PROVISION_CONFIRM;
const databaseUrl = process.env.SUPABASE_DB_URL;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function requireValue(value, name) {
  if (!value) throw new Error(`${name}_REQUIRED`);
  return value;
}

function isSupabaseDatabaseTarget(parsedUrl, ref) {
  if (parsedUrl.pathname !== "/postgres") return false;
  const host = parsedUrl.hostname.toLowerCase();
  const username = decodeURIComponent(parsedUrl.username).toLowerCase();
  const direct = host === `db.${ref}.supabase.co`;
  const pooler = host.endsWith(".pooler.supabase.com") && username === `postgres.${ref}`;
  return direct || pooler;
}

function validateTarget() {
  requireValue(databaseUrl, "SUPABASE_DB_URL");
  const ref = requireValue(projectRef, "SUPABASE_PROJECT_REF");
  if (requireValue(expectedProjectRef, "NOITRA_HOSTED_PROJECT_REF") !== ref) throw new Error("PROJECT_CONFIRMATION_MISMATCH");
  if (!/^[a-z0-9]{20}$/.test(ref)) throw new Error("SUPABASE_PROJECT_REF_INVALID");
  if (confirmation !== `PROVISION_FIRST_OWNER:${ref}`) throw new Error("EXPLICIT_PROJECT_CONFIRMATION_REQUIRED");
  if (!uuidPattern.test(requireValue(actorId, "NOITRA_HOSTED_OWNER_USER_ID"))) throw new Error("OWNER_USER_ID_INVALID");
  if (!workspaceName || workspaceName.length > 120) throw new Error("WORKSPACE_NAME_MUST_BE_1_TO_120_CHARACTERS");

  const parsed = new URL(databaseUrl);
  if (!isSupabaseDatabaseTarget(parsed, ref)) throw new Error("DATABASE_URL_PROJECT_REF_MISMATCH");
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") throw new Error("DATABASE_URL_SCHEME_INVALID");
}

async function provision() {
  validateTarget();
  const client = new Client({ connectionString: databaseUrl, application_name: "noitra-hosted-owner-provisioner", connectionTimeoutMillis: 5_000 });
  await client.connect();
  try {
    const server = await client.query("select current_database() as database_name, current_user as database_role, current_setting('server_version_num')::integer as server_version_num");
    if (server.rows[0]?.database_name !== "postgres" || server.rows[0]?.database_role !== "postgres" || Number(server.rows[0]?.server_version_num) < 160000) {
      throw new Error("HOSTED_ADMIN_DATABASE_CONNECTION_REQUIRED");
    }
    const identity = await client.query(
      "select id from auth.users where id=$1::uuid and email_confirmed_at is not null",
      [actorId],
    );
    if (!identity.rowCount) throw new Error("CONFIRMED_AUTH_USER_NOT_FOUND");

    await client.query("begin");
    try {
      await client.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`noitra-owner:${actorId}:${workspaceName}`]);
      const existing = await client.query(
        `select w.id, w.state as workspace_state, m.role, m.state
           from public.workspaces w
           join public.memberships m on m.workspace_id=w.id
          where w.name=$1 and m.user_id=$2::uuid
          order by w.created_at
          limit 2
          for update of w,m`,
        [workspaceName, actorId],
      );
      if (existing.rowCount && (existing.rowCount !== 1 || existing.rows[0]?.workspace_state !== "active" || existing.rows[0]?.role !== "owner" || existing.rows[0]?.state !== "active")) {
        throw new Error("WORKSPACE_OWNER_CONFLICT");
      }
      let workspaceId = existing.rows[0]?.id;
      if (!workspaceId) {
        workspaceId = randomUUID();
        await client.query("insert into public.workspaces(id,name) values($1::uuid,$2)", [workspaceId, workspaceName]);
        await client.query(
          "insert into public.memberships(workspace_id,user_id,role,state) values($1::uuid,$2::uuid,'owner','active')",
          [workspaceId, actorId],
        );
      }
      await client.query("commit");
      process.stdout.write(`Hosted owner workspace provisioned. Workspace ID: ${workspaceId}\n`);
      process.stdout.write("No model access, policy, catalog, entitlement, or budget was enabled. Configure and approve those separately before admitting tasks.\n");
    } catch (error) {
      await client.query("rollback").catch(() => undefined);
      throw error;
    }
  } finally {
    await client.end();
  }
}

provision().catch((error) => {
  const message = error instanceof Error ? error.message : "";
  const code = /^[A-Z][A-Z0-9_]{0,100}$/.test(message) ? message : "HOSTED_OWNER_PROVISIONING_FAILED";
  process.stderr.write(`Hosted owner provisioning failed: ${code}\n`);
  process.exitCode = 1;
});
