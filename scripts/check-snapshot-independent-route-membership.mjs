import { readFile } from "node:fs/promises";

const migration = await readFile(
  new URL("../supabase/migrations/20261206000003_snapshot_independent_route_membership.sql", import.meta.url),
  "utf8",
);
const entitlementBaseline = await readFile(
  new URL("../supabase/migrations/20261129000005_execution_fireworks_xai_sql_gate_support.sql", import.meta.url),
  "utf8",
);
const failures = [];

for (const [label, pattern] of [
  ["legacy snapshot association is retained but optional", /alter column catalog_snapshot_id drop not null[\s\S]*legacy association retained/iu],
  ["RPC owner can read published partition evidence", /grant select on public\.registry_publications[\s\S]*public\.registry_partition_deployments to noitra_rpc_owner/iu],
  ["quote authority requires complete eligible membership", /read_work_quote_route_authority[\s\S]*snapshot_partition\.catalog_snapshot_id = v_catalog_snapshot_id[\s\S]*completeness = 'complete'[\s\S]*selection_state = 'eligible'/iu],
  ["worker endpoint binds quote snapshot and node capability", /read_execution_provider_endpoint_source[\s\S]*routeAdmissionPins,catalogSnapshotId[\s\S]*node\.capability_revision_id[\s\S]*selection_state = 'eligible'/iu],
  ["evaluated publication binds quote snapshot and capability", /publish_evaluated_lane_result[\s\S]*routeAdmissionPins,catalogSnapshotId[\s\S]*n\.capability_revision_id[\s\S]*selection_state = 'eligible'/iu],
  ["Raw BYOK source binds deployment and capability membership", /read_work_byok_baseline_route_source_v1[\s\S]*routeAdmissionPins,catalogSnapshotId[\s\S]*d\.capability_revision_id[\s\S]*selection_state = 'eligible'/iu],
  ["BYOK entitlement no longer uses the legacy snapshot association", /issue_byok_credential_entitlement_v1[\s\S]*snapshot\.policy_revision_id = p_policy_revision_id/iu],
  ["managed-pool grant issuance selects eligible published membership", /issue_managed_pool_grant[\s\S]*registry_catalog_heads catalog_head[\s\S]*partition_deployment\.selection_state='eligible'/iu],
  ["changed function source fails closed", /SNAPSHOT_MEMBERSHIP_FUNCTION_MISSING[\s\S]*SNAPSHOT_MEMBERSHIP_SOURCE_MISMATCH/iu],
]) {
  if (!pattern.test(migration)) failures.push(label);
}
if (!/registry_catalog_heads catalog_head[\s\S]*catalog_head\.current_snapshot_id = snapshot\.id[\s\S]*completeness = 'complete'[\s\S]*partition_deployment\.selection_state = 'eligible'/iu.test(entitlementBaseline)) {
  failures.push("BYOK entitlement preserves current-head, complete-partition, eligible-deployment checks");
}

if (failures.length) {
  process.stderr.write(`Snapshot-independent route membership guard failures:\n${failures.map((item) => `- ${item}`).join("\n")}\n`);
  process.exitCode = 1;
} else {
  process.stdout.write("Verified snapshot-independent deployment revisions and exact published-partition membership gates.\n");
}
