import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { assertLocalQualificationDatabase } from "./assert-local-qualification-database.mjs";

const projectId = "noitra-n4-qual";
const container = await assertLocalQualificationDatabase(projectId);
const ids = {
  owner: randomUUID(),
  member: randomUUID(),
  workspace: randomUUID(),
  schema: randomUUID(),
  recipe: randomUUID(),
  template: randomUUID(),
  activation: randomUUID(),
  deactivation: randomUUID(),
  revocation: randomUUID(),
  replayConflict: randomUUID(),
  stale: randomUUID(),
  memberAttempt: randomUUID(),
  reactivation: randomUUID(),
  catalogRevision: `qual-${randomUUID()}`,
  ownerEmail: `catalog-owner-${randomUUID()}@example.invalid`,
  memberEmail: `catalog-member-${randomUUID()}@example.invalid`,
};

function run(sql) {
  return execFileSync(
    "docker",
    ["exec", "-i", container, "psql", "-X", "-U", "postgres", "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-qAt"],
    { input: sql, encoding: "utf8", windowsHide: true, timeout: 90_000, maxBuffer: 2 * 1024 * 1024 },
  ).trim();
}

function expectOutput(output, marker) {
  if (!output.includes(marker)) throw new Error(`LOCAL_CATALOG_TRANSITION_EXPECTATION_MISSING:${marker}`);
}

