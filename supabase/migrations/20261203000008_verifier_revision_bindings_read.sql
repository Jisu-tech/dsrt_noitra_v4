-- Allow the isolated verifier to resolve approved verifier IDs to their exact,
-- immutable revision without granting direct access to the registry table.
begin;

grant select on private.evaluation_verifier_revisions to noitra_rpc_owner;
set local role noitra_rpc_owner;

create function private.read_evaluation_verifier_revision_bindings_v1(p_bindings jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_requested integer;
  v_distinct integer;
  v_result jsonb;
begin
  if not pg_catalog.pg_has_role(session_user,'noitra_verifier','member')
     or pg_catalog.pg_has_role(session_user,'noitra_worker','member')
     or pg_catalog.pg_has_role(session_user,'noitra_web','member')
     or p_bindings is null or jsonb_typeof(p_bindings) is distinct from 'array' then
    raise exception 'EVALUATION_VERIFIER_REVISION_READ_DENIED' using errcode = '42501';
  end if;
  if jsonb_array_length(p_bindings) not between 1 and 4096 then
    raise exception 'EVALUATION_VERIFIER_REVISION_READ_DENIED' using errcode = '42501';
  end if;
  if exists (
    select 1 from jsonb_array_elements(p_bindings) item(value)
     where jsonb_typeof(item.value) is distinct from 'object'
        or item.value - array['verifierId','verifierRevision']::text[] <> '{}'::jsonb
        or not (item.value ?& array['verifierId','verifierRevision'])
        or coalesce(item.value->>'verifierId','') !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
        or coalesce(item.value->>'verifierRevision','') !~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'
  ) then
    raise exception 'EVALUATION_VERIFIER_REVISION_READ_DENIED' using errcode = '42501';
  end if;

  select count(*)::integer,count(distinct item.value)::integer
    into v_requested,v_distinct from jsonb_array_elements(p_bindings) item(value);
  if v_requested is distinct from v_distinct then
    raise exception 'EVALUATION_VERIFIER_REVISION_READ_DUPLICATE' using errcode = '22023';
  end if;

  select coalesce(jsonb_agg(jsonb_build_object('verifierId',r.verifier_id,
    'verifierRevision',r.verifier_revision) order by r.verifier_id collate "C",r.verifier_revision collate "C"),'[]'::jsonb)
    into v_result
    from private.evaluation_verifier_revisions r
   where exists (
     select 1 from jsonb_to_recordset(p_bindings) as requested("verifierId" text,"verifierRevision" text)
      where requested."verifierId"=r.verifier_id and requested."verifierRevision"=r.verifier_revision
   );
  return jsonb_build_object('schemaVersion',1,'bindings',v_result);
end
$$;

alter function private.read_evaluation_verifier_revision_bindings_v1(jsonb) owner to noitra_rpc_owner;
revoke all on function private.read_evaluation_verifier_revision_bindings_v1(jsonb)
  from public,anon,authenticated,noitra_web,noitra_worker,noitra_registry_operator;
grant execute on function private.read_evaluation_verifier_revision_bindings_v1(jsonb) to noitra_verifier;

reset role;
commit;
