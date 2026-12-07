import assert from "node:assert/strict";
import test from "node:test";
import { MODEL_EXECUTION_RELEASED_V1, webRuntimeConfig, workerRuntimeConfig } from "../packages/runtime-config/dist/index.js";

const validLiveWorker = {
  NOITRA_PRODUCT_PROFILE: "live",
  NOITRA_EXECUTION_PROFILE: "live",
  NOITRA_INTAKE_PROFILE: "disabled",
  NEXT_PUBLIC_SUPABASE_URL: "https://moikmkmowvizespxikas.supabase.co",
  WORKER_DATABASE_URL: "postgresql://worker:example-password@db.example.invalid/postgres",
};

const validLiveWeb = {
  NOITRA_PRODUCT_PROFILE: "live",
  NOITRA_EXECUTION_PROFILE: "live",
  NOITRA_DEMO_EXECUTION_PROFILE: "enabled",
  NOITRA_DEMO_OWNER_ID: "e7fabe72-e37e-4d02-ac11-dea0626e89be",
  NOITRA_DEMO_WORKSPACE_ID: "b89a870c-1aab-4670-8060-e24fdf06c923",
  NOITRA_WORK_BYOK_PROFILE: "enabled",
  NOITRA_ROUTE_AUTHORITY_PROFILE: "work_managed_pool",
  NOITRA_INTAKE_PROFILE: "disabled",
  NEXT_PUBLIC_SUPABASE_URL: "https://moikmkmowvizespxikas.supabase.co",
  NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "public-test-key",
  APP_ORIGIN: "http://localhost:3001",
  WEB_DATABASE_URL: "postgresql://web:example-password@db.example.invalid/postgres",
  NOITRA_ADMISSION_POLICY_REVISION: "test-policy-v1",
};

test("owner-scoped demo settings survive web runtime configuration", () => {
  const config = webRuntimeConfig(validLiveWeb);
  assert.equal(config.NOITRA_DEMO_EXECUTION_PROFILE, "enabled");
  assert.equal(config.NOITRA_DEMO_OWNER_ID, validLiveWeb.NOITRA_DEMO_OWNER_ID);
  assert.equal(config.NOITRA_DEMO_WORKSPACE_ID, validLiveWeb.NOITRA_DEMO_WORKSPACE_ID);
  assert.equal(MODEL_EXECUTION_RELEASED_V1, false);
});

test("the build-time release gate stays closed despite environment input", () => {
  assert.equal(MODEL_EXECUTION_RELEASED_V1, false);
  assert.throws(() => workerRuntimeConfig({
    ...validLiveWorker,
    NOITRA_MODEL_EXECUTION_PROFILE: "enabled",
    MODEL_EXECUTION_RELEASED_V1: "true",
  }), /Model execution is not released/u);
});

test("live worker configuration remains available while model sends are disabled", () => {
  const config = workerRuntimeConfig({
    ...validLiveWorker,
    NOITRA_MODEL_EXECUTION_PROFILE: "disabled",
  });
  assert.equal(config.NOITRA_EXECUTION_PROFILE, "live");
  assert.equal(config.NOITRA_MODEL_EXECUTION_PROFILE, "disabled");
  assert.equal(MODEL_EXECUTION_RELEASED_V1, false);
});

test("evaluation verification can run independently while model sends remain disabled", () => {
  const config = workerRuntimeConfig({
    ...validLiveWorker,
    NOITRA_EVALUATION_PIPELINE_PROFILE: "enabled",
    NOITRA_STORAGE_BROKER_PORT: "44000",
    NOITRA_STORAGE_BROKER_MAX_CONCURRENT: "1",
    NOITRA_STORAGE_BROKER_TOKEN: "a".repeat(48),
    NOITRA_STORAGE_SERVICE_KEY: "configured-secret-not-printed",
    NOITRA_MODEL_EXECUTION_PROFILE: "disabled",
  });
  assert.equal(config.NOITRA_EVALUATION_PIPELINE_PROFILE, "enabled");
  assert.equal(config.NOITRA_MODEL_EXECUTION_PROFILE, "disabled");
});

test("evaluation verification fails closed without the live Storage broker", () => {
  assert.throws(() => workerRuntimeConfig({
    ...validLiveWorker,
    NOITRA_EVALUATION_PIPELINE_PROFILE: "enabled",
    NOITRA_MODEL_EXECUTION_PROFILE: "disabled",
  }), /Evaluation verification and publication require/u);
});
