import { execFileSync } from "node:child_process";
import { readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { assertLocalQualificationDatabase } from "./assert-local-qualification-database.mjs";

const projectId = "noitra-n4-qual";
const container = await assertLocalQualificationDatabase(projectId);
const migrationName = "20261205000002_evaluation_gate_publish_jsonb_precedence.sql";
const migrations = (await readdir(resolve("supabase/migrations")))
  .filter((name) => /^\d{14}_.+\.sql$/u.test(name)).sort();
const index = migrations.indexOf(migrationName);
if (index < 1) throw new Error("POLICY_PUBLISH_MIGRATION_NOT_FOUND");
const latestMigration = migrations.at(-1);
if (!latestMigration) throw new Error("POLICY_PUBLISH_SCHEMA_HEAD_MISSING");
const baseline = query("select count(*)::text||'|'||max(version) from supabase_migrations.schema_migrations;");
const currentBaseline = `${migrations.length}|${latestMigration.slice(0,14)}`;
if (baseline !== currentBaseline) throw new Error(`POLICY_PUBLISH_BASELINE_MISMATCH:${baseline}`);
const qualification = `
begin;
set local lock_timeout='5s';
set local statement_timeout='30s';
do $$
begin
  if pg_catalog.to_regrole('noitra_qual_registry_probe') is not null then
    raise exception 'LOCAL_REGISTRY_PROBE_ROLE_ALREADY_EXISTS';
  end if;
  create role noitra_qual_registry_probe nologin;
  grant noitra_registry_operator to noitra_qual_registry_probe;
end
$$;
grant usage on schema extensions to noitra_qual_registry_probe;
grant execute on function extensions.digest(bytea,text) to noitra_qual_registry_probe;
reset session authorization;
set session authorization noitra_qual_registry_probe;
do $$
declare
  v_actor uuid := gen_random_uuid();
  v_scope text := repeat('2',64);
  v_config jsonb;
  v_config_bytes bytea;
  v_config_digest text;
  v_policy jsonb;
  v_bytes bytea;
  v_digest text;
  v_ack jsonb;
  v_invalid jsonb;
begin
  v_ack := private.publish_evaluation_verifier_revision('qual.local.verifier','qual.local.verifier.v1',v_actor,'QUALIFICATION');
  if v_ack->>'replayed' <> 'false' then raise exception 'LOCAL_VERIFIER_REGISTRATION_MISMATCH'; end if;
  v_config := jsonb_build_object('schemaVersion',1,'kind','exact_equality','predicateRevision','1',
    'canonicalizationRevision','1','expectedValueDigest',repeat('5',64));
  v_config_bytes := convert_to(v_config::text,'UTF8');
  v_config_digest := encode(extensions.digest(v_config_bytes,'sha256'),'hex');
  v_ack := private.publish_evaluation_predicate_config_v1(v_config,v_config_bytes,v_config_digest,v_actor,'QUALIFICATION');
  if v_ack->>'replayed' <> 'false' then raise exception 'LOCAL_PREDICATE_CONFIG_PUBLICATION_MISMATCH'; end if;
  v_policy := jsonb_build_object('schemaVersion',1,
    'evaluationPolicyRevision','qual.local.policy.v1','rubricDigest',repeat('1',64),
    'definitions',jsonb_build_array(jsonb_build_object(
      'gateId','qual.local.gate','gateRevision','1',
      'obligationIds',jsonb_build_array('qual.local.obligation'),
      'targetKind','deliverable','classification','mandatory',
      'conditionalActivationPredicateDigest',null,
      'acceptancePredicate',jsonb_build_object('kind','exact_equality','revision','1','configDigest',v_config_digest),
      'eligibleVerifierIds',jsonb_build_array('qual.local.verifier'),
      'independencePolicyRevision',null,'requiredSourceScopeDigest',v_scope,
      'resourceLimits',jsonb_build_object('maxWallMs',30000,'maxInputBytes',16384,
        'maxOutputBytes',16384,'maxAttempts',1,'maxCostMicrosUsd','0'),
      'failureSemantics',jsonb_build_object('missingEvidence','insufficient_evidence',
        'timeout','insufficient_evidence','malformedVerifierResult','insufficient_evidence'))));
  v_bytes := convert_to(v_policy::text,'UTF8');
  v_digest := encode(extensions.digest(v_bytes,'sha256'),'hex');
  v_ack := private.publish_evaluation_gate_policy(v_policy,v_bytes,v_digest,v_actor,'QUALIFICATION');
  if v_ack->>'replayed' <> 'false' or v_ack->>'evaluationPolicyRevision' <> 'qual.local.policy.v1' then
    raise exception 'LOCAL_GATE_POLICY_PUBLICATION_MISMATCH';
  end if;
  v_invalid := jsonb_set(v_policy,'{definitions,0,acceptancePredicate,configDigest}','"invalid"'::jsonb);
  begin
    perform private.publish_evaluation_gate_policy(v_invalid,convert_to(v_invalid::text,'UTF8'),
      encode(extensions.digest(convert_to(v_invalid::text,'UTF8'),'sha256'),'hex'),v_actor,'QUALIFICATION');
    raise exception 'LOCAL_INVALID_POLICY_PUBLICATION_ACCEPTED' using errcode='P0001';
  exception when sqlstate 'P0001' then
    if sqlerrm <> 'INVALID_EVALUATION_GATE_POLICY' then raise; end if;
  end;
end
$$;
reset session authorization;
rollback;
select 'ROLLBACK_ONLY_POLICY_PUBLICATION_RPC_QUALIFICATION_PASSED';
`;
const output = run(qualification);
if (!output.includes("ROLLBACK_ONLY_POLICY_PUBLICATION_RPC_QUALIFICATION_PASSED")) throw new Error("POLICY_PUBLISH_RESULT_MISSING");
const after = query("select count(*)::text||'|'||max(version) from supabase_migrations.schema_migrations;");
const residue = query("select (to_regrole('noitra_qual_registry_probe') is null)::text||'|'||(select count(*) from private.evaluation_verifier_revisions where verifier_revision='qual.local.verifier.v1')::text||'|'||(select count(*) from private.evaluation_gate_policy_revisions where evaluation_policy_revision='qual.local.policy.v1')::text;");
if (after !== baseline || residue !== "true|0|0") throw new Error("POLICY_PUBLISH_ROLLBACK_POSTCONDITION_FAILED");
console.info(JSON.stringify({ projectId, migration: migrationName, baseline, transaction: "rolled_back",
  verifierRegistration: "passed", validPolicyPublication: "passed", invalidPolicyRejected: true,
  temporaryAuthorityAndPolicyRolledBack: true, migrationLedgerUnchanged: true,
  status: "current_schema_requalified" }));

function run(sql) {
  return execFileSync("docker", ["exec","-i",container,"psql","-X","-qAt","-U","supabase_admin","-d","postgres",
    "-v","ON_ERROR_STOP=1","-f","-"], { input:sql,encoding:"utf8",windowsHide:true,timeout:60_000,maxBuffer:64*1024 }).trim();
}
function query(sql) {
  return execFileSync("docker", ["exec",container,"psql","-X","-qAt","-U","supabase_admin","-d","postgres","-c",sql],
    { encoding:"utf8",windowsHide:true,timeout:15_000,maxBuffer:16*1024 }).trim();
}
