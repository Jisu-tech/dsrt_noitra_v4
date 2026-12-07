create table public.registry_credential_entitlements (
 id uuid primary key default gen_random_uuid(),
 workspace_id uuid not null,
 owner_id uuid not null,
 credential_handle_id uuid not null,
 credential_epoch bigint not null check(credential_epoch>0),
 deployment_revision_id uuid not null references public.deployment_revisions(id) on delete restrict,
 operation text not null check(operation ~ '^[a-z0-9][a-z0-9._:-]{0,127}$'),
 policy_revision_id uuid not null references public.policy_revisions(id) on delete restrict,
 result text not null check(result in ('verified','denied','unknown','expired')),
 observed_at timestamptz not null,
 valid_until timestamptz not null check(valid_until>observed_at),
 evidence_digest text not null check(evidence_digest ~ '^[0-9a-f]{64}$'),
 created_at timestamptz not null default clock_timestamp(),
 foreign key(workspace_id,owner_id) references public.memberships(workspace_id,user_id) on delete restrict,
 foreign key(workspace_id,credential_handle_id) references public.credential_handles(workspace_id,id) on delete restrict,
 unique(workspace_id,owner_id,credential_handle_id,credential_epoch,deployment_revision_id,operation,policy_revision_id,id)
);
create index registry_credential_entitlement_latest on public.registry_credential_entitlements
 (workspace_id,owner_id,credential_handle_id,credential_epoch,deployment_revision_id,operation,observed_at desc);

create table public.registry_managed_pool_grants (
 id uuid primary key default gen_random_uuid(),
 grant_key uuid not null default gen_random_uuid(),
 workspace_id uuid not null references public.workspaces(id) on delete restrict,
 deployment_revision_id uuid not null references public.deployment_revisions(id) on delete restrict,
 payer_ref text not null,
 policy_revision_id uuid not null references public.policy_revisions(id) on delete restrict,
 mode text not null check(mode in ('work','war_noitra')),
 allowed_operations text[] not null check(cardinality(allowed_operations) between 1 and 64 and array_position(allowed_operations,null) is null),
 allowed_data_classes text[] not null check(cardinality(allowed_data_classes) between 1 and 64 and array_position(allowed_data_classes,null) is null),
 region_scope text not null check(region_scope ~ '^[a-z0-9][a-z0-9._:-]{0,127}$'),
 state text not null check(state in ('proposed','active','revoked','expired')),
 epoch bigint not null default 1 check(epoch>0),
 valid_from timestamptz not null,
 valid_until timestamptz not null check(valid_until>valid_from),
 created_at timestamptz not null default clock_timestamp(),
 unique(grant_key,epoch),
 unique(workspace_id,deployment_revision_id,payer_ref,policy_revision_id,mode,id)
);
create index registry_managed_pool_grants_current on public.registry_managed_pool_grants(grant_key,epoch desc);

