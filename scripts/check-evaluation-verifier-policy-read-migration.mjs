import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

const path = resolve("supabase/migrations/20261203000004_verifier_policy_read_authority.sql");
const source = (await readFile(path, "utf8")).replace(/^\uFEFF/u, "").toLowerCase();
const requirements = [
  ["policy read grant is scoped to worker and verifier", /grant execute on function private\.read_evaluation_gate_policy\(text,text\)\s+to noitra_worker, noitra_verifier/u],
  ["predicate config read grant is scoped to worker and verifier", /grant execute on function private\.read_evaluation_predicate_configs_v1\(text\[\]\)\s+to noitra_worker, noitra_verifier/u],
  ["policy read is revoked from public application roles", /revoke all on function private\.read_evaluation_gate_policy\(text,text\)\s+from public, anon, authenticated, noitra_web, noitra_verifier/u],
  ["config read is revoked from public application roles", /revoke all on function private\.read_evaluation_predicate_configs_v1\(text\[\]\)\s+from public, anon, authenticated, noitra_web, noitra_verifier/u],
];
const failures = requirements.filter(([, pattern]) => !pattern.test(source)).map(([label]) => label);
if (/grant\s+(?:select|all)\s+on\s+private\./u.test(source)) {
  failures.push("verifier policy access must not grant direct private-table privileges");
}
if (/to\s+noitra_verifier\s*,|,\s*noitra_verifier\s*,/u.test(source)) {
  failures.push("verifier grants must remain limited to the two named read RPCs");
}
if (failures.length) {
  process.stderr.write(`Evaluation verifier policy-read migration guard failed: ${failures.join(", ")}\n`);
  process.exitCode = 1;
} else {
  process.stdout.write("Verified dedicated verifier read-only policy/config RPC grants.\n");
}
