import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

const path = resolve("supabase/migrations/20261202000002_evaluation_verifier_vault_secrets.sql");
const source = (await readFile(path, "utf8")).replace(/^\uFEFF/u, "").toLowerCase();
const pushPath = resolve("scripts/push-hosted-evaluation-verifier-vault.mjs");
const pushSource = await readFile(pushPath, "utf8");
const requirements = [
  ["dedicated verifier role", /create role noitra_verifier nologin noinherit/u],
  ["vault ID binding without plaintext key parameter", /bind_evaluation_verifier_vault_secret\s*\(\s*p_verifier_revision text,\s*p_key_id text,\s*p_vault_secret_id uuid/u],
  ["append-only vault references", /create trigger evaluation_verifier_vault_refs_append_only[\s\S]*?before update or delete on private\.evaluation_verifier_vault_refs/u],
  ["append-only resolution audit", /create trigger evaluation_verifier_secret_resolutions_append_only[\s\S]*?before update or delete on private\.evaluation_verifier_secret_resolutions/u],
  ["database login membership check", /pg_has_role\(session_user, 'noitra_verifier', 'member'\)/u],
  ["unambiguous active key requirement", /if v_active_keys <> 1 then return null/u],
  ["secret audit on resolution", /insert into private\.evaluation_verifier_secret_resolutions/u],
  ["Vault secret deletion routine", /create function private\.delete_revoked_evaluation_verifier_secret\(\)[\s\S]*?delete from vault\.secrets where id = v_secret_id/u],
  ["revocation invokes secret deletion", /after insert on private\.evaluation_verifier_key_events[\s\S]*?execute function private\.delete_revoked_evaluation_verifier_secret\(\)/u],
  ["worker persistence privilege revoked", /revoke execute on function private\.persist_evaluation_assessment_with_attestations\([\s\S]*?from noitra_worker/u],
  ["verifier persistence privilege granted", /grant execute on function private\.persist_evaluation_assessment_with_attestations\([\s\S]*?to noitra_verifier/u],
  ["secret resolver not granted to general worker", /grant execute on function private\.resolve_evaluation_verifier_secret\(text\) to noitra_verifier/u],
];
const failures = requirements.filter(([, pattern]) => !pattern.test(source)).map(([label]) => label);
const roleSwitch = source.indexOf("set local role noitra_rpc_owner;");
const keyTableGrant = source.indexOf("grant select on private.evaluation_verifier_keys, private.evaluation_verifier_key_events to noitra_rpc_owner;");
if (keyTableGrant < 0 || roleSwitch < 0 || keyTableGrant > roleSwitch) {
  failures.push("RPC owner key-event read grant must be issued before switching into the owner role");
}
const triggerGrant = source.indexOf("grant execute on function private.delete_revoked_evaluation_verifier_secret() to postgres;");
const triggerAt = source.indexOf("create trigger evaluation_verifier_key_revocation_deletes_vault_secret");
const resetBeforeTrigger = source.lastIndexOf("reset role;", triggerAt);
const roleRestoreAfterTrigger = source.indexOf("set local role noitra_rpc_owner;", triggerAt);
if (triggerGrant < 0 || resetBeforeTrigger < 0 || triggerAt < resetBeforeTrigger || roleRestoreAfterTrigger < triggerAt) {
  failures.push("existing verifier-key revocation trigger must be created by its table owner with a scoped function grant");
}
if (/grant\s+(?:select|all)\s+on\s+vault\.decrypted_secrets\s+to\s+noitra_verifier/u.test(source)) {
  failures.push("verifier direct Vault access must remain denied");
}
if (/p_private_key_pkcs8_base64url\s+text/u.test(source)) {
  failures.push("private key bytes must not be accepted as a SQL argument");
}
if (!/select\s+\(select count\(\*\)::integer from supabase_migrations\.schema_migrations\) as count/iu.test(pushSource)) {
  failures.push("post-push migration verification must count the migration ledger, not the single aggregate row");
}
if (!/alreadyApplied:\s*true[\s\S]*?currentPrivilegeChecks:\s*"passed"/u.test(pushSource)) {
  failures.push("re-running the migration command must verify an existing apply without pushing again");
}
if (failures.length) {
  process.stderr.write(`Evaluation verifier Vault migration guard failed: ${failures.join(", ")}\n`);
  process.exitCode = 1;
} else {
  process.stdout.write("Verified dedicated verifier Vault and signed-persistence privilege boundaries.\n");
}
