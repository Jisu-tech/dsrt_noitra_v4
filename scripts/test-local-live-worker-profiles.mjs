import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { resolveLocalLiveWorkerProfiles } from "./local-live-worker-profiles.mjs";

test("live worker launcher honors explicit non-model profiles from its worker env file", () => {
  const profiles = resolveLocalLiveWorkerProfiles((name) => ({
    NOITRA_ASSESSMENT_PROFILE: "deterministic",
    NOITRA_PLANNING_PROFILE: "deterministic",
    NOITRA_ROUTING_PROFILE: "enabled",
    NOITRA_EVALUATION_PIPELINE_PROFILE: "enabled",
    NOITRA_BILLING_IMPORT_PROFILE: "disabled",
    NOITRA_REGISTRY_SCAN_PROFILE: "enabled",
    NOITRA_INTAKE_PROFILE: "disabled",
    NOITRA_MODEL_EXECUTION_PROFILE: "disabled",
  })[name]);

  assert.equal(profiles.NOITRA_ASSESSMENT_PROFILE, "deterministic");
  assert.equal(profiles.NOITRA_PLANNING_PROFILE, "deterministic");
  assert.equal(profiles.NOITRA_ROUTING_PROFILE, "enabled");
  assert.equal(profiles.NOITRA_EVALUATION_PIPELINE_PROFILE, "enabled");
  assert.equal(profiles.NOITRA_REGISTRY_SCAN_PROFILE, "enabled");
  assert.equal(profiles.NOITRA_MODEL_EXECUTION_PROFILE, "disabled");
});

test("omitted worker profiles default to disabled", () => {
  const profiles = resolveLocalLiveWorkerProfiles(() => undefined);
  assert.ok(Object.values(profiles).every((value) => value === "disabled"));
});

test("unknown profile values fail startup instead of being silently coerced", () => {
  assert.throws(() => resolveLocalLiveWorkerProfiles((name) =>
    name === "NOITRA_REGISTRY_SCAN_PROFILE" ? "sometimes" : undefined),
  /WORKER_PROFILE_INVALID:NOITRA_REGISTRY_SCAN_PROFILE/u);
});

test("the live launcher cannot enable model execution through env configuration", () => {
  assert.throws(() => resolveLocalLiveWorkerProfiles((name) =>
    name === "NOITRA_MODEL_EXECUTION_PROFILE" ? "enabled" : undefined),
  /WORKER_PROFILE_INVALID:NOITRA_MODEL_EXECUTION_PROFILE/u);
});

test("the live launcher passes resolved worker profiles to the worker process", async () => {
  const source = await readFile(new URL("./start-local-live.mjs", import.meta.url), "utf8");
  assert.match(source, /resolveLocalLiveWorkerProfiles\(\(key\) => readEnv\(workerEnvPath, key\)\)/u);
  assert.match(source, /\.\.\.liveWorkerProfiles/u);
  assert.match(source, /readEnv\(workerEnvPath, "NOITRA_MODEL_EXECUTION_PROFILE"\) !== "disabled"/u);
});
