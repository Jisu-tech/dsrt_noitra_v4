import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

const sql = (await readFile(resolve("supabase/migrations/20261204000004_evaluation_verifier_job_operator_recovery.sql"), "utf8"))
  .replace(/^\uFEFF/u, "").toLowerCase();
const checks = [
  ["both job queues have a small capped operator recovery count", /alter table private\.evaluation_verifier_jobs[\s\S]*operator_recovery_count smallint not null default 0[\s\S]*between 0 and 3[\s\S]*alter table private\.evaluation_verifier_bootstrap_jobs[\s\S]*operator_recovery_count smallint not null default 0[\s\S]*between 0 and 3/u],
  ["recovery audit records are immutable and inaccessible directly", /create table private\.evaluation_verifier_job_recovery_events[\s\S]*actor_login[\s\S]*reason_code[\s\S]*reference[\s\S]*previous_failure_code[\s\S]*enable row level security[\s\S]*revoke all on private\.evaluation_verifier_job_recovery_events[\s\S]*from public,anon,authenticated,noitra_web,noitra_worker,noitra_verifier,noitra_registry_operator[\s\S]*before update or delete/u],
  ["verifier recovery requires operator membership, exact terminal state, and expected failure code", /recover_evaluation_verifier_job_v1[\s\S]*noitra_registry_operator[\s\S]*p_expected_failure_code[\s\S]*state<>'failed'[\s\S]*is distinct from p_expected_failure_code[\s\S]*operator_recovery_count>=3/u],
  ["bootstrap recovery requires operator membership and exact dead-letter failure", /recover_evaluation_verifier_bootstrap_job_v1[\s\S]*noitra_registry_operator[\s\S]*state<>'dead_letter'[\s\S]*is distinct from p_expected_failure_code[\s\S]*operator_recovery_count>=3/u],
  ["every retry requires a constrained reason and ticket reference and records an audit event", /p_reason_code not in[\s\S]*p_reference !~ '\^\[a-za-z0-9\][\s\S]*evaluation_verifier_job_recovery_events\([\s\S]*session_user::text[\s\S]*v_event\.recovery_event_id/u],
  ["operators can inspect bounded terminal queues and their recovery history", /create function private\.list_evaluation_verifier_recovery_candidates_v1[\s\S]*p_limit not between 1 and 50[\s\S]*recoveryevents[\s\S]*state='failed'[\s\S]*state='dead_letter'[\s\S]*grant execute on function[\s\S]*list_evaluation_verifier_recovery_candidates_v1\(text,integer\) to noitra_registry_operator/u],
  ["only registry operators receive the recovery and read RPCs", /grant execute on function private\.recover_evaluation_verifier_job_v1\(uuid,text,text,text\)[\s\S]*private\.recover_evaluation_verifier_bootstrap_job_v1\(uuid,text,text,text\)[\s\S]*private\.list_evaluation_verifier_recovery_candidates_v1\(text,integer\) to noitra_registry_operator/u],
];
const failed = checks.filter(([, pattern]) => !pattern.test(sql)).map(([label]) => label);
if (/grant\s+(?:select|insert|update|all)\s+on\s+private\.evaluation_verifier_job_recovery_events\s+to\s+[^;]*noitra_(?:worker|verifier|web|registry_operator)/u.test(sql)) {
  failed.push("application roles must not receive direct recovery audit table privileges");
}
if (failed.length) {
  process.stderr.write(`Verifier operator recovery migration guard failed: ${failed.join(", ")}\n`);
  process.exitCode = 1;
} else {
  process.stdout.write("Verified operator-only, bounded, append-only recovery for both evaluation queues.\n");
}