-- Every change to an authorization is a new immutable version. A revocation
-- version supersedes the former active row without rewriting its evidence.
create table public.registry_managed_pool_grant_events (
 event_id uuid primary key default gen_random_uuid(),
 grant_key uuid not null,
 epoch bigint not null check(epoch>0),
 action text not null check(action in ('issued','revoked')),
 reason_code text not null check(reason_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
 actor_id uuid not null,
 created_at timestamptz not null default clock_timestamp(),
 unique(grant_key,epoch),
 foreign key(grant_key,epoch) references public.registry_managed_pool_grants(grant_key,epoch) on delete restrict
);

create table public.registry_route_health (
 deployment_revision_id uuid primary key references public.deployment_revisions(id) on delete restrict,
 state text not null check(state in ('healthy','degraded','unavailable','unknown')),
 reason_code text check(reason_code is null or reason_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
 observed_at timestamptz not null,
 valid_until timestamptz not null check(valid_until>observed_at),
 source_observation_id uuid references public.registry_observations(id) on delete restrict,
 updated_at timestamptz not null default clock_timestamp()
);

create table public.registry_control_events (
 id uuid primary key default gen_random_uuid(),
 deployment_revision_id uuid not null references public.deployment_revisions(id) on delete restrict,
 prior_epoch bigint not null check(prior_epoch>0),
 resulting_epoch bigint not null check(resulting_epoch=prior_epoch+1),
 action text not null check(action in ('disable','enable','revoke')),
 reason_code text not null check(reason_code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
 actor_id uuid,
 created_at timestamptz not null default clock_timestamp()
);

create trigger registry_credential_entitlements_append_only before update or delete on public.registry_credential_entitlements for each row execute function private.reject_append_only_change();
create trigger registry_managed_pool_grants_append_only before update or delete on public.registry_managed_pool_grants for each row execute function private.reject_append_only_change();
create trigger registry_managed_pool_grant_events_append_only before update or delete on public.registry_managed_pool_grant_events for each row execute function private.reject_append_only_change();
create trigger registry_control_events_append_only before update or delete on public.registry_control_events for each row execute function private.reject_append_only_change();

do $$ begin
 if not exists(select 1 from pg_catalog.pg_roles where rolname='noitra_registry_operator') then create role noitra_registry_operator nologin noinherit; end if;
end $$;
grant usage on schema private to noitra_registry_operator;

alter table public.registry_credential_entitlements enable row level security;
alter table public.registry_managed_pool_grants enable row level security;
alter table public.registry_managed_pool_grant_events enable row level security;
alter table public.registry_route_health enable row level security;
alter table public.registry_control_events enable row level security;
alter table public.route_controls enable row level security;
revoke all on public.registry_credential_entitlements,public.registry_managed_pool_grants,public.registry_managed_pool_grant_events,public.registry_route_health,public.registry_control_events,public.route_controls
 from public,anon,authenticated,noitra_web,noitra_worker;
grant select,insert,update on public.registry_credential_entitlements,public.registry_route_health,
 public.registry_control_events,public.route_controls to noitra_rpc_owner;
grant select,insert on public.registry_managed_pool_grants,public.registry_managed_pool_grant_events to noitra_rpc_owner;

create function private.issue_managed_pool_grant(
 p_grant_key uuid, p_workspace_id uuid, p_deployment_revision_id uuid,
 p_payer_ref text, p_policy_revision_id uuid, p_mode text,
 p_allowed_operations text[], p_allowed_data_classes text[], p_region_scope text,
 p_valid_from timestamptz, p_valid_until timestamptz,
 p_reason_code text, p_actor_id uuid
)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
 v_existing public.registry_managed_pool_grants%rowtype;
 v_current public.registry_managed_pool_grants%rowtype;
 v_grant public.registry_managed_pool_grants%rowtype;
 v_operations text[];
 v_data_classes text[];
 v_count integer;
begin
 if p_grant_key is null or p_workspace_id is null or p_deployment_revision_id is null
    or p_policy_revision_id is null or p_mode is null or p_mode not in ('work','war_noitra')
    or p_payer_ref is null or p_payer_ref !~ '^[a-z0-9][a-z0-9._:-]{0,127}$'
    or p_region_scope is null or p_region_scope !~ '^[a-z0-9][a-z0-9._:-]{0,127}$'
    or p_valid_from is null or p_valid_until is null or p_valid_from>clock_timestamp()
    or p_valid_until<=clock_timestamp() or p_valid_until<=p_valid_from
    or p_reason_code is null or p_reason_code !~ '^[A-Z][A-Z0-9_]{0,63}$'
    or p_actor_id is null or p_allowed_operations is null or p_allowed_data_classes is null
    or cardinality(p_allowed_operations) not between 1 and 64
    or cardinality(p_allowed_data_classes) not between 1 and 64
    or array_position(p_allowed_operations,null) is not null
    or array_position(p_allowed_data_classes,null) is not null then
  raise exception 'INVALID_MANAGED_POOL_GRANT' using errcode='P0001';
 end if;
 if exists(select 1 from unnest(p_allowed_operations) x(value) where value !~ '^[a-z0-9][a-z0-9._:-]{0,127}$')
    or exists(select 1 from unnest(p_allowed_data_classes) x(value) where value !~ '^[a-z0-9][a-z0-9._:-]{0,127}$') then
  raise exception 'INVALID_MANAGED_POOL_GRANT' using errcode='P0001';
 end if;
 select count(distinct value)::integer into v_count from unnest(p_allowed_operations) x(value);
 if v_count<>cardinality(p_allowed_operations) then raise exception 'INVALID_MANAGED_POOL_GRANT' using errcode='P0001'; end if;
 select array_agg(value order by value collate "C") into v_operations from unnest(p_allowed_operations) x(value);
 select count(distinct value)::integer into v_count from unnest(p_allowed_data_classes) x(value);
 if v_count<>cardinality(p_allowed_data_classes) then raise exception 'INVALID_MANAGED_POOL_GRANT' using errcode='P0001'; end if;
 select array_agg(value order by value collate "C") into v_data_classes from unnest(p_allowed_data_classes) x(value);

 perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('managed-pool-grant:'||p_grant_key::text,0));
 select * into v_existing from public.registry_managed_pool_grants g
  where g.grant_key=p_grant_key and g.epoch=1;
 if found then
  if v_existing.workspace_id=p_workspace_id
     and v_existing.deployment_revision_id=p_deployment_revision_id
     and v_existing.payer_ref=p_payer_ref and v_existing.policy_revision_id=p_policy_revision_id
     and v_existing.mode=p_mode and v_existing.allowed_operations=v_operations
     and v_existing.allowed_data_classes=v_data_classes and v_existing.region_scope=p_region_scope
     and v_existing.valid_from=p_valid_from and v_existing.valid_until=p_valid_until
     and exists(select 1 from public.registry_managed_pool_grant_events e
       where e.grant_key=p_grant_key and e.epoch=1 and e.action='issued'
         and e.reason_code=p_reason_code and e.actor_id=p_actor_id) then
   select * into v_current from public.registry_managed_pool_grants g
    where g.grant_key=p_grant_key order by g.epoch desc limit 1;
   return jsonb_build_object('grantKey',p_grant_key,'epoch',v_current.epoch::text,
     'state',v_current.state,'replayed',true);
  end if;
  raise exception 'MANAGED_POOL_GRANT_CONFLICT' using errcode='P0001';
 end if;

 if not exists(select 1 from public.workspaces w where w.id=p_workspace_id and w.state='active')
    or not exists(select 1 from public.policy_revisions p where p.id=p_policy_revision_id and p.state='approved')
    or not exists(select 1 from public.deployment_revisions d join public.catalog_snapshots c
        on c.id=d.catalog_snapshot_id where d.id=p_deployment_revision_id
          and d.lifecycle_state in ('verified','active')
          and d.policy_revision_id=p_policy_revision_id
          and c.policy_revision_id=p_policy_revision_id
          and c.expires_at>clock_timestamp()) then
  raise exception 'MANAGED_POOL_GRANT_SCOPE_UNAVAILABLE' using errcode='P0001';
 end if;

 insert into public.registry_managed_pool_grants(
  grant_key,workspace_id,deployment_revision_id,payer_ref,policy_revision_id,mode,
  allowed_operations,allowed_data_classes,region_scope,state,epoch,valid_from,valid_until
 ) values (
  p_grant_key,p_workspace_id,p_deployment_revision_id,p_payer_ref,p_policy_revision_id,p_mode,
  v_operations,v_data_classes,p_region_scope,'active',1,p_valid_from,p_valid_until
 ) returning * into v_grant;
 insert into public.registry_managed_pool_grant_events(grant_key,epoch,action,reason_code,actor_id)
  values(p_grant_key,1,'issued',p_reason_code,p_actor_id);
 return jsonb_build_object('grantKey',v_grant.grant_key,'epoch','1','state',v_grant.state,'replayed',false);
end $$;
revoke all on function private.issue_managed_pool_grant(uuid,uuid,uuid,text,uuid,text,text[],text[],text,timestamptz,timestamptz,text,uuid)
 from public,anon,authenticated,noitra_web,noitra_worker,noitra_registry_operator;
grant execute on function private.issue_managed_pool_grant(uuid,uuid,uuid,text,uuid,text,text[],text[],text,timestamptz,timestamptz,text,uuid)
 to noitra_registry_operator;
alter function private.issue_managed_pool_grant(uuid,uuid,uuid,text,uuid,text,text[],text[],text,timestamptz,timestamptz,text,uuid) owner to noitra_rpc_owner;

create function private.revoke_managed_pool_grant(
 p_grant_key uuid, p_expected_epoch bigint, p_reason_code text, p_actor_id uuid
)
returns jsonb language plpgsql security definer set search_path='' as $$
declare v_grant public.registry_managed_pool_grants%rowtype; v_epoch bigint;
begin
 if p_grant_key is null or p_expected_epoch is null or p_expected_epoch<1
    or p_reason_code is null or p_reason_code !~ '^[A-Z][A-Z0-9_]{0,63}$'
    or p_actor_id is null then
  raise exception 'INVALID_REQUEST' using errcode='P0001';
 end if;
 perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('managed-pool-grant:'||p_grant_key::text,0));
 select * into v_grant from public.registry_managed_pool_grants g
  where g.grant_key=p_grant_key order by g.epoch desc limit 1 for update;
 if not found then raise exception 'MANAGED_POOL_GRANT_NOT_FOUND' using errcode='P0001'; end if;
 if v_grant.epoch<>p_expected_epoch then raise exception 'MANAGED_POOL_GRANT_EPOCH_CONFLICT' using errcode='P0001'; end if;
 if v_grant.state<>'active' then raise exception 'MANAGED_POOL_GRANT_NOT_ACTIVE' using errcode='P0001'; end if;
 if v_grant.epoch=9223372036854775807 then raise exception 'MANAGED_POOL_GRANT_EPOCH_EXHAUSTED' using errcode='P0001'; end if;
 v_epoch:=v_grant.epoch+1;
 insert into public.registry_managed_pool_grants(
  grant_key,workspace_id,deployment_revision_id,payer_ref,policy_revision_id,mode,
  allowed_operations,allowed_data_classes,region_scope,state,epoch,valid_from,valid_until
 ) values (
  v_grant.grant_key,v_grant.workspace_id,v_grant.deployment_revision_id,v_grant.payer_ref,
  v_grant.policy_revision_id,v_grant.mode,v_grant.allowed_operations,v_grant.allowed_data_classes,
  v_grant.region_scope,'revoked',v_epoch,v_grant.valid_from,v_grant.valid_until
 );
 insert into public.registry_managed_pool_grant_events(grant_key,epoch,action,reason_code,actor_id)
  values(p_grant_key,v_epoch,'revoked',p_reason_code,p_actor_id);
 return jsonb_build_object('grantKey',p_grant_key,'priorEpoch',p_expected_epoch::text,
   'epoch',v_epoch::text,'state','revoked');
end $$;
revoke all on function private.revoke_managed_pool_grant(uuid,bigint,text,uuid)
 from public,anon,authenticated,noitra_web,noitra_worker,noitra_registry_operator;
grant execute on function private.revoke_managed_pool_grant(uuid,bigint,text,uuid)
 to noitra_registry_operator;
alter function private.revoke_managed_pool_grant(uuid,bigint,text,uuid) owner to noitra_rpc_owner;

create function private.set_registry_route_control(p_deployment_revision uuid,p_expected_epoch bigint,p_action text,p_reason_code text,p_actor_id uuid)
returns jsonb language plpgsql security definer set search_path='' as $$
declare v_epoch bigint; v_enabled boolean; v_lifecycle text;
begin
 if p_deployment_revision is null or p_expected_epoch is null or p_expected_epoch<1 or p_action is null or p_action not in ('enable','disable','revoke') or p_reason_code is null or p_reason_code !~ '^[A-Z][A-Z0-9_]{0,63}$' or p_actor_id is null then
  raise exception 'INVALID_REQUEST' using errcode='P0001';
 end if;
 select d.lifecycle_state into v_lifecycle from public.deployment_revisions d where d.id=p_deployment_revision for share;
 if not found then raise exception 'ROUTE_NOT_FOUND' using errcode='P0001'; end if;
 if p_action='revoke' and v_lifecycle='revoked' then raise exception 'ROUTE_ALREADY_REVOKED' using errcode='P0001'; end if;
 if p_action='enable' and (v_lifecycle not in ('active','verified') or exists(
   select 1 from public.registry_lifecycle_events e where e.deployment_revision_id=p_deployment_revision and e.resulting_state in ('retired','revoked')
 )) then raise exception 'ROUTE_NOT_REACTIVATABLE' using errcode='P0001'; end if;
 select c.epoch into v_epoch from public.route_controls c where c.deployment_revision_id=p_deployment_revision for update;
 if not found then raise exception 'ROUTE_NOT_FOUND' using errcode='P0001'; end if;
 if v_epoch<>p_expected_epoch then raise exception 'CONTROL_EPOCH_CONFLICT' using errcode='P0001'; end if;
 v_enabled:=p_action='enable';
 update public.route_controls set enabled=v_enabled,epoch=epoch+1,updated_at=clock_timestamp()
  where deployment_revision_id=p_deployment_revision returning epoch into v_epoch;
 insert into public.registry_control_events(deployment_revision_id,prior_epoch,resulting_epoch,action,reason_code,actor_id)
 values(p_deployment_revision,p_expected_epoch,v_epoch,p_action,p_reason_code,p_actor_id);
 if p_action='revoke' then
  insert into public.registry_lifecycle_events(deployment_revision_id,prior_state,resulting_state,effective_at,observed_at,authority,reason_code)
  values(p_deployment_revision,case when v_lifecycle='verified' then 'active' else v_lifecycle end,'revoked',clock_timestamp(),clock_timestamp(),'internal_control',p_reason_code);
 end if;
 return jsonb_build_object('deploymentRevisionId',p_deployment_revision,'enabled',v_enabled,'epoch',v_epoch,'action',p_action);
end $$;
revoke all on function private.set_registry_route_control(uuid,bigint,text,text,uuid) from public,anon,authenticated,noitra_web,noitra_worker,noitra_registry_operator;
grant execute on function private.set_registry_route_control(uuid,bigint,text,text,uuid) to noitra_registry_operator;
alter function private.set_registry_route_control(uuid,bigint,text,text,uuid) owner to noitra_rpc_owner;
