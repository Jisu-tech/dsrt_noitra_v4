import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

const previous = await readFile(resolve("supabase/migrations/20261124000001_evaluation_bounded_count_policy.sql"), "utf8");
const migration = await readFile(resolve("supabase/migrations/20261205000001_evaluation_gate_policy_jsonb_precedence.sql"), "utf8");
const pattern = /create or replace function private\.valid_evaluation_gate_policy_body_v1\(p_body jsonb\)[\s\S]*?\n\$\$;/u;
const previousFunction = previous.match(pattern)?.[0];
const migratedFunction = migration.match(pattern)?.[0];
if (!previousFunction || !migratedFunction) throw new Error("POLICY_VALIDATOR_FUNCTION_MISSING");
let expected = previousFunction;
for (const key of ["acceptancePredicate", "resourceLimits", "failureSemantics"]) {
  expected = expected.replaceAll(`v_definition->'${key}' ?&`, `(v_definition->'${key}') ?&`);
  expected = expected.replaceAll(`v_definition->'${key}' -`, `(v_definition->'${key}') -`);
}
const normalize = (value) => value.replace(/\s+/gu, " ").trim();
assert.equal(normalize(migratedFunction), normalize(expected),
  "The forward migration must preserve the existing validator and only parenthesize JSONB key lookups.");
for (const key of ["acceptancePredicate", "resourceLimits", "failureSemantics"]) {
  if (migration.includes(`v_definition->'${key}' ?&`) || migration.includes(`v_definition->'${key}' -`)) {
    throw new Error(`POLICY_VALIDATOR_AMBIGUOUS_JSONB_OPERATOR:${key}`);
  }
}
if (!migration.includes("set local role noitra_rpc_owner;")
  || !migration.includes("alter function private.valid_evaluation_gate_policy_body_v1(jsonb) owner to noitra_rpc_owner;")
  || !migration.includes("reset role;")) {
  throw new Error("POLICY_VALIDATOR_MIGRATION_PRIVILEGE_BOUNDARY_INVALID");
}
process.stdout.write("Verified PostgreSQL JSONB operator grouping and preserved policy-validator semantics.\n");

const authority = await readFile(resolve("supabase/migrations/20261123000001_evaluation_gate_policy_authority.sql"), "utf8");
const publishMigration = await readFile(resolve("supabase/migrations/20261205000002_evaluation_gate_publish_jsonb_precedence.sql"), "utf8");
const publishPattern = /create (?:or replace )?function private\.publish_evaluation_gate_policy\([\s\S]*?\n\$\$;/u;
const previousPublishFunction = authority.match(publishPattern)?.[0];
const migratedPublishFunction = publishMigration.match(publishPattern)?.[0];
if (!previousPublishFunction || !migratedPublishFunction) throw new Error("POLICY_PUBLISH_FUNCTION_MISSING");
const priorLockKey = "'evaluation-gate-policy:' || p_policy_body->>'evaluationPolicyRevision' || ':' || p_policy_body->>'rubricDigest'";
const groupedLockKey = "'evaluation-gate-policy:' || (p_policy_body->>'evaluationPolicyRevision') || ':' || (p_policy_body->>'rubricDigest')";
if (!previousPublishFunction.includes(priorLockKey)) throw new Error("POLICY_PUBLISH_PRECEDENCE_DEFECT_NOT_FOUND");
const expectedPublishFunction = previousPublishFunction
  .replace(/^create function/iu, "create or replace function")
  .replace(priorLockKey, groupedLockKey);
if (normalize(migratedPublishFunction) !== normalize(expectedPublishFunction)) {
  throw new Error("POLICY_PUBLISH_MIGRATION_CHANGED_UNRELATED_SEMANTICS");
}
if (!publishMigration.includes("alter function private.publish_evaluation_gate_policy(jsonb,bytea,text,uuid,text) owner to noitra_rpc_owner;")) {
  throw new Error("POLICY_PUBLISH_MIGRATION_OWNER_INVALID");
}
process.stdout.write("Verified gate-policy RPC key grouping and preserved publication semantics.\n");
