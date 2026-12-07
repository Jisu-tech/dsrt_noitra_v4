import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { resolveLocalLiveDemoProfile } from "./local-live-demo-profile.mjs";

const OWNER = "e7fabe72-e37e-4d02-ac11-dea0626e89be";
const WORKSPACE = "b89a870c-1aab-4670-8060-e24fdf06c923";

test("enabled demo profile requires and preserves an explicit owner/workspace UUID scope", () => {
  const result = resolveLocalLiveDemoProfile((key) => ({
    NOITRA_DEMO_EXECUTION_PROFILE: "enabled",
    NOITRA_DEMO_OWNER_ID: OWNER.toUpperCase(),
    NOITRA_DEMO_WORKSPACE_ID: WORKSPACE,
  })[key]);
  assert.deepEqual(result, {
    NOITRA_DEMO_EXECUTION_PROFILE: "enabled",
    NOITRA_DEMO_OWNER_ID: OWNER,
    NOITRA_DEMO_WORKSPACE_ID: WORKSPACE,
  });
});

test("disabled demo profile has no owner or workspace scope", () => {
  assert.deepEqual(resolveLocalLiveDemoProfile(() => undefined), {
    NOITRA_DEMO_EXECUTION_PROFILE: "disabled",
  });
  assert.throws(() => resolveLocalLiveDemoProfile((key) =>
    key === "NOITRA_DEMO_OWNER_ID" ? OWNER : undefined),
  /LIVE_DEMO_PROFILE_INVALID:DISABLED_SCOPE_PRESENT/u);
});

test("enabled demo profile fails closed when its scope is absent or malformed", () => {
  assert.throws(() => resolveLocalLiveDemoProfile((key) =>
    key === "NOITRA_DEMO_EXECUTION_PROFILE" ? "enabled" : undefined),
  /LIVE_DEMO_PROFILE_INVALID:SCOPE_REQUIRED/u);
  assert.throws(() => resolveLocalLiveDemoProfile((key) => ({
    NOITRA_DEMO_EXECUTION_PROFILE: "enabled",
    NOITRA_DEMO_OWNER_ID: OWNER,
    NOITRA_DEMO_WORKSPACE_ID: "workspace",
  })[key]), /LIVE_DEMO_PROFILE_INVALID:SCOPE_UUID/u);
});

test("unknown demo profile values fail closed", () => {
  assert.throws(() => resolveLocalLiveDemoProfile((key) =>
    key === "NOITRA_DEMO_EXECUTION_PROFILE" ? "sometimes" : undefined),
  /LIVE_DEMO_PROFILE_INVALID:NOITRA_DEMO_EXECUTION_PROFILE/u);
});

test("live launcher passes only the scoped demo profile; general model release stays disabled", async () => {
  const source = await readFile(new URL("./start-local-live.mjs", import.meta.url), "utf8");
  assert.match(source, /resolveLocalLiveDemoProfile\(\(key\) => readEnv\(path\.join\(root, "\.env"\), key\)\)/u);
  assert.match(source, /\.\.\.demoExecutionProfile/u);
  assert.match(source, /NOITRA_MODEL_EXECUTION_PROFILE: "disabled"/u);
  assert.doesNotMatch(source, /NOITRA_MODEL_EXECUTION_PROFILE:\s*"enabled"/u);
});
