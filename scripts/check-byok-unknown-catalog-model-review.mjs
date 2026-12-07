import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const migration = await readFile(path.join(root, "supabase/migrations/20261207000001_allow_current_unknown_byok_models_for_review.sql"), "utf8");
const sql = migration.split(/\r?\n/u).filter((line) => !line.trim().startsWith("--")).join("\n").trim();
const required = [
  "model.lifecycle in ('active','unknown')",
  "model.observed_at >= clock_timestamp()-interval '7 days'",
  "h.provider_verified_at >= clock_timestamp()-interval '7 days'",
  "h.state='active'",
  "h.owner_id=p_actor",
  "BYOK_MODEL_NOT_IN_CURRENT_VERIFIED_CATALOG",
];
for (const value of required) {
  if (!migration.includes(value)) throw new Error("BYOK_UNKNOWN_MODEL_REVIEW_MIGRATION_INVALID");
}
if (/model\.lifecycle\s+in\s*\([^)]*deprecated|model\.lifecycle\s+in\s*\([^)]*retired/iu.test(migration)
  || /MODEL_EXECUTION_RELEASED|credential_entitlement|registry_route_bindings/iu.test(migration)
  || !/status'.*review_pending/su.test(migration)
  || !/^begin;[\s\S]*commit;$/iu.test(sql)) {
  throw new Error("BYOK_UNKNOWN_MODEL_REVIEW_AUTHORITY_BOUNDARY_INVALID");
}

const packageJson = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
const check = packageJson.scripts?.["db:check-migrations"];
if (!check?.includes("check-byok-unknown-catalog-model-review.mjs")) {
  throw new Error("BYOK_UNKNOWN_MODEL_REVIEW_GUARD_NOT_WIRED");
}
if (!packageJson.scripts?.["db:push-hosted-current-unknown-byok-model-review"]
  ?.includes("scripts/push-hosted-current-unknown-byok-model-review.mjs")) {
  throw new Error("BYOK_UNKNOWN_MODEL_REVIEW_DEPLOY_COMMAND_NOT_WIRED");
}
process.stdout.write("Verified current unknown-lifecycle BYOK models can request review without route or send authority.\n");
