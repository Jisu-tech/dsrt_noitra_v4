import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";

const directory = resolve("services/n4-13/migrations");
const files = (await readdir(directory)).filter((name) => name.endsWith(".sql")).sort();
if (files.length === 0) throw new Error("N4_13_MIGRATIONS_MISSING");
if (files.some((name, index) => !/^\d{3}_[a-z0-9_]+\.sql$/u.test(name)
  || Number(name.slice(0, 3)) !== index + 1)) throw new Error("N4_13_MIGRATION_SEQUENCE_INVALID");
if (files.length !== 7 || files[6] !== "007_independent_grade_ledger.sql") {
  throw new Error("N4_13_GRADE_LEDGER_MIGRATION_MISSING");
}

for (const filename of files) {
  const sql = await readFile(resolve(directory, filename), "utf8");
  if (!/^\s*BEGIN;/iu.test(sql) || !/COMMIT;\s*$/iu.test(sql)) {
    throw new Error(`N4_13_MIGRATION_TRANSACTION_BOUNDARY_INVALID:${filename}`);
  }
}

const core = await readFile(resolve(directory, "001_core.sql"), "utf8");
for (const required of [
  "CREATE SCHEMA IF NOT EXISTS n4_13", "CREATE TABLE n4_13.principals",
  "CREATE TABLE n4_13.deployment_identities", "CREATE TABLE n4_13.studies",
  "CREATE TABLE n4_13.events", "CREATE TABLE n4_13.control_approvals", "CREATE TABLE n4_13.outbox",
  "ALTER TABLE n4_13.studies FORCE ROW LEVEL SECURITY", "ALTER TABLE n4_13.events FORCE ROW LEVEL SECURITY",
  "ALTER TABLE n4_13.control_approvals FORCE ROW LEVEL SECURITY", "ALTER TABLE n4_13.outbox FORCE ROW LEVEL SECURITY",
  "CREATE TRIGGER events_immutable", "CREATE TRIGGER studies_registration_immutable",
  "REVOKE ALL ON ALL TABLES IN SCHEMA n4_13 FROM PUBLIC",
]) {
  if (!core.includes(required)) throw new Error(`N4_13_CORE_MIGRATION_REQUIREMENT_MISSING:${required}`);
}

const grants = await readFile(resolve(directory, "002_service_grants.sql"), "utf8");
for (const required of [
  "NOLOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS",
  "GRANT SELECT, INSERT, UPDATE ON n4_13.studies",
  "GRANT SELECT, INSERT ON n4_13.events",
  "GRANT SELECT, INSERT, UPDATE ON n4_13.control_approvals",
  "GRANT SELECT, INSERT, UPDATE ON n4_13.outbox",
]) {
  if (!grants.includes(required)) throw new Error(`N4_13_SERVICE_GRANT_REQUIREMENT_MISSING:${required}`);
}
if (/\bGRANT\s+DELETE\b|\bGRANT\s+ALL\b/iu.test(grants)) throw new Error("N4_13_SERVICE_GRANTS_TOO_BROAD");

const trialLedger = await readFile(resolve(directory, "003_trial_assignment_ledger.sql"), "utf8");
for (const required of [
  "CREATE TABLE n4_13.assignment_manifests", "CREATE TABLE n4_13.assignment_units",
  "CREATE TABLE n4_13.trials", "PRIMARY KEY (study_id, unit_id, arm_id)",
  "CREATE POLICY assignment_units_tenant_scope", "CREATE POLICY trials_tenant_scope",
  "CREATE TRIGGER assignment_manifests_immutable", "CREATE TRIGGER assignment_units_immutable",
  "GRANT SELECT, INSERT, UPDATE ON n4_13.trials TO noitra_n4_13_service",
]) {
  if (!trialLedger.includes(required)) throw new Error(`N4_13_TRIAL_LEDGER_REQUIREMENT_MISSING:${required}`);
}
if (/\bGRANT\s+DELETE\b|\bGRANT\s+ALL\b/iu.test(trialLedger)) throw new Error("N4_13_TRIAL_LEDGER_GRANTS_TOO_BROAD");

