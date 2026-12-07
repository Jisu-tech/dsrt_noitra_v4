import { readFile } from "node:fs/promises";

const migration = await readFile(
  new URL("../supabase/migrations/20261206000001_planning_catalog_activation_lifecycle.sql", import.meta.url),
  "utf8",
);
const lockMigration = await readFile(
  new URL("../supabase/migrations/20261206000002_planning_catalog_transition_row_lock_privileges.sql", import.meta.url),
  "utf8",
);
const transitionCli = await readFile(new URL("./transition-reviewed-planning-catalog.mts", import.meta.url), "utf8");
const hostedPush = await readFile(new URL("./push-hosted-planning-catalog-transition.mjs", import.meta.url), "utf8");
const packageJson = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
const failures = [];

for (const [label, pattern] of [
  ["transition request is append-only and idempotent", /planning_catalog_transition_requests[\s\S]*request_digest[\s\S]*append_only/iu],
  ["control events bind request identity", /alter table private\.planning_catalog_control_events[\s\S]*request_id[\s\S]*record_planning_catalog_control_event/iu],
  ["active workspace owner is required", /m\.role\s*=\s*'owner'[\s\S]*m\.state\s*=\s*'active'[\s\S]*w\.state\s*=\s*'active'/iu],
  ["catalog digest and reviewed import are pinned", /r\.catalog_digest\s*=\s*p_catalog_digest[\s\S]*r\.workspace_id\s*=\s*p_workspace_id/iu],
  ["catalog epoch uses compare-and-swap", /v_status\.epoch\s*<>\s*p_expected_catalog_epoch/iu],
  ["recipes and templates transition in one function", /update private\.planning_recipe_live_status[\s\S]*update private\.planning_template_live_status/iu],
  ["catalog content approval is checked", /approval_state\s*<>\s*'approved'/iu],
  ["catalog manifest cardinality is checked", /jsonb_array_length\(v_catalog\.manifest->'recipes'\)\s*<>\s*v_recipe_count/iu],
  ["revoked catalog cannot be reactivated", /v_status\.status\s*=\s*'revoked'[\s\S]*PLANNING_CATALOG_TRANSITION_STATE_INVALID/iu],
  ["database grants the transition only to restricted registry operator", /grant execute on function private\.transition_reviewed_planning_catalog_v1[\s\S]*to noitra_registry_operator/iu],
  ["web and worker cannot directly write transition evidence", /revoke all on private\.planning_catalog_transition_requests[\s\S]*noitra_web, noitra_worker/iu],
]) {
  if (!pattern.test(migration)) failures.push(label);
}

if (!/grant update \(catalog_revision_id\) on private\.planning_catalog_revisions to noitra_rpc_owner/iu.test(lockMigration)) {
  failures.push("catalog row-lock privilege is limited to immutable primary key");
}
if (!/grant update \(request_id\) on private\.planning_catalog_transition_requests to noitra_rpc_owner/iu.test(lockMigration)) {
  failures.push("request row-lock privilege is limited to immutable request key");
}
if (/grant\s+update\s+on\s+(?:table\s+)?private\.(?:planning_catalog_revisions|planning_catalog_transition_requests)/iu.test(lockMigration)) {
  failures.push("row-lock migration must not grant table-wide update");
}
if (!/strictTls:\s*true/iu.test(transitionCli) || !/EXPLICIT_TRANSITION_CONFIRMATION_REQUIRED/iu.test(transitionCli)) {
  failures.push("strict-TLS explicit-confirmation operator command is missing");
}
if (!packageJson.scripts?.["planning:transition-catalog"]?.includes("transition-reviewed-planning-catalog.mts")) {
  failures.push("restricted operator command is missing from package scripts");
}
if (!packageJson.scripts?.["db:push-hosted-planning-catalog-transition"]?.includes("push-hosted-planning-catalog-transition.mjs")) {
  failures.push("project-scoped hosted migration command is missing from package scripts");
}
for (const [label, pattern] of [
  ["hosted migration runner pins the predecessor and exact migration files", /BASELINE_COUNT = 255[\s\S]*BASELINE_VERSION = "20261205000008"[\s\S]*20261206000001_planning_catalog_activation_lifecycle\.sql[\s\S]*20261206000002_planning_catalog_transition_row_lock_privileges\.sql/u],
  ["hosted migration runner requires verified TLS and a rollback-only preflight", /rejectUnauthorized:\s*true[\s\S]*qualifyAndRollback[\s\S]*set transaction isolation level serializable[\s\S]*rollback/u],
  ["hosted migration runner dry-runs before applying and checks postconditions", /db",\s*"push",\s*"--dry-run"[\s\S]*db",\s*"push"[\s\S]*assertState/u],
]) {
  if (!pattern.test(hostedPush)) failures.push(label);
}

if (failures.length) {
  process.stderr.write(`Planning catalog transition guard failures:\n${failures.map((item) => `- ${item}`).join("\n")}\n`);
  process.exitCode = 1;
} else {
  process.stdout.write("Verified owner-only, idempotent catalog activation/deactivation/revocation, append-only lineage, and column-scoped row-lock privileges.\n");
}
