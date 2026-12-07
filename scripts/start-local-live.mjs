import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { resolveLocalLivePorts } from "./local-live-ports.mjs";
import { resolveLocalLiveWorkerProfiles } from "./local-live-worker-profiles.mjs";
import { resolveLocalLiveDemoProfile } from "./local-live-demo-profile.mjs";
import { checkLocalLiveAuthPages } from "./local-live-readiness.mjs";
import { resolveNoitraNextDevDistDir, resolveNoitraNextProdDistDir } from "./next-dev-cache.mjs";

const root = realpathSync(new URL("../", import.meta.url));
const webDir = path.join(root, "apps", "web");
const workerDir = path.join(root, "apps", "worker");
const containerBindRequested = process.env.NOITRA_LOCAL_LIVE_CONTAINER_BIND === "1";
const { port } = resolveLocalLivePorts({
  appOriginText: process.env.APP_ORIGIN ?? readEnv(path.join(root, ".env"), "APP_ORIGIN"),
  requestedPortText: process.env.PORT,
  publicPortText: process.env.NOITRA_PUBLIC_PORT,
  containerBindRequested,
  insideContainer: containerBindRequested && existsSync("/.dockerenv"),
});
const runtimeMode = process.env.NOITRA_LOCAL_LIVE_RUNTIME_MODE ?? "development";
if (runtimeMode !== "development" && runtimeMode !== "production") {
  throw new Error("NOITRA_LOCAL_LIVE_RUNTIME_MODE must be development or production");
}
const nextBindAddress = containerBindRequested && existsSync("/.dockerenv") ? "0.0.0.0" : "127.0.0.1";
if (containerBindRequested && nextBindAddress !== "0.0.0.0") {
  throw new Error("Refusing container bind: this launch option is valid only inside a Docker container");
}

const defaultCache = process.platform === "win32"
  ? path.join(os.homedir(), "Documents", "Codex", "_noitra-codex-cache")
  : path.join(os.homedir(), ".cache", "noitra-codex");
const cacheRoot = path.resolve(process.env.NOITRA_CODEX_CACHE_DIR ?? defaultCache);
const inside = (parent, child) => {
  const relative = path.relative(parent, child);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
};
if (inside(root, cacheRoot)) throw new Error("NOITRA_CODEX_CACHE_DIR must be outside the repository");

function readEnv(file, key) {
  if (!existsSync(file)) return undefined;
  const line = readFileSync(file, "utf8").split(/\r?\n/u).find((entry) => entry.trimStart().startsWith(`${key}=`));
  if (!line) return undefined;
  const value = line.slice(line.indexOf("=") + 1).trim();
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) return value.slice(1, -1);
  return value.split("#", 1)[0].trim();
}

const requiredLive = ["NOITRA_PRODUCT_PROFILE", "NOITRA_EXECUTION_PROFILE"];
for (const key of requiredLive) {
  if (readEnv(path.join(root, ".env"), key) !== "live") {
    throw new Error(`Refusing live startup: .env must explicitly set ${key}=live`);
  }
}
if (readEnv(path.join(root, ".env"), "NOITRA_WORK_BYOK_PROFILE") !== "enabled") {
  throw new Error("Refusing live startup: .env must explicitly set NOITRA_WORK_BYOK_PROFILE=enabled");
}
const workerEnvPath = path.join(root, ".env.worker");
for (const key of requiredLive) {
  if (readEnv(workerEnvPath, key) !== "live") {
    throw new Error(`Refusing live startup: .env.worker must explicitly set ${key}=live`);
  }
}
if (readEnv(workerEnvPath, "NOITRA_MODEL_EXECUTION_PROFILE") !== "disabled") {
  throw new Error("Refusing live startup: model execution must remain disabled until the release gate is qualified");
}
const liveWorkerProfiles = resolveLocalLiveWorkerProfiles((key) => readEnv(workerEnvPath, key));

