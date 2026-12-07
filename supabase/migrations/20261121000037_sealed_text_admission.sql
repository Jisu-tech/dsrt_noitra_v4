-- Bind new text-only fixture admissions to the canonical sealed-intake body.
-- Legacy snapshots remain readable through project_input_snapshot_v1.

-- Migration 5 grants the SQL Editor's postgres role SET ROLE membership only.
-- Use the definer role while replacing its existing routines or changing ACLs.
set local role noitra_rpc_owner;

create function private.project_input_snapshot_v1(p_payload jsonb)
returns jsonb language sql immutable set search_path = '' as $$
  select case
    when p_payload ? 'originalText' then jsonb_build_object(
      'text', p_payload->'originalText',
      'attachmentIds', '[]'::jsonb
    )
    else p_payload
  end
$$;
revoke all on function private.project_input_snapshot_v1(jsonb) from public, anon, authenticated, noitra_web, noitra_worker;

create or replace function private.get_run(p_actor uuid, p_workspace uuid, p_run uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_result jsonb;
begin
  if not exists (
    select 1 from public.memberships m
    join public.workspaces w on w.id = m.workspace_id and w.state = 'active'
    where m.workspace_id = p_workspace and m.user_id = p_actor and m.state = 'active'
  ) then raise exception 'NOT_FOUND' using errcode = 'P0001'; end if;

  select jsonb_build_object(
    'schemaVersion', 1,
    'runId', r.id,
    'status', r.status,
    'statusVersion', r.status_version::text,
    'createdAt', r.created_at,
    'input', private.project_input_snapshot_v1(i.payload),
    'eventCursor', coalesce((select max(e.seq)::text from public.run_events e
      where e.workspace_id = r.workspace_id and e.run_id = r.id), '0'),
    'events', coalesce((select jsonb_agg(jsonb_build_object('seq', e.seq::text, 'kind', e.kind, 'payload', e.payload) order by e.seq)
      from (select e.seq, e.kind, e.payload from public.run_events e
        where e.workspace_id = r.workspace_id and e.run_id = r.id order by e.seq desc limit 25) e), '[]'::jsonb),
    'lanes', coalesce((select jsonb_agg(jsonb_build_object('id', l.id, 'kind', l.kind, 'status', l.status, 'result', lr.payload) order by l.kind)
      from public.run_lanes l left join public.lane_results lr
        on lr.workspace_id = l.workspace_id and lr.lane_id = l.id
      where l.workspace_id = r.workspace_id and l.run_id = r.id), '[]'::jsonb)
  ) into v_result
  from public.runs r
  join public.input_snapshots i on i.workspace_id = r.workspace_id and i.id = r.input_id
  where r.workspace_id = p_workspace and r.id = p_run;
  if v_result is null then raise exception 'NOT_FOUND' using errcode = 'P0001'; end if;
  return v_result;
end
$$;
revoke all on function private.get_run(uuid, uuid, uuid) from public, anon, authenticated, noitra_worker;
grant execute on function private.get_run(uuid, uuid, uuid) to noitra_web;

create or replace function private.list_recent_runs(p_actor uuid, p_workspace uuid, p_limit integer default 30)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_runs jsonb;
begin
  if p_actor is null or p_workspace is null or p_limit is null or p_limit not between 1 and 100 then
    raise exception 'INVALID_REQUEST' using errcode = 'P0001';
  end if;
  if not exists (
    select 1 from public.memberships m
    join public.workspaces w on w.id = m.workspace_id and w.state = 'active'
    where m.workspace_id = p_workspace and m.user_id = p_actor and m.state = 'active'
  ) then raise exception 'NOT_FOUND' using errcode = 'P0001'; end if;

  select coalesce(jsonb_agg(
    jsonb_build_object(
      'runId', r.id,
      'title', left(regexp_replace(coalesce(private.project_input_snapshot_v1(i.payload)->>'text', ''), '[[:space:]]+', ' ', 'g'), 128),
      'mode', r.kind,
      'status', r.status,
      'statusVersion', r.status_version::text,
      'createdAt', r.created_at,
      'lanes', coalesce((select jsonb_agg(jsonb_build_object('kind', l.kind, 'status', l.status) order by l.kind)
        from public.run_lanes l where l.workspace_id = r.workspace_id and l.run_id = r.id), '[]'::jsonb)
    ) order by r.created_at desc, r.id desc
  ), '[]'::jsonb) into v_runs
  from (
    select r.workspace_id, r.id, r.kind, r.status, r.status_version, r.created_at, r.input_id
    from public.runs r where r.workspace_id = p_workspace
    order by r.created_at desc, r.id desc limit p_limit
  ) r
  join public.input_snapshots i on i.workspace_id = r.workspace_id and i.id = r.input_id;
  return jsonb_build_object('schemaVersion', 1, 'runs', v_runs);
end
$$;
revoke all on function private.list_recent_runs(uuid, uuid, integer) from public, anon, authenticated, noitra_worker;
grant execute on function private.list_recent_runs(uuid, uuid, integer) to noitra_web;

create function private.admit_fixture_work_sealed(
  p_actor uuid,
  p_workspace uuid,
  p_request jsonb,
  p_intake_body jsonb,
  p_canonical_intake_body bytea,
  p_quote uuid,
  p_proposal_digest text,
  p_submit_digest text,
  p_input_digest text,
  p_key text
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_role text;
  v_quote public.quotes%rowtype;
  v_policy_revision text;
  v_budget uuid;
  v_run uuid;
  v_lane uuid;
  v_input uuid;
  v_receipt jsonb;
  v_canonical_body jsonb;
begin
  if p_actor is null or p_workspace is null or p_request is null or p_intake_body is null
     or p_canonical_intake_body is null or p_quote is null
     or p_key is null or length(p_key) not between 8 and 180
     or p_proposal_digest is null or p_proposal_digest !~ '^[0-9a-f]{64}$'
     or p_submit_digest is null or p_submit_digest !~ '^[0-9a-f]{64}$'
     or p_input_digest is null or p_input_digest !~ '^[0-9a-f]{64}$'
     or jsonb_typeof(p_request) is distinct from 'object'
     or jsonb_typeof(p_intake_body) is distinct from 'object'
     or octet_length(p_canonical_intake_body) not between 1 and 65536
     or encode(extensions.digest(p_canonical_intake_body, 'sha256'), 'hex') <> p_input_digest then
    raise exception 'INVALID_REQUEST' using errcode = 'P0001';
  end if;

  begin
    v_canonical_body := convert_from(p_canonical_intake_body, 'UTF8')::jsonb;
  exception when others then
    raise exception 'INVALID_SEALED_INTAKE' using errcode = 'P0001';
  end;
  if v_canonical_body is distinct from p_intake_body
     or p_intake_body->>'schemaVersion' is distinct from '1'
     or jsonb_typeof(p_intake_body->'attachments') is distinct from 'array'
     or jsonb_array_length(case when jsonb_typeof(p_intake_body->'attachments') = 'array'
       then p_intake_body->'attachments' else '[]'::jsonb end) <> 0
     or p_intake_body#>>'{taskTextSource,kind}' is distinct from 'prompt'
     or p_intake_body->>'originalText' is distinct from p_request#>>'{input,text}'
     or p_request->'input'->'attachmentIds' is distinct from '[]'::jsonb then
    raise exception 'INVALID_SEALED_INTAKE' using errcode = 'P0001';
  end if;

  perform 1 from public.workspaces w where w.id = p_workspace and w.state = 'active' for share;
  if not found then raise exception 'NOT_FOUND' using errcode = 'P0001'; end if;
  select m.role into v_role from public.memberships m
   where m.workspace_id = p_workspace and m.user_id = p_actor and m.state = 'active' for share;
  if v_role is null then raise exception 'NOT_FOUND' using errcode = 'P0001'; end if;
  if v_role = 'viewer' then raise exception 'MODE_FORBIDDEN' using errcode = 'P0001'; end if;

  insert into public.submission_keys(workspace_id, user_id, operation, key, request_digest, retain_until)
  values (p_workspace, p_actor, 'work', p_key, p_submit_digest, clock_timestamp() + interval '7 days')
  on conflict do nothing;
  if not found then
    perform 1 from public.submission_keys s
     where s.workspace_id = p_workspace and s.user_id = p_actor
       and s.operation = 'work' and s.key = p_key for update;
    select s.request_digest, s.receipt into v_quote.request_digest, v_receipt
      from public.submission_keys s
     where s.workspace_id = p_workspace and s.user_id = p_actor
       and s.operation = 'work' and s.key = p_key;
    if v_quote.request_digest <> p_submit_digest then raise exception 'IDEMPOTENCY_CONFLICT' using errcode = 'P0001'; end if;
    if v_receipt is null then raise exception 'ADMISSION_UNAVAILABLE' using errcode = 'P0001'; end if;
    return v_receipt;
  end if;

  select * into v_quote from public.quotes q
   where q.workspace_id = p_workspace and q.id = p_quote and q.user_id = p_actor for update;
  if not found then raise exception 'QUOTE_STALE' using errcode = 'P0001'; end if;
  if p_request->>'quoteId' is distinct from p_quote::text
     or v_quote.proposal <> (p_request - 'quoteId')
     or v_quote.request_digest <> p_proposal_digest then
    raise exception 'QUOTE_MISMATCH' using errcode = 'P0001';
  end if;
  if v_quote.expires_at <= clock_timestamp() or v_quote.consumed_run_id is not null then
    raise exception 'QUOTE_STALE' using errcode = 'P0001';
  end if;
  if v_quote.pins->>'profile' is distinct from 'fixture' then raise exception 'PROFILE_MISMATCH' using errcode = 'P0001'; end if;
  select p.revision into v_policy_revision from public.policy_revisions p
   where p.id = (v_quote.pins->>'policyRevisionId')::uuid and p.state = 'approved';
  if v_policy_revision is null or p_intake_body->>'intakePolicyRevision' is distinct from v_policy_revision then
    raise exception 'POLICY_UNAVAILABLE' using errcode = 'P0001';
  end if;
  if not exists (select 1 from public.mode_entitlements e
    where e.workspace_id = p_workspace and e.kind = 'work' and e.enabled) then
    raise exception 'MODE_FORBIDDEN' using errcode = 'P0001';
  end if;

  v_budget := (v_quote.pins->>'budgetAccountId')::uuid;
  update public.budget_accounts
     set held_units = held_units + 1, revision = revision + 1
   where workspace_id = p_workspace and id = v_budget and resource_unit = 'request'
     and period_start <= clock_timestamp() and period_end > clock_timestamp()
     and limit_units - held_units - spent_units >= 1
   returning id into v_budget;
  if not found then raise exception 'QUOTA_EXCEEDED' using errcode = 'P0001'; end if;

  v_run := gen_random_uuid();
  v_lane := gen_random_uuid();
  insert into public.input_snapshots(workspace_id, id, schema_version, digest, payload, created_by)
  values (p_workspace, gen_random_uuid(), 1, p_input_digest, p_intake_body, p_actor)
  returning id into v_input;
  insert into public.runs(workspace_id, id, user_id, kind, status, input_id, quote_id, manifest_digest, manifest)
  values (p_workspace, v_run, p_actor, 'work', 'queued', v_input, p_quote, p_submit_digest,
    jsonb_build_object('profile', 'fixture', 'policyRevisionId', v_quote.pins->'policyRevisionId', 'inputDigest', p_input_digest));
  insert into public.run_lanes(workspace_id, run_id, id, kind, status)
  values (p_workspace, v_run, v_lane, 'noitra', 'queued');
  insert into public.reservations(workspace_id, run_id, lane_id, budget_account_id, resource_unit, idempotency_key, reserved_units, state)
  values (p_workspace, v_run, v_lane, v_budget, 'request', v_run::text || ':request', 1, 'held');
  insert into public.run_events(workspace_id, run_id, seq, kind, payload)
  values (p_workspace, v_run, 1, 'RunAccepted', jsonb_build_object('profile', 'fixture', 'laneKinds', jsonb_build_array('noitra')));
  insert into public.jobs(workspace_id, run_id, lane_id, kind, state)
  values (p_workspace, v_run, v_lane, 'noitra', 'ready');
  update public.quotes set consumed_run_id = v_run where workspace_id = p_workspace and id = p_quote;
  v_receipt := jsonb_build_object('schemaVersion', 1, 'runId', v_run, 'status', 'queued',
    'lanes', jsonb_build_array(jsonb_build_object('id', v_lane, 'kind', 'noitra')),
    'admittedAt', clock_timestamp(), 'statusUrl', '/api/v1/workspaces/' || p_workspace || '/runs/' || v_run);
  update public.submission_keys set run_id = v_run, receipt = v_receipt
   where workspace_id = p_workspace and user_id = p_actor and operation = 'work' and key = p_key;
  return v_receipt;
end
$$;

revoke all on function private.admit_fixture_work_sealed(uuid, uuid, jsonb, jsonb, bytea, uuid, text, text, text, text)
  from public, anon, authenticated, noitra_worker;
grant execute on function private.admit_fixture_work_sealed(uuid, uuid, jsonb, jsonb, bytea, uuid, text, text, text, text)
  to noitra_web;
revoke execute on function private.admit_fixture_work(uuid, uuid, jsonb, uuid, text, text, text, text)
  from noitra_web;

reset role;
