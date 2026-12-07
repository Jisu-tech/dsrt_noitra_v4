import assert from "node:assert/strict";
import test from "node:test";
import { enqueueDueRegistrySyncJobsV1 } from "../src/registry-scan-worker.js";

test("registry scheduler calls the bounded database scheduler and validates its UTC slot receipt", async () => {
  let observedSql = "";
  const pool = {
    async query(sql: string) {
      observedSql = sql;
      return { rows: [{ receipt: {
        schemaVersion: 1,
        slotAtUtc: "2026-12-07T06:00:00+00:00",
        approvedScopeCount: 4,
        enqueuedCount: 4,
      } }] };
    },
  } as never;

  const result = await enqueueDueRegistrySyncJobsV1(pool);
  assert.match(observedSql, /private\.enqueue_due_registry_sync_jobs_v1\(\)/u);
  assert.deepEqual(result, {
    slotAtUtc: "2026-12-07T06:00:00+00:00",
    approvedScopeCount: 4,
    enqueuedCount: 4,
  });
});

test("registry scheduler rejects malformed, over-limit, and off-slot receipts", async () => {
  for (const receipt of [
    { schemaVersion: 1, slotAtUtc: "2026-12-07T07:00:00.000Z", approvedScopeCount: 4, enqueuedCount: 1 },
    { schemaVersion: 1, slotAtUtc: "2026-12-07T06:00:00.000Z", approvedScopeCount: 257, enqueuedCount: 1 },
    { schemaVersion: 1, slotAtUtc: "2026-12-07T06:00:00.000Z", approvedScopeCount: 1, enqueuedCount: 2 },
  ]) {
    const pool = { async query() { return { rows: [{ receipt }] }; } } as never;
    await assert.rejects(enqueueDueRegistrySyncJobsV1(pool), { message: "REGISTRY_SCAN_SCHEDULE_RECEIPT_INVALID" });
  }
});