function assertAvailable(host, wantedPort) {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", (error) => reject(new Error(`Port ${wantedPort} is unavailable on ${host}: ${error.code ?? "bind failed"}`)));
    server.listen(wantedPort, host, () => server.close((error) => error ? reject(error) : resolve()));
  });
}
async function detectExistingNoitra(portToCheck) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const request = http.get({ host: "127.0.0.1", port: portToCheck, path: "/api/v1/system/status", timeout: 8_000 }, (response) => {
      let bodyText = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => { bodyText += chunk; });
      response.on("end", () => {
        if (response.statusCode !== 200) return finish(null);
        try {
          const body = JSON.parse(bodyText);
          finish(body?.app === "noitra" ? body : null);
        } catch { finish(null); }
      });
    });
    request.on("timeout", () => { request.destroy(); finish(null); });
    request.on("error", () => finish(null));
  });
}
// Next.js development cache sharing is guarded by the selected external cache lock.
// Local production serves a prebuilt external output and needs only its selected
// listener port to be bindable; Windows may reserve conventional ports such as 3000.
const onlySelectedPortMustBeBindable = (runtimeMode === "development"
  && process.env.NOITRA_NEXT_DEV_DIST_DIR !== undefined)
  || (runtimeMode === "production" && !containerBindRequested);
const guardedPorts = onlySelectedPortMustBeBindable || containerBindRequested ? [3000, 3001, port] : [3000, 3001, 3002, port];
for (const existingPort of new Set(guardedPorts)) {
  const status = await detectExistingNoitra(existingPort);
  if (status) {
    throw new Error(`A Noitra server is already running on port ${existingPort} (${status.executionProfile ?? "unknown"} profile). Stop it before starting another Next.js process for this repository.`);
  }
  // Isolated development caches and host production builds need only the
  // selected listener to be bindable. Existing Noitra services are still
  // detected above; development cache locks and worker-port checks remain
  // separate. Unselected OS-reserved ports must not block this launch.
  if ((onlySelectedPortMustBeBindable || containerBindRequested) && existingPort !== port) continue;
  try {
    await assertAvailable("127.0.0.1", existingPort);
  } catch (error) {
    const detail = error instanceof Error ? error.message : "the bind check failed";
    throw new Error(`${detail}. Refusing to start another local stack that could write shared Next.js files.`);
  }
}
const workerHost = process.env.NOITRA_STORAGE_BROKER_HOST
  ?? readEnv(workerEnvPath, "NOITRA_STORAGE_BROKER_HOST")
  ?? "127.0.0.1";
if (!["127.0.0.1", "::1", "localhost"].includes(workerHost)) {
  throw new Error("Refusing live startup: the Storage broker must bind to loopback only");
}
const brokerPortText = process.env.NOITRA_STORAGE_BROKER_PORT
  ?? readEnv(workerEnvPath, "NOITRA_STORAGE_BROKER_PORT");
if (brokerPortText === undefined) {
  throw new Error("Refusing live startup: .env.worker must set NOITRA_STORAGE_BROKER_PORT");
}
const brokerPort = Number.parseInt(brokerPortText, 10);
if (!Number.isInteger(brokerPort) || brokerPort < 1 || brokerPort > 65_535) {
  throw new Error("Refusing live startup: NOITRA_STORAGE_BROKER_PORT must be a valid TCP port");
}
const webBrokerToken = readEnv(path.join(root, ".env"), "NOITRA_STORAGE_BROKER_TOKEN");
const workerBrokerToken = readEnv(workerEnvPath, "NOITRA_STORAGE_BROKER_TOKEN");
if (!webBrokerToken || !workerBrokerToken || webBrokerToken !== workerBrokerToken) {
  throw new Error("Refusing live startup: web and worker storage broker tokens must both be configured and match");
}
await assertAvailable(workerHost, brokerPort);

