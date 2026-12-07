-- Freeze ordered, ready, text-only attachment versions into the quote.
begin;
set local role noitra_rpc_owner;

alter function private.create_work_quote_with_route_authority(uuid,uuid,jsonb,text,text)
  rename to create_work_quote_with_route_authority_text_only;
alter function private.create_live_work_quote_with_route_authority(uuid,uuid,jsonb,text,text)
  rename to create_live_work_quote_with_route_authority_text_only;
alter function private.create_work_quote(uuid,uuid,jsonb,text,text)
  rename to create_work_quote_text_only;

create function private.pin_quote_intake_attachments(
 p_actor uuid,p_workspace uuid,p_quote uuid,p_request jsonb
) returns void language plpgsql security definer set search_path='' as $$
declare
 v_item record;
 v_attachment private.attachments%rowtype;
 v_version uuid;
 v_attachment_id uuid;
 v_position integer:=0;
 v_seen uuid[]:='{}'::uuid[];
begin
 if jsonb_typeof(p_request#>'{input,attachmentIds}') is distinct from 'array'
  or jsonb_array_length(p_request#>'{input,attachmentIds}')>4 then
  raise exception 'INVALID_REQUEST' using errcode='P0001';
 end if;
 for v_item in
  select value,ordinality from jsonb_array_elements(p_request#>'{input,attachmentIds}') with ordinality
   order by ordinality
 loop
  if jsonb_typeof(v_item.value) is distinct from 'string' then
   raise exception 'INVALID_REQUEST' using errcode='P0001';
  end if;
  begin v_attachment_id:=(v_item.value#>>'{}')::uuid;
  exception when others then raise exception 'INVALID_REQUEST' using errcode='P0001'; end;
  if v_attachment_id=any(v_seen) then raise exception 'INVALID_REQUEST' using errcode='P0001'; end if;
  v_seen:=array_append(v_seen,v_attachment_id);
  select a.* into v_attachment from private.attachments a
   where a.workspace_id=p_workspace and a.id=v_attachment_id and a.owner_id=p_actor for update;
  if not found or v_attachment.state<>'ready' or v_attachment.expires_at<=clock_timestamp()
   or v_attachment.access_epoch>9007199254740991
   or v_attachment.declared_format not in ('text/plain','text/markdown') then
   raise exception 'ATTACHMENTS_UNAVAILABLE' using errcode='P0001';
  end if;
  select av.version_id into v_version from private.artifact_versions av
   where av.workspace_id=p_workspace and av.attachment_id=v_attachment.id
   order by av.published_at desc,av.version_id desc limit 1;
  if v_version is null or not exists(select 1 from private.representations r
    where r.workspace_id=p_workspace and r.attachment_id=v_attachment.id and r.version_id=v_version
     and r.kind='text') then
   raise exception 'ATTACHMENTS_UNAVAILABLE' using errcode='P0001';
  end if;
  insert into private.quote_input_refs(workspace_id,quote_id,user_id,position,attachment_id,version_id,access_epoch)
   values(p_workspace,p_quote,p_actor,v_position,v_attachment.id,v_version,v_attachment.access_epoch);
  v_position:=v_position+1;
 end loop;
end $$;

create function private.create_work_quote_with_route_authority(
 p_actor uuid,p_workspace uuid,p_request jsonb,p_digest text,p_policy_revision text
) returns jsonb language plpgsql security definer set search_path='' as $$
declare v_result jsonb; v_text_request jsonb;
begin
 v_text_request:=jsonb_set(p_request,'{input,attachmentIds}','[]'::jsonb,false);
 v_result:=private.create_work_quote_with_route_authority_text_only(
  p_actor,p_workspace,v_text_request,p_digest,p_policy_revision);
 update public.quotes set proposal=p_request,request_digest=p_digest
  where workspace_id=p_workspace and id=(v_result->>'quoteId')::uuid and user_id=p_actor;
 if not found then raise exception 'ADMISSION_UNAVAILABLE' using errcode='P0001'; end if;
 perform private.pin_quote_intake_attachments(p_actor,p_workspace,(v_result->>'quoteId')::uuid,p_request);
 return v_result;
end $$;

create function private.create_live_work_quote_with_route_authority(
 p_actor uuid,p_workspace uuid,p_request jsonb,p_digest text,p_policy_revision text
) returns jsonb language plpgsql security definer set search_path='' as $$
declare v_result jsonb; v_text_request jsonb;
begin
 v_text_request:=jsonb_set(p_request,'{input,attachmentIds}','[]'::jsonb,false);
 v_result:=private.create_live_work_quote_with_route_authority_text_only(
  p_actor,p_workspace,v_text_request,p_digest,p_policy_revision);
 update public.quotes set proposal=p_request,request_digest=p_digest
  where workspace_id=p_workspace and id=(v_result->>'quoteId')::uuid and user_id=p_actor;
 if not found then raise exception 'ADMISSION_UNAVAILABLE' using errcode='P0001'; end if;
 perform private.pin_quote_intake_attachments(p_actor,p_workspace,(v_result->>'quoteId')::uuid,p_request);
 return v_result;
end $$;

create function private.create_work_quote(
 p_actor uuid,p_workspace uuid,p_request jsonb,p_digest text,p_policy_revision text
) returns jsonb language plpgsql security definer set search_path='' as $$
declare v_result jsonb; v_text_request jsonb;
begin
 v_text_request:=jsonb_set(p_request,'{input,attachmentIds}','[]'::jsonb,false);
 v_result:=private.create_work_quote_text_only(p_actor,p_workspace,v_text_request,p_digest,p_policy_revision);
 update public.quotes set proposal=p_request,request_digest=p_digest
  where workspace_id=p_workspace and id=(v_result->>'quoteId')::uuid and user_id=p_actor;
 if not found then raise exception 'ADMISSION_UNAVAILABLE' using errcode='P0001'; end if;
 perform private.pin_quote_intake_attachments(p_actor,p_workspace,(v_result->>'quoteId')::uuid,p_request);
 return v_result;
end $$;

alter function private.pin_quote_intake_attachments(uuid,uuid,uuid,jsonb) owner to noitra_rpc_owner;
alter function private.create_work_quote_with_route_authority(uuid,uuid,jsonb,text,text) owner to noitra_rpc_owner;
alter function private.create_live_work_quote_with_route_authority(uuid,uuid,jsonb,text,text) owner to noitra_rpc_owner;
alter function private.create_work_quote(uuid,uuid,jsonb,text,text) owner to noitra_rpc_owner;
revoke all on function private.pin_quote_intake_attachments(uuid,uuid,uuid,jsonb) from public,anon,authenticated,noitra_web,noitra_worker;
revoke all on function private.create_work_quote_with_route_authority_text_only(uuid,uuid,jsonb,text,text) from public,anon,authenticated,noitra_web,noitra_worker;
revoke all on function private.create_live_work_quote_with_route_authority_text_only(uuid,uuid,jsonb,text,text) from public,anon,authenticated,noitra_web,noitra_worker;
revoke all on function private.create_work_quote_text_only(uuid,uuid,jsonb,text,text) from public,anon,authenticated,noitra_web,noitra_worker;
revoke all on function private.create_work_quote_with_route_authority(uuid,uuid,jsonb,text,text) from public,anon,authenticated,noitra_worker;
revoke all on function private.create_live_work_quote_with_route_authority(uuid,uuid,jsonb,text,text) from public,anon,authenticated,noitra_worker;
revoke all on function private.create_work_quote(uuid,uuid,jsonb,text,text) from public,anon,authenticated,noitra_worker;
grant execute on function private.create_work_quote_with_route_authority(uuid,uuid,jsonb,text,text) to noitra_web;
grant execute on function private.create_live_work_quote_with_route_authority(uuid,uuid,jsonb,text,text) to noitra_web;
grant execute on function private.create_work_quote(uuid,uuid,jsonb,text,text) to noitra_web;
reset role;
commit;
