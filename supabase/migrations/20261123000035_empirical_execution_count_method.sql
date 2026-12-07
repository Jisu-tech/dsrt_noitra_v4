-- Give the empirically calibrated local bound its own evidence label. Do not
-- persist proxy-tokenizer estimates as provider-exact counts.
begin;

set local role noitra_rpc_owner;
alter table private.execution_attempts
  add constraint execution_attempt_count_method_check check (
    request_proof_body->>'tokenCountMethod' in (
      'exact_tokenizer','certified_upper_bound','empirical_calibrated_upper_bound'
    )
    and token_count_evidence_body->>'method' = request_proof_body->>'tokenCountMethod'
    and (request_proof_body->>'tokenCountMethod' not in ('exact_tokenizer','empirical_calibrated_upper_bound')
      or request_proof_body->>'tokenizerRevision' is not null)
  ) not valid;
alter table private.execution_attempts validate constraint execution_attempt_count_method_check;
reset role;

commit;