const nextCacheRoot = path.join(cacheRoot, "noitra-next");
const requestedDevDistDir = resolveNoitraNextDevDistDir(process.env.NOITRA_NEXT_DEV_DIST_DIR);
const devCacheDirectories = new Map([
  [".next-dev", "development-clean"],
  [".next-dev-fixture", "development-fixture"],
  [".next-local-live", "development-local-live"],
  [".next-local-live-docker", "development-local-live-docker"],
]);
const requestedProdDistDir = resolveNoitraNextProdDistDir(process.env.NOITRA_NEXT_PROD_DIST_DIR);
const prodDistDirectories = new Set([".next-prod", ".next-prod-build", ".next-prod-fixture", ".next-prod-ui", ".next-prod-codex"]);
let nextTarget = null;
if (runtimeMode === "development") {
  const devCacheDirectory = devCacheDirectories.get(requestedDevDistDir);
  if (!devCacheDirectory) throw new Error("NOITRA_NEXT_DEV_DIST_DIR must select a supported external development cache");
  nextTarget = path.join(nextCacheRoot, devCacheDirectory);
  const nextLink = path.join(webDir, requestedDevDistDir);
  if (!existsSync(nextLink) || realpathSync(nextLink) !== realpathSync(nextTarget) || inside(root, realpathSync(nextLink))) {
    throw new Error("The selected apps/web development output must point to its external Codex cache");
  }
}
if (runtimeMode === "production" && !prodDistDirectories.has(requestedProdDistDir)) {
  throw new Error("NOITRA_NEXT_PROD_DIST_DIR must select a supported production build directory");
}
const nextDevLockPath = nextTarget ? path.join(nextTarget, "dev", "lock") : null;
if (nextDevLockPath && existsSync(nextDevLockPath)) {
  let lock;
  try { lock = JSON.parse(readFileSync(nextDevLockPath, "utf8")); }
  catch { throw new Error("Refusing live startup: the selected Next.js cache has an unreadable development lock"); }
  if (!Number.isSafeInteger(lock?.pid) || lock.pid < 1 || !Number.isSafeInteger(lock?.port)
    || lock.port < 1 || lock.port > 65_535) {
    throw new Error("Refusing live startup: the selected Next.js cache has an invalid development lock");
  }
  let lockOwnerAlive = true;
  try { process.kill(lock.pid, 0); }
  catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ESRCH") lockOwnerAlive = false;
    else if (!(error && typeof error === "object" && "code" in error && error.code === "EPERM")) {
      throw new Error("Refusing live startup: unable to verify the selected Next.js development lock owner");
    }
  }
  if (lockOwnerAlive) {
    const status = await detectExistingNoitra(lock.port);
    const appState = status ? `Noitra ${status.executionProfile ?? "unknown"} profile` : "another application";
    throw new Error(`A Next.js development server is already using the selected external cache on port ${lock.port} (${appState}). Stop it before starting another web/worker stack.`);
  }
}

const tempRoot = path.join(cacheRoot, "tmp");
mkdirSync(tempRoot, { recursive: true });
const demoExecutionProfile = resolveLocalLiveDemoProfile((key) => readEnv(path.join(root, ".env"), key));
const env = {
  ...process.env,
  NODE_ENV: runtimeMode,
  PORT: String(port),
  NOITRA_PRODUCT_PROFILE: "live",
  NOITRA_EXECUTION_PROFILE: "live",
  NOITRA_WORK_BYOK_PROFILE: "enabled",
  NOITRA_ROUTE_AUTHORITY_PROFILE: "work_managed_pool",
  NOITRA_MODEL_EXECUTION_PROFILE: "disabled",
  ...demoExecutionProfile,
  NOITRA_STORAGE_BROKER_URL: `http://${workerHost === "::1" ? "[::1]" : workerHost}:${brokerPort}`,
  TEMP: tempRoot,
  TMP: tempRoot,
  TMPDIR: tempRoot,
  ...(runtimeMode === "development"
    ? { NOITRA_NEXT_DEV_DIST_DIR: requestedDevDistDir }
    : { NOITRA_NEXT_PROD_DIST_DIR: requestedProdDistDir }),
};
const children = new Set();
let stopping = false;
let exitCode = 0;
let resolveStopped;
const stopped = new Promise((resolve) => { resolveStopped = resolve; });
function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  exitCode = code;
  for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
  const forceTimer = setTimeout(() => {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }, 5_000);
  forceTimer.unref();
  if (children.size === 0) resolveStopped();
}
process.once("SIGINT", () => stop(130));
process.once("SIGTERM", () => stop(143));
function launch(label, args, cwd, childEnv) {
  const child = spawn(process.execPath, args, { cwd, env: childEnv, stdio: "inherit", windowsHide: true });
  children.add(child);
  child.once("error", (error) => {
    console.error(`[${label}] unable to start (${error.code ?? "spawn error"})`);
    stop(1);
  });
  child.once("exit", (code, signal) => {
    children.delete(child);
    if (!stopping) {
      console.error(`[${label}] stopped (${signal ?? `exit ${code ?? 1}`}); stopping the live-profile stack`);
      stop(code && code > 0 ? code : 1);
    }
    if (stopping && children.size === 0) resolveStopped();
  });
  return child;
}

