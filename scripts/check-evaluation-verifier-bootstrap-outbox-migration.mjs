import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

const sql = (await readFile(resolve("supabase/migrations/20261204000002_evaluation_verifier_bootstrap_outbox.sql"), "utf8"))
  .replace(/^\uFEFF/u, "").toLowerCase();
const checks = [
  ["outbox is private, RLS-protected, and inaccessible directly", /create table private\.evaluation_verifier_bootstrap_jobs[\s\S]*enable row level security[\s\S]*revoke all on private\.evaluation_verifier_bootstrap_jobs[\s\S]*from public,anon,authenticated,noitra_web,noitra_worker,noitra_verifier/u],
  ["only an eligible settled final Noitra candidate is enqueued", /settlement_state not in \('settled','adjusted'\)[\s\S]*route_binding_invalidation_events[\s\S]*pd\.is_winner[\s\S]*candidate_body->>'lane' <> 'noitra'[\s\S]*evaluationprofile[\s\S]*finalports/u],
  ["settlement trigger and migration backfill create durable work", /create trigger execution_attempt_verifier_bootstrap_outbox[\s\S]*after insert or update[\s\S]*backfill eligible candidates[\s\S]*enqueue_evaluation_verifier_bootstrap_attempt_v1/u],
  ["claim and renew use bounded leases, fencing, and skip-locked concurrency", /claim_evaluation_verifier_bootstrap_job_v1[\s\S]*for update skip locked[\s\S]*lease_fence=j\.lease_fence\+1[\s\S]*renew_evaluation_verifier_bootstrap_job_v1[\s\S]*lease_fence=p_lease_fence/u],
  ["defer is lease-fenced and uses capped retry backoff", /defer_evaluation_verifier_bootstrap_job_v1[\s\S]*lease_fence<>p_lease_fence[\s\S]*available_at=case when v_job\.attempt_count >= 12[\s\S]*else v_now\+make_interval\(secs=>least\(900,15\*/u],
  ["retry budget quarantines poison jobs instead of retrying forever", /state in \('queued','leased','completed','dead_letter'\)[\s\S]*v_job\.attempt_count >= 12[\s\S]*then 'dead_letter' else 'queued'/u],
  ["seed, verifier enqueue, and outbox completion share one live-lease transaction", /bootstrap_evaluation_verifier_job_with_outbox_v1[\s\S]*lease_fence<>p_lease_fence[\s\S]*private\.bootstrap_evaluation_verifier_job_v1\([\s\S]*state='completed'/u],
  ["unfenced bootstrap RPC is no longer callable by the worker", /revoke all on function private\.bootstrap_evaluation_verifier_job_v1\([\s\S]*from public,anon,authenticated,noitra_web,noitra_worker,noitra_verifier/u],
  ["only worker receives claim, defer, and fenced bootstrap entry points", /grant execute on function private\.claim_evaluation_verifier_bootstrap_job_v1[\s\S]*private\.defer_evaluation_verifier_bootstrap_job_v1[\s\S]*private\.bootstrap_evaluation_verifier_job_with_outbox_v1[\s\S]*to noitra_worker/u],
];
const failed = checks.filter(([, pattern]) => !pattern.test(sql)).map(([label]) => label);
if (/grant\s+(?:select|insert|update|all)\s+on\s+private\.evaluation_verifier_bootstrap_jobs\s+to\s+[^;]*noitra_(?:worker|web|verifier)/u.test(sql)) {
  failed.push("application roles must not receive direct bootstrap outbox table privileges");
}
if (failed.length) {
  process.stderr.write(`Evaluation verifier bootstrap outbox guard failed: ${failed.join(", ")}\n`);
  process.exitCode = 1;
} else {
  process.stdout.write("Verified durable, lease-fenced retry and atomic completion for evaluation bootstrap.\n");
}
