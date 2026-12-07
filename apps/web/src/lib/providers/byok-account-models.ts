import { z } from "zod";

export const ByokProviderListedModelV1 = z.strictObject({
  modelId: z.string().min(1).max(256)
    .refine((value) => hasNoAsciiControls(value, true) && hasWellFormedUtf16(value)),
  displayName: z.string().min(1).max(256)
    .refine((value) => hasNoAsciiControls(value, false) && hasWellFormedUtf16(value)),
  lifecycle: z.enum(["active", "deprecated", "retired", "unknown"]),
});
export type ByokProviderListedModel = z.infer<typeof ByokProviderListedModelV1>;

const MAX_PROVIDER_BODY_BYTES = 1024 * 1024;
const MAX_MODELS = 2_000;
const ANTHROPIC_PAGE_SIZE = 1_000;
const MAX_ANTHROPIC_PAGES = 2;
const FIREWORKS_PAGE_SIZE = 200;
const MAX_FIREWORKS_PAGES = 10;
const REQUEST_TIMEOUT_MS = 10_000;

const OpenAiModelsResponse = z.object({
  data: z.array(z.object({ id: z.string().min(1).max(256) })).max(10_000),
});
const AnthropicModelsResponse = z.object({
  data: z.array(z.object({
    id: z.string().min(1).max(256),
    display_name: z.string().min(1).max(256),
    lifecycle: z.enum(["active", "deprecated", "retired"]).optional(),
  })).max(ANTHROPIC_PAGE_SIZE),
  has_more: z.boolean(),
  last_id: z.string().min(1).max(256).nullable().optional(),
});
const XaiLanguageModelsResponse = z.object({
  models: z.array(z.object({ id: z.string().min(1).max(256) })).max(10_000),
});
const CohereModelsResponse = z.object({
  models: z.array(z.object({
    name: z.string().min(1).max(256),
    is_deprecated: z.boolean().optional(),
  })).max(1_000),
  next_page_token: z.string().min(1).max(2_048).optional(),
});
const GroqModelsResponse = z.object({
  data: z.array(z.object({ id: z.string().min(1).max(256), active: z.boolean().optional() })).max(10_000),
});
const MistralModelsResponse = z.object({
  data: z.array(z.object({
    id: z.string().min(1).max(256),
    name: z.string().min(1).max(256).nullable().optional(),
    deprecation: z.string().nullable().optional(),
  })).max(10_000),
});
const GeminiModelsResponse = z.object({
  models: z.array(z.object({
    name: z.string().min(1).max(256),
    baseModelId: z.string().min(1).max(256).optional(),
    displayName: z.string().min(1).max(256).optional(),
    supportedGenerationMethods: z.array(z.string().max(128)).max(64).optional(),
  })).max(2_000),
  nextPageToken: z.string().min(1).max(2_048).optional(),
});
const GeminiErrorResponse = z.object({ error: z.object({ status: z.string().max(128).optional() }) });
const FireworksModelsResponse = z.object({
  models: z.array(z.object({
    name: z.string().min(1).max(256),
    displayName: z.string().min(1).max(256).optional(),
    state: z.string().max(128).optional(),
    public: z.boolean().optional(),
    supportsServerless: z.boolean().optional(),
    conversationConfig: z.object({}).passthrough().nullable().optional(),
    deprecationDate: z.object({ year: z.number().int(), month: z.number().int(), day: z.number().int() }).nullable().optional(),
  })).max(FIREWORKS_PAGE_SIZE),
  nextPageToken: z.string().min(1).max(2_048).optional(),
});
const OpenRouterModelsResponse = z.object({
  data: z.array(z.object({
    id: z.string().min(1).max(256),
    name: z.string().min(1).max(256).optional(),
  })).max(10_000),
});
const OpenRouterCurrentKeyResponse = z.object({
  data: z.object({
    is_management_key: z.boolean().optional(),
    is_provisioning_key: z.boolean().optional(),
    is_free_tier: z.boolean().optional(),
    label: z.string().min(1).max(256).optional(),
  }).passthrough().refine((data) => data.is_management_key !== undefined
    || data.is_provisioning_key !== undefined || data.is_free_tier !== undefined || data.label !== undefined),
});

