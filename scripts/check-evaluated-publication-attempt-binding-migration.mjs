import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

const migration = await readFile(resolve("supabase/migrations/20261205000005_evaluated_result_publication_attempt_binding.sql"), "utf8");
const source = await readFile(resolve("supabase/migrations/20261204000043_evaluated_result_publication_queue.sql"), "utf8");
const functionPattern = /create (?:or replace )?function private\.enqueue_evaluated_result_publication_v1\(\)[\s\S]*?\n\$\$;/iu;
const prior = source.match(functionPattern)?.[0];
const migrated = migration.match(functionPattern)?.[0];
if (!prior || !migrated) throw new Error("PUBLICATION_TRIGGER_FUNCTION_MISSING");
assert.match(prior, /v_evaluation\.attempt_id/iu, "The prior migration should retain evidence of the invalid field access.");
assert.doesNotMatch(migrated, /v_evaluation\.attempt_id/iu);
for (const binding of [
  "a.workspace_id=new.workspace_id and a.attempt_id=new.attempt_id",
  "v_attempt.run_id is distinct from v_evaluation.run_id",
  "v_attempt.lane_id is distinct from v_evaluation.lane_id",
  "v_attempt.stage_generation is distinct from v_evaluation.stage_generation",
  "new.candidate_manifest_digest is distinct from v_evaluation.candidate_manifest_digest",
]) assert.ok(migrated.includes(binding), `Missing published-source identity binding: ${binding}`);
for (const behavior of [
  "if new.state <> 'completed' or old.state = 'completed' then return new; end if;",
  "v_run.kind<>'work'",
  "v_run.manifest->>'profile'<>'live'",
  "on conflict (workspace_id,attempt_id,evaluation_id) do nothing",
]) assert.ok(migrated.includes(behavior), `Existing outbox constraint changed: ${behavior}`);
assert.ok(migration.includes("grant select on private.execution_attempts to noitra_rpc_owner;"));
assert.ok(migration.includes("alter function private.enqueue_evaluated_result_publication_v1() owner to noitra_rpc_owner;"));
assert.ok(migration.includes("set local role noitra_rpc_owner;"));
assert.ok(migration.includes("begin;") && migration.includes("commit;"));
process.stdout.write("Verified publication trigger binds assessment to persisted attempt identity and retains queue gates.\n");
