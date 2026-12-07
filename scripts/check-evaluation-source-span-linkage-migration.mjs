import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

const migration = (await readFile(resolve("supabase/migrations/20261206000009_evaluation_source_span_linkage_authority.sql"), "utf8"))
  .replace(/\s+/gu, " ").toLowerCase();
assert.match(migration, /create or replace function private\.bootstrap_evaluation_verifier_job_v1\(/u,
  "The forward migration must replace the existing bootstrap function rather than fail with duplicate_function.");
assert.doesNotMatch(migration, /(?:^|\s)create function private\.bootstrap_evaluation_verifier_job_v1\(/u,
  "The migration must not declare a second bootstrap function.");
assert.match(migration, /v_manifest->'body'->>'declaredmediatype' = 'application\/json'[\s\S]*mandatory'[\s\S]*source_span_linkage/u,
  "Structured candidate evaluation must require a mandatory source-span gate.");
process.stdout.write("Verified source-span migration replaces the existing bootstrap function and keeps the structured-answer gate.\n");
