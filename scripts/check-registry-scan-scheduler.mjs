import { readFile } from "node:fs/promises";

const migration = await readFile(new URL("../supabase/migrations/20261207000003_due_registry_scan_scheduler.sql", import.meta.url), "utf8");
const worker = await readFile(new URL("../apps/worker/src/registry-scan-worker.ts", import.meta.url), "utf8");
const main = await readFile(new URL("../apps/worker/src/main.ts", import.meta.url), "utf8");
const deploy = await readFile(new URL("./push-hosted-registry-scan-scheduler.mjs", import.meta.url), "utf8");

const checks = [
  ["scheduler is security-definer with an empty search path", /create function private\.enqueue_due_registry_sync_jobs_v1\(\)[\s\S]*?security definer[\s\S]*?set search_path = ''/iu.test(migration)],
  ["scheduler selects approved public source scopes only", /approval_state = 'approved'[\s\S]*?credential_role is null/iu.test(migration)],
  ["scheduler uses six-hour UTC slots and bounds approved scopes", migration.includes("floor(extract(hour from v_now at time zone 'UTC') / 6)::integer * 6") && migration.includes("v_scope_count > 256")],
  ["scheduler is idempotent for each provider/scope/slot", /job\.provider_id = v_scope\.provider_id[\s\S]*?job\.source_scope_digest = v_scope\.coverage_scope_digest[\s\S]*?job\.slot_at = v_slot[\s\S]*?private\.enqueue_registry_sync_job/iu.test(migration)],
  ["only worker and scanner roles can execute the scheduler", /revoke all on function private\.enqueue_due_registry_sync_jobs_v1\(\)[\s\S]*?grant execute on function private\.enqueue_due_registry_sync_jobs_v1\(\)[\s\S]*?to noitra_worker, noitra_registry_scanner/iu.test(migration)],
  ["worker validates explicit-offset UTC scheduler receipts", /slotAtUtc: z\.iso\.datetime\(\{ offset: true \}\)/u.test(worker) && /enqueue_due_registry_sync_jobs_v1\(\)[\s\S]*?RegistryScheduleReceiptV1\.safeParse/iu.test(worker)],
  ["scanner scheduling is periodic and does not open model execution", /nextRegistryScheduleAt = Date\.now\(\) \+ 60_000[\s\S]*?enqueueDueRegistrySyncJobsV1\(pool\)[\s\S]*?registry_scan_scheduler_unavailable/iu.test(main)],
  ["hosted qualification connects with the worker login rather than SET ROLE", /WORKER_DATABASE_URL[\s\S]*?worker_database_connect[\s\S]*?current_user[\s\S]*?noitra_worker_login[\s\S]*?worker_scheduler_execute_check/iu.test(deploy) && !/set\s+(?:local\s+)?role\s+noitra_worker/iu.test(deploy)],
];

for (const [description, passed] of checks) {
  if (!passed) throw new Error(`REGISTRY_SCAN_SCHEDULER_GUARD_FAILED: ${description}`);
  process.stdout.write(`Verified ${description}.\n`);
}