const attempts = await readFile(resolve(directory, "004_trial_lease_attempts.sql"), "utf8");
for (const required of [
  "ALTER TABLE n4_13.trials ADD COLUMN cancel_requested_at_utc timestamptz",
  "CREATE TABLE n4_13.trial_attempts", "CREATE UNIQUE INDEX trial_attempts_active_trial_idx",
  "CREATE POLICY trial_attempts_tenant_scope", "CREATE TRIGGER trial_attempts_guard_update",
  "CREATE TRIGGER trial_attempts_no_delete", "N4_13_TRIAL_ATTEMPT_IMMUTABLE",
  "GRANT SELECT, INSERT, UPDATE ON n4_13.trial_attempts TO noitra_n4_13_service",
]) {
  if (!attempts.includes(required)) throw new Error(`N4_13_TRIAL_ATTEMPT_REQUIREMENT_MISSING:${required}`);
}
if (/\bGRANT\s+DELETE\b|\bGRANT\s+ALL\b/iu.test(attempts)) throw new Error("N4_13_TRIAL_ATTEMPT_GRANTS_TOO_BROAD");

const store = await readFile(resolve("services/n4-13/src/store.ts"), "utf8");
const humanPolicyStart = store.indexOf("function eventDutyAllowed(");
const humanPolicyEnd = store.indexOf("\n}\n", humanPolicyStart);
const humanEventPolicy = humanPolicyStart >= 0 && humanPolicyEnd > humanPolicyStart
  ? store.slice(humanPolicyStart, humanPolicyEnd + 3) : "";
if (!humanEventPolicy || /\b(?:trial_leased|generation_recorded|validation_recorded|judgment_recorded|accounting_posted|trial_finalized):/u.test(humanEventPolicy)) {
  throw new Error("N4_13_MACHINE_EVENT_ACCEPTED_FROM_HUMAN_BOUNDARY");
}
for (const required of ["claimNextGenerationTrial", "finishGenerationTrial", "submitGrade", "N4_13_GRADE_RIGHTS_EPOCH_STALE", "N4_13_TRIAL_LEASE_FENCED",
  "LEASE_EXPIRED_OUTCOME_UNKNOWN", "cancel_requested_at_utc = clock_timestamp()"]) {
  if (!store.includes(required)) throw new Error(`N4_13_GENERATION_LEASE_REQUIREMENT_MISSING:${required}`);
}

const machineAuth = await readFile(resolve(directory, "005_deployment_authentication.sql"), "utf8");
for (const required of [
  "CREATE TABLE n4_13.deployment_authentications", "ENABLE ROW LEVEL SECURITY",
  "FORCE ROW LEVEL SECURITY", "deployment_authentications_subject_scope",
  "deployment_authentication_identity_separation", "principal_identity_separation",
  "N4_13_HUMAN_MACHINE_IDENTITY_OVERLAP",
  "current_setting('n4_13.auth_user_id', true)",
  "GRANT SELECT ON n4_13.deployment_authentications TO noitra_n4_13_service",
]) {
  if (!machineAuth.includes(required)) throw new Error(`N4_13_MACHINE_AUTH_REQUIREMENT_MISSING:${required}`);
}
if (/\bGRANT\s+(?:INSERT|UPDATE|DELETE|ALL)\b/iu.test(machineAuth)) throw new Error("N4_13_MACHINE_AUTH_GRANTS_TOO_BROAD");
const machineOutbox = await readFile(resolve(directory, "006_machine_event_outbox.sql"), "utf8");
for (const required of [
  "ALTER TABLE n4_13.trial_attempts ADD COLUMN claim_request_id uuid",
  "CREATE TABLE n4_13.machine_events", "CREATE TABLE n4_13.machine_outbox",
  "CREATE POLICY machine_events_tenant_scope", "CREATE POLICY machine_outbox_tenant_scope",
  "CREATE TRIGGER machine_events_immutable", "GRANT SELECT, INSERT ON n4_13.machine_events TO noitra_n4_13_service",
  "GRANT SELECT, INSERT, UPDATE ON n4_13.machine_outbox TO noitra_n4_13_service",
]) {
  if (!machineOutbox.includes(required)) throw new Error(`N4_13_MACHINE_OUTBOX_REQUIREMENT_MISSING:${required}`);
}
if (/\bGRANT\s+DELETE\b|\bGRANT\s+ALL\b/iu.test(machineOutbox)) throw new Error("N4_13_MACHINE_OUTBOX_GRANTS_TOO_BROAD");
const gradeLedger = await readFile(resolve(directory, "007_independent_grade_ledger.sql"), "utf8");
for (const required of [
  "CREATE TABLE n4_13.grade_rights_epochs", "CREATE TABLE n4_13.grade_packets",
  "CREATE TABLE n4_13.grade_reviewer_assignments", "CREATE TABLE n4_13.grade_signing_keys",
  "CREATE TABLE n4_13.grades", "CREATE TABLE n4_13.grade_outbox",
  "CREATE POLICY grade_packets_tenant_scope", "CREATE POLICY grades_tenant_scope",
  "ALTER TABLE n4_13.grade_packets FORCE ROW LEVEL SECURITY", "ALTER TABLE n4_13.grades FORCE ROW LEVEL SECURITY",
  "CREATE TRIGGER grade_packets_immutable", "CREATE TRIGGER grade_packets_source_guard",
  "CREATE TRIGGER grade_rights_epoch_advance_only", "CREATE TRIGGER grade_reviewer_assignments_revoke_only",
  "CREATE TRIGGER grade_signing_keys_revoke_only", "CREATE TRIGGER grades_immutable",
  "CREATE TRIGGER grades_revision_guard", "pg_advisory_xact_lock",
  "GRANT SELECT ON n4_13.grade_rights_epochs", "GRANT SELECT, INSERT ON n4_13.grades TO noitra_n4_13_service",
  "GRANT SELECT, INSERT ON n4_13.grade_outbox TO noitra_n4_13_service",
]) {
  if (!gradeLedger.includes(required)) throw new Error(`N4_13_GRADE_LEDGER_REQUIREMENT_MISSING:${required}`);
}
if (/\bGRANT\s+(?:DELETE|ALL)\b/iu.test(gradeLedger)) throw new Error("N4_13_GRADE_LEDGER_GRANTS_TOO_BROAD");
if (/\bGRANT\s+[^;]*\bUPDATE\b[^;]*\bgrade_outbox\b/iu.test(gradeLedger)) {
  throw new Error("N4_13_GRADE_OUTBOX_UPDATE_NOT_YET_AUTHORIZED");
}

