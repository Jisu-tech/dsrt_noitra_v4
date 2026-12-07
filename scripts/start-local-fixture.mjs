import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import process from "node:process";

const root = realpathSync(new URL("../", import.meta.url));
const webDir = path.join(root, "apps", "web");
const workerDir = path.join(root, "apps", "worker");
const port = Number.parseInt(process.env.PORT ?? "3001", 10);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("PORT must be a valid TCP port");

const defaultCache = process.platform === "win32"
  ? path.join(os.homedir(), "Documents", "Codex", "noitra-runtime-cache")
  : path.join(os.homedir(), ".cache", "noitra-codex");
const cacheRoot = path.resolve(process.env.NOITRA_CODEX_CACHE_DIR ?? defaultCache);
const isWithin = (parent, child) => {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
};
if (isWithin(root, cacheRoot)) throw new Error("NOITRA_CODEX_CACHE_DIR must be outside the repository");

const nextCacheRoot = path.join(cacheRoot, "noitra-next");
const nextTarget = path.join(nextCacheRoot, "development-fixture");
const nextLink = path.join(webDir, ".next-dev-fixture");
mkdirSync(nextTarget, { recursive: true });
if (existsSync(nextLink)) {
  const linkedTarget = realpathSync(nextLink);
  if (linkedTarget !== realpathSync(nextTarget) || isWithin(root, linkedTarget)) {
    throw new Error("apps/web/.next-dev-fixture exists but does not point to the configured external cache");
  }
} else {
  symlinkSync(nextTarget, nextLink, process.platform === "win32" ? "junction" : "dir");
}
// Node resolves externalized server dependencies relative to the generated route
// bundle. Make the repository's already-installed dependencies visible from the
// external dist directory without copying or caching another package tree.
const moduleLink = path.join(nextCacheRoot, "node_modules");
const moduleTarget = realpathSync(path.join(root, "node_modules"));
if (existsSync(moduleLink)) {
  if (realpathSync(moduleLink) !== moduleTarget) throw new Error("External Next cache node_modules link points somewhere unexpected");
} else {
  symlinkSync(moduleTarget, moduleLink, process.platform === "win32" ? "junction" : "dir");
}

const tempRoot = path.join(cacheRoot, "tmp");
mkdirSync(tempRoot, { recursive: true });

function assertPortAvailable(host, wantedPort) {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", (error) => reject(new Error(`Port ${wantedPort} is unavailable on ${host}: ${error.code ?? "bind failed"}`)));
    server.listen(wantedPort, host, () => server.close((error) => error ? reject(error) : resolve()));
  });
}

function readNonSecretEnvValue(filePath, name) {
  if (!existsSync(filePath)) return undefined;
  const line = readFileSync(filePath, "utf8").split(/\r?\n/u).find((entry) => entry.trimStart().startsWith(`${name}=`));
  if (!line) return undefined;
  const raw = line.slice(line.indexOf("=") + 1).trim();
  if (raw.startsWith('"') && raw.endsWith('"')) return raw.slice(1, -1);
  if (raw.startsWith("'") && raw.endsWith("'")) return raw.slice(1, -1);
  return raw.split("#", 1)[0].trim();
}

async function portIsAvailable(host, wantedPort) {
  try {
    await assertPortAvailable(host, wantedPort);
    return true;
  } catch {
    return false;
  }
}

async function readExistingNoitraStatus(wantedPort) {
  try {
    const response = await fetch(`http://127.0.0.1:${wantedPort}/api/v1/system/status`, {
      signal: AbortSignal.timeout(12_000),
    });
    if (!response.ok) return null;
    const body = await response.json();
    return body?.app === "noitra" ? body : null;
  } catch {
    return null;
  }
}

