-- Migration 27 replaced the original request-proof CHECK with the predecessor
-- artifact-aware contract, but an older auto-named duplicate remained active.
-- It excluded inputArtifacts and made every prepared attempt fail at INSERT.
begin;
set local role noitra_rpc_owner;
alter table private.execution_attempts drop constraint execution_attempts_check2;
reset role;
commit;
