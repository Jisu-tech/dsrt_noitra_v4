do $$ begin
 if not exists(select 1 from pg_roles where rolname='noitra_rpc_owner') then create role noitra_rpc_owner nologin noinherit bypassrls; end if;
 if not exists(select 1 from pg_roles where rolname='noitra_web') then create role noitra_web nologin noinherit; end if;
 if not exists(select 1 from pg_roles where rolname='noitra_worker') then create role noitra_worker nologin noinherit; end if;
end $$;
-- Supabase's Dashboard SQL Editor executes as postgres, which is not a superuser.
-- Grant only SET ROLE (without inherited privileges) so it can assign SECURITY DEFINER
-- routine ownership to the dedicated, least-privilege owner role.
grant noitra_rpc_owner to postgres with set true, inherit false;
grant usage on schema public to noitra_rpc_owner;
grant usage,create on schema private to noitra_rpc_owner;
grant usage on schema auth,extensions to noitra_rpc_owner;
grant execute on function extensions.digest(bytea,text) to noitra_rpc_owner;
grant execute on function auth.uid() to noitra_rpc_owner;
grant usage on schema private to noitra_web,noitra_worker;
grant usage,select on all sequences in schema public to noitra_rpc_owner;

create function private.create_work_quote(p_actor uuid,p_workspace uuid,p_request jsonb,p_digest text,p_policy_revision text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare v_role text; v_policy uuid; v_budget uuid; v_quote uuid; v_expires timestamptz; v_quote_limit integer; v_quote_count integer; v_window timestamptz; v_payer_ref text;
begin
 if p_actor is null or p_digest is null or p_digest !~ '^[0-9a-f]{64}$' or p_request is null or jsonb_typeof(p_request)<>'object' then raise exception 'INVALID_REQUEST' using errcode='P0001'; end if;
 if p_request->>'schemaVersion' is distinct from '1' or p_request#>>'{mode,kind}' is distinct from 'work' or jsonb_typeof(p_request#>'{input,attachmentIds}') is distinct from 'array' or coalesce(jsonb_array_length(p_request#>'{input,attachmentIds}'),-1)<>0 then raise exception 'ATTACHMENTS_UNAVAILABLE' using errcode='P0001'; end if;
 if jsonb_typeof(p_request#>'{input,text}') is distinct from 'string' or coalesce(length(btrim(p_request#>>'{input,text}')),0)=0 or coalesce(octet_length(p_request#>>'{input,text}'),16385)>16384 then raise exception 'INVALID_REQUEST' using errcode='P0001'; end if;
 perform 1 from public.workspaces w where w.id=p_workspace and w.state='active' for share;
 if not found then raise exception 'NOT_FOUND' using errcode='P0001'; end if;
 select m.role into v_role from public.memberships m where m.workspace_id=p_workspace and m.user_id=p_actor and m.state='active' for share;
 if v_role is null then raise exception 'NOT_FOUND' using errcode='P0001'; end if;
 if v_role='viewer' then raise exception 'MODE_FORBIDDEN' using errcode='P0001'; end if;
 if not exists(select 1 from public.mode_entitlements e where e.workspace_id=p_workspace and e.kind='work' and e.enabled) then raise exception 'MODE_FORBIDDEN' using errcode='P0001'; end if;
 select p.id,nullif(p.policy#>>'{limits,quotesPerMinute}','')::integer,p.policy->>'fixturePayerRef' into v_policy,v_quote_limit,v_payer_ref from public.policy_revisions p where p.revision=p_policy_revision and p.state='approved' and p.policy->>'profile'='fixture';
 if v_policy is null then raise exception 'ADMISSION_UNAVAILABLE' using errcode='P0001'; end if;
 if v_quote_limit is null or v_quote_limit not between 1 and 1000 then raise exception 'ADMISSION_UNAVAILABLE' using errcode='P0001'; end if;
 if v_payer_ref is null or length(v_payer_ref) not between 1 and 120 then raise exception 'ADMISSION_UNAVAILABLE' using errcode='P0001'; end if;
 v_window:=date_trunc('minute',statement_timestamp());
 insert into public.quote_rate_buckets(workspace_id,user_id,window_start,request_count)
 values(p_workspace,p_actor,v_window,1)
 on conflict(workspace_id,user_id) do update
 set window_start=case when public.quote_rate_buckets.window_start<>v_window then v_window else public.quote_rate_buckets.window_start end,
     request_count=case when public.quote_rate_buckets.window_start<>v_window then 1 else public.quote_rate_buckets.request_count+1 end
 where public.quote_rate_buckets.window_start<>v_window or public.quote_rate_buckets.request_count<v_quote_limit
 returning request_count into v_quote_count;
 if not found then raise exception 'RATE_LIMITED' using errcode='P0001'; end if;
 select b.id into v_budget from public.budget_accounts b where b.workspace_id=p_workspace and b.payer_ref=v_payer_ref and b.resource_unit='request' and b.period_start<=clock_timestamp() and b.period_end>clock_timestamp() and b.limit_units-b.held_units-b.spent_units>0 order by b.period_end limit 1;
 if v_budget is null then raise exception 'QUOTA_EXCEEDED' using errcode='P0001'; end if;
 v_quote:=gen_random_uuid(); v_expires:=clock_timestamp()+interval '120 seconds';
 insert into public.quotes(workspace_id,id,user_id,request_digest,proposal,expires_at,pins,limits)
 values(p_workspace,v_quote,p_actor,p_digest,p_request,v_expires,jsonb_build_object('profile','fixture','policyRevisionId',v_policy,'payerRef',v_payer_ref,'budgetAccountId',v_budget),jsonb_build_object('maxActions',1,'maxModelCalls',0,'maxRepairs',0));
 return jsonb_build_object('schemaVersion',1,'quoteId',v_quote,'expiresAt',v_expires,'mode','work','profile','fixture','costBasis','fixture request quota; no provider charge');
end $$;

create function private.admit_fixture_work(p_actor uuid,p_workspace uuid,p_request jsonb,p_quote uuid,p_proposal_digest text,p_submit_digest text,p_input_digest text,p_key text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare v_role text; v_q public.quotes%rowtype; v_budget uuid; v_run uuid; v_lane uuid; v_input uuid; v_receipt jsonb;
begin
 if p_actor is null or p_key is null or length(p_key) not between 8 and 180 or p_proposal_digest is null or p_proposal_digest !~ '^[0-9a-f]{64}$' or p_submit_digest is null or p_submit_digest !~ '^[0-9a-f]{64}$' or p_input_digest is null or p_input_digest !~ '^[0-9a-f]{64}$' or p_request is null then raise exception 'INVALID_REQUEST' using errcode='P0001'; end if;
 perform 1 from public.workspaces w where w.id=p_workspace and w.state='active' for share;
 if not found then raise exception 'NOT_FOUND' using errcode='P0001'; end if;
 select m.role into v_role from public.memberships m where m.workspace_id=p_workspace and m.user_id=p_actor and m.state='active' for share;
 if v_role is null then raise exception 'NOT_FOUND' using errcode='P0001'; end if;
 if v_role='viewer' then raise exception 'MODE_FORBIDDEN' using errcode='P0001'; end if;
 insert into public.submission_keys(workspace_id,user_id,operation,key,request_digest,retain_until)
 values(p_workspace,p_actor,'work',p_key,p_submit_digest,clock_timestamp()+interval '7 days') on conflict do nothing;
 if not found then
   perform 1 from public.submission_keys s where s.workspace_id=p_workspace and s.user_id=p_actor and s.operation='work' and s.key=p_key for update;
   select s.request_digest,s.receipt into v_q.request_digest,v_receipt from public.submission_keys s where s.workspace_id=p_workspace and s.user_id=p_actor and s.operation='work' and s.key=p_key;
   if v_q.request_digest<>p_submit_digest then raise exception 'IDEMPOTENCY_CONFLICT' using errcode='P0001'; end if;
   if v_receipt is null then raise exception 'ADMISSION_UNAVAILABLE' using errcode='P0001'; end if;
   return v_receipt;
 end if;
 select * into v_q from public.quotes q where q.workspace_id=p_workspace and q.id=p_quote and q.user_id=p_actor for update;
 if not found then raise exception 'QUOTE_STALE' using errcode='P0001'; end if;
 if p_request->>'quoteId' is distinct from p_quote::text then raise exception 'QUOTE_MISMATCH' using errcode='P0001'; end if;
 if v_q.proposal <> (p_request - 'quoteId') or v_q.request_digest <> p_proposal_digest then raise exception 'QUOTE_MISMATCH' using errcode='P0001'; end if;
 if v_q.expires_at<=clock_timestamp() or v_q.consumed_run_id is not null then raise exception 'QUOTE_STALE' using errcode='P0001'; end if;
 if not exists(select 1 from public.mode_entitlements e where e.workspace_id=p_workspace and e.kind='work' and e.enabled) then raise exception 'MODE_FORBIDDEN' using errcode='P0001'; end if;
 v_budget:=(v_q.pins->>'budgetAccountId')::uuid;
 update public.budget_accounts
 set held_units=held_units+1,revision=revision+1
 where workspace_id=p_workspace and id=v_budget and resource_unit='request'
   and period_start<=clock_timestamp() and period_end>clock_timestamp()
   and limit_units-held_units-spent_units>=1
 returning id into v_budget;
 if not found then raise exception 'QUOTA_EXCEEDED' using errcode='P0001'; end if;
 v_run:=gen_random_uuid(); v_lane:=gen_random_uuid();
 insert into public.input_snapshots(workspace_id,id,schema_version,digest,payload,created_by)
 values(p_workspace,gen_random_uuid(),1,p_input_digest,p_request->'input',p_actor) returning id into v_input;
 insert into public.runs(workspace_id,id,user_id,kind,status,input_id,quote_id,manifest_digest,manifest)
 values(p_workspace,v_run,p_actor,'work','queued',v_input,v_quote,p_submit_digest,jsonb_build_object('profile','fixture','policyRevisionId',v_q.pins->'policyRevisionId','inputDigest',p_input_digest));
 insert into public.run_lanes(workspace_id,run_id,id,kind,status) values(p_workspace,v_run,v_lane,'noitra','queued');
 insert into public.reservations(workspace_id,run_id,lane_id,budget_account_id,resource_unit,idempotency_key,reserved_units,state)
 values(p_workspace,v_run,v_lane,v_budget,'request',v_run::text||':request',1,'held');
 insert into public.run_events(workspace_id,run_id,seq,kind,payload) values(p_workspace,v_run,1,'RunAccepted',jsonb_build_object('profile','fixture','laneKinds',jsonb_build_array('noitra')));
 insert into public.jobs(workspace_id,run_id,lane_id,kind,state) values(p_workspace,v_run,v_lane,'noitra','ready');
 update public.quotes set consumed_run_id=v_run where workspace_id=p_workspace and id=v_quote;
 v_receipt:=jsonb_build_object('schemaVersion',1,'runId',v_run,'status','queued','lanes',jsonb_build_array(jsonb_build_object('id',v_lane,'kind','noitra')),'admittedAt',clock_timestamp(),'statusUrl','/api/v1/workspaces/'||p_workspace||'/runs/'||v_run);
 update public.submission_keys set run_id=v_run,receipt=v_receipt where workspace_id=p_workspace and user_id=p_actor and operation='work' and key=p_key;
 return v_receipt;
end $$;

create table public.lane_results (
 workspace_id uuid not null, run_id uuid not null, lane_id uuid not null,
 execution_profile text not null check(execution_profile in ('fixture','live')),
 payload jsonb not null check(jsonb_typeof(payload)='object'),
 payload_digest text not null check(payload_digest ~ '^[0-9a-f]{64}$'),
 created_at timestamptz not null default clock_timestamp(),
 primary key(workspace_id,lane_id),
 foreign key(workspace_id,run_id) references public.runs(workspace_id,id) on delete restrict,
 foreign key(workspace_id,lane_id) references public.run_lanes(workspace_id,id) on delete restrict
);
alter table public.lane_results enable row level security;
revoke all on public.lane_results from public,anon,authenticated;
grant select,insert on public.lane_results to noitra_rpc_owner;
create trigger lane_results_append_only before update or delete on public.lane_results for each row execute function private.reject_append_only_change();

create function private.get_run(p_actor uuid,p_workspace uuid,p_run uuid)
returns jsonb language plpgsql security definer set search_path='' as $$
declare v_result jsonb;
begin
 if not exists(select 1 from public.memberships m join public.workspaces w on w.id=m.workspace_id and w.state='active' where m.workspace_id=p_workspace and m.user_id=p_actor and m.state='active') then raise exception 'NOT_FOUND' using errcode='P0001'; end if;
 select jsonb_build_object('schemaVersion',1,'runId',r.id,'status',r.status,'statusVersion',r.status_version::text,'createdAt',r.created_at,'input',(select i.payload from public.input_snapshots i where i.workspace_id=r.workspace_id and i.id=r.input_id),'eventCursor',coalesce((select max(e.seq)::text from public.run_events e where e.workspace_id=r.workspace_id and e.run_id=r.id),'0'),'events',coalesce((select jsonb_agg(jsonb_build_object('seq',e.seq::text,'kind',e.kind,'payload',e.payload) order by e.seq) from (select e.seq,e.kind,e.payload from public.run_events e where e.workspace_id=r.workspace_id and e.run_id=r.id order by e.seq desc limit 25) e),'[]'::jsonb),'lanes',coalesce((select jsonb_agg(jsonb_build_object('id',l.id,'kind',l.kind,'status',l.status,'result',lr.payload) order by l.kind) from public.run_lanes l left join public.lane_results lr on lr.workspace_id=l.workspace_id and lr.lane_id=l.id where l.workspace_id=r.workspace_id and l.run_id=r.id),'[]'::jsonb)) into v_result
 from public.runs r where r.workspace_id=p_workspace and r.id=p_run;
 if v_result is null then raise exception 'NOT_FOUND' using errcode='P0001'; end if;
 return v_result;
end $$;

create function private.claim_fixture_job(p_worker uuid,p_lease_seconds integer)
returns jsonb language plpgsql security definer set search_path='' as $$
declare v_job public.jobs%rowtype; v_manifest jsonb;
begin
 if p_worker is null or p_lease_seconds not between 10 and 300 then raise exception 'INVALID_LEASE' using errcode='P0001'; end if;
 select j.* into v_job from public.jobs j join public.runs r on r.workspace_id=j.workspace_id and r.id=j.run_id
 where r.manifest->>'profile'='fixture' and (j.state='ready' or (j.state='leased' and j.lease_until<clock_timestamp()))
 order by j.ready_at,j.run_id limit 1 for update of j skip locked;
 if not found then return null; end if;
 update public.jobs set state='leased',lease_owner=p_worker,lease_until=clock_timestamp()+make_interval(secs=>p_lease_seconds),fence=fence+1,attempts=attempts+1
 where workspace_id=v_job.workspace_id and run_id=v_job.run_id and lane_id=v_job.lane_id returning * into v_job;
 select r.manifest into v_manifest from public.runs r where r.workspace_id=v_job.workspace_id and r.id=v_job.run_id for update;
 update public.runs set status='running',status_version=status_version+1,updated_at=clock_timestamp() where workspace_id=v_job.workspace_id and id=v_job.run_id;
 update public.run_lanes set status='running' where workspace_id=v_job.workspace_id and id=v_job.lane_id and status='queued';
 insert into public.run_events(workspace_id,run_id,seq,kind,payload)
 select v_job.workspace_id,v_job.run_id,coalesce(max(e.seq),0)+1,'StageStarted',jsonb_build_object('stage','fixture_execution','laneKind',v_job.kind) from public.run_events e where e.workspace_id=v_job.workspace_id and e.run_id=v_job.run_id;
 return jsonb_build_object('workspaceId',v_job.workspace_id,'runId',v_job.run_id,'laneId',v_job.lane_id,'kind',v_job.kind,'fence',v_job.fence,'manifest',v_manifest,'inputDigest',v_manifest->>'inputDigest');
end $$;

create function private.complete_fixture_job(p_worker uuid,p_workspace uuid,p_run uuid,p_lane uuid,p_fence bigint)
returns jsonb language plpgsql security definer set search_path='' as $$
declare v_job public.jobs%rowtype; v_run public.runs%rowtype; v_payload jsonb; v_digest text; v_seq bigint; v_status text; v_budget uuid;
begin
 select * into v_job from public.jobs j where j.workspace_id=p_workspace and j.run_id=p_run and j.lane_id=p_lane for update;
 if not found or v_job.state<>'leased' or v_job.lease_owner<>p_worker or v_job.fence<>p_fence or v_job.lease_until<clock_timestamp() then raise exception 'LEASE_LOST' using errcode='P0001'; end if;
 select * into v_run from public.runs r where r.workspace_id=p_workspace and r.id=p_run for update;
 if v_run.manifest->>'profile' is distinct from 'fixture' then raise exception 'PROFILE_MISMATCH' using errcode='P0001'; end if;
 v_payload:=jsonb_build_object('fixture',true,'fixtureId','n4-01-work-v1','laneKind',v_job.kind,'message','Fixture plumbing completed. This result did not process the submitted task and is not a model answer.');
 v_digest:=encode(extensions.digest(convert_to(v_payload::text,'UTF8'),'sha256'),'hex');
 insert into public.lane_results(workspace_id,run_id,lane_id,execution_profile,payload,payload_digest) values(p_workspace,p_run,p_lane,'fixture',v_payload,v_digest);
 update public.run_lanes set status='succeeded' where workspace_id=p_workspace and id=p_lane;
 update public.jobs set state='completed',lease_owner=null,lease_until=null where workspace_id=p_workspace and run_id=p_run and lane_id=p_lane;
 update public.reservations set state='settled',settled_units=1,settled_at=clock_timestamp() where workspace_id=p_workspace and run_id=p_run and lane_id=p_lane and state='held' and resource_unit='request' returning budget_account_id into v_budget;
 if not found then raise exception 'RESERVATION_NOT_FOUND' using errcode='P0001'; end if;
 update public.budget_accounts set held_units=held_units-1,spent_units=spent_units+1,revision=revision+1 where workspace_id=p_workspace and id=v_budget and held_units>=1 returning id into v_budget;
 if not found then raise exception 'BUDGET_SETTLEMENT_INCONSISTENT' using errcode='P0001'; end if;
 select coalesce(max(e.seq),0)+1 into v_seq from public.run_events e where e.workspace_id=p_workspace and e.run_id=p_run;
 insert into public.run_events(workspace_id,run_id,seq,kind,payload) values(p_workspace,p_run,v_seq,'StageCompleted',jsonb_build_object('stage','fixture_execution','laneKind',v_job.kind,'profile','fixture'));
 if not exists(select 1 from public.run_lanes l where l.workspace_id=p_workspace and l.run_id=p_run and l.status in ('queued','running')) then
  if exists(select 1 from public.run_lanes l where l.workspace_id=p_workspace and l.run_id=p_run and l.status<>'succeeded') then v_status:='incomplete'; else v_status:='succeeded'; end if;
  update public.runs set status=v_status,status_version=status_version+1,updated_at=clock_timestamp() where workspace_id=p_workspace and id=p_run;
  insert into public.run_events(workspace_id,run_id,seq,kind,payload) values(p_workspace,p_run,v_seq+1,'RunTerminal',jsonb_build_object('status',v_status,'profile','fixture'));
  update public.submission_keys set retain_until=clock_timestamp()+interval '7 days' where workspace_id=p_workspace and run_id=p_run;
 end if;
 return jsonb_build_object('runId',p_run,'laneId',p_lane,'status','succeeded','profile','fixture');
end $$;

grant select on public.workspaces,public.memberships,public.mode_entitlements,public.policy_revisions,public.budget_accounts,public.quotes,public.runs,public.input_snapshots,public.run_lanes,public.reservations,public.jobs,public.submission_keys,public.run_events,public.lane_results,public.quote_rate_buckets to noitra_rpc_owner;
grant insert,update on public.quotes,public.runs,public.input_snapshots,public.run_lanes,public.reservations,public.jobs,public.submission_keys,public.run_events,public.budget_accounts,public.lane_results,public.quote_rate_buckets to noitra_rpc_owner;





create function private.get_entry(p_actor uuid,p_workspace uuid)
returns jsonb language plpgsql security definer set search_path='' as $$
declare v_entry jsonb;
begin
 if not exists(select 1 from public.memberships m join public.workspaces w on w.id=m.workspace_id where m.workspace_id=p_workspace and m.user_id=p_actor and m.state='active' and w.state='active') then raise exception 'NOT_FOUND' using errcode='P0001'; end if;
 select jsonb_build_object('schemaVersion',1,'workspaceId',w.id,'workspaceLabel',w.name,'enabledModes',coalesce((select jsonb_agg(e.kind order by e.kind) from public.mode_entitlements e where e.workspace_id=w.id and e.enabled),'[]'::jsonb),'executionProfile','fixture') into v_entry from public.workspaces w where w.id=p_workspace;
 return v_entry;
end $$;

create function private.find_submission(p_actor uuid,p_workspace uuid,p_key text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare v_receipt jsonb;
begin
 if not exists(select 1 from public.memberships m join public.workspaces w on w.id=m.workspace_id and w.state='active' where m.workspace_id=p_workspace and m.user_id=p_actor and m.state='active') then raise exception 'NOT_FOUND' using errcode='P0001'; end if;
 select s.receipt into v_receipt from public.submission_keys s where s.workspace_id=p_workspace and s.user_id=p_actor and s.operation='work' and s.key=p_key;
 return v_receipt;
end $$;

create function private.list_workspaces(p_actor uuid)
returns jsonb language sql security definer set search_path='' as $$
 select coalesce(jsonb_agg(jsonb_build_object('workspaceId',w.id,'workspaceLabel',w.name,'enabledModes',coalesce((select jsonb_agg(e.kind order by e.kind) from public.mode_entitlements e where e.workspace_id=w.id and e.enabled),'[]'::jsonb)) order by w.name),'[]'::jsonb)
 from public.memberships m join public.workspaces w on w.id=m.workspace_id
 where m.user_id=p_actor and m.state='active' and w.state='active'
$$;

-- Set all routine ACLs while the migration runner still owns each function.
revoke all on function private.create_work_quote(uuid,uuid,jsonb,text,text) from public,anon,authenticated,noitra_worker;
revoke all on function private.admit_fixture_work(uuid,uuid,jsonb,uuid,text,text,text,text) from public,anon,authenticated,noitra_worker;
revoke all on function private.get_run(uuid,uuid,uuid) from public,anon,authenticated,noitra_worker;
revoke all on function private.find_submission(uuid,uuid,text) from public,anon,authenticated,noitra_worker;
revoke all on function private.get_entry(uuid,uuid) from public,anon,authenticated,noitra_worker;
revoke all on function private.claim_fixture_job(uuid,integer) from public,anon,authenticated,noitra_web;
revoke all on function private.complete_fixture_job(uuid,uuid,uuid,uuid,bigint) from public,anon,authenticated,noitra_web;
revoke all on function private.list_workspaces(uuid) from public,anon,authenticated,noitra_worker;

grant execute on function private.create_work_quote(uuid,uuid,jsonb,text,text) to noitra_web;
grant execute on function private.admit_fixture_work(uuid,uuid,jsonb,uuid,text,text,text,text) to noitra_web;
grant execute on function private.get_run(uuid,uuid,uuid) to noitra_web;
grant execute on function private.claim_fixture_job(uuid,integer) to noitra_worker;
grant execute on function private.complete_fixture_job(uuid,uuid,uuid,uuid,bigint) to noitra_worker;
grant execute on function private.get_entry(uuid,uuid) to noitra_web;
grant execute on function private.find_submission(uuid,uuid,text) to noitra_web;
grant execute on function private.list_workspaces(uuid) to noitra_web;

alter function private.create_work_quote(uuid,uuid,jsonb,text,text) owner to noitra_rpc_owner;
alter function private.admit_fixture_work(uuid,uuid,jsonb,uuid,text,text,text,text) owner to noitra_rpc_owner;
alter function private.get_run(uuid,uuid,uuid) owner to noitra_rpc_owner;
alter function private.claim_fixture_job(uuid,integer) owner to noitra_rpc_owner;
alter function private.complete_fixture_job(uuid,uuid,uuid,uuid,bigint) owner to noitra_rpc_owner;
alter function private.get_entry(uuid,uuid) owner to noitra_rpc_owner;
alter function private.find_submission(uuid,uuid,text) owner to noitra_rpc_owner;
alter function private.list_workspaces(uuid) owner to noitra_rpc_owner;


