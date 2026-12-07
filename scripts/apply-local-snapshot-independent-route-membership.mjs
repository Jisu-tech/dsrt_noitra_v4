import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { assertLocalQualificationDatabase } from "./assert-local-qualification-database.mjs";

const projectId = "noitra-n4-qual";
const container = await assertLocalQualificationDatabase(projectId);
const migrationName = "20261206000003_snapshot_independent_route_membership.sql";
const migration = await readFile(new URL(`../supabase/migrations/${migrationName}`, import.meta.url), "utf8");

function psql(sql) {
  return execFileSync(
    "docker",
    ["exec", "-i", container, "psql", "-X", "-U", "postgres", "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-qAt", "-f", "-"],
    { input: sql, encoding: "utf8", windowsHide: true, timeout: 90_000, maxBuffer: 2 * 1024 * 1024 },
  ).trim();
}

const baseline = execFileSync(
  "docker",
  ["exec", container, "psql", "-X", "-U", "postgres", "-d", "postgres", "-qAt", "-c",
    "select count(*)||'|'||max(version)||'|'||(select count(*) from auth.users)||'|'||(select count(*) from public.workspaces) from supabase_migrations.schema_migrations;"],
  { encoding: "utf8", windowsHide: true, timeout: 20_000 },
).trim();
if (baseline !== "257|20261206000002|0|0") throw new Error(`LOCAL_SNAPSHOT_MEMBERSHIP_BASELINE_MISMATCH:${baseline}`);

const sourceCheck = `
do $check$
declare v_definition text;
begin
  if (select attnotnull from pg_catalog.pg_attribute
       where attrelid='public.deployment_revisions'::regclass and attname='catalog_snapshot_id' and not attisdropped) then
    raise exception 'LEGACY_SNAPSHOT_COLUMN_STILL_REQUIRED';
  end if;
  select pg_catalog.pg_get_functiondef('private.read_work_quote_route_authority(uuid,uuid,text)'::regprocedure) into v_definition;
  if position('selection_state = ''eligible''' in v_definition)=0 or position('snapshot_partition.catalog_snapshot_id = v_catalog_snapshot_id' in v_definition)=0 then
    raise exception 'QUOTE_ROUTE_MEMBERSHIP_GATE_MISSING';
  end if;
  select pg_catalog.pg_get_functiondef('private.read_execution_provider_endpoint_source(uuid,uuid,uuid,bigint)'::regprocedure) into v_definition;
  if position('node.capability_revision_id' in v_definition)=0 or position('routeAdmissionPins,catalogSnapshotId' in v_definition)=0 or position('deployment.catalog_snapshot_id' in v_definition)>0 then
    raise exception 'EXECUTION_ENDPOINT_MEMBERSHIP_GATE_INVALID';
  end if;
  select pg_catalog.pg_get_functiondef('private.publish_evaluated_lane_result(uuid,uuid,uuid,uuid,uuid,jsonb,bytea,text)'::regprocedure) into v_definition;
  if position('n.capability_revision_id' in v_definition)=0 or position('routeAdmissionPins,catalogSnapshotId' in v_definition)=0 or position('d.catalog_snapshot_id' in v_definition)>0 then
    raise exception 'EVALUATED_PUBLICATION_MEMBERSHIP_GATE_INVALID';
  end if;
  select pg_catalog.pg_get_functiondef('private.read_work_byok_baseline_route_source_v1(uuid,uuid,uuid,bigint)'::regprocedure) into v_definition;
  if position('d.capability_revision_id' in v_definition)=0 or position('routeAdmissionPins,catalogSnapshotId' in v_definition)=0 or position('d.catalog_snapshot_id' in v_definition)>0 then
    raise exception 'RAW_BYOK_MEMBERSHIP_GATE_INVALID';
  end if;
  select pg_catalog.pg_get_functiondef('private.issue_byok_credential_entitlement_v1(uuid,uuid,uuid,uuid,uuid,integer)'::regprocedure) into v_definition;
  if position('registry_catalog_heads catalog_head' in v_definition)=0 or position('partition_deployment.selection_state = ''eligible''' in v_definition)=0 or position('d.catalog_snapshot_id' in v_definition)>0 then
    raise exception 'BYOK_ENTITLEMENT_MEMBERSHIP_GATE_INVALID';
  end if;
  select pg_catalog.pg_get_functiondef('private.issue_managed_pool_grant(uuid,uuid,uuid,text,uuid,text,text[],text[],text,timestamptz,timestamptz,text,uuid)'::regprocedure) into v_definition;
  if position('registry_catalog_heads catalog_head' in v_definition)=0 or position('partition_deployment.selection_state=''eligible''' in v_definition)=0 or position('d.catalog_snapshot_id' in v_definition)>0 then
    raise exception 'MANAGED_GRANT_MEMBERSHIP_GATE_INVALID';
  end if;
end
$check$;
`;

