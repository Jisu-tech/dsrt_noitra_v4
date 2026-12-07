import { execFileSync } from "node:child_process";
import { readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { assertLocalQualificationDatabase } from "./assert-local-qualification-database.mjs";

const projectId = "noitra-n4-qual";
const container = await assertLocalQualificationDatabase(projectId);
const migrationName = "20261205000001_evaluation_gate_policy_jsonb_precedence.sql";
const migrations = (await readdir(resolve("supabase/migrations")))
  .filter((name) => /^\d{14}_.+\.sql$/u.test(name)).sort();
const index = migrations.indexOf(migrationName);
if (index !== migrations.length - 1 || index < 1) throw new Error("POLICY_VALIDATOR_MIGRATION_NOT_LATEST");
const version = migrationName.slice(0,14);
const ledgerName = migrationName.slice(15,-4);
const previousVersion = migrations[index - 1].slice(0,14);

function docker(args, input) {
  return execFileSync("docker", args, { input, encoding: "utf8", windowsHide: true,
    timeout: 90_000, maxBuffer: 2 * 1024 * 1024 }).trim();
}
function query(sql) {
  return docker(["exec", container, "psql", "-X", "-qAt", "-U", "postgres", "-d", "postgres", "-c", sql]);
}
const baseline = query(`select count(*)::text||'|'||max(version)||'|'||
  (current_database()='postgres')::text||'|'||
  (split_part(current_setting('server_version'),'.',1)::int=17)::text
  from supabase_migrations.schema_migrations;`);
const prior = `${index}|${previousVersion}|true|true`;
const current = `${migrations.length}|${version}|true|true`;
if (baseline === current) {
  const owner = query("select pg_catalog.pg_get_userbyid(p.proowner)='noitra_rpc_owner' from pg_catalog.pg_proc p where p.oid='private.valid_evaluation_gate_policy_body_v1(jsonb)'::regprocedure;");
  const valid = query("set role noitra_rpc_owner; select private.valid_evaluation_gate_policy_body_v1(jsonb_build_object('schemaVersion',1,'evaluationPolicyRevision','qual.local.policy.v1','rubricDigest',repeat('1',64),'definitions',jsonb_build_array(jsonb_build_object('gateId','qual.local.gate','gateRevision','1','obligationIds',jsonb_build_array('qual.local.obligation'),'targetKind','deliverable','classification','mandatory','conditionalActivationPredicateDigest',null,'acceptancePredicate',jsonb_build_object('kind','exact_equality','revision','1','configDigest',repeat('4',64)),'eligibleVerifierIds',jsonb_build_array('qual.local.verifier'),'independencePolicyRevision',null,'requiredSourceScopeDigest',repeat('2',64),'resourceLimits',jsonb_build_object('maxWallMs',30000,'maxInputBytes',16384,'maxOutputBytes',16384,'maxAttempts',1,'maxCostMicrosUsd','0'),'failureSemantics',jsonb_build_object('missingEvidence','insufficient_evidence','timeout','insufficient_evidence','malformedVerifierResult','insufficient_evidence'))))); reset role;");
  if (owner !== "t" || !valid.includes("t")) throw new Error("POLICY_VALIDATOR_ALREADY_APPLIED_SCHEMA_MISMATCH");
  process.stdout.write(`${JSON.stringify({ projectId, migration: version, state: "already_applied" })}\n`);
  process.exit(0);
}
if (baseline !== prior) throw new Error("POLICY_VALIDATOR_MIGRATION_BASELINE_MISMATCH");
const source = (await readFile(resolve("supabase/migrations", migrationName), "utf8"))
  .replace(/^\uFEFF/u, "").split(/\r?\n/u).filter((line) => !line.trim().startsWith("--")).join("\n").trim();
if (/\bbegin\s*;/iu.test(source) || /\bcommit\s*;/iu.test(source)) throw new Error("POLICY_VALIDATOR_MIGRATION_BOUNDARY_INVALID");
const transaction = `begin;
set local lock_timeout='5s';
set local statement_timeout='60s';
select pg_advisory_xact_lock(hashtextextended('noitra:local-qualification:policy-jsonb-precedence',0));
${source}
insert into supabase_migrations.schema_migrations(version,statements,name)
values ('${version}',null,'${ledgerName}');
commit;`;
docker(["exec", "-i", container, "psql", "-X", "-qAt", "-U", "postgres", "-d", "postgres",
  "-v", "ON_ERROR_STOP=1", "-f", "-"], transaction);
const post = query(`select count(*)::text||'|'||max(version)||'|'||
  (select pg_catalog.pg_get_userbyid(p.proowner)='noitra_rpc_owner'
   from pg_catalog.pg_proc p where p.oid='private.valid_evaluation_gate_policy_body_v1(jsonb)'::regprocedure)::text
  from supabase_migrations.schema_migrations;`);
if (post !== `${migrations.length}|${version}|true`) throw new Error("POLICY_VALIDATOR_MIGRATION_POSTCONDITION_FAILED");
process.stdout.write(`${JSON.stringify({ projectId, migration: version,
  state: "applied_to_isolated_qualification_database", modelSendGate: "unchanged" })}\n`);
