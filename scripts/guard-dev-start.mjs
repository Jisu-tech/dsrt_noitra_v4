import { existsSync, readFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { resolveLocalLivePorts } from "./local-live-ports.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function readEnvValue(file, key) {
  if (!existsSync(file)) return undefined;
  const line = readFileSync(file, "utf8").split(/\r?\n/u)
    .find((entry) => entry.trimStart().startsWith(`${key}=`));
  if (!line) return undefined;
  const value = line.slice(line.indexOf("=") + 1).trim();
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
    return value.slice(1, -1);
  }
  return value.split("#", 1)[0].trim();
}

function configuredWebDevPort() {
  const manifest = JSON.parse(readFileSync(path.join(root, "apps", "web", "package.json"), "utf8"));
  const match = manifest.scripts?.dev?.match(/(?:^|\s)--port\s+([0-9]{1,5})(?:\s|$)/u);
  if (!match) throw new Error("The web development script must declare its port explicitly");
  const port = Number(match[1]);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error("The web development script declares an invalid port");
  }
  return port;
}

function requestStatus(port, timeoutMs = 5_000) {
  return new Promise((resolve) => {
    const request = http.get({ host: "127.0.0.1", port, path: "/api/v1/system/status", timeout: timeoutMs }, (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => {
        body += chunk;
        if (Buffer.byteLength(body) > 16_384) {
          request.destroy();
          resolve(null);
        }
      });
      response.on("end", () => {
        if (response.statusCode !== 200) return resolve(null);
        try { resolve(JSON.parse(body)); } catch { resolve(null); }
      });
    });
    request.once("timeout", () => { request.destroy(); resolve(null); });
    request.once("error", () => resolve(null));
  });
}

function canBind(port) {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => server.close((error) => error ? reject(error) : resolve(true)));
  });
}

export async function assertDevelopmentStartAllowed({
  appOriginText,
  port,
  getStatus = requestStatus,
  checkBind = canBind,
}) {
  const ports = resolveLocalLivePorts({ appOriginText, requestedPortText: String(port) });
  if (ports.port !== port || ports.appOriginPort !== port) {
    throw new Error("The development listener must match APP_ORIGIN so sign-in and provider requests use one origin");
  }

  const status = await getStatus(port);
  if (status?.app === "noitra") {
    throw new Error(`Noitra is already running on http://localhost:${port}. Use that app, or stop its Docker service before starting development.`);
  }
  try {
    await checkBind(port);
  } catch {
    throw new Error(`Port ${port} is already in use. Noitra development was stopped before building; close the existing service or choose its configured origin.`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const port = configuredWebDevPort();
    const appOriginText = process.env.APP_ORIGIN ?? readEnvValue(path.join(root, ".env"), "APP_ORIGIN");
    if (!appOriginText) throw new Error("APP_ORIGIN must be set in .env before starting the web development server");
    await assertDevelopmentStartAllowed({ appOriginText, port });
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Unable to validate the local development listener");
    process.exitCode = 1;
  }
}
