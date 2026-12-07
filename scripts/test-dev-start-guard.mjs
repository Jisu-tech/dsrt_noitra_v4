import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { assertDevelopmentStartAllowed } from "./guard-dev-start.mjs";

test("the web package runs the origin guard before starting Next.js", async () => {
  const manifest = JSON.parse(await readFile(new URL("../apps/web/package.json", import.meta.url), "utf8"));
  assert.match(manifest.scripts.dev, /^node \.\.\/\.\.\/scripts\/guard-dev-start\.mjs && /u);
  assert.match(manifest.scripts.dev, /--port 3001$/u);
});

test("rejects a mismatched app origin before development builds start", async () => {
  await assert.rejects(assertDevelopmentStartAllowed({
    appOriginText: "http://localhost:3000",
    port: 3001,
    getStatus: async () => null,
    checkBind: async () => true,
  }), /must match APP_ORIGIN/);
});

test("uses an existing Noitra live app instead of creating a second origin", async () => {
  await assert.rejects(assertDevelopmentStartAllowed({
    appOriginText: "http://localhost:3001",
    port: 3001,
    getStatus: async () => ({ app: "noitra", executionProfile: "live" }),
    checkBind: async () => true,
  }), /Noitra is already running on http:\/\/localhost:3001/);
});

test("stops before build when another process owns the configured port", async () => {
  await assert.rejects(assertDevelopmentStartAllowed({
    appOriginText: "http://localhost:3001",
    port: 3001,
    getStatus: async () => null,
    checkBind: async () => { throw new Error("EADDRINUSE"); },
  }), /Port 3001 is already in use/);
});

test("allows development only when the canonical port is free", async () => {
  let checkedPort;
  await assertDevelopmentStartAllowed({
    appOriginText: "http://localhost:3001",
    port: 3001,
    getStatus: async () => null,
    checkBind: async (port) => { checkedPort = port; },
  });
  assert.equal(checkedPort, 3001);
});