async function startFixture() {
for (const candidatePort of [...new Set([port, 3001, 3000])]) {
  if (await portIsAvailable("127.0.0.1", candidatePort)) continue;
  const existing = await readExistingNoitraStatus(candidatePort);
  if (existing) {
    console.log(`Noitra is already running at http://127.0.0.1:${candidatePort}; reusing it without starting a second Next.js server.`);
    console.log(`Existing status: executionProfile=${existing.executionProfile ?? "unknown"}, worker=${existing.workerAvailability ?? "unknown"}, modelExecutionAvailable=${existing.modelExecutionAvailable === true}.`);
    return;
  }
  throw new Error(`Port ${candidatePort} is occupied and is not a verified Noitra server; refusing to start a second Next.js server for this repository.`);
}

const sharedEnv = {
  ...process.env,
  TEMP: tempRoot,
  TMP: tempRoot,
  TMPDIR: tempRoot,
  COREPACK_HOME: path.join(cacheRoot, "corepack"),
};
const webEnv = {
  ...sharedEnv,
  NODE_ENV: "development",
  NOITRA_PRODUCT_PROFILE: "fixture",
  NOITRA_EXECUTION_PROFILE: "fixture",
  NOITRA_NEXT_DEV_DIST_DIR: ".next-dev-fixture",
  PORT: String(port),
};
const workerEnv = {
  ...sharedEnv,
  NOITRA_PRODUCT_PROFILE: "fixture",
  NOITRA_EXECUTION_PROFILE: "fixture",
  NOITRA_ASSESSMENT_PROFILE: "disabled",
  NOITRA_PLANNING_PROFILE: "disabled",
  NOITRA_ROUTING_PROFILE: "disabled",
  NOITRA_MODEL_EXECUTION_PROFILE: "disabled",
  NOITRA_BILLING_IMPORT_PROFILE: "disabled",
  NOITRA_REGISTRY_SCAN_PROFILE: "disabled",
  NOITRA_REGISTRY_PUBLISH_PROFILE: "disabled",
  NOITRA_INTAKE_PROFILE: "disabled",
  NOITRA_WORK_BYOK_PROFILE: "disabled",
  NOITRA_WAR_SOUL_BYOK_PROFILE: "disabled",
  NOITRA_ROUTE_AUTHORITY_PROFILE: "disabled",
};

const children = new Set();
let stopping = false;
let exitCode = 0;
function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  exitCode = code;
  for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
  const forceTimer = setTimeout(() => {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }, 5000);
  forceTimer.unref();
}
process.once("SIGINT", () => stop(130));
process.once("SIGTERM", () => stop(143));

function launch(label, args, cwd, env) {
  const child = spawn(process.execPath, args, { cwd, env, stdio: "inherit", windowsHide: true });
  children.add(child);
  child.once("error", (error) => {
    console.error(`[${label}] unable to start (${error.code ?? "spawn error"})`);
    stop(1);
  });
  child.once("exit", (code, signal) => {
    children.delete(child);
    if (!stopping) {
      console.error(`[${label}] stopped (${signal ?? `exit ${code ?? 1}`}); stopping the fixture stack`);
      stop(code && code > 0 ? code : 1);
    }
    if (stopping && children.size === 0) process.exit(exitCode);
  });
  return child;
}

const workerPort = Number.parseInt(readNonSecretEnvValue(path.join(root, ".env.worker"), "NOITRA_STORAGE_BROKER_PORT") ?? "", 10);
const workerHost = readNonSecretEnvValue(path.join(root, ".env.worker"), "NOITRA_STORAGE_BROKER_HOST") ?? "127.0.0.1";
let workerStarted = false;
if (Number.isInteger(workerPort) && workerPort >= 1 && workerPort <= 65535
  && !(await portIsAvailable(workerHost, workerPort))) {
  console.log(`Worker not started: a listener already owns the configured storage broker port ${workerPort}; leaving it untouched.`);
} else {
  launch("worker", ["--env-file-if-exists=../../.env.worker", "--import", "tsx", "--watch", "src/main.ts"], workerDir, workerEnv);
  workerStarted = true;
}
const web = launch("web", ["scripts/next-with-optional-env.mjs", "dev", "--webpack", "--hostname", "127.0.0.1"], webDir, webEnv);
console.log(`Noitra fixture: http://127.0.0.1:${port}`);
console.log(`Next.js cache: ${nextTarget}`);
console.log(`Model execution is forced off; local worker started=${workerStarted}.`);

const deadline = Date.now() + 60_000;
while (Date.now() < deadline && !stopping && web.exitCode === null) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/v1/system/status`, { signal: AbortSignal.timeout(2_000) });
    if (response.ok) {
      const status = await response.json();
      console.log(`Web status ready (fixture=${status.executionProfile === "fixture"}, worker=${status.workerAvailability ?? "unknown"}, modelExecutionAvailable=${status.modelExecutionAvailable === true}).`);
      break;
    }
  } catch { /* Next.js is still starting. */ }
  await new Promise((resolve) => setTimeout(resolve, 1_000));
}
if (!stopping && web.exitCode === null && Date.now() >= deadline) {
  console.error("Web status endpoint did not become ready within 60 seconds");
  stop(1);
}
if (!stopping) await new Promise((resolve) => {
  const check = setInterval(() => {
    if (stopping && children.size === 0) {
      clearInterval(check);
      resolve();
    }
  }, 100);
});
}

await startFixture();
