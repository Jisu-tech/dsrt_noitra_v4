import { randomBytes, randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const { Client } = pg;
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const envPath = path.join(root, ".env");
const workerEnvPath = path.join(root, ".env.worker");
const adminUrl = process.env.NOITRA_LOCAL_ADMIN_DATABASE_URL;
const actorId = process.env.NOITRA_LOCAL_USER_ID;
const workspaceName = process.env.NOITRA_LOCAL_WORKSPACE_NAME?.trim();
const budgetLimit = Number(process.env.NOITRA_LOCAL_BUDGET_REQUESTS);
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function required(value, name) {
  if (!value) throw new Error(`${name}_REQUIRED`);
  return value;
}

function quoteLiteral(value) {
  return `'${value.replaceAll("'", "''")}'`;
}

function setEnvValues(source, values) {
  const lines = source.replaceAll("\r\n", "\n").split("\n");
  for (const [key, value] of Object.entries(values)) {
    const line = `${key}=${JSON.stringify(value)}`;
    const existing = lines.findIndex((item) => new RegExp(`^\\s*${key}\\s*=`).test(item));
    if (existing < 0) lines.push(line);
    else lines[existing] = line;
  }
  return `${lines.join("\n").replace(/\n+$/, "")}\n`;
}

function databaseUrl(username, password) {
  const url = new URL(adminUrl);
  url.username = username;
  url.password = password;
  return url.toString();
}

async function readOptionalFile(filePath) {
  try { return { exists: true, contents: await readFile(filePath, "utf8") }; }
  catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return { exists: false, contents: "" };
    throw error;
  }
}

async function stagePrivateFile(filePath, contents, suffix) {
  const temporaryPath = `${filePath}.${suffix}.tmp`;
  await writeFile(temporaryPath, contents, { encoding: "utf8", mode: 0o600, flag: "wx" });
  return temporaryPath;
}

async function restoreFile(filePath, snapshot, suffix) {
  if (snapshot.exists) {
    const temporaryPath = await stagePrivateFile(filePath, snapshot.contents, suffix);
    await rename(temporaryPath, filePath);
  } else {
    await rm(filePath, { force: true });
  }
}

async function ensureLoginRole(client, login, capabilityRole, password) {
  const exists = await client.query("select 1 from pg_catalog.pg_roles where rolname=$1", [login]);
  const escaped = quoteLiteral(password);
  if (exists.rowCount) await client.query(`alter role ${login} with login inherit password ${escaped}`);
  else await client.query(`create role ${login} with login inherit password ${escaped}`);
  await client.query(`grant ${capabilityRole} to ${login}`);
}

