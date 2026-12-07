-- Read current, owner-authorized metadata for exactly the versions pinned by a quote.
begin;
set local role noitra_rpc_owner;

create function private.get_quote_intake_snapshot(
 p_actor uuid,p_workspace uuid,p_quote uuid,p_attachment_ids jsonb
) returns jsonb language plpgsql security definer set search_path='' as $$
declare
 v_quote public.quotes%rowtype;
 v_attachments jsonb;
 v_policy_revision text;
 v_count integer;
 v_policy_count integer;
begin
 if p_actor is null or p_workspace is null or p_quote is null
  or jsonb_typeof(p_attachment_ids) is distinct from 'array'
  or jsonb_array_length(p_attachment_ids)>4 then
  raise exception 'INVALID_REQUEST' using errcode='P0001';
 end if;
 select q.* into v_quote from public.quotes q
  join public.workspaces w on w.id=q.workspace_id and w.state='active'
  join public.memberships m on m.workspace_id=q.workspace_id and m.user_id=q.user_id and m.state='active'
  where q.workspace_id=p_workspace and q.id=p_quote and q.user_id=p_actor for share of q,w,m;
 if not found or v_quote.expires_at<=clock_timestamp() or v_quote.consumed_run_id is not null then
  raise exception 'QUOTE_STALE' using errcode='P0001';
 end if;
 select count(*)::integer into v_count from private.quote_input_refs r
  where r.workspace_id=p_workspace and r.quote_id=p_quote and r.user_id=p_actor;
 if v_count<>jsonb_array_length(p_attachment_ids) or exists(
  select 1 from jsonb_array_elements_text(p_attachment_ids) with ordinality x(id,ordinality)
   left join private.quote_input_refs r on r.workspace_id=p_workspace and r.quote_id=p_quote
    and r.user_id=p_actor and r.position=x.ordinality-1 and r.attachment_id=x.id::uuid
   where r.attachment_id is null
 ) then raise exception 'QUOTE_MISMATCH' using errcode='P0001'; end if;

 select min(a.intake_policy_revision),count(distinct a.intake_policy_revision)::integer,
  jsonb_agg(jsonb_build_object(
   'position',r.position,'handleId',a.id,'versionId',av.version_id,
   'accessEpoch',a.access_epoch,'originalDigestSha256',av.original_sha256,
   'detectedMediaType',av.detected_media,'representations',rep.items
 ) order by r.position)
 into v_policy_revision,v_policy_count,v_attachments
 from private.quote_input_refs r
 join private.attachments a on a.workspace_id=r.workspace_id and a.id=r.attachment_id
 join private.artifact_versions av on av.workspace_id=r.workspace_id
   and av.attachment_id=r.attachment_id and av.version_id=r.version_id
 cross join lateral (
   select jsonb_agg(jsonb_build_object('id',x.representation_id,'kind',x.kind,
     'digestSha256',x.sha256,'byteLength',x.bytes,'normalizerRevision',x.normalizer_revision,
     'locatorKind','line') order by x.kind,x.representation_id) as items
   from private.representations x where x.workspace_id=r.workspace_id
    and x.attachment_id=r.attachment_id and x.version_id=r.version_id
    and x.kind='text' and x.normalizer_revision='n4-02-text-1'
 ) rep
 where r.workspace_id=p_workspace and r.quote_id=p_quote and r.user_id=p_actor
  and a.owner_id=p_actor and a.state='ready' and a.expires_at>clock_timestamp()
  and a.access_epoch=r.access_epoch and a.access_epoch<=9007199254740991
  and av.detected_media in ('text/plain','text/markdown') and jsonb_array_length(rep.items)>0;
 if jsonb_array_length(p_attachment_ids)>0 and (v_attachments is null
   or jsonb_array_length(v_attachments)<>jsonb_array_length(p_attachment_ids)
   or v_policy_revision is null or v_policy_count<>1) then
  raise exception 'ATTACHMENTS_UNAVAILABLE' using errcode='P0001';
 end if;
 return jsonb_build_object('schemaVersion',1,'quoteId',p_quote,
   'intakePolicyRevision',v_policy_revision,'attachments',coalesce(v_attachments,'[]'::jsonb));
end $$;

alter function private.get_quote_intake_snapshot(uuid,uuid,uuid,jsonb) owner to noitra_rpc_owner;
revoke all on function private.get_quote_intake_snapshot(uuid,uuid,uuid,jsonb) from public,anon,authenticated,noitra_worker;
grant execute on function private.get_quote_intake_snapshot(uuid,uuid,uuid,jsonb) to noitra_web;
reset role;
commit;