export class ByokModelCatalogError extends Error {
  constructor(readonly code: "PROVIDER_KEY_REJECTED" | "PROVIDER_RATE_LIMITED" | "PROVIDER_CATALOG_UNAVAILABLE" | "PROVIDER_CATALOG_INVALID") {
    super(code);
  }
}

type CatalogResult = {
  models: ByokProviderListedModel[];
  truncated: boolean;
};

/**
 * Check a user-supplied key against the provider's fixed HTTPS catalog endpoint.
 * The key is used only for this request and is never included in errors or logs.
 * Provider-listed models are account availability data, not approved N4 routes.
 */
export async function listByokAccountModelsV1(providerKey: string, apiKey: string): Promise<CatalogResult> {
  let result: CatalogResult;
  if (providerKey === "openai") result = await listOpenAiModels(apiKey);
  else if (providerKey === "together") result = await listTogetherModels(apiKey);
  else if (providerKey === "anthropic") result = await listAnthropicModels(apiKey);
  else if (providerKey === "xai") result = await listXaiModels(apiKey);
  else if (providerKey === "cohere") result = await listCohereModels(apiKey);
  else if (providerKey === "groq") result = await listGroqModels(apiKey);
  else if (providerKey === "mistral") result = await listMistralModels(apiKey);
  else if (providerKey === "deepseek") result = await listDeepSeekModels(apiKey);
  else if (providerKey === "google") result = await listGeminiModels(apiKey);
  else if (providerKey === "cerebras") result = await listCerebrasModels(apiKey);
  else if (providerKey === "fireworks") result = await listFireworksModels(apiKey);
  else if (providerKey === "openrouter") result = await listOpenRouterModels(apiKey);
  else throw new ByokModelCatalogError("PROVIDER_CATALOG_UNAVAILABLE");
  return normalizeCatalog(result);
}

function normalizeCatalog(result: CatalogResult): CatalogResult {
  const byId = new Map<string, ByokProviderListedModel>();
  for (const model of result.models) {
    if (!ByokProviderListedModelV1.safeParse(model).success) {
      throw new ByokModelCatalogError("PROVIDER_CATALOG_INVALID");
    }
    const previous = byId.get(model.modelId);
    if (previous && (previous.displayName !== model.displayName || previous.lifecycle !== model.lifecycle)) {
      throw new ByokModelCatalogError("PROVIDER_CATALOG_INVALID");
    }
    byId.set(model.modelId, model);
  }
  const models = [...byId.values()].sort((a, b) => compareStable(a.modelId, b.modelId));
  return { models, truncated: result.truncated };
}

function addUniqueModel(map: Map<string, ByokProviderListedModel>, model: ByokProviderListedModel): void {
  const previous = map.get(model.modelId);
  if (previous && (previous.displayName !== model.displayName || previous.lifecycle !== model.lifecycle)) {
    throw new ByokModelCatalogError("PROVIDER_CATALOG_INVALID");
  }
  map.set(model.modelId, model);
}

function compareStable(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function hasWellFormedUtf16(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const codeUnit = value.charCodeAt(index);
    if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!Number.isFinite(next) || next < 0xdc00 || next > 0xdfff) return false;
      index += 1;
    } else if (codeUnit >= 0xdc00 && codeUnit <= 0xdfff) return false;
  }
  return true;
}

function hasNoAsciiControls(value: string, rejectSpace: boolean): boolean {
  for (const character of value) {
    const codePoint = character.codePointAt(0);
    if (codePoint === undefined || codePoint < 0x20 || codePoint === 0x7f
      || rejectSpace && codePoint === 0x20) return false;
  }
  return true;
}

/**
 * OpenRouter is registered as its own aggregator, never as the upstream model
 * provider. Its model list confirms catalog visibility for this key only.
 */
