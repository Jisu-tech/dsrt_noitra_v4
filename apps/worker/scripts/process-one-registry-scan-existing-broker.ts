import { randomUUID } from "node:crypto";
import { closeDatabases, database } from "@noitra/persistence";
import { processOneRegistryScanJobV1 } from "../src/registry-scan-worker.js";

const controller = new AbortController();

async function main(): Promise<void> {
  let exitCode = 0;
  try {
    // The live-profile container already owns the private Storage broker on loopback.
    // Reuse the shared worker's mounted credentials and existing broker configuration;
    // starting another listener here would collide with the running service.
    const pool = database("worker");
    await pool.query("select 1");
    const processed = await processOneRegistryScanJobV1({ pool, workerId: randomUUID(), signal: controller.signal });
    process.stdout.write(`${JSON.stringify({ processed })}\n`);
  } catch (error) {
    const message = error instanceof Error && /^[A-Z][A-Z0-9_]{0,100}$/u.test(error.message)
      ? error.message : "REGISTRY_SCAN_ONESHOT_FAILED";
    const errorType = error instanceof Error && /^[A-Za-z][A-Za-z0-9_.]{0,63}$/u.test(error.name)
      ? error.name : "UnknownError";
    const code = typeof error === "object" && error !== null && "code" in error
      && typeof error.code === "string" && /^[A-Z0-9_-]{1,32}$/u.test(error.code) ? error.code : undefined;
    process.stderr.write(`${JSON.stringify({ message, errorType, ...(code ? { code } : {}) })}\n`);
    exitCode = 1;
  } finally {
    try { await closeDatabases(); }
    catch { exitCode = 1; }
    process.exitCode = exitCode;
  }
}

void main();
