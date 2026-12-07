-- Recover objects written by a broker that stopped before its fenced DB commit.
begin;

create function private.claim_prepared_intake_upload(p_worker uuid)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
 v_attachment private.attachments%rowtype;
 v_attempt private.upload_attempts%rowtype;
 v_limits private.intake_policy_limits%rowtype;
 v_now timestamptz;
 v_lease_until timestamptz;
begin
 if p_worker is null then raise exception 'INVALID_REQUEST' using errcode='P0001'; end if;
 v_now:=clock_timestamp();

 select a.* into v_attachment
 from private.attachments a
 join public.workspaces w on w.id=a.workspace_id and w.state='active'
 join public.memberships m on m.workspace_id=a.workspace_id and m.user_id=a.owner_id and m.state='active' and m.role<>'viewer'
 join private.upload_attempts u on u.workspace_id=a.workspace_id and u.attachment_id=a.id
 where a.state='receiving' and a.expires_at>v_now and u.state='prepared'
  and u.lease_until<=v_now and u.attachment_access_epoch=a.access_epoch
 order by u.lease_until,a.workspace_id,a.id
 limit 1 for update of a skip locked;
 if not found then return null; end if;

 v_now:=clock_timestamp();
 if v_attachment.state<>'receiving' or v_attachment.expires_at<=v_now then return null; end if;
 select u.* into v_attempt from private.upload_attempts u
  where u.workspace_id=v_attachment.workspace_id and u.attachment_id=v_attachment.id
   and u.state='prepared' and u.lease_until<=v_now and u.attachment_access_epoch=v_attachment.access_epoch
  order by u.lease_until,u.id limit 1 for update;
 if not found then return null; end if;

 select l.* into v_limits from private.intake_policy_limits l
  join public.policy_revisions p on p.revision=l.policy_revision and p.state='approved'
  where l.policy_revision=v_attachment.intake_policy_revision;
 if not found then raise exception 'INTAKE_POLICY_UNAVAILABLE' using errcode='P0001'; end if;
 if not exists(select 1 from private.intake_quota_reservations q
  where q.workspace_id=v_attachment.workspace_id and q.attachment_id=v_attachment.id
   and q.owner_id=v_attachment.owner_id and q.state='held') then
  raise exception 'QUOTA_STATE_INCONSISTENT' using errcode='P0001';
 end if;

 v_lease_until:=least(v_now+make_interval(secs=>v_limits.receiving_lease_seconds),v_attachment.expires_at);
 update private.upload_attempts set lease_owner=p_worker,lease_fence=lease_fence+1,lease_until=v_lease_until
  where workspace_id=v_attempt.workspace_id and attachment_id=v_attempt.attachment_id and id=v_attempt.id
   and state='prepared' and lease_until<=v_now returning * into v_attempt;
 if not found then return null; end if;
 return jsonb_build_object('schemaVersion',1,'actorId',v_attachment.owner_id,'workspaceId',v_attachment.workspace_id,
  'attachmentId',v_attachment.id,'attemptId',v_attempt.id,'versionId',v_attempt.reserved_version_id,
  'objectKey',v_attempt.object_key,'expectedBytes',v_attempt.expected_bytes,'expectedSha256',v_attempt.measured_sha256,
  'accessEpoch',v_attachment.access_epoch,'fence',v_attempt.lease_fence::text,'leaseUntil',v_attempt.lease_until);
end $$;

revoke all on function private.claim_prepared_intake_upload(uuid) from public,anon,authenticated,noitra_web;
grant execute on function private.claim_prepared_intake_upload(uuid) to noitra_worker;
alter function private.claim_prepared_intake_upload(uuid) owner to noitra_rpc_owner;

commit;