async function listOpenRouterModels(apiKey: string): Promise<CatalogResult> {
  // The model catalog is public and cannot verify the submitted credential.
  // Authenticate against the current-key endpoint first so an arbitrary string
  // cannot be stored as a verified OpenRouter key merely because /models works.
  const keyResponse = await providerFetch("https://openrouter.ai/api/v1/key", {
    headers: { Authorization: `Bearer ${apiKey}` },
  });
  const keyBody = OpenRouterCurrentKeyResponse.safeParse(await readProviderJson(keyResponse));
  if (!keyBody.success || keyBody.data.data.is_management_key === true
    || keyBody.data.data.is_provisioning_key === true) {
    throw new ByokModelCatalogError(keyBody.success ? "PROVIDER_KEY_REJECTED" : "PROVIDER_CATALOG_INVALID");
  }
  const response = await providerFetch("https://openrouter.ai/api/v1/models", {
    headers: { Authorization: `Bearer ${apiKey}` },
  });
  const body = await readProviderJson(response);
  const parsed = OpenRouterModelsResponse.safeParse(body);
  if (!parsed.success) throw new ByokModelCatalogError("PROVIDER_CATALOG_INVALID");
  const sorted = parsed.data.data
    .map(({ id, name }) => ({ modelId: id, displayName: name ?? id, lifecycle: "unknown" as const }))
    .sort((a, b) => compareStable(a.modelId, b.modelId));
  return { models: sorted.slice(0, MAX_MODELS), truncated: sorted.length > MAX_MODELS };
}

async function listOpenAiModels(apiKey: string): Promise<CatalogResult> {
  const response = await providerFetch("https://api.openai.com/v1/models", {
    headers: { Authorization: `Bearer ${apiKey}` },
  });
  const body = await readProviderJson(response);
  const parsed = OpenAiModelsResponse.safeParse(body);
  if (!parsed.success) throw new ByokModelCatalogError("PROVIDER_CATALOG_INVALID");
  const sorted = parsed.data.data
    .map(({ id }) => ({ modelId: id, displayName: id, lifecycle: "unknown" as const }))
    .sort((a, b) => compareStable(a.modelId, b.modelId));
  return { models: sorted.slice(0, MAX_MODELS), truncated: sorted.length > MAX_MODELS };
}

/**
 * Together documents its authenticated /v1/models endpoint as part of its
 * OpenAI-compatible API. This is account catalog evidence only; its model IDs
 * still need an independently approved Together route and adapter binding.
 */
async function listTogetherModels(apiKey: string): Promise<CatalogResult> {
  const response = await providerFetch("https://api.together.ai/v1/models", {
    headers: { Authorization: `Bearer ${apiKey}` },
  });
  const body = await readProviderJson(response);
  const parsed = OpenAiModelsResponse.safeParse(body);
  if (!parsed.success) throw new ByokModelCatalogError("PROVIDER_CATALOG_INVALID");
  const sorted = parsed.data.data
    .map(({ id }) => ({ modelId: id, displayName: id, lifecycle: "unknown" as const }))
    .sort((a, b) => compareStable(a.modelId, b.modelId));
  return { models: sorted.slice(0, MAX_MODELS), truncated: sorted.length > MAX_MODELS };
}

