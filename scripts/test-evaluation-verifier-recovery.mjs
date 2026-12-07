import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { resolve } from "node:path";

const script = resolve("scripts/evaluation-verifier-recovery.mjs");

function run(...args) {
  return spawnSync(process.execPath, ["--env-file-if-exists=.env.operator", script, ...args], {
    cwd: process.cwd(), encoding: "utf8", env: { ...process.env }, timeout: 5_000,
  });
}

test("help is available without database credentials", () => {
  const result = run("--help");
  assert.equal(result.status, 0);
  assert.match(result.stdout, /retry <verifier\|bootstrap>/u);
});

test("invalid queue names and unsafe inputs fail before database configuration", () => {
  const invalidQueue = run("list", "__proto__");
  assert.equal(invalidQueue.status, 1);
  assert.equal(invalidQueue.stderr.trim(), "QUEUE_KIND_INVALID");

  const tooMany = run("list", "verifier", "51");
  assert.equal(tooMany.status, 1);
  assert.equal(tooMany.stderr.trim(), "ARGUMENTS_INVALID");

  const invalidReference = run("retry", "verifier", "00000000-0000-4000-8000-000000000001",
    "VERIFIER_LEASE_EXPIRED", "OTHER_REVIEWED", "secret-bearing reference");
  assert.equal(invalidReference.status, 1);
  assert.equal(invalidReference.stderr.trim(), "ARGUMENTS_INVALID");
});
