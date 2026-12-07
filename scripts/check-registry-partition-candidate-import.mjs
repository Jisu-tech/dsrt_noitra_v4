import { readFile } from "node:fs/promises";

const migration = await readFile(
  new URL("../supabase/migrations/20261206000004_registry_partition_candidate_import.sql", import.meta.url),
  "utf8",
);
const selectedRouteMigration = await readFile(
  new URL("../supabase/migrations/20261207000002_owner_selected_route_candidate_import.sql", import.meta.url),
  "utf8",
);
const crossScanMigration = await readFile(
  new URL("../supabase/migrations/20261207000004_registry_cross_scan_candidate_evidence.sql", import.meta.url),
  "utf8",
);
const accountLifecycleMigration = await readFile(
  new URL("../supabase/migrations/20261207000005_owner_account_model_lifecycle_authority.sql", import.meta.url),
  "utf8",
);
const rowLocks = await readFile(
  new URL("../supabase/migrations/20261206000005_registry_candidate_import_row_lock_privileges.sql", import.meta.url),
  "utf8",
);
const cli = await readFile(new URL("./import-registry-provider-partition-candidate.mts", import.meta.url), "utf8");
const qualification = await readFile(new URL("./qualify-local-registry-partition-candidate-import.mjs", import.meta.url), "utf8");
const hostedQualification = await readFile(new URL("./qualify-hosted-owner-selected-route-candidate-import.mjs", import.meta.url), "utf8");
const hostedPush = await readFile(new URL("./push-hosted-owner-selected-route-candidate-import.mjs", import.meta.url), "utf8");
const packageJson = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
const failures = [];

