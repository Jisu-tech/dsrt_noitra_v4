import { readdir, readFile } from "node:fs/promises";
import { basename, resolve } from "node:path";

const migrationsDir = resolve("supabase/migrations");
const scriptsDir = resolve("scripts");
const packageJson = JSON.parse(await readFile(resolve("package.json"), "utf8"));
const qualificationIsolationGuard = (await readFile(
  resolve(scriptsDir, "assert-local-qualification-database.mjs"),
  "utf8",
)).replace(/\s+/gu, " ");
const migrationFiles = (await readdir(migrationsDir))
  .filter((name) => /^\d{14}_.+\.sql$/u.test(name))
  .sort();
if (migrationFiles.length === 0) throw new Error("MIGRATION_INVENTORY_EMPTY");
const latestVersion = basename(migrationFiles.at(-1)).slice(0, 14);
const qualificationFiles = (await readdir(scriptsDir))
  .filter((name) => name.startsWith("qualify-local-") && name.endsWith(".sql"));
const failures = [];

for (const name of qualificationFiles) {
  const source = (await readFile(resolve(scriptsDir, name), "utf8")).replace(/\s+/gu, " ");
  if (!source.includes("supabase_migrations.schema_migrations")) continue;
  const count = source.match(/select count\(\*\) from supabase_migrations\.schema_migrations\)\s*<>\s*(\d+)/iu)?.[1];
  const version = source.match(/select version from supabase_migrations\.schema_migrations order by version desc limit 1\)\s*<>\s*'(\d{14})'/iu)?.[1];
  if (count !== String(migrationFiles.length) || version !== latestVersion) {
    failures.push(`${name}: expected ${migrationFiles.length}/${latestVersion}, found ${count ?? "missing"}/${version ?? "missing"}`);
  }

  if (name === "qualify-local-recovery-concurrency.sql") {
    if (!packageJson.scripts?.["db:qualify-local-recovery-concurrency"]?.includes("noitra-n4-qual")) {
      failures.push(`${name}: package command must pin the isolated noitra-n4-qual database`);
    }
    const runnerName = name.replace(/\.sql$/u, ".mjs");
    const runner = (await readFile(resolve(scriptsDir, runnerName), "utf8")).replace(/\s+/gu, " ");
    if (!runner.includes('const migrationsDir = resolve("supabase/migrations")')
      || !runner.includes("const expectedMigrationCount = migrationFiles.length")
      || !runner.includes("const latestMigration = migrationFiles.at(-1)")
      || !runner.includes("const expectedMigrationVersion = latestMigration.slice(0, 14)")
      || !runner.includes("migrationCount !== String(expectedMigrationCount)")
      || !runner.includes("migrationVersion !== expectedMigrationVersion")
      || !runner.includes('import { assertLocalQualificationDatabase } from "./assert-local-qualification-database.mjs"')
      || !runner.includes("await assertLocalQualificationDatabase(projectId)")) {
      failures.push(`${runnerName}: must derive and enforce the PostgreSQL 17 qualification baseline from the current migration inventory`);
    }
  } else {
    const runnerName = name.replace(/\.sql$/u, ".mjs");
    const runner = (await readFile(resolve(scriptsDir, runnerName), "utf8")).replace(/\s+/gu, " ");
    if (!runner.includes('qualificationProjectId = "noitra-n4-qual"')
      || !runner.includes('import { assertLocalQualificationDatabase } from "./assert-local-qualification-database.mjs"')
      || !runner.includes("await assertLocalQualificationDatabase(qualificationProjectId)")) {
      failures.push(`${runnerName}: must pin and verify the isolated noitra-n4-qual container`);
    }
  }
}

