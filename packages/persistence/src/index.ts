import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import type { Pool, PoolClient, QueryResultRow } from "pg";
import { databaseRuntimeConfig } from "@noitra/runtime-config";

export type DatabaseRole = "web" | "worker" | "publisher" | "verifier";

const pools = new Map<DatabaseRole, Pool>();
const requireFromWorkspace = createRequire(resolve(process.cwd(), "package.json"));

export function database(role: DatabaseRole): Pool {
  const existing = pools.get(role);
  if (existing) return existing;
  const runtime = databaseRuntimeConfig(role, process.env);
  assertDatabaseRoleLogin(role, runtime.connectionString, runtime.supabaseProjectRef);
  const parsedUrl = new URL(runtime.connectionString);
  const localHosts = new Set(["localhost", "127.0.0.1", "::1"]);
  const ssl = localHosts.has(parsedUrl.hostname) ? undefined : {
    rejectUnauthorized: true,
    ...(runtime.sslCaFile === undefined ? {} : { ca: readFileSync(runtime.sslCaFile, "utf8") }),
  };
  // Loading `pg` at module initialization makes Next.js import it while collecting
  // route configuration. Keep database access lazy so build-time route inspection
  // remains independent of credentials and generated output-cache location.
  const { Pool: PoolConstructor } = requireFromWorkspace("pg") as typeof import("pg");
  const pool = new PoolConstructor({
    connectionString: runtime.connectionString,
    max: runtime.poolMax,
    idleTimeoutMillis: runtime.idleTimeoutMs,
    connectionTimeoutMillis: runtime.connectionTimeoutMs,
    statement_timeout: runtime.statementTimeoutMs,
    lock_timeout: runtime.lockTimeoutMs,
    idle_in_transaction_session_timeout: runtime.idleInTransactionTimeoutMs,
    application_name: `noitra-${role}`,
    ssl,
  });
  pool.on("error", (error: Error & { code?: unknown }) => {
    const errorType = /^[A-Za-z][A-Za-z0-9_.]{0,63}$/.test(error.name) ? error.name : "UnknownError";
    const errorCode = typeof error.code === "string" && /^[A-Z0-9_-]{1,32}$/.test(error.code) ? error.code : undefined;
    console.error(JSON.stringify({
      level: "error",
      event: "database_idle_client_error",
      role,
      errorType,
      ...(errorCode ? { errorCode } : {}),
    }));
  });
  pools.set(role, pool);
  return pool;
}

export function assertDatabaseRoleLogin(role: DatabaseRole, connectionString: string, projectRef?: string): void {
  const expectedLogin = role === "web" ? "noitra_web_login"
    : role === "worker" ? "noitra_worker_login"
      : role === "publisher" ? "noitra_registry_publisher_login" : "noitra_verifier_login";
  let login: string;
  try {
    login = decodeURIComponent(new URL(connectionString).username);
  } catch {
    throw new Error("DATABASE_URL_INVALID");
  }
  const acceptedLogins = projectRef
    ? [expectedLogin, `${expectedLogin}.${projectRef}`]
    : [expectedLogin];
  if (!acceptedLogins.includes(login)) throw new Error("DATABASE_ROLE_INVALID");
}

export async function inTransaction<T>(client: PoolClient, work: () => Promise<T>): Promise<T> {
  await client.query("BEGIN");
  try {
    const result = await work();
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch { /* Preserve the original failure. */ }
    throw error;
  }
}

export async function queryRows<T extends QueryResultRow>(role: DatabaseRole, sql: string, values: readonly unknown[] = []): Promise<T[]> {
  const result = await database(role).query<T>(sql, [...values]);
  return result.rows;
}

export async function closeDatabases(): Promise<void> {
  const current = [...pools.values()];
  pools.clear();
  await Promise.all(current.map((pool) => pool.end()));
}