const localDeploymentAudit = await readFile(resolve("scripts/audit-n4-13-local-deployment.mjs"), "utf8");
for (const required of [
  'const DATABASE_NAME = "n4_13_lab"', 'const DATABASE_HOST = "localhost"', 'const DATABASE_PORT = "54329"',
  "N4_13_DATABASE_MUST_BE_INDEPENDENT", "rejectUnauthorized: true", "BEGIN READ ONLY",
  "sha256", "FORCED_RLS_TABLES", "inherit_option", "set_option", "admin_option", "no_public_table_or_sequence_grants",
  "grade_packet_source_guard", "rights_epoch_guard", "reviewer_assignment_guard", "signing_key_guard", "grade_revision_guard",
]) {
  if (!localDeploymentAudit.includes(required)) throw new Error(`N4_13_LOCAL_AUDIT_REQUIREMENT_MISSING:${required}`);
}
const packageManifest = JSON.parse(await readFile(resolve("package.json"), "utf8"));
if (!packageManifest.scripts?.["db:n4-13:audit-local"]?.includes("scripts/audit-n4-13-local-deployment.mjs")) {
  throw new Error("N4_13_LOCAL_AUDIT_COMMAND_MISSING");
}
const http = await readFile(resolve("services/n4-13/src/http.ts"), "utf8");
for (const required of ["authenticateMachine", "claimMatch", "finishMatch", "gradeMatch", "submitGrade", "ClaimRequest", "FinishRequest",
  "claimNextGenerationTrial", "finishGenerationTrial", "GRADE_EVIDENCE_INVALID"]) {
  if (!http.includes(required)) throw new Error(`N4_13_MACHINE_HTTP_REQUIREMENT_MISSING:${required}`);
}
for (const required of ["readStudy(studyId", "readStudyEvents(input:", "evaluationLabEventDigestV1(parsed.data)",
  "BEGIN READ ONLY", "to_char(occurred_at_utc AT TIME ZONE 'UTC'"]) {
  if (!store.includes(required)) throw new Error(`N4_13_READ_API_REQUIREMENT_MISSING:${required}`);
}
for (const required of ["studyReadMatch", "eventsReadMatch", "afterSequence", "limitValues.length > 1"]) {
  if (!http.includes(required)) throw new Error(`N4_13_READ_HTTP_REQUIREMENT_MISSING:${required}`);
}

process.stdout.write(`Verified ${files.length} isolated N4-13 migrations, tenant scope, machine authentication, grade authority and append-only ledger, idempotent leases, and event outbox boundaries.\n`);