const publicationRunner = (await readFile(
  resolve(scriptsDir, "qualify-local-evaluated-result-publication.mjs"),
  "utf8",
)).replace(/\s+/gu, " ");
if (!packageJson.scripts?.["db:qualify-local-evaluated-result-publication"]
  ?.includes("scripts/qualify-local-evaluated-result-publication.mjs")
  || !publicationRunner.includes('qualificationProjectId = "noitra-n4-qual"')
  || !publicationRunner.includes('import { assertLocalQualificationDatabase } from "./assert-local-qualification-database.mjs"')
  || !publicationRunner.includes("await assertLocalQualificationDatabase(qualificationProjectId)")
  || !publicationRunner.includes('const latestMigration = migrationFiles.at(-1)')
  || !publicationRunner.includes('const currentBaseline = `${migrationFiles.length}|${migrationVersion}`')
  || !publicationRunner.includes("if (baseline !== currentBaseline)")
  || !publicationRunner.includes('migrationState: "current_schema_requalified"')
  || !publicationRunner.includes("rollback;")
  || !publicationRunner.includes("if (after !== baseline)")) {
  failures.push("qualify-local-evaluated-result-publication.mjs: must pin the exact-current schema baseline and roll back every qualification transaction");
}

if (!qualificationIsolationGuard.includes('"com.supabase.cli.project"')
  || !qualificationIsolationGuard.includes("QUALIFICATION_CONTAINER_PROJECT_MISMATCH")
  || !qualificationIsolationGuard.includes('"{{json .HostConfig.PortBindings}}"')
  || !qualificationIsolationGuard.includes('new Set(["127.0.0.1", "::1"])')
  || !qualificationIsolationGuard.includes("QUALIFICATION_CONTAINER_PORT_NOT_LOOPBACK")
  || !qualificationIsolationGuard.includes("binding.HostIp")) {
  failures.push("assert-local-qualification-database.mjs: must verify project identity and reject every non-loopback published database port");
}

const extractivePublicationMigration = (await readFile(
  resolve(migrationsDir, "20261206000010_extractive_answer_publication.sql"),
  "utf8",
)).replace(/\s+/gu, " ");
const sourceSpanLinkageMigration = (await readFile(
  resolve(migrationsDir, "20261206000009_evaluation_source_span_linkage_authority.sql"),
  "utf8",
)).replace(/\s+/gu, " ").toLowerCase();
if (!sourceSpanLinkageMigration.includes("create or replace function private.bootstrap_evaluation_verifier_job_v1(")) {
  failures.push("20261206000009_evaluation_source_span_linkage_authority.sql: existing verifier bootstrap must be replaced, not created twice");
}
if (!sourceSpanLinkageMigration.includes("v_manifest->'body'->>'declaredmediatype' = 'application/json'")) {
  failures.push("20261206000009_evaluation_source_span_linkage_authority.sql: structured-answer source-span condition is missing");
}
for (const required of [
  "private.extractive_answer_publication_authorized_v1",
  "private.read_evaluation_deliverable_sources_v1",
  "schema.answer.extractive.v1",
  "source_span_linkage",
  "noitra.extractive-answer.v1",
  "private.evaluation_gate_policy_revisions",
  "private.evaluation_predicate_configs",
  "pg_catalog.pg_get_functiondef",
  "EXTRACTIVE_PUBLICATION_PATCH_TARGET_MISMATCH",
]) {
  if (!extractivePublicationMigration.includes(required)) {
    failures.push(`20261206000010_extractive_answer_publication.sql: missing ${required}`);
  }
}
if (!extractivePublicationMigration.includes("from public,anon,authenticated,noitra_web,noitra_worker")) {
  failures.push("20261206000010_extractive_answer_publication.sql: extractive publication authority must remain internal");
}

if (failures.length > 0) {
  process.stderr.write(`Stale local qualification schema guards:\n${failures.map((failure) => `- ${failure}`).join("\n")}\n`);
  process.exitCode = 1;
} else {
  process.stdout.write(`Verified isolated noitra-n4-qual rollback qualification targets and schema guards at ${migrationFiles.length}/${latestVersion}.\n`);
}