function fixtureSql() {
  const i = ids;
  return `
begin;
set local lock_timeout='5s';
set local statement_timeout='30s';
insert into auth.users(id,aud,role,email,encrypted_password,email_confirmed_at,raw_app_meta_data,raw_user_meta_data,created_at,updated_at)
values('${i.owner}','authenticated','authenticated','${i.ownerEmail}','','now'::timestamptz,
  '{"provider":"email","providers":["email"]}'::jsonb,'{}'::jsonb,clock_timestamp(),clock_timestamp()),
  ('${i.member}','authenticated','authenticated','${i.memberEmail}','','now'::timestamptz,
  '{"provider":"email","providers":["email"]}'::jsonb,'{}'::jsonb,clock_timestamp(),clock_timestamp());
insert into public.workspaces(id,name) values('${i.workspace}','Catalog lifecycle qualification');
insert into public.memberships(workspace_id,user_id,role,state)
values('${i.workspace}','${i.owner}','owner','active'),('${i.workspace}','${i.member}','member','active');

with content as (
  select jsonb_build_object('revision','${i.catalogRevision}',
    'recipes',jsonb_build_array(jsonb_build_object('recipeId','qual-recipe'))) as manifest
), canonical as (
  select manifest,convert_to(manifest::text,'UTF8') as body from content
)
insert into private.planning_catalog_revisions(revision,digest,manifest_schema_version,manifest,canonical_body)
select '${i.catalogRevision}',encode(extensions.digest(body,'sha256'),'hex'),1,manifest,body from canonical;
select catalog_revision_id as catalog_id,digest as catalog_digest
  from private.planning_catalog_revisions where revision='${i.catalogRevision}' \\gset
select set_config('noitra.qual.catalog_id', :'catalog_id', true),
  set_config('noitra.qual.catalog_digest', :'catalog_digest', true);

insert into private.planning_schema_revisions(schema_revision_id,schema_ref,revision,digest,schema_body,canonical_body,approval_state)
select '${i.schema}','qual.output','1.0.0',encode(extensions.digest(body,'sha256'),'hex'),schema_body,body,'approved'
  from (select '{"type":"object"}'::jsonb as schema_body) x
  cross join lateral (select convert_to(schema_body::text,'UTF8') as body) y;
insert into private.planning_recipe_revisions(recipe_revision_id,catalog_revision_id,recipe_id,revision,digest,approval_state,recipe_body,canonical_body)
select '${i.recipe}',:'catalog_id'::uuid,'qual-recipe','1.0.0',encode(extensions.digest(body,'sha256'),'hex'),'approved',recipe_body,body
  from (select '{"recipeId":"qual-recipe"}'::jsonb as recipe_body) x
  cross join lateral (select convert_to(recipe_body::text,'UTF8') as body) y;
insert into private.planning_recipe_step_revisions(recipe_revision_id,step_ref,step_kind,schema_revision_id,step_digest,step_body,canonical_body)
select '${i.recipe}','qual-step','generate','${i.schema}',encode(extensions.digest(body,'sha256'),'hex'),step_body,body
  from (select '{"operation":"model.generate"}'::jsonb as step_body) x
  cross join lateral (select convert_to(step_body::text,'UTF8') as body) y;
insert into private.planning_template_revisions(template_revision_id,catalog_revision_id,template_id,revision,digest,approval_state,template_body,canonical_body)
select '${i.template}',:'catalog_id'::uuid,'qual-template','1.0.0',encode(extensions.digest(body,'sha256'),'hex'),'approved',template_body,body
  from (select '{"templateId":"qual-template"}'::jsonb as template_body) x
  cross join lateral (select convert_to(template_body::text,'UTF8') as body) y;
insert into private.planning_catalog_import_reviews(catalog_revision_id,catalog_revision,catalog_digest,bundle_digest,actor_id,workspace_id,
  reason_code,imported_schema_count,imported_recipe_count,imported_step_count,imported_template_count)
select :'catalog_id'::uuid,'${i.catalogRevision}',:'catalog_digest',repeat('a',64),'${i.owner}','${i.workspace}',
  'QUALIFICATION',1,1,1,1;

set local role noitra_rpc_owner;
select private.transition_reviewed_planning_catalog_v1('${i.owner}','${i.workspace}',:'catalog_id'::uuid,:'catalog_digest',1,'${i.activation}',
  'activate','QUALIFICATION','I_REVIEWED_AND_APPROVE_CATALOG_ACTIVATION')->>'status';
reset role;
do $$
begin
  if (select count(*) from private.planning_catalog_live_status where catalog_revision_id=current_setting('noitra.qual.catalog_id')::uuid and status='active')<>1
    or (select count(*) from private.planning_recipe_live_status where recipe_revision_id='${i.recipe}' and status='active')<>1
    or (select count(*) from private.planning_template_live_status where template_revision_id='${i.template}' and status='active')<>1
    or (select count(*) from private.planning_catalog_control_events where request_id='${i.activation}')<>3 then
    raise exception 'ACTIVATION_ATOMIC_STATE_MISMATCH';
  end if;
end
$$;
set local role noitra_rpc_owner;
select private.transition_reviewed_planning_catalog_v1('${i.owner}','${i.workspace}',:'catalog_id'::uuid,:'catalog_digest',1,'${i.activation}',
  'activate','QUALIFICATION','I_REVIEWED_AND_APPROVE_CATALOG_ACTIVATION')->>'status';
do $$ declare v_denied boolean:=false; begin
  begin
    perform private.transition_reviewed_planning_catalog_v1('${i.owner}','${i.workspace}',current_setting('noitra.qual.catalog_id')::uuid,
      current_setting('noitra.qual.catalog_digest'),1,'${i.activation}',
      'deactivate','QUALIFICATION','I_REVIEWED_AND_APPROVE_CATALOG_DEACTIVATION');
  exception when sqlstate 'P0001' then
    if sqlerrm='PLANNING_CATALOG_TRANSITION_REQUEST_CONFLICT' then v_denied:=true; else raise; end if;
  end;
  if not v_denied then raise exception 'REQUEST_CONFLICT_WAS_NOT_REJECTED'; end if;
end $$;
do $$ declare v_denied boolean:=false; begin
  begin
    perform private.transition_reviewed_planning_catalog_v1('${i.owner}','${i.workspace}',current_setting('noitra.qual.catalog_id')::uuid,
      current_setting('noitra.qual.catalog_digest'),1,'${i.stale}',
      'deactivate','QUALIFICATION','I_REVIEWED_AND_APPROVE_CATALOG_DEACTIVATION');
  exception when sqlstate 'P0001' then
    if sqlerrm='PLANNING_CATALOG_TRANSITION_STALE' then v_denied:=true; else raise; end if;
  end;
  if not v_denied then raise exception 'STALE_EPOCH_WAS_NOT_REJECTED'; end if;
end $$;
do $$ declare v_denied boolean:=false; begin
  begin
    perform private.transition_reviewed_planning_catalog_v1('${i.member}','${i.workspace}',current_setting('noitra.qual.catalog_id')::uuid,
      current_setting('noitra.qual.catalog_digest'),2,'${i.memberAttempt}',
      'deactivate','QUALIFICATION','I_REVIEWED_AND_APPROVE_CATALOG_DEACTIVATION');
  exception when sqlstate 'P0001' then
    if sqlerrm='PLANNING_CATALOG_TRANSITION_FORBIDDEN' then v_denied:=true; else raise; end if;
  end;
  if not v_denied then raise exception 'NON_OWNER_WAS_NOT_REJECTED'; end if;
end $$;
select private.transition_reviewed_planning_catalog_v1('${i.owner}','${i.workspace}',:'catalog_id'::uuid,:'catalog_digest',2,'${i.deactivation}',
  'deactivate','QUALIFICATION','I_REVIEWED_AND_APPROVE_CATALOG_DEACTIVATION')->>'status';
reset role;
do $$
begin
  if exists(select 1 from private.planning_catalog_live_status where catalog_revision_id=current_setting('noitra.qual.catalog_id')::uuid and status<>'inactive')
    or exists(select 1 from private.planning_recipe_live_status where recipe_revision_id='${i.recipe}' and status<>'inactive')
    or exists(select 1 from private.planning_template_live_status where template_revision_id='${i.template}' and status<>'inactive') then
    raise exception 'DEACTIVATION_ATOMIC_STATE_MISMATCH';
  end if;
end $$;
select 'inactive';
set local role noitra_rpc_owner;
select private.transition_reviewed_planning_catalog_v1('${i.owner}','${i.workspace}',:'catalog_id'::uuid,:'catalog_digest',3,'${i.revocation}',
  'revoke','QUALIFICATION','I_REVIEWED_AND_APPROVE_CATALOG_REVOCATION')->>'status';
reset role;
do $$
begin
  if (select count(*) from private.planning_catalog_live_status where catalog_revision_id=current_setting('noitra.qual.catalog_id')::uuid and status='revoked')<>1
    or (select count(*) from private.planning_recipe_live_status where recipe_revision_id='${i.recipe}' and status='revoked')<>1
    or (select count(*) from private.planning_template_live_status where template_revision_id='${i.template}' and status='revoked')<>1
    or (select count(*) from private.planning_catalog_control_events where request_id in ('${i.activation}','${i.deactivation}','${i.revocation}'))<>9
    or (select count(*) from private.planning_catalog_transition_requests where request_id in ('${i.activation}','${i.deactivation}','${i.revocation}'))<>3 then
    raise exception 'REVOCATION_ATOMIC_AUDIT_MISMATCH';
  end if;
end
$$;
select 'revoked';
set local role noitra_rpc_owner;
do $$ declare v_denied boolean:=false; begin
  begin
    perform private.transition_reviewed_planning_catalog_v1('${i.owner}','${i.workspace}',current_setting('noitra.qual.catalog_id')::uuid,
      current_setting('noitra.qual.catalog_digest'),4,'${i.reactivation}',
      'activate','QUALIFICATION','I_REVIEWED_AND_APPROVE_CATALOG_ACTIVATION');
  exception when sqlstate 'P0001' then
    if sqlerrm='PLANNING_CATALOG_TRANSITION_STATE_INVALID' then v_denied:=true; else raise; end if;
  end;
  if not v_denied then raise exception 'REACTIVATION_AFTER_REVOCATION_WAS_NOT_REJECTED'; end if;
end $$;
reset role;
rollback;
`;
}

