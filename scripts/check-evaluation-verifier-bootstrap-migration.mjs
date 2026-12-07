import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

const sql = (await readFile(resolve("supabase/migrations/20261204000001_evaluation_verifier_bootstrap_seed.sql"), "utf8"))
  .replace(/^\uFEFF/u, "").toLowerCase();
const checks = [
  ["bootstrap source is worker-only and security-definer", /create function private\.read_evaluation_verifier_bootstrap_source_v1\(\s*p_workspace_id uuid,\s*p_attempt_id uuid\s*\)\s*returns jsonb language plpgsql security definer/u],
  ["source requires a finished, candidate-ready and settled attempt", /dispatch_state <> 'finished'[\s\S]*content_state <> 'candidate_ready'[\s\S]*settlement_state not in \('settled','adjusted'\)/u],
  ["source binds the current route, decision, winner plan, and final Noitra node", /route_binding_invalidation_events[\s\S]*route_decision_digest[\s\S]*pd\.is_winner[\s\S]*candidate_body->>'lane' <> 'noitra'[\s\S]*finalports[\s\S]*kind'='generate'/u],
  ["atomic bootstrap re-reads trusted source and exact candidate handoff", /create function private\.bootstrap_evaluation_verifier_job_v1[\s\S]*read_evaluation_verifier_bootstrap_source_v1\(p_workspace_id,p_attempt_id\)[\s\S]*candidate_handoff_mismatch/u],
  ["bootstrap requires canonical empty-receipt seed input", /extensions\.digest\(p_canonical_input,'sha256'\)[\s\S]*jsonb_array_length\(p_input->'receipts'\) <> 0/u],
  ["bootstrap loads the registered policy and verifies its pinned digest", /read_evaluation_gate_policy[\s\S]*v_policy->>'policydigest'[\s\S]*evaluationprofile/u],
  ["bootstrap binds policy gates to eligible verifier revisions and the exact candidate digest", /evaluation_verifier_revisions[\s\S]*eligibleverifierids[\s\S]*targetartifactdigest/u],
  ["bootstrap binds each gate to the plan's exact source scope", /requiredsourcescopedigest' is distinct from p_input->>'scopedigest'/u],
  ["only an incomplete, receipt-free result can seed the verifier", /verdict' is distinct from 'insufficient_evidence'[\s\S]*receiptdigest'[\s\S]*overall' is distinct from 'incomplete'/u],
  ["seed persistence and verifier enqueue share one transaction", /persist_evaluation_assessment_with_attestations\([\s\S]*request_evaluation_verifier_job_v1\([\s\S]*return jsonb_build_object\('schemaversion',1,'seed',v_seed_ack,'job',v_job_ack\)/u],
  ["only the worker can call both source and atomic bootstrap RPCs", /grant execute on function private\.read_evaluation_verifier_bootstrap_source_v1\(uuid,uuid\) to noitra_worker[\s\S]*grant execute on function private\.bootstrap_evaluation_verifier_job_v1[\s\S]*to noitra_worker/u],
];
const failed = checks.filter(([, pattern]) => !pattern.test(sql)).map(([label]) => label);
if (/grant\s+(?:select|insert|update|all)\s+on\s+private\.(?:evaluation_assessment_records|evaluation_verifier_jobs)\s+to\s+[^;]*noitra_worker/u.test(sql)) {
  failed.push("worker must not receive direct assessment or verifier-job table privileges");
}
if (failed.length) {
  process.stderr.write(`Evaluation verifier bootstrap migration guard failed: ${failed.join(", ")}\n`);
  process.exitCode = 1;
} else {
  process.stdout.write("Verified settled-candidate source binding and atomic incomplete-seed verifier enqueue boundary.\n");
}
