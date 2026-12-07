import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

const migration = await readFile(resolve("supabase/migrations/20261205000006_evaluation_verifier_bootstrap_row_lock_privileges.sql"), "utf8");
for (const [table, column] of [
  ["public.route_bindings", "route_binding_id"],
  ["public.route_decisions", "route_decision_id"],
  ["private.plan_candidates", "candidate_id"],
  ["private.plan_decisions", "decision_id"],
]) {
  assert.match(migration, new RegExp(`grant\\s+update\\s*\\(\\s*${column}\\s*\\)\\s+on\\s+${table.replaceAll(".", "\\.")}\\s+to\\s+noitra_rpc_owner`, "iu"));
}
assert.match(migration, /has_column_privilege\([\s\S]*EVALUATION_VERIFIER_BOOTSTRAP_LOCK_PRIVILEGES_MISSING/u);
assert.doesNotMatch(migration, /grant\s+update\s+on\s/iu, "broad table UPDATE must not be granted");
console.log("Evaluation verifier bootstrap row-lock privilege migration guard passed.");
