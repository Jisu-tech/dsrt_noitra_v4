import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

const sql = (await readFile(resolve("supabase/migrations/20261203000008_verifier_revision_bindings_read.sql"), "utf8"))
  .replace(/^\uFEFF/u, "").toLowerCase();
const checks = [
  ["reader is a search-path isolated security-definer RPC", /create function private\.read_evaluation_verifier_revision_bindings_v1\(p_bindings jsonb\)[\s\S]*returns jsonb language plpgsql security definer set search_path = ''/u],
  ["reader validates the exact bounded pair request", /jsonb_array_length\(p_bindings\) not between 1 and 4096[\s\S]*jsonb_to_recordset\(p_bindings\)/u],
  ["reader returns only exact registered id/revision pairs", /requested\."verifierid"=r\.verifier_id and requested\."verifierrevision"=r\.verifier_revision/u],
  ["reader is granted only to the dedicated verifier", /grant execute on function private\.read_evaluation_verifier_revision_bindings_v1\(jsonb\) to noitra_verifier/u],
  ["reader is revoked from worker, web, and public roles", /revoke all on function private\.read_evaluation_verifier_revision_bindings_v1\(jsonb\)[\s\S]*from public,anon,authenticated,noitra_web,noitra_worker,noitra_registry_operator/u],
  ["reader enforces the dedicated verifier principal", /pg_has_role\(session_user,'noitra_verifier','member'\)[\s\S]*pg_has_role\(session_user,'noitra_worker','member'\)[\s\S]*pg_has_role\(session_user,'noitra_web','member'\)/u],
];
const failures = checks.filter(([, pattern]) => !pattern.test(sql)).map(([label]) => label);
if (/grant\s+(?:select|all)\s+on\s+private\.evaluation_verifier_revisions\s+to\s+noitra_verifier/u.test(sql)) {
  failures.push("dedicated verifier must not receive direct verifier registry table access");
}
if (failures.length) {
  process.stderr.write(`Verifier revision-binding migration guard failed: ${failures.join(", ")}\n`);
  process.exitCode = 1;
} else {
  process.stdout.write("Verified narrow verifier-only access to exact registered verifier ID/revision bindings.\n");
}
