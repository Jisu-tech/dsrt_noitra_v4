import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

const sql = (await readFile(resolve("supabase/migrations/20261203000007_evaluation_verifier_job_leases.sql"), "utf8"))
  .replace(/^\uFEFF/u, "").toLowerCase();
const checks = [
  ["verifier jobs are private, RLS enabled, and inaccessible directly", /create table private\.evaluation_verifier_jobs[\s\S]*enable row level security[\s\S]*revoke all on private\.evaluation_verifier_jobs from public, anon, authenticated, noitra_web, noitra_worker, noitra_verifier/u],
  ["only worker can request a settled candidate evaluation", /request_evaluation_verifier_job_v1\(uuid,uuid,uuid\)[\s\S]*to noitra_worker/u],
  ["only the dedicated verifier can claim and renew fenced leases", /claim_evaluation_verifier_job_v1\(integer\)[\s\S]*renew_evaluation_verifier_job_v1\(uuid,bigint,integer\)[\s\S]*to noitra_verifier/u],
  ["authorization is bound to a live verifier lease and settled candidate bytes", /create function private\.authorize_evaluation_verifier_assessment_v1[\s\S]*session_user::text[\s\S]*candidatemanifest,body,contentsha256/u],
  ["signed assessment persistence requires the job authorization wrapper", /persist_authorized_evaluation_verifier_assessment_v1[\s\S]*authorization_id<>p_authorization_id[\s\S]*state='completed'/u],
  ["the verifier cannot bypass job authorization via direct signed persistence", /revoke all on function private\.persist_evaluation_assessment_with_attestations[\s\S]*from public,\s*anon,\s*authenticated,\s*noitra_web,\s*noitra_worker,\s*noitra_verifier/u],
];
const failed = checks.filter(([, pattern]) => !pattern.test(sql)).map(([label]) => label);
if (/grant\s+(?:select|insert|update|all)\s+on\s+private\.evaluation_verifier_jobs\s+to\s+[^;]*noitra_(?:worker|verifier|web)/u.test(sql)) {
  failed.push("worker, verifier, and web must not receive direct job-table privileges");
}
if (failed.length) {
  process.stderr.write(`Verifier-job migration guard failed: ${failed.join(", ")}\n`);
  process.exitCode = 1;
} else {
  process.stdout.write("Verified private verifier-job queue, fenced verifier leases, and authorization-required signed persistence.\n");
}

await import("./check-evaluation-verifier-retry-migration.mjs");