for (const [label, pattern] of [
  ["route evidence can combine separate completed scans while each observation remains source-bound", [
    "join public.registry_source_manifests m on m.id=o.source_manifest_id",
    "join public.registry_staging_pages sp on sp.source_manifest_id=m.id and sp.observation_id=o.id",
    "join public.registry_scan_completions c on c.sync_job_id=sp.sync_job_id and c.scan_fence=sp.fence",
    "c.source_scope_digest=o.scope_digest and m.id=any(c.manifest_ids)",
    "o.recorded_at=(item->>'recordedAtUtc')::timestamptz",
  ].every((required) => crossScanMigration.includes(required))],
  ["cross-scan candidate import preserves the scanner's original observation rows", crossScanMigration.includes("Observation rows are persisted by their completed source scans; preserve their original scan receipts.") && crossScanMigration.includes("for v_route in select value from jsonb_array_elements(p_bundle->'routeCandidates')")],
  ["exact model owner request can rely on the current verified account model list when public lifecycle is unknown", accountLifecycleMigration.includes("account_model.lifecycle='active'") && accountLifecycleMigration.includes("account_model.observed_at >= clock_timestamp()-interval '7 days'") && accountLifecycleMigration.includes("BYOK_SELECTED_MODEL_LIFECYCLE_NOT_ACTIVE")],
  ["candidate imports have an append-only scan-fenced audit row", /registry_provider_partition_candidate_imports[\s\S]*sync_job_id, scan_fence, provider_id, source_scope_digest[\s\S]*append_only/iu],
  ["database verifies canonical body and digest", /convert_from\(p_canonical_bundle, 'UTF8'\)::jsonb is distinct from p_bundle[\s\S]*digest\(p_canonical_bundle, 'sha256'\)/iu],
  ["idempotent replay returns the full CLI-validated receipt", /already_imported[\s\S]*expectedModelCount[\s\S]*routeCandidateCount[\s\S]*observationCount[\s\S]*routeAuthority/iu],
  ["inventory-only imports retain whole-set review while a single active route uses the exact owner request", /registry_model_identity_reviews[\s\S]*REGISTRY_PARTITION_WHOLE_SET_REVIEW_REQUIRED/iu.test(migration) && /jsonb_array_length\(p_bundle->'routeCandidates'\) = 1[\s\S]*BYOK_SELECTED_MODEL_LIFECYCLE_NOT_ACTIVE[\s\S]*request\.requester_id = p_actor_id[\s\S]*provider_verified_at[\s\S]*BYOK_EXACT_MODEL_OWNER_REQUEST_REQUIRED/iu.test(selectedRouteMigration)],
  ["source manifest, bundle provider key, and all imported evidence stay bound to the completed scan provider", /p_source_manifest_id <> all\(v_completion\.manifest_ids\)[\s\S]*m\.id = p_source_manifest_id and m\.provider_id = v_completion\.provider_id[\s\S]*v_provider\.provider_key <> p_bundle->>'providerKey'[\s\S]*c\.provider_id = v_completion\.provider_id[\s\S]*r\.provider_id = v_completion\.provider_id[\s\S]*e\.provider_id=v_completion\.provider_id/iu],
  ["database binds inventory observations to the current scan fence", /registry_staging_pages sp[\s\S]*sp\.sync_job_id = p_sync_job_id[\s\S]*sp\.fence = p_scan_fence/iu],
  ["new route rows are non-routable candidates with proposed endpoint config", /approvalState' is distinct from 'proposed'[\s\S]*lifecycle_state,capability_digest[\s\S]*'candidate'[\s\S]*selection_state,exclusion_code[\s\S]*'candidate','OWNER_ROUTE_REVIEW_REQUIRED'/iu.test(migration)],
  ["inventory rows are body-bound to their reviewed scan candidates", /candidate_digest = item->>'candidateDigest'[\s\S]*candidate = item->'candidate'[\s\S]*REGISTRY_PARTITION_INVENTORY_CANDIDATE_MISMATCH/iu],
  ["exact tariff rules are digest-bound before persistence", /v_charge_rules_canonical_text[\s\S]*digest\(pg_catalog\.convert_to\(v_charge_rules_canonical_text[\s\S]*valid_tariff_charge_rules_body_v1[\s\S]*registry_tariff_charge_rule_sets/iu],
  ["function is executable only by the restricted registry operator", /revoke all on function private\.import_registry_provider_partition_candidate_v1[\s\S]*from public, anon, authenticated, noitra_web, noitra_worker, noitra_registry_scanner, noitra_registry_publisher[\s\S]*grant execute on function private\.import_registry_provider_partition_candidate_v1[\s\S]*to noitra_registry_operator/iu.test(selectedRouteMigration)],
  ["import does not publish catalogs or activate routes", /insert into public\.registry_partition_deployments[\s\S]*'candidate','OWNER_ROUTE_REVIEW_REQUIRED'/iu.test(migration) && !/insert\s+into\s+public\.(?:catalog_snapshots|registry_catalog_heads|registry_publications)/iu.test(migration) && !/update\s+public\.registry_partition_deployments[\s\S]*selection_state\s*=\s*'eligible'/iu.test(migration)],
]) {
  if (typeof pattern === "boolean" ? !pattern : !pattern.test(migration)) failures.push(label);
}
for (const [label, pattern] of [
  ["row locking uses only column-scoped privileges on immutable records", /grant update \(scan_fence\)[\s\S]*grant update \(source_scope_digest\)[\s\S]*grant update \(bundle_digest\)/iu],
]) {
  if (!pattern.test(rowLocks)) failures.push(label);
}
if (!qualification.includes("idempotentReplayReceipt") || !qualification.includes("tamperRejection")
  || !qualification.includes("routeRowsCreated: 0") || !qualification.includes("rollback;")) {
  failures.push("rollback-only behavior qualification must cover import replay, tamper rejection, zero routes, and rollback");
}
if (!qualification.includes("CROSS_PROVIDER_EVIDENCE_NOT_REJECTED") || !qualification.includes("CROSS_PROVIDER_MANIFEST_NOT_REJECTED")
  || !qualification.includes("providerBindingRejection")) {
  failures.push("rollback-only behavior qualification must prove cross-provider evidence is rejected");
}
for (const [label, pattern] of [
  ["CLI requires strict TLS and target-bound operator role", /rejectUnauthorized:\s*true/iu.test(cli) && /HOSTED_POSTGRES_17_OPERATOR_CONNECTION_REQUIRED/iu.test(cli) && /NOITRA_HOSTED_PROJECT_REF/iu.test(cli)],
  ["CLI structurally validates the exact model bundle and sends canonical digest material", /createRegistryProviderPartitionCandidateBundleV1[\s\S]*canonicalJson\(input\)[\s\S]*private\.import_registry_provider_partition_candidate_v1/iu],
]) {
  if (typeof pattern === "boolean" ? !pattern : !pattern.test(cli)) failures.push(label);
}
if (!cli.includes("I_AUTHORIZE_EXACT_MODEL_CANDIDATE_IMPORT") || !cli.includes("candidate_only_no_route_authority")) {
  failures.push("CLI requires exact-model candidate-import confirmation");
}
const builder = await readFile(new URL("./build-registry-provider-partition-candidate.mjs", import.meta.url), "utf8");
if (!builder.includes("owner-selected-model") || !builder.includes("--model-id") || !builder.includes("MODEL_ROUTE_CANDIDATE_NOT_UNIQUE")
  || !builder.includes("MODEL_IDENTITY_CANDIDATE_NOT_UNIQUE")) {
  failures.push("candidate builder must select exactly one requested model route");
}
if (!hostedQualification.includes("rejectUnauthorized: true") || !hostedQualification.includes('"rollback"')
  || !hostedQualification.includes("hostedLedgerUnchanged: true")
  || !packageJson.scripts?.["db:qualify-hosted-owner-selected-route-candidate-import"]?.includes("qualify-hosted-owner-selected-route-candidate-import.mjs")) {
  failures.push("hosted qualification must use strict TLS and roll back without changing the migration ledger");
}
if (!hostedPush.includes("rejectUnauthorized: true") || !hostedPush.includes("Number(state.migration_count) !== 266")
  || !hostedPush.includes("transactionOpen = false") || !hostedPush.includes("routeAuthority: \"not granted\"")) {
  failures.push("hosted migration publisher must be strict-TLS, baseline-bound, and authority-preserving");
}
if (!packageJson.scripts?.["registry:import-partition-candidate"]?.includes("import-registry-provider-partition-candidate.mts")) {
  failures.push("restricted candidate import command is missing");
}

if (failures.length) {
  process.stderr.write(`Registry candidate import guard failures:\n${failures.map((item) => `- ${item}`).join("\n")}\n`);
  process.exitCode = 1;
} else {
  process.stdout.write("Verified exact owner-requested model candidate import with source binding and no route publication authority.\n");
}
