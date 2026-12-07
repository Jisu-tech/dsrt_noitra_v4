import { readFile } from "node:fs/promises";

const migration = await readFile(new URL("../supabase/migrations/20261207000006_groq_api_reference_candidates.sql", import.meta.url), "utf8");
const normalized = migration.toLowerCase().replace(/\s+/gu, " ");
const parser = await readFile(new URL("../packages/registry/src/groq-endpoint-facts.ts", import.meta.url), "utf8");
const worker = await readFile(new URL("../apps/worker/src/registry-scan-worker.ts", import.meta.url), "utf8");
const checks = [
  ["append-only candidate table with RLS", normalized.includes("registry_groq_endpoint_facts_append_only")
    && normalized.includes("enable row level security")],
  ["operator read remains gated on completed scan", normalized.includes("registry_groq_endpoint_facts_scan_complete_v1")
    && normalized.includes("registry_groq_endpoint_facts_completed_scan_read")],
  ["only the worker can persist scan candidates", /grant execute on function private\.record_registry_groq_endpoint_facts_candidates_v1\([\s\S]*?to noitra_worker, postgres/iu.test(migration)
    && !/grant execute on function private\.record_registry_groq_endpoint_facts_candidates_v1\([^;]*?to[^;]*?noitra_web/iu.test(migration)],
  ["candidate is bound to approved exact source and current scan lease", normalized.includes("groq.public-api-reference")
    && normalized.includes("/docs/api-reference") && normalized.includes("groq.api-reference.html.v1")
    && normalized.includes("j.lease_owner = p_lease_owner") && normalized.includes("j.fence = p_fence")
    && normalized.includes("registry_groq_endpoint_evidence_unbound")],
  ["candidate carries no route authority", normalized.includes("candidate_only_no_route_authority")
    && !/insert\s+into\s+public\.(?:registered_)?deployments|insert\s+into\s+public\.byok_route_bindings/iu.test(migration)],
  ["parser scopes request and response facts to the exact API operation", parser.includes('text.indexOf("POST https://api.groq.com/openai/v1/chat/completions")')
    && parser.includes("const endpointPattern") && parser.includes("const endpointSection")
    && parser.includes("const requestAndResponse") && parser.includes("const responseSchema")
    && parser.includes("const responseExample") && parser.includes("nonStreamingDefault")
    && parser.includes("prompt_tokens") && parser.includes("completion_tokens")
    && parser.includes("candidate_only_no_route_authority")],
  ["worker persists endpoint candidates through the scan-bound RPC", worker.includes("parseAndPersistRegistryGroqEndpointFactsV1")
    && worker.includes("record_registry_groq_endpoint_facts_candidates_v1")],
];
for (const [description, passed] of checks) {
  if (!passed) throw new Error(`GROQ_API_REFERENCE_CANDIDATE_GUARD_FAILED: ${description}`);
  process.stdout.write(`Verified ${description}.\n`);
}
