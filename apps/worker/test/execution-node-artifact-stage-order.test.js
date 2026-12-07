import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = (name) => readFile(new URL(`../src/${name}`, import.meta.url), "utf8");

function orderedArtifactCalls(text, path) {
  const calls = [...text.matchAll(/await (persistExecutionNodeArtifactV1|stageAndVerifyExecutionNodeArtifactObjectsV1)\(/gu)]
    .map((match) => ({ name: match[1], index: match.index }));
  assert.deepEqual(calls.map((call) => call.name), [
    "persistExecutionNodeArtifactV1",
    "stageAndVerifyExecutionNodeArtifactObjectsV1",
  ], `${path} must record the manifest before bounded staging and readback verification`);
}

test("model output manifest is durable before output Storage writes", async () => {
  orderedArtifactCalls(await source("execution-node-consumer-v2.ts"), "model execution");
});

test("local output manifest is durable before output Storage writes", async () => {
  orderedArtifactCalls(await source("execution-node-local-operation.ts"), "local execution");
});

test("artifact finalization stages bytes before readback and retries the paired operation", async () => {
  const broker = await source("storage-broker.ts");
  const start = broker.indexOf("export async function stageAndVerifyExecutionNodeArtifactObjectsV1(");
  const end = broker.indexOf("/** Read one direct predecessor", start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  const body = broker.slice(start, end);
  assert.ok(body.indexOf("stageExecutionNodeArtifactObjectsV1(input)")
    < body.indexOf("readExecutionNodeArtifactObjectsV1(input)"));
  assert.match(body, /retryExecutionNodeArtifactStorageV1/u);
});

test("predecessor reads expose artifacts only after the parent job succeeds", async () => {
  const sql = await readFile(new URL("../../../supabase/migrations/20261123000045_execution_node_artifacts.sql", import.meta.url), "utf8");
  const start = sql.indexOf("create function private.read_execution_node_predecessor_artifacts_v1(");
  const end = sql.indexOf("$$;", start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  const body = sql.slice(start, end);
  assert.match(body, /join private\.execution_node_jobs parent[\s\S]*?parent\.state='succeeded'/u);
});
