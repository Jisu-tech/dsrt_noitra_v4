import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = fileURLToPath(new URL("../", import.meta.url));
const script = fileURLToPath(new URL("./list-byok-route-review-queue.mjs", import.meta.url));

function run(limit) {
  const env = { ...process.env };
  delete env.SUPABASE_PROJECT_REF;
  delete env.NOITRA_HOSTED_PROJECT_REF;
  delete env.REGISTRY_OPERATOR_DATABASE_URL;
  delete env.NOITRA_DB_SSL_CA_FILE;
  return spawnSync(process.execPath, [script, "--limit", String(limit)], {
    cwd: root,
    encoding: "utf8",
    env,
    timeout: 5_000,
  });
}

test("route-review queue accepts its maximum page size before checking DB configuration", () => {
  const result = run(100);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /SUPABASE_PROJECT_REF_REQUIRED/u);
  assert.doesNotMatch(result.stderr, /LIMIT_INVALID/u);
});

test("route-review queue rejects page sizes above its maximum", () => {
  const result = run(101);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /LIMIT_INVALID/u);
});

