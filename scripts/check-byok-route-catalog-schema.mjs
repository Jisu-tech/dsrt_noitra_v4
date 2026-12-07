import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sourceMigrations = [
  "20261126000007_byok_execution_route_options.sql",
  "20261126000009_byok_route_picker_endpoint_path_gate.sql",
  "20261126000010_byok_picker_error_visibility.sql",
  "20261129000005_execution_fireworks_xai_sql_gate_support.sql",
];
for (const filename of sourceMigrations) {
  const sql = await readFile(path.join(root, "supabase", "migrations", filename), "utf8");
  if (!/join\s+private\.byok_credential_models\s+model/iu.test(sql)
    || /\bpublic\.byok_credential_models\b/iu.test(sql)) {
    throw new Error(`BYOK_ROUTE_CATALOG_SCHEMA_SOURCE_INVALID:${filename}`);
  }
}

const forward = await readFile(path.join(root, "supabase/migrations/20261205000007_byok_route_catalog_private_schema.sql"), "utf8");
for (const required of [
  "pg_get_functiondef(",
  "public.byok_credential_models",
  "private.byok_credential_models",
  "BYOK_ROUTE_OPTIONS_LEGACY_QUALIFIER_MISMATCH",
  "BYOK_ROUTE_OPTIONS_PRIVATE_QUALIFIER_POSTCHECK_FAILED",
]) {
  if (!forward.includes(required)) throw new Error("BYOK_ROUTE_CATALOG_FORWARD_MIGRATION_INVALID");
}

process.stdout.write("Verified BYOK route model catalog uses the restricted private schema.\n");

const groqSurface = await readFile(path.join(root, "supabase/migrations/20261205000008_groq_chat_completions_json_execution_surface.sql"), "utf8");
for (const required of [
  "GROQ_JSON_SURFACE_POSTGRES_MAJOR_UNQUALIFIED",
  "173a2015586cbf0ef953c6825e7a3b5188a71f6198cec2b9c087a9d040e3b27a",
  "23636c90bf5d8bada77e4a596c84df061d4a02f064927735fb784ab683a17fba",
  "noitra.groq.chat-completions-json.v1",
  "groq_chat_completions_json_v1",
  "/openai/v1/chat/completions",
  "tiktoken-1.0.22:cl100k_base:cross_provider_proxy_tiktoken",
  "GROQ_JSON_SURFACE_POSTCHECK_FAILED",
]) {
  if (!groqSurface.includes(required)) throw new Error("GROQ_JSON_SURFACE_MIGRATION_INVALID");
}
if (!/^\s*--[^\r\n]*\r?\n\s*--[^\r\n]*\r?\nbegin;[\s\S]*commit;\s*$/iu.test(groqSurface)
  || /(?:insert|update|delete)\s+into\s+(?:public|private)\.byok_route_bindings|execution_release_gate/iu.test(groqSurface)) {
  throw new Error("GROQ_JSON_SURFACE_MIGRATION_BOUNDARY_INVALID");
}
