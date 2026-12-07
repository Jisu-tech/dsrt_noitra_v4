import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

const path = resolve("supabase/migrations/20261203000006_verifier_candidate_material_source.sql");
const source = (await readFile(path, "utf8")).replace(/^\uFEFF/u, "").toLowerCase();
const requirements = [
  ["settled source reader is granted to worker and verifier", /grant execute on function private\.read_evaluation_deliverable_sources_v1\(uuid,uuid,uuid\)\s+to noitra_worker,\s*noitra_verifier/u],
  ["settled source reader is revoked from public-facing roles", /revoke all on function private\.read_evaluation_deliverable_sources_v1\(uuid,uuid,uuid\)\s+from public,\s*anon,\s*authenticated,\s*noitra_web,\s*noitra_registry_operator/u],
  ["candidate material is returned from the settled row", /'requestproof',v_attempt\.request_proof_body\s*\|\|\s*jsonb_build_object\('digest',v_attempt\.request_proof_digest\)[\s\S]*'candidatemanifest',v_attempt\.candidate_manifest/u],
  ["reader function remains search-path isolated", /returns jsonb language plpgsql security definer set search_path = ''/u],
];
const failures = requirements.filter(([, pattern]) => !pattern.test(source)).map(([label]) => label);
if (/grant\s+(?:select|all)\s+on\s+private\.[^;]+\s+to\s+[^;]*noitra_verifier/u.test(source)) failures.push("verifier source access must not grant direct table privileges");
if (failures.length) {
  process.stderr.write(`Verifier evaluation-source migration guard failed: ${failures.join(", ")}\n`);
  process.exitCode = 1;
} else {
  process.stdout.write("Verified dedicated verifier access to the settled evaluation-source RPC only.\n");
}