async function main() {
  if (process.env.NODE_ENV === "production") throw new Error("LOCAL_PROVISIONING_FORBIDDEN_IN_PRODUCTION");
  const dbUrl = new URL(required(adminUrl, "NOITRA_LOCAL_ADMIN_DATABASE_URL"));
  if (!["localhost", "127.0.0.1", "::1"].includes(dbUrl.hostname) || dbUrl.port !== "54322" || dbUrl.pathname !== "/postgres") {
    throw new Error("LOCAL_ADMIN_DATABASE_URL_MUST_TARGET_LOCAL_SUPABASE_POSTGRES_54322");
  }
  if (decodeURIComponent(dbUrl.username) !== "postgres" || !dbUrl.password) throw new Error("LOCAL_ADMIN_DATABASE_URL_MUST_USE_LOCAL_POSTGRES_ADMIN");
  if (!uuidPattern.test(required(actorId, "NOITRA_LOCAL_USER_ID"))) throw new Error("NOITRA_LOCAL_USER_ID_INVALID");
  if (!workspaceName || workspaceName.length > 120) throw new Error("NOITRA_LOCAL_WORKSPACE_NAME_MUST_BE_1_TO_120_CHARACTERS");
  if (!Number.isSafeInteger(budgetLimit) || budgetLimit < 1) throw new Error("NOITRA_LOCAL_BUDGET_REQUESTS_MUST_BE_A_POSITIVE_INTEGER");

  const webPassword = randomBytes(32).toString("base64url");
  const workerPassword = randomBytes(32).toString("base64url");
  const client = new Client({ connectionString: dbUrl.toString(), application_name: "noitra-local-provisioner", connectionTimeoutMillis: 5_000 });
  await client.connect();
  let transactionStarted = false;
  const fileSuffix = randomUUID();
  let envSnapshot;
  let workerEnvSnapshot;
  let envTempPath;
  let workerEnvTempPath;
  let filesReplaced = false;
  let commitOutcomeUnknown = false;
  let commitSucceeded = false;
  let workspaceId;
  try {
    const identity = await client.query("select id from auth.users where id=$1::uuid and email_confirmed_at is not null", [actorId]);
    if (!identity.rowCount) throw new Error("CONFIRMED_LOCAL_AUTH_USER_NOT_FOUND");
    const roles = await client.query("select rolname from pg_catalog.pg_roles where rolname = any($1::text[])", [["noitra_rpc_owner", "noitra_web", "noitra_worker"]]);
    const foundRoles = new Set(roles.rows.map((row) => row.rolname));
    for (const role of ["noitra_rpc_owner", "noitra_web", "noitra_worker"]) if (!foundRoles.has(role)) throw new Error("NOITRA_MIGRATIONS_NOT_APPLIED");

    await client.query("begin");
    transactionStarted = true;
    await ensureLoginRole(client, "noitra_web_login", "noitra_web", webPassword);
    await ensureLoginRole(client, "noitra_worker_login", "noitra_worker", workerPassword);
    const workspace = await client.query(
      "select w.id from public.workspaces w join public.memberships m on m.workspace_id=w.id where w.name=$1 and w.state='active' and m.user_id=$2::uuid and m.role='owner' and m.state='active' order by w.created_at limit 1",
      [workspaceName, actorId],
    );
    workspaceId = workspace.rows[0]?.id;
    if (!workspaceId) {
      workspaceId = randomUUID();
      await client.query("insert into public.workspaces(id,name) values($1::uuid,$2)", [workspaceId, workspaceName]);
      await client.query("insert into public.memberships(workspace_id,user_id,role,state) values($1::uuid,$2::uuid,'owner','active')", [workspaceId, actorId]);
    }
    await client.query("insert into public.mode_entitlements(workspace_id,kind,enabled) values($1::uuid,'work',true) on conflict(workspace_id,kind) do update set enabled=true", [workspaceId]);
    const budget = await client.query(
      "insert into public.budget_accounts(workspace_id,payer_ref,resource_unit,period_start,period_end,limit_units) values($1::uuid,'local-fixture','request',date_trunc('month',transaction_timestamp()),date_trunc('month',transaction_timestamp())+interval '1 month',$2::bigint) on conflict(workspace_id,payer_ref,resource_unit,period_start,period_end) do nothing",
      [workspaceId, String(budgetLimit)],
    );
    if (!budget.rowCount) {
      const currentBudget = await client.query(
        "select limit_units from public.budget_accounts where workspace_id=$1::uuid and payer_ref='local-fixture' and resource_unit='request' and period_start=date_trunc('month',transaction_timestamp()) and period_end=date_trunc('month',transaction_timestamp())+interval '1 month'",
        [workspaceId],
      );
      if (String(currentBudget.rows[0]?.limit_units) !== String(budgetLimit)) throw new Error("LOCAL_BUDGET_LIMIT_CONFLICT_EXISTING_ACCOUNT_NOT_CHANGED");
    }

    envSnapshot = await readOptionalFile(envPath);
    workerEnvSnapshot = await readOptionalFile(workerEnvPath);
    const nextEnv = setEnvValues(envSnapshot.contents, {
      APP_ORIGIN: "http://localhost:3000",
      NOITRA_PRODUCT_PROFILE: "fixture",
      NOITRA_EXECUTION_PROFILE: "fixture",
      NOITRA_INTAKE_PROFILE: "disabled",
      NOITRA_ADMISSION_POLICY_REVISION: "local-fixture-v1",
      WEB_DATABASE_URL: databaseUrl("noitra_web_login", webPassword),
    });
    let workerEnvSource = workerEnvSnapshot.contents;
    if (!workerEnvSnapshot.exists) workerEnvSource = await readFile(path.join(root, ".env.worker.example"), "utf8");
    const nextWorkerEnv = setEnvValues(workerEnvSource, {
      NOITRA_PRODUCT_PROFILE: "fixture",
      NOITRA_EXECUTION_PROFILE: "fixture",
      NOITRA_INTAKE_PROFILE: "disabled",
      WORKER_DATABASE_URL: databaseUrl("noitra_worker_login", workerPassword),
    });
    envTempPath = await stagePrivateFile(envPath, nextEnv, fileSuffix);
    workerEnvTempPath = await stagePrivateFile(workerEnvPath, nextWorkerEnv, fileSuffix);
    // Mark before the first rename so a failure between the two replacements
    // restores whichever file may already have changed.
    filesReplaced = true;
    await rename(envTempPath, envPath);
    envTempPath = undefined;
    await rename(workerEnvTempPath, workerEnvPath);
    workerEnvTempPath = undefined;
    // PostgreSQL role DDL is transactional, so files are staged and installed while
    // the role/workspace transaction is open. A normal error restores the old files
    // and rolls back; an ambiguous COMMIT keeps matching credentials for recovery.
    try {
      await client.query("commit");
      commitSucceeded = true;
    } catch (commitError) {
      commitOutcomeUnknown = true;
      process.stderr.write("Local database commit acknowledgement was lost; generated credentials were preserved in the ignored environment files. Verify the workspace and login roles before rerunning provisioning.\n");
      throw commitError;
    }
    transactionStarted = false;
    process.stdout.write(`Local fixture workspace provisioned. Workspace ID: ${workspaceId}\n`);
    process.stdout.write("The web DB login URL was written to ignored .env; the worker DB login URL was written to ignored .env.worker. Set the public Supabase URL and publishable key in .env from local Supabase status output.\n");
  } catch (error) {
    if (transactionStarted && !commitOutcomeUnknown) await client.query("rollback").catch(() => undefined);
    if (filesReplaced && !commitSucceeded && !commitOutcomeUnknown) {
      const restoreErrors = await Promise.allSettled([
        restoreFile(envPath, envSnapshot, `${fileSuffix}-restore-env`),
        restoreFile(workerEnvPath, workerEnvSnapshot, `${fileSuffix}-restore-worker`),
      ]);
      if (restoreErrors.some((result) => result.status === "rejected")) {
        process.stderr.write("Environment rollback was incomplete; inspect the ignored .env files before retrying provisioning.\n");
      }
    }
    throw error;
  } finally {
    if (envTempPath) await rm(envTempPath, { force: true }).catch(() => undefined);
    if (workerEnvTempPath) await rm(workerEnvTempPath, { force: true }).catch(() => undefined);
    await client.end();
  }
}

main().catch((error) => {
  const code = error instanceof Error ? error.message.replace(/[^A-Z0-9_:-]/gi, "_").slice(0, 120) : "LOCAL_PROVISIONING_FAILED";
  process.stderr.write(`Local fixture provisioning failed: ${code}\n`);
  process.exitCode = 1;
});
