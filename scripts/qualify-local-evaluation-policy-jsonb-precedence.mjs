import { execFileSync } from "node:child_process";
import { readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { assertLocalQualificationDatabase } from "./assert-local-qualification-database.mjs";

const projectId = "noitra-n4-qual";
const container = await assertLocalQualificationDatabase(projectId);
const migrationName = "20261205000001_evaluation_gate_policy_jsonb_precedence.sql";
const migrations = (await readdir(resolve("supabase/migrations")))
  .filter((name) => /^\d{14}_.+\.sql$/u.test(name)).sort();
const index = migrations.indexOf(migrationName);
const latestMigration = migrations.at(-1);
if (index < 1 || !latestMigration) {
  throw new Error("POLICY_VALIDATOR_SCHEMA_HEAD_UNEXPECTED");
}
const baseline = query("select count(*)::text||'|'||max(version) from supabase_migrations.schema_migrations;");
const currentBaseline = `${migrations.length}|${latestMigration.slice(0,14)}`;
if (baseline !== currentBaseline) throw new Error(`POLICY_VALIDATOR_BASELINE_MISMATCH:${baseline}`);
const qualification = `
begin;
set local lock_timeout='5s';
set local statement_timeout='30s';
set local role noitra_rpc_owner;
do $$
declare
  v_policy jsonb;
  v_invalid jsonb;
begin
  v_policy := jsonb_build_object('schemaVersion',1,
    'evaluationPolicyRevision','qual.local.policy.v1','rubricDigest',repeat('1',64),
    'definitions',jsonb_build_array(jsonb_build_object(
      'gateId','qual.local.gate','gateRevision','1',
      'obligationIds',jsonb_build_array('qual.local.obligation'),
      'targetKind','deliverable','classification','mandatory',
      'conditionalActivationPredicateDigest',null,
      'acceptancePredicate',jsonb_build_object('kind','exact_equality','revision','1','configDigest',repeat('4',64)),
      'eligibleVerifierIds',jsonb_build_array('qual.local.verifier'),
      'independencePolicyRevision',null,'requiredSourceScopeDigest',repeat('2',64),
      'resourceLimits',jsonb_build_object('maxWallMs',30000,'maxInputBytes',16384,
        'maxOutputBytes',16384,'maxAttempts',1,'maxCostMicrosUsd','0'),
      'failureSemantics',jsonb_build_object('missingEvidence','insufficient_evidence',
        'timeout','insufficient_evidence','malformedVerifierResult','insufficient_evidence'))));
  if not private.valid_evaluation_gate_policy_body_v1(v_policy) then
    raise exception 'POLICY_VALIDATOR_REJECTED_VALID_POLICY';
  end if;
  v_invalid := jsonb_set(v_policy,'{definitions,0,acceptancePredicate,configDigest}','"invalid"'::jsonb);
  if private.valid_evaluation_gate_policy_body_v1(v_invalid) then
    raise exception 'POLICY_VALIDATOR_ACCEPTED_INVALID_DIGEST';
  end if;
end
$$;
reset role;
rollback;
select 'ROLLBACK_ONLY_POLICY_VALIDATOR_MIGRATION_QUALIFICATION_PASSED';
`;
const result = run(qualification);
if (!result.includes("ROLLBACK_ONLY_POLICY_VALIDATOR_MIGRATION_QUALIFICATION_PASSED")) {
  throw new Error("POLICY_VALIDATOR_QUALIFICATION_RESULT_MISSING");
}
const after = query("select count(*)::text||'|'||max(version) from supabase_migrations.schema_migrations;");
if (after !== baseline) throw new Error(`POLICY_VALIDATOR_ROLLBACK_BASELINE_CHANGED:${after}`);
console.info(JSON.stringify({ projectId, migration: migrationName, baseline, transaction: "rolled_back",
  validPolicy: "accepted", invalidConfigDigest: "rejected", migrationLedgerUnchanged: true,
  status: "current_schema_requalified" }));

function run(sql) {
  return execFileSync("docker", ["exec", "-i", container, "psql", "-X", "-qAt", "-U", "postgres", "-d", "postgres",
    "-v", "ON_ERROR_STOP=1", "-f", "-"], { input: sql, encoding: "utf8", windowsHide: true,
    timeout: 60_000, maxBuffer: 64 * 1024 }).trim();
}
function query(sql) {
  return execFileSync("docker", ["exec", container, "psql", "-X", "-qAt", "-U", "postgres", "-d", "postgres",
    "-v", "ON_ERROR_STOP=1", "-c", sql], { encoding: "utf8", windowsHide: true,
    timeout: 15_000, maxBuffer: 16 * 1024 }).trim();
}
