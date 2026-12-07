import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

const sql = (await readFile(resolve("supabase/migrations/20261203000009_planning_evaluation_profile_source.sql"), "utf8"))
  .replace(/^\uFEFF/u, "").toLowerCase();
const checks = [
  ["profile source is a lease-scoped security-definer read", /create function private\.read_planning_evaluation_profile_v1\(\s*p_worker uuid\s*,\s*p_workspace_id uuid\s*,\s*p_planning_job_id uuid\s*,\s*p_fence bigint\s*\)\s*returns jsonb language plpgsql security definer set search_path = ''/u],
  ["profile read requires exact worker, workspace, job, fence, and live lease", /(?:j|v_job)\.lease_owner <> p_worker[\s\S]*(?:j|v_job)\.fence <> p_fence[\s\S]*(?:j|v_job)\.lease_until <= clock_timestamp\(\)/u],
  ["only an active approved immutable assessment policy supplies the profile", /assessment_policy_live_status[\s\S]*s\.status='active'[\s\S]*p\.state='approved'[\s\S]*v_policy\.policy->'evaluationprofile'/u],
  ["profile source has no table mutations", /returns jsonb[\s\S]*as \$\$[\s\S]*return v_profile;[\s\S]*\$\$;/u],
  ["only the worker receives execute permission", /revoke all on function private\.read_planning_evaluation_profile_v1\(uuid,uuid,uuid,bigint\)[\s\S]*grant execute on function private\.read_planning_evaluation_profile_v1\(uuid,uuid,uuid,bigint\) to noitra_worker/u],
];
const failed = checks.filter(([, pattern]) => !pattern.test(sql)).map(([label]) => label);
if (/grant\s+execute\s+on\s+function\s+private\.read_planning_evaluation_profile_v1[^;]*to\s+[^;]*noitra_(?:web|verifier|registry_operator)/u.test(sql)) {
  failed.push("web, verifier, and registry operator must not read the planner profile source");
}
if (failed.length) {
  process.stderr.write(`Planning evaluation profile migration guard failed: ${failed.join(", ")}\n`);
  process.exitCode = 1;
} else {
  process.stdout.write("Verified lease-scoped worker read of the approved immutable evaluation profile.\n");
}
