import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

const path = resolve("supabase/migrations/20261206000007_verifier_scoped_context_fragment_read.sql");
const source = (await readFile(path, "utf8")).replace(/^\uFEFF/u, "").toLowerCase();
const verifierMain = (await readFile(resolve("apps/verifier/src/main.ts"), "utf8")).toLowerCase();
const verifierIdentity = (await readFile(resolve("apps/verifier/src/verifier-identity.ts"), "utf8")).toLowerCase();
const requirements = [
  ["context pack read is bound to the settled evaluation source", /v_source\s*:=\s*private\.read_evaluation_deliverable_sources_v1\(p_workspace_id,p_attempt_id,p_evaluation_id\)/u],
  ["context pack is pinned to run, lane, generation, winner, and exact plan digest", /p\.workspace_id\s*=\s*p_workspace_id[\s\S]*p\.run_id\s*=\s*v_run_id[\s\S]*p\.lane_id\s*=\s*v_lane_id[\s\S]*p\.stage_generation\s*=\s*v_stage_generation[\s\S]*p\.pack_digest\s*=\s*v_expected_digest[\s\S]*p\.is_winner/u],
  ["context pack scope, assessment, and intake pins are checked", /pack_body->>'scopedigest'[\s\S]*pack_body->>'assessmentdigest'[\s\S]*pack_body->>'intakedigest'/u],
  ["verifier receives only the scoped RPCs", /grant execute on function private\.read_evaluation_context_pack_v1\(uuid,uuid,uuid\)\s+to noitra_verifier/u,
    /grant execute on function private\.read_context_fragment\(uuid,uuid,uuid,uuid,text,text,text,text\)\s+to noitra_verifier/u],
  ["the verifier is not granted direct context table access", /grant execute on function private\.read_evaluation_deliverable_sources_v1\(uuid,uuid,uuid\)\s+to noitra_verifier/u],
  ["security definer functions isolate search path", /returns jsonb language plpgsql security definer set search_path = ''/u],
];
const failures = requirements.filter(([, ...patterns]) => patterns.some((pattern) => !pattern.test(source)))
  .map(([label]) => label);
if (/grant\s+(?:select|all)\s+on\s+private\.[^;]+\s+to\s+noitra_verifier/u.test(source)) {
  failures.push("verifier context reads must not grant direct table privileges");
}
if (!verifierMain.includes("as can_read_evaluation_context_pack")
  || !verifierMain.includes("as can_read_context_fragment")
  || !verifierMain.includes("as direct_context_pack_read")
  || !verifierIdentity.includes("can_read_evaluation_context_pack: z.literal(true)")
  || !verifierIdentity.includes("can_read_context_fragment: z.literal(true)")
  || !verifierIdentity.includes("direct_context_pack_read: z.literal(false)")) {
  failures.push("verifier boot identity must require scoped RPC grants and reject direct context table reads");
}
if (failures.length) {
  process.stderr.write(`Verifier scoped context-fragment migration guard failed: ${failures.join(", ")}\n`);
  process.exitCode = 1;
} else {
  process.stdout.write("Verified verifier access to current-ACL context readers through scoped RPCs only.\n");
}
