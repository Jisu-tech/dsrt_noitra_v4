import { randomUUID } from "node:crypto";
import { closeDatabases, database } from "@noitra/persistence";
import { registryPublisherRuntimeConfig } from "@noitra/runtime-config";
import { processOneRegistryPublicationJobV1 } from "./registry-publication-worker.js";

const publisherId = randomUUID();
const shutdown = new AbortController();

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = () => { clearTimeout(timer); signal.removeEventListener("abort", finish); resolve(); };
    const timer = setTimeout(finish, ms);
    signal.addEventListener("abort", finish, { once: true });
  });
}

process.once("SIGINT", () => shutdown.abort(new Error("REGISTRY_PUBLISHER_SHUTDOWN_REQUESTED")));
process.once("SIGTERM", () => shutdown.abort(new Error("REGISTRY_PUBLISHER_SHUTDOWN_REQUESTED")));

try {
  const runtime = registryPublisherRuntimeConfig(process.env);
  if (!runtime) {
    console.info(JSON.stringify({ level: "info", event: "registry_publisher_disabled" }));
  } else {
    const pool = database("publisher");
    await pool.query("select 1");
    console.info(JSON.stringify({ level: "info", event: "registry_publisher_ready", publisherId,
      profile: "enabled", databaseRole: "noitra_registry_publisher_login" }));
    while (!shutdown.signal.aborted) {
      const worked = await processOneRegistryPublicationJobV1({ pool, publisherId, signal: shutdown.signal });
      if (!worked) await sleep(1_000, shutdown.signal);
    }
  }
} catch (error) {
  const errorType = error instanceof Error && /^[A-Za-z][A-Za-z0-9_.]{0,63}$/u.test(error.name) ? error.name : "UnknownError";
  const databaseCode = typeof error === "object" && error !== null && "code" in error
    && typeof error.code === "string" && /^[0-9A-Z]{5}$/u.test(error.code) ? error.code : undefined;
  const failureCode = error instanceof Error && /^[A-Z][A-Z0-9_]{0,100}$/u.test(error.message) ? error.message : undefined;
  console.error(JSON.stringify({ level: "error", event: "registry_publisher_stopped", code: "REGISTRY_PUBLISHER_FAILURE",
    errorType, ...(databaseCode ? { databaseCode } : {}), ...(failureCode ? { failureCode } : {}) }));
  process.exitCode = 1;
} finally {
  shutdown.abort();
  try { await closeDatabases(); }
  catch {
    console.error(JSON.stringify({ level: "error", event: "registry_publisher_database_shutdown_failed",
      code: "REGISTRY_PUBLISHER_DATABASE_SHUTDOWN_FAILED" }));
    process.exitCode = 1;
  }
}