const workerEnv = {
  ...process.env,
  NODE_ENV: runtimeMode,
  NOITRA_PRODUCT_PROFILE: "live",
  NOITRA_EXECUTION_PROFILE: "live",
  ...liveWorkerProfiles,
  NOITRA_STORAGE_BROKER_HOST: workerHost,
  NOITRA_STORAGE_BROKER_PORT: String(brokerPort),
  TEMP: tempRoot,
  TMP: tempRoot,
  TMPDIR: tempRoot,
};
if (runtimeMode === "development") {
  launch("worker", ["--env-file-if-exists=../../.env.worker", "--import", "tsx", "--watch", "src/main.ts"], workerDir, workerEnv);
  launch("web", ["scripts/next-with-optional-env.mjs", "dev", "--webpack", "--hostname", nextBindAddress], webDir, env);
} else {
  launch("worker", ["--env-file-if-exists=../../.env.worker", "dist/main.js"], workerDir, workerEnv);
  launch("web", ["scripts/next-with-optional-env.mjs", "start", "--hostname", nextBindAddress], webDir, env);
}
console.log(`Noitra live-profile web: http://localhost:${port}`);
if (nextTarget) console.log(`Next.js cache: ${nextTarget}`);
else console.log(`Next.js production build: ${path.join(webDir, requestedProdDistDir)}`);
console.log(`General model execution remains disabled by the release gate; owner-scoped demo execution is ${demoExecutionProfile.NOITRA_DEMO_EXECUTION_PROFILE}. Press Ctrl+C to stop the web and worker processes.`);

const readyDeadline = Date.now() + 90_000;
const requiredReadyChecks = 3;
let consecutiveReadyChecks = 0;
let lastStatus = null;
let lastAuthPages = null;
while (Date.now() < readyDeadline && !stopping) {
  const status = await detectExistingNoitra(port);
  if (status) lastStatus = status;
  const authPages = status?.executionProfile === "live" && status.configured === true
    && status.databaseReady === true && status.workerAvailability === "available"
    ? await checkLocalLiveAuthPages(port) : { ready: false };
  if (status) lastAuthPages = authPages;
  if (status?.executionProfile === "live" && status.configured === true
    && status.databaseReady === true && status.workerAvailability === "available") {
    consecutiveReadyChecks = authPages.ready ? consecutiveReadyChecks + 1 : 0;
  } else consecutiveReadyChecks = 0;
  if (consecutiveReadyChecks >= requiredReadyChecks) {
    console.log(`Live stack ready after ${requiredReadyChecks} consecutive checks (database=ready, worker=available, auth=ready, modelExecutionAvailable=${status.modelExecutionAvailable === true}).`);
    break;
  }
  await new Promise((resolve) => setTimeout(resolve, 1_000));
}
if (!stopping && Date.now() >= readyDeadline) {
  const authState = lastAuthPages?.routes?.map((route) => `${route.path}:${route.status}`).join(",") ?? "unavailable";
  console.error(`Live stack did not become ready within 90 seconds (profile=${lastStatus?.executionProfile ?? "unknown"}, database=${lastStatus?.databaseReady === true ? "ready" : "unavailable"}, worker=${lastStatus?.workerAvailability ?? "unknown"}, authPages=${authState}).`);
  stop(1);
}
await stopped;
process.exitCode = exitCode;