const grantsBefore = execFileSync(
  "docker",
  ["exec", container, "psql", "-X", "-U", "postgres", "-d", "postgres", "-qAt", "-c",
    `select string_agg(p.proname||'|'||pg_catalog.pg_get_userbyid(p.proowner)||'|'||coalesce(p.proacl::text,''), E'\\n' order by p.proname) from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid=p.pronamespace where n.nspname='private' and p.proname in ('read_work_quote_route_authority','read_execution_provider_endpoint_source','publish_evaluated_lane_result','read_work_byok_baseline_route_source_v1','issue_byok_credential_entitlement_v1','issue_managed_pool_grant');`],
  { encoding: "utf8", windowsHide: true, timeout: 20_000 },
).trim();

const preflightMigration = migration.replace(/^begin;\s*/iu, "").replace(/\s*commit;\s*$/iu, "");
psql(`begin;\n${preflightMigration}\n${sourceCheck}\nrollback;`);
const grantsAfterPreflight = execFileSync(
  "docker",
  ["exec", container, "psql", "-X", "-U", "postgres", "-d", "postgres", "-qAt", "-c",
    `select string_agg(p.proname||'|'||pg_catalog.pg_get_userbyid(p.proowner)||'|'||coalesce(p.proacl::text,''), E'\\n' order by p.proname) from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid=p.pronamespace where n.nspname='private' and p.proname in ('read_work_quote_route_authority','read_execution_provider_endpoint_source','publish_evaluated_lane_result','read_work_byok_baseline_route_source_v1','issue_byok_credential_entitlement_v1','issue_managed_pool_grant');`],
  { encoding: "utf8", windowsHide: true, timeout: 20_000 },
).trim();
if (grantsBefore !== grantsAfterPreflight) throw new Error("LOCAL_SNAPSHOT_MEMBERSHIP_PREFLIGHT_ACL_CHANGED");

psql(`${migration}\ninsert into supabase_migrations.schema_migrations(version,statements,name) values ('20261206000003',null,'snapshot_independent_route_membership');\n${sourceCheck}\n`);
const finalState = execFileSync(
  "docker",
  ["exec", container, "psql", "-X", "-U", "postgres", "-d", "postgres", "-qAt", "-c",
    "select count(*)||'|'||max(version)||'|'||(select count(*) from auth.users)||'|'||(select count(*) from public.workspaces) from supabase_migrations.schema_migrations;"],
  { encoding: "utf8", windowsHide: true, timeout: 20_000 },
).trim();
if (finalState !== "258|20261206000003|0|0") throw new Error(`LOCAL_SNAPSHOT_MEMBERSHIP_POSTCHECK_MISMATCH:${finalState}`);
const grantsAfterApply = execFileSync(
  "docker",
  ["exec", container, "psql", "-X", "-U", "postgres", "-d", "postgres", "-qAt", "-c",
    `select string_agg(p.proname||'|'||pg_catalog.pg_get_userbyid(p.proowner)||'|'||coalesce(p.proacl::text,''), E'\\n' order by p.proname) from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid=p.pronamespace where n.nspname='private' and p.proname in ('read_work_quote_route_authority','read_execution_provider_endpoint_source','publish_evaluated_lane_result','read_work_byok_baseline_route_source_v1','issue_byok_credential_entitlement_v1','issue_managed_pool_grant');`],
  { encoding: "utf8", windowsHide: true, timeout: 20_000 },
).trim();
if (grantsBefore !== grantsAfterApply) throw new Error("LOCAL_SNAPSHOT_MEMBERSHIP_APPLY_ACL_CHANGED");

process.stdout.write(`${JSON.stringify({
  projectId,
  isolation: "noitra-n4-qual",
  migration: migrationName,
  rollbackPreflight: "passed",
  exactPublishedPartitionGates: "verified",
  functionOwnersAndAclPreserved: true,
  migrationLedger: finalState.split("|").slice(0, 2).join("/"),
})}\n`);