async function listAnthropicModels(apiKey: string): Promise<CatalogResult> {
  const models = new Map<string, ByokProviderListedModel>();
  let cursor: string | undefined;
  let truncated = false;
  const seenCursors = new Set<string>();

  for (let page = 0; page < MAX_ANTHROPIC_PAGES; page += 1) {
    const url = new URL("https://api.anthropic.com/v1/models");
    url.searchParams.set("limit", String(ANTHROPIC_PAGE_SIZE));
    if (cursor) url.searchParams.set("after_id", cursor);
    const response = await providerFetch(url, {
      headers: { "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
    });
    const body = await readProviderJson(response);
    const parsed = AnthropicModelsResponse.safeParse(body);
    if (!parsed.success) throw new ByokModelCatalogError("PROVIDER_CATALOG_INVALID");

    for (const model of parsed.data.data) {
      addUniqueModel(models, {
        modelId: model.id,
        displayName: model.display_name,
        lifecycle: model.lifecycle ?? "unknown",
      });
    }
    if (!parsed.data.has_more) break;

    const nextCursor = parsed.data.last_id ?? parsed.data.data.at(-1)?.id;
    if (!nextCursor || seenCursors.has(nextCursor)) {
      throw new ByokModelCatalogError("PROVIDER_CATALOG_INVALID");
    }
    if (page === MAX_ANTHROPIC_PAGES - 1 || models.size >= MAX_MODELS) {
      truncated = true;
      break;
    }
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }

  const sorted = [...models.values()].sort((a, b) => compareStable(a.modelId, b.modelId));
  return { models: sorted.slice(0, MAX_MODELS), truncated: truncated || sorted.length > MAX_MODELS };
}

async function listXaiModels(apiKey: string): Promise<CatalogResult> {
  const response = await providerFetch("https://api.x.ai/v1/language-models", {
    headers: { Authorization: `Bearer ${apiKey}` },
  });
  const body = await readProviderJson(response);
  const parsed = XaiLanguageModelsResponse.safeParse(body);
  if (!parsed.success) throw new ByokModelCatalogError("PROVIDER_CATALOG_INVALID");
  const sorted = parsed.data.models
    .map(({ id }) => ({ modelId: id, displayName: id, lifecycle: "unknown" as const }))
    .sort((a, b) => compareStable(a.modelId, b.modelId));
  return { models: sorted.slice(0, MAX_MODELS), truncated: sorted.length > MAX_MODELS };
}

async function listCohereModels(apiKey: string): Promise<CatalogResult> {
  const models = new Map<string, ByokProviderListedModel>();
  let pageToken: string | undefined;
  let truncated = false;
  const seenTokens = new Set<string>();

  for (let page = 0; page < MAX_ANTHROPIC_PAGES; page += 1) {
    const url = new URL("https://api.cohere.com/v1/models");
    url.searchParams.set("endpoint", "chat");
    url.searchParams.set("page_size", String(ANTHROPIC_PAGE_SIZE));
    if (pageToken) url.searchParams.set("page_token", pageToken);
    const response = await providerFetch(url, {
      headers: { Authorization: `Bearer ${apiKey}` },
    });
    const body = await readProviderJson(response);
    const parsed = CohereModelsResponse.safeParse(body);
    if (!parsed.success) throw new ByokModelCatalogError("PROVIDER_CATALOG_INVALID");
    for (const model of parsed.data.models) {
      addUniqueModel(models, {
        modelId: model.name,
        displayName: model.name,
        lifecycle: model.is_deprecated ? "deprecated" : "active",
      });
    }
    const nextToken = parsed.data.next_page_token;
    if (!nextToken) break;
    if (seenTokens.has(nextToken)) throw new ByokModelCatalogError("PROVIDER_CATALOG_INVALID");
    if (page === MAX_ANTHROPIC_PAGES - 1 || models.size >= MAX_MODELS) {
      truncated = true;
      break;
    }
    seenTokens.add(nextToken);
    pageToken = nextToken;
  }
  const sorted = [...models.values()].sort((a, b) => compareStable(a.modelId, b.modelId));
  return { models: sorted.slice(0, MAX_MODELS), truncated: truncated || sorted.length > MAX_MODELS };
}

async function listGroqModels(apiKey: string): Promise<CatalogResult> {
  const response = await providerFetch("https://api.groq.com/openai/v1/models", {
    headers: { Authorization: `Bearer ${apiKey}` },
  });
  const body = await readProviderJson(response);
  const parsed = GroqModelsResponse.safeParse(body);
  if (!parsed.success) throw new ByokModelCatalogError("PROVIDER_CATALOG_INVALID");
  const sorted = parsed.data.data
    .map(({ id, active }) => ({ modelId: id, displayName: id, lifecycle: active === true ? "active" as const : "unknown" as const }))
    .sort((a, b) => compareStable(a.modelId, b.modelId));
  return { models: sorted.slice(0, MAX_MODELS), truncated: sorted.length > MAX_MODELS };
}

async function listMistralModels(apiKey: string): Promise<CatalogResult> {
  const response = await providerFetch("https://api.mistral.ai/v1/models", {
    headers: { Authorization: `Bearer ${apiKey}` },
  });
  const body = await readProviderJson(response);
  const parsed = MistralModelsResponse.safeParse(body);
  if (!parsed.success) throw new ByokModelCatalogError("PROVIDER_CATALOG_INVALID");
  const sorted = parsed.data.data
    .map(({ id, name, deprecation }) => ({ modelId: id, displayName: name ?? id, lifecycle: deprecation ? "deprecated" as const : "unknown" as const }))
    .sort((a, b) => compareStable(a.modelId, b.modelId));
  return { models: sorted.slice(0, MAX_MODELS), truncated: sorted.length > MAX_MODELS };
}

async function listDeepSeekModels(apiKey: string): Promise<CatalogResult> {
  const response = await providerFetch("https://api.deepseek.com/models", {
    headers: { Authorization: `Bearer ${apiKey}` },
  });
  const body = await readProviderJson(response);
  const parsed = OpenAiModelsResponse.safeParse(body);
  if (!parsed.success) throw new ByokModelCatalogError("PROVIDER_CATALOG_INVALID");
  const sorted = parsed.data.data
    .map(({ id }) => ({ modelId: id, displayName: id, lifecycle: "unknown" as const }))
    .sort((a, b) => compareStable(a.modelId, b.modelId));
  return { models: sorted.slice(0, MAX_MODELS), truncated: sorted.length > MAX_MODELS };
}

async function listCerebrasModels(apiKey: string): Promise<CatalogResult> {
  const response = await providerFetch("https://api.cerebras.ai/v1/models", {
    headers: { Authorization: `Bearer ${apiKey}` },
  });
  const body = await readProviderJson(response);
  const parsed = OpenAiModelsResponse.safeParse(body);
  if (!parsed.success) throw new ByokModelCatalogError("PROVIDER_CATALOG_INVALID");
  const sorted = parsed.data.data
    .map(({ id }) => ({ modelId: id, displayName: id, lifecycle: "unknown" as const }))
    .sort((a, b) => compareStable(a.modelId, b.modelId));
  return { models: sorted.slice(0, MAX_MODELS), truncated: sorted.length > MAX_MODELS };
}

async function listFireworksModels(apiKey: string): Promise<CatalogResult> {
  const models = new Map<string, ByokProviderListedModel>();
  const seenTokens = new Set<string>();
  let pageToken: string | undefined;
  let truncated = false;

  for (let page = 0; page < MAX_FIREWORKS_PAGES; page += 1) {
    const url = new URL("https://api.fireworks.ai/v1/accounts/fireworks/models");
    url.searchParams.set("pageSize", String(FIREWORKS_PAGE_SIZE));
    if (pageToken) url.searchParams.set("pageToken", pageToken);
    const response = await providerFetch(url, {
      headers: { Authorization: `Bearer ${apiKey}` },
    });
    const body = await readProviderJson(response);
    const parsed = FireworksModelsResponse.safeParse(body);
    if (!parsed.success) throw new ByokModelCatalogError("PROVIDER_CATALOG_INVALID");

    for (const model of parsed.data.models) {
      // Only public, serverless conversational models are relevant to this
      // shared Fireworks account catalog. This remains discovery, not route approval.
      if (model.public !== true || model.supportsServerless !== true || !model.conversationConfig) continue;
      addUniqueModel(models, {
        modelId: model.name,
        displayName: model.displayName ?? model.name,
        lifecycle: model.deprecationDate ? "deprecated" : model.state === "READY" ? "active" : "unknown",
      });
    }

    const nextToken = parsed.data.nextPageToken;
    if (!nextToken) break;
    if (seenTokens.has(nextToken)) throw new ByokModelCatalogError("PROVIDER_CATALOG_INVALID");
    if (page === MAX_FIREWORKS_PAGES - 1 || models.size >= MAX_MODELS) {
      truncated = true;
      break;
    }
    seenTokens.add(nextToken);
    pageToken = nextToken;
  }

  const sorted = [...models.values()].sort((a, b) => compareStable(a.modelId, b.modelId));
  return { models: sorted.slice(0, MAX_MODELS), truncated: truncated || sorted.length > MAX_MODELS };
}

async function listGeminiModels(apiKey: string): Promise<CatalogResult> {
  const models = new Map<string, ByokProviderListedModel>();
  let pageToken: string | undefined;
  let truncated = false;
  const seenTokens = new Set<string>();
  for (let page = 0; page < MAX_ANTHROPIC_PAGES; page += 1) {
    const url = new URL("https://generativelanguage.googleapis.com/v1beta/models");
    url.searchParams.set("pageSize", String(ANTHROPIC_PAGE_SIZE));
    if (pageToken) url.searchParams.set("pageToken", pageToken);
    const response = await providerFetch(url, { headers: { "x-goog-api-key": apiKey } }, true);
    const body = await readProviderJson(response);
    const parsed = GeminiModelsResponse.safeParse(body);
    if (!parsed.success) throw new ByokModelCatalogError("PROVIDER_CATALOG_INVALID");
    for (const model of parsed.data.models) {
      if (model.supportedGenerationMethods && !model.supportedGenerationMethods.includes("generateContent")) continue;
      const modelId = model.baseModelId ?? model.name.replace(/^models\//u, "");
      addUniqueModel(models, { modelId, displayName: model.displayName ?? modelId, lifecycle: "unknown" });
    }
    const nextToken = parsed.data.nextPageToken;
    if (!nextToken) break;
    if (seenTokens.has(nextToken)) throw new ByokModelCatalogError("PROVIDER_CATALOG_INVALID");
    if (page === MAX_ANTHROPIC_PAGES - 1 || models.size >= MAX_MODELS) { truncated = true; break; }
    seenTokens.add(nextToken);
    pageToken = nextToken;
  }
  const sorted = [...models.values()].sort((a, b) => compareStable(a.modelId, b.modelId));
  return { models: sorted.slice(0, MAX_MODELS), truncated: truncated || sorted.length > MAX_MODELS };
}

async function providerFetch(url: URL | string, init: RequestInit, googleKeyValidation = false): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(url, {
      ...init,
      method: "GET",
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: { Accept: "application/json", ...init.headers },
    });
  } catch {
    throw new ByokModelCatalogError("PROVIDER_CATALOG_UNAVAILABLE");
  }
  if (response.status === 401 || response.status === 403 || response.status === 498) {
    await discardProviderResponseBody(response);
    throw new ByokModelCatalogError("PROVIDER_KEY_REJECTED");
  }
  if (googleKeyValidation && response.status === 400) {
    const parsed = GeminiErrorResponse.safeParse(await readProviderJson(response));
    throw new ByokModelCatalogError(parsed.success && parsed.data.error.status === "API_KEY_INVALID"
      ? "PROVIDER_KEY_REJECTED" : "PROVIDER_CATALOG_UNAVAILABLE");
  }
  if (response.status === 429) {
    await discardProviderResponseBody(response);
    throw new ByokModelCatalogError("PROVIDER_RATE_LIMITED");
  }
  if (!response.ok) {
    await discardProviderResponseBody(response);
    throw new ByokModelCatalogError("PROVIDER_CATALOG_UNAVAILABLE");
  }
  return response;
}

async function discardProviderResponseBody(response: Response): Promise<void> {
  try { await response.body?.cancel(); }
  catch { /* Error response content is intentionally discarded. */ }
}

async function readProviderJson(response: Response): Promise<unknown> {
  if (!response.body) throw new ByokModelCatalogError("PROVIDER_CATALOG_INVALID");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_PROVIDER_BODY_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new ByokModelCatalogError("PROVIDER_CATALOG_INVALID");
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof ByokModelCatalogError) throw error;
    throw new ByokModelCatalogError("PROVIDER_CATALOG_UNAVAILABLE");
  }
  try {
    return JSON.parse(Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString("utf8")) as unknown;
  } catch {
    throw new ByokModelCatalogError("PROVIDER_CATALOG_INVALID");
  }
}