const baseline = execFileSync(
  "docker",
  ["exec", container, "psql", "-X", "-U", "postgres", "-d", "postgres", "-qAt", "-c",
    "select count(*)||'|'||max(version)||'|'||(select count(*) from auth.users)||'|'||(select count(*) from public.workspaces) from supabase_migrations.schema_migrations;"],
  { encoding: "utf8", windowsHide: true, timeout: 20_000 },
).trim();
if (baseline !== "257|20261206000002|0|0") throw new Error(`LOCAL_CATALOG_TRANSITION_BASELINE_MISMATCH:${baseline}`);

const output = run(fixtureSql());
expectOutput(output, "transitioned");
expectOutput(output, "replayed");
expectOutput(output, "inactive");
expectOutput(output, "revoked");

const finalState = execFileSync(
  "docker",
  ["exec", container, "psql", "-X", "-U", "postgres", "-d", "postgres", "-qAt", "-c",
    "select count(*)||'|'||max(version)||'|'||(select count(*) from auth.users)||'|'||(select count(*) from public.workspaces)||'|'||(select count(*) from private.planning_catalog_transition_requests) from supabase_migrations.schema_migrations;"],
  { encoding: "utf8", windowsHide: true, timeout: 20_000 },
).trim();
if (finalState !== `${baseline}|0`) throw new Error(`LOCAL_CATALOG_TRANSITION_FIXTURE_NOT_ROLLED_BACK:${finalState}`);

process.stdout.write(
  `${JSON.stringify({
    projectId,
    database: "isolated PostgreSQL 17 qualification only",
    ownerActivationAndAtomicChildren: true,
    idempotentReplayAndRequestConflict: true,
    staleEpochAndNonOwnerDenied: true,
    deactivationAndRevocation: true,
    revokedContentCannotReactivate: true,
    allFixturesRolledBack: true,
  })}\n`,
);
