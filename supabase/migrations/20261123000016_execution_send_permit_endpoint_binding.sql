-- Require a fresh approved endpoint source in the same transaction before a
-- short-lived provider-send permit can be issued.

begin;
set local role noitra_rpc_owner;

create function private.issue_execution_send_permit_with_endpoint(
  p_worker uuid,
  p_workspace_id uuid,
  p_execution_job_id uuid,
  p_lease_fence bigint,
  p_attempt_id uuid,
  p_request_proof_digest text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_endpoint jsonb;
  v_proof jsonb;
begin
  if p_worker is null or p_workspace_id is null or p_execution_job_id is null
     or p_lease_fence is null or p_lease_fence < 1 or p_attempt_id is null
     or p_request_proof_digest is null or p_request_proof_digest !~ '^[0-9a-f]{64}$' then
    return jsonb_build_object('schemaVersion',1,'outcome','denied');
  end if;

  v_endpoint := private.read_execution_provider_endpoint_source(
    p_worker,p_workspace_id,p_execution_job_id,p_lease_fence);
  select a.request_proof_body into v_proof
    from private.execution_attempts a
   where a.workspace_id = p_workspace_id and a.attempt_id = p_attempt_id
     and a.worker_id = p_worker and a.lease_fence = p_lease_fence
     and a.request_proof_digest = p_request_proof_digest
     and a.dispatch_state = 'prepared' and a.settlement_state = 'unstarted';
  if v_proof is null
     or v_proof->>'attemptId' is distinct from p_attempt_id::text
     or v_proof->>'workspaceId' is distinct from p_workspace_id::text
     or v_endpoint->>'workerId' is distinct from p_worker::text
     or v_endpoint->>'workspaceId' is distinct from p_workspace_id::text
     or v_endpoint->>'executionJobId' is distinct from p_execution_job_id::text
     or v_endpoint->>'leaseFence' is distinct from p_lease_fence::text
     or v_endpoint->>'nodeId' is distinct from v_proof->>'nodeId'
     or v_endpoint->>'runId' is distinct from v_proof->>'runId'
     or v_endpoint->>'laneId' is distinct from v_proof->>'laneId'
     or v_endpoint->>'routeBindingDigest' is distinct from v_proof->>'routeBindingDigest'
     or v_endpoint#>>'{registryConfig,configDigest}' is distinct from v_proof->>'endpointConfigDigest'
     or v_endpoint#>>'{registryConfig,providerId}' is distinct from v_proof->>'providerId'
     or v_endpoint->>'deploymentRevisionId' is distinct from v_proof->>'deploymentRevisionId'
     or not (
       (v_proof->>'adapterRevision' = 'noitra.openai.chat-completions-sse.v1'
         and v_endpoint#>>'{registryConfig,surfaceId}' = 'openai_chat_completions_sse_v1')
       or (v_proof->>'adapterRevision' = 'noitra.anthropic.messages-sse.v1'
         and v_endpoint#>>'{registryConfig,surfaceId}' = 'anthropic_messages_sse_v1')
     ) then
    return jsonb_build_object('schemaVersion',1,'outcome','denied');
  end if;

  return private.issue_execution_send_permit(
    p_worker,p_workspace_id,p_execution_job_id,p_lease_fence,p_attempt_id,p_request_proof_digest);
end
$$;

alter function private.issue_execution_send_permit_with_endpoint(uuid,uuid,uuid,bigint,uuid,text)
  owner to noitra_rpc_owner;
revoke all on function private.issue_execution_send_permit_with_endpoint(uuid,uuid,uuid,bigint,uuid,text)
  from public,anon,authenticated,noitra_web,noitra_registry_operator;
revoke all on function private.issue_execution_send_permit(uuid,uuid,uuid,bigint,uuid,text)
  from noitra_worker;
grant execute on function private.issue_execution_send_permit_with_endpoint(uuid,uuid,uuid,bigint,uuid,text)
  to noitra_worker;

reset role;
commit;
