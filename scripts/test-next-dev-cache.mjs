import assert from "node:assert/strict";
import test from "node:test";
import { resolveNoitraNextDevDistDir, resolveNoitraNextProdDistDir } from "./next-dev-cache.mjs";

test("the default development output uses the clean cache", () => {
  assert.equal(resolveNoitraNextDevDistDir(undefined), ".next-dev");
});

test("the known mixed-version session cache is redirected to the clean cache", () => {
  assert.equal(resolveNoitraNextDevDistDir(".next-dev-session"), ".next-dev");
});

test("explicit fixture and local-live cache selections are preserved", () => {
  assert.equal(resolveNoitraNextDevDistDir(".next-dev-fixture"), ".next-dev-fixture");
  assert.equal(resolveNoitraNextDevDistDir(".next-local-live"), ".next-local-live");
});

test("unknown cache selections are preserved for config validation to reject", () => {
  assert.equal(resolveNoitraNextDevDistDir(".next-unapproved"), ".next-unapproved");
});

test("production builds default to the external cache", () => {
assert.equal(resolveNoitraNextProdDistDir(undefined), ".next-prod-build");
});

test("explicit production cache selections are preserved", () => {
assert.equal(resolveNoitraNextProdDistDir(".next-prod"), ".next-prod");
assert.equal(resolveNoitraNextProdDistDir(".next-prod-codex"), ".next-prod-codex");
});
