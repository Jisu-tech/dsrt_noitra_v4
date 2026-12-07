import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

const sql = (await readFile(resolve("supabase/migrations/20261204000003_evaluation_verifier_job_retry_policy.sql"), "utf8"))
  .replace(/^\uFEFF/u, "").toLowerCase();
const checks = [
  ["verifier queue retry metadata stays in the private job table", /alter table private\.evaluation_verifier_jobs[\s\S]*add column available_at[\s\S]*add column last_failure_code[\s\S]*drop index private\.evaluation_verifier_jobs_claim/u],
  ["expired jobs stop after the bounded attempt limit", /last_failure_code='verifier_lease_expired'[\s\S]*j\.attempt_count>=12[\s\S]*j\.attempt_count<12/u],
  ["queued jobs honor their retry availability timestamp", /state='queued' and j\.available_at<=v_now/u],
  ["defer checks dedicated verifier identity, lease owner, fence, and failure allowlist", /defer_evaluation_verifier_job_v1[\s\S]*noitra_verifier[\s\S]*noitra_worker[\s\S]*p_failure_code not in \('verifier_candidate_unavailable','verifier_evaluation_unavailable'\)[\s\S]*lease_owner<>session_user::text[\s\S]*lease_fence<>p_lease_fence/u],
  ["defer applies capped exponential backoff and terminal failure", /state=case when v_job\.attempt_count>=12 then 'failed' else 'queued' end[\s\S]*least\(900,15\*\(1 << least\(greatest\(v_job\.attempt_count-1,0\),6\)\)\)/u],
  ["only the dedicated verifier can claim or defer jobs", /grant execute on function private\.claim_evaluation_verifier_job_v1\(integer\),[\s\S]*private\.defer_evaluation_verifier_job_v1\(uuid,bigint,text\) to noitra_verifier/u],
];
const failed = checks.filter(([, pattern]) => !pattern.test(sql)).map(([label]) => label);
if (/grant\s+(?:select|insert|update|all)\s+on\s+private\.evaluation_verifier_jobs\s+to\s+[^;]*noitra_(?:worker|verifier|web)/u.test(sql)) {
  failed.push("application roles must not receive direct verifier job table privileges");
}
if (failed.length) {
  process.stderr.write(`Verifier retry migration guard failed: ${failed.join(", ")}\n`);
  process.exitCode = 1;
} else {
  process.stdout.write("Verified bounded verifier retries, lease fencing, backoff, and role isolation.\n");
}

await import("./check-evaluation-verifier-recovery-migration.mjs");
