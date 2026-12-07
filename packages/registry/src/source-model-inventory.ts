import { createHash } from "node:crypto";
import { digestJson } from "@noitra/admission";
import { z } from "zod";
import { RegistrySourceManifestV1 } from "@noitra/contracts/v1";
import { RegistryCapturedSourcePageMetadataV1 } from "./source-capture.js";

const MAX_PAGES = 50;
const MAX_CAPTURE_BYTES = 20 * 1024 * 1024;
const MAX_MODELS = 50_000;
const MAX_EVIDENCE_PER_MODEL = 8;
const GROQ_PUBLIC_MODELS_SOURCE_KEY = "groq.public-models";
const GROQ_PUBLIC_MODELS_RESPONSE_SCHEMA = "groq.public-models.html.v1";
const GROQ_PUBLIC_MODEL_FACTS_SOURCE_KEY = "groq.public-model-facts";
const GROQ_PUBLIC_MODEL_FACTS_RESPONSE_SCHEMA = "groq.public-model-facts.html.v1";
const ProviderModelId = z.string().min(1).max(512)
  .refine((value) => !/[\u0000-\u0020\u007f]/u.test(value), "Model IDs cannot contain whitespace or control characters.");
const ProviderModelDisplayName = z.string().min(1).max(256)
  .refine((value) => value.trim().length > 0 && !/[\u0000-\u001f\u007f]/u.test(value),
    "Display names cannot be empty or contain control characters.");

const OpenAiModelsV1 = z.object({
  data: z.array(z.object({ id: ProviderModelId })).max(10_000),
});
const AnthropicModelsV1 = z.object({
  data: z.array(z.object({
    id: ProviderModelId,
    display_name: ProviderModelDisplayName.optional(),
    lifecycle: z.enum(["active", "deprecated", "retired"]).optional(),
  })).max(10_000),
});
const GeminiModelsV1 = z.object({
  models: z.array(z.object({
    name: ProviderModelId,
    baseModelId: ProviderModelId.optional(),
    displayName: ProviderModelDisplayName.optional(),
    supportedGenerationMethods: z.array(z.string().max(128)).max(64).optional(),
  })).max(10_000),
});
const CohereModelsV1 = z.object({
  models: z.array(z.object({ name: ProviderModelId, is_deprecated: z.boolean().optional() })).max(10_000),
});
const GroqModelsV1 = z.object({
  data: z.array(z.object({ id: ProviderModelId, active: z.boolean().optional() })).max(10_000),
});
const MistralModelsV1 = z.object({
  data: z.array(z.object({
    id: ProviderModelId, name: ProviderModelDisplayName.nullable().optional(),
    deprecation: z.string().nullable().optional(),
  })).max(10_000),
});
const XaiModelsV1 = z.object({
  models: z.array(z.object({ id: ProviderModelId })).max(10_000),
});
const FireworksModelsV1 = z.object({
  models: z.array(z.object({
    name: ProviderModelId, displayName: ProviderModelDisplayName.optional(),
    public: z.boolean().optional(), supportsServerless: z.boolean().optional(),
    conversationConfig: z.object({}).passthrough().nullable().optional(),
    state: z.string().max(128).optional(),
    deprecationDate: z.object({ year: z.number().int(), month: z.number().int(), day: z.number().int() }).nullable().optional(),
  })).max(10_000),
});
const OpenRouterModelsV1 = z.object({
  data: z.array(z.object({ id: ProviderModelId, name: ProviderModelDisplayName.optional() })).max(10_000),
});
const OpenRouterRouteFactPriceV1 = z.record(
  z.string().regex(/^[a-z][a-z0-9._:-]{0,63}$/u), z.unknown(),
).refine((value) => Object.keys(value).length <= 64
  && new TextEncoder().encode(JSON.stringify(value)).byteLength <= 8_192);
const OpenRouterRouteFactShapeV1 = z.object({
  id: ProviderModelId,
  name: ProviderModelDisplayName.optional(),
  context_length: z.number().int().positive().max(10_000_000).optional(),
  architecture: z.object({
    input_modalities: z.array(z.string().min(1).max(64)).max(32).optional(),
    output_modalities: z.array(z.string().min(1).max(64)).max(32).optional(),
    tokenizer: z.string().min(1).max(128).nullable().optional(),
  }).passthrough().optional(),
  pricing: OpenRouterRouteFactPriceV1.nullable().optional(),
  supported_parameters: z.array(z.string().min(1).max(128)).max(256).optional(),
  endpoints: z.array(z.string().regex(/^\/[A-Za-z0-9._~!$&'()*+,;=:@%/-]*$/u)).max(32).optional(),
  top_provider: z.object({
    context_length: z.number().int().positive().max(10_000_000).nullable().optional(),
    max_completion_tokens: z.number().int().positive().max(10_000_000).nullable().optional(),
    is_moderated: z.boolean().nullable().optional(),
  }).passthrough().optional(),
}).passthrough();
const OpenRouterRouteFactsResponseV1 = z.object({ data: z.array(OpenRouterRouteFactShapeV1).max(10_000) }).passthrough();
const DeepSeekModelsV1 = OpenAiModelsV1;
const CerebrasModelsV1 = OpenAiModelsV1;

const ParserRegistry = {
  "openai.models.v1": { providerKey: "openai", parse: parseOpenAi },
  "anthropic.models.v1": { providerKey: "anthropic", parse: parseAnthropic },
  "google.gemini.models.v1": { providerKey: "google", parse: parseGemini },
  "cohere.models.v1": { providerKey: "cohere", parse: parseCohere },
  "groq.models.v1": { providerKey: "groq", parse: parseGroq },
  [GROQ_PUBLIC_MODELS_RESPONSE_SCHEMA]: { providerKey: "groq", parse: parseGroqPublicModelsHtml },
  "mistral.models.v1": { providerKey: "mistral", parse: parseMistral },
  "xai.language-models.v1": { providerKey: "xai", parse: parseXai },
  "fireworks.models.v1": { providerKey: "fireworks", parse: parseFireworks },
  "deepseek.models.v1": { providerKey: "deepseek", parse: parseDeepSeek },
  "cerebras.models.v1": { providerKey: "cerebras", parse: parseCerebras },
  "openrouter.models.v1": { providerKey: "openrouter", parse: parseOpenRouter },
  "openrouter.route-facts.v1": { providerKey: "openrouter", parse: parseOpenRouter },
} as const;

export type RegistryModelLifecycleCandidateV1 = "active" | "deprecated" | "retired" | "unknown";

/**
 * A parsed inventory fact remains a review candidate. It does not prove a
 * request surface, deployment revision, capability, tariff, endpoint, or route.
 */
export const RegistryModelInventoryCandidateV1 = z.strictObject({
  schemaVersion: z.literal(1),
  providerKey: z.string().min(1).max(128),
  sourceManifestId: z.uuid(),
  sourceKey: z.string().min(1).max(128),
  sourceScopeDigest: z.string().regex(/^[0-9a-f]{64}$/u),
  parserRevision: z.string().min(1).max(128),
  modelId: ProviderModelId,
  displayName: ProviderModelDisplayName,
  lifecycle: z.enum(["active", "deprecated", "retired", "unknown"]),
  evidence: z.array(z.strictObject({
    observationId: z.uuid(),
    responseDigest: z.string().regex(/^[0-9a-f]{64}$/u),
    verifiedUri: z.url(),
    fetchedAtUtc: z.iso.datetime(),
  })).min(1).max(MAX_PAGES),
  disposition: z.literal("candidate_only"),
});

export type RegistryModelInventoryCandidate = z.infer<typeof RegistryModelInventoryCandidateV1>;

export const RegistryGroqModelFactsCandidateV1 = z.strictObject({
  schemaVersion: z.literal(1),
  providerKey: z.literal("groq"),
  sourceManifestId: z.uuid(),
  sourceKey: z.literal("groq.public-model-facts"),
  sourceScopeDigest: z.string().regex(/^[0-9a-f]{64}$/u),
  parserRevision: z.literal("groq.public-model-facts.html.v1"),
  modelId: ProviderModelId,
  displayName: ProviderModelDisplayName,
  publicDocumentationClaims: z.strictObject({
    inputUsdPerMillionTokens: z.string().regex(/^(0|[1-9][0-9]*)(\.[0-9]{1,12})?$/u),
    cachedInputUsdPerMillionTokens: z.string().regex(/^(0|[1-9][0-9]*)(\.[0-9]{1,12})?$/u).nullable(),
    outputUsdPerMillionTokens: z.string().regex(/^(0|[1-9][0-9]*)(\.[0-9]{1,12})?$/u),
    contextWindowTokens: z.number().int().positive().max(10_000_000),
    maxOutputTokens: z.number().int().positive().max(10_000_000),
    currency: z.literal("USD"),
  }),
  evidence: z.array(z.strictObject({
    observationId: z.uuid(),
    responseDigest: z.string().regex(/^[0-9a-f]{64}$/u),
    verifiedUri: z.url(),
    fetchedAtUtc: z.iso.datetime(),
  })).length(1),
  disposition: z.literal("candidate_only_no_route_authority"),
});
export type RegistryGroqModelFactsCandidate = z.infer<typeof RegistryGroqModelFactsCandidateV1>;

export type RegistryGroqModelFactsParseErrorCodeV1 =
  | "MANIFEST_INVALID" | "PROVIDER_BINDING_MISMATCH" | "CAPTURE_SET_INCOMPLETE"
  | "CAPTURE_DIGEST_MISMATCH" | "CAPTURE_HTML_INVALID" | "CAPTURE_SCHEMA_INVALID";
export class RegistryGroqModelFactsParseErrorV1 extends Error {
  constructor(readonly code: RegistryGroqModelFactsParseErrorCodeV1) {
    super(code);
    this.name = "RegistryGroqModelFactsParseErrorV1";
  }
}

/**
 * Parse the exact public Groq model detail page into a source-bound candidate.
 * These claims remain unreviewed and cannot be used as executable route facts.
 */
export function parseRegistryGroqModelFactsCaptureV1(input: {
  manifest: unknown;
  expectedProviderId: string;
  pages: CapturedPage[];
}): RegistryGroqModelFactsCandidate {
  const parsed = RegistrySourceManifestV1.safeParse(input.manifest);
  if (!parsed.success || parsed.data.approvalState !== "approved" || parsed.data.credentialRole !== null) {
    throw new RegistryGroqModelFactsParseErrorV1("MANIFEST_INVALID");
  }
  const manifest = parsed.data;
  const { manifestDigest, ...manifestBody } = manifest;
  const modelPagePath = manifest.paths[0] ?? "";
  const modelIdFromPath = modelPagePath.startsWith("/docs/model/") ? modelPagePath.slice("/docs/model/".length) : "";
  if (digestJson(manifestBody) !== manifestDigest || manifest.sourceKey !== GROQ_PUBLIC_MODEL_FACTS_SOURCE_KEY
    || manifest.responseSchemaRevision !== GROQ_PUBLIC_MODEL_FACTS_RESPONSE_SCHEMA || manifest.host !== "console.groq.com"
    || manifest.paths.length !== 1 || !ProviderModelId.safeParse(modelIdFromPath).success
    || modelIdFromPath.includes("\\") || modelIdFromPath.includes("?") || modelIdFromPath.includes("#")
    || modelIdFromPath.split("/").some((part) => part === "." || part === "..")
    || manifest.pagination.kind !== "none" || manifest.maxPages !== 1) {
    throw new RegistryGroqModelFactsParseErrorV1("MANIFEST_INVALID");
  }
  if (manifest.providerId !== input.expectedProviderId) throw new RegistryGroqModelFactsParseErrorV1("PROVIDER_BINDING_MISMATCH");
  if (!Array.isArray(input.pages) || input.pages.length !== 1) throw new RegistryGroqModelFactsParseErrorV1("CAPTURE_SET_INCOMPLETE");
  const page = input.pages[0]!;
  const metadata = RegistryCapturedSourcePageMetadataV1.safeParse(page.metadata);
  if (!metadata.success || metadata.data.providerId !== manifest.providerId || metadata.data.sourceManifestId !== manifest.id
    || metadata.data.sourceKey !== manifest.sourceKey || metadata.data.sourceScopeDigest !== manifest.coverageScopeDigest
    || metadata.data.pageIndex !== 0 || metadata.data.requestCursorDigest !== null || metadata.data.nextCursorDigest !== null
    || metadata.data.responseSchemaRevision !== manifest.responseSchemaRevision
    || metadata.data.verifiedUri !== `https://${manifest.host}${manifest.paths[0]}`
    || metadata.data.decodedByteLength !== page.bodyBytes.byteLength || digest(page.bodyBytes) !== metadata.data.responseDigest
    || !z.uuid().safeParse(page.observationId).success) {
    throw new RegistryGroqModelFactsParseErrorV1("CAPTURE_DIGEST_MISMATCH");
  }
  let html: string;
  try { html = new TextDecoder("utf-8", { fatal: true }).decode(page.bodyBytes); }
  catch { throw new RegistryGroqModelFactsParseErrorV1("CAPTURE_HTML_INVALID"); }
  const modelId = manifest.paths[0]!.slice("/docs/model/".length);
  const displayName = extractGroqModelTitle(html);
  const pricingText = extractGroqDocumentationSection(html, "PRICING");
  const limitsText = extractGroqDocumentationSection(html, "LIMITS");
  const prices = pricingText ? parseGroqPublicPrices(pricingText) : null;
  const limits = limitsText ? parseGroqPublicLimits(limitsText) : null;
  if (!ProviderModelId.safeParse(modelId).success || !displayName || !prices || !limits) {
    throw new RegistryGroqModelFactsParseErrorV1("CAPTURE_SCHEMA_INVALID");
  }
  const result = RegistryGroqModelFactsCandidateV1.safeParse({
    schemaVersion: 1,
    providerKey: "groq",
    sourceManifestId: manifest.id,
    sourceKey: manifest.sourceKey,
    sourceScopeDigest: manifest.coverageScopeDigest,
    parserRevision: manifest.responseSchemaRevision,
    modelId,
    displayName,
    publicDocumentationClaims: { ...prices, ...limits, currency: "USD" },
    evidence: [{ observationId: page.observationId, responseDigest: metadata.data.responseDigest,
      verifiedUri: metadata.data.verifiedUri, fetchedAtUtc: metadata.data.fetchedAtUtc }],
    disposition: "candidate_only_no_route_authority",
  });
  if (!result.success) throw new RegistryGroqModelFactsParseErrorV1("CAPTURE_SCHEMA_INVALID");
  return result.data;
}

const OpenRouterModelExecutionFactsV1 = z.strictObject({
  providerContextLengthTokens: z.number().int().positive().max(10_000_000).nullable(),
  topProviderContextLengthTokens: z.number().int().positive().max(10_000_000).nullable(),
  topProviderMaxCompletionTokens: z.number().int().positive().max(10_000_000).nullable(),
  inputModalities: z.array(z.string().min(1).max(64)).max(32).nullable(),
  outputModalities: z.array(z.string().min(1).max(64)).max(32).nullable(),
  rawPricingValues: OpenRouterRouteFactPriceV1.nullable(),
  supportedParameters: z.array(z.string().min(1).max(128)).max(256).nullable(),
  endpointPaths: z.array(z.string().regex(/^\/[A-Za-z0-9._~!$&'()*+,;=:@%/-]*$/u)).max(32).nullable(),
  tokenizer: z.string().min(1).max(128).nullable(),
  topProviderModerated: z.boolean().nullable(),
});

export const RegistryOpenRouterRouteFactCandidateV1 = z.strictObject({
  schemaVersion: z.literal(1),
  providerKey: z.literal("openrouter"),
  sourceManifestId: z.uuid(),
  sourceKey: z.literal("openrouter.public-route-facts"),
  sourceScopeDigest: z.string().regex(/^[0-9a-f]{64}$/u),
  parserRevision: z.literal("openrouter.route-facts.v1"),
  modelId: ProviderModelId,
  displayName: ProviderModelDisplayName,
  facts: OpenRouterModelExecutionFactsV1,
  evidence: z.array(z.strictObject({
    observationId: z.uuid(),
    responseDigest: z.string().regex(/^[0-9a-f]{64}$/u),
    verifiedUri: z.url(),
    fetchedAtUtc: z.iso.datetime(),
  })).min(1).max(8),
  disposition: z.literal("candidate_only_no_route_authority"),
});
export type RegistryOpenRouterRouteFactCandidate = z.infer<typeof RegistryOpenRouterRouteFactCandidateV1>;

export type RegistryOpenRouterRouteFactParseErrorCodeV1 =
  | "MANIFEST_INVALID" | "PROVIDER_BINDING_MISMATCH" | "SOURCE_SCOPE_MISMATCH"
  | "CAPTURE_SET_INCOMPLETE" | "CAPTURE_DIGEST_MISMATCH" | "CAPTURE_JSON_INVALID"
  | "CAPTURE_SCHEMA_INVALID" | "MODEL_ID_CONFLICT" | "MODEL_INVENTORY_EMPTY";

export class RegistryOpenRouterRouteFactParseErrorV1 extends Error {
  constructor(readonly code: RegistryOpenRouterRouteFactParseErrorCodeV1) {
    super(code);
    this.name = "RegistryOpenRouterRouteFactParseErrorV1";
  }
}

export type RegistryModelInventoryParseErrorCodeV1 =
  | "MANIFEST_INVALID" | "PARSER_REVISION_UNSUPPORTED" | "PROVIDER_BINDING_MISMATCH"
  | "CAPTURE_SET_INCOMPLETE" | "CAPTURE_DIGEST_MISMATCH" | "CAPTURE_JSON_INVALID" | "CAPTURE_HTML_INVALID"
  | "CAPTURE_SCHEMA_INVALID" | "MODEL_ID_CONFLICT" | "MODEL_INVENTORY_EMPTY" | "MODEL_LIMIT_EXCEEDED";

export class RegistryModelInventoryParseErrorV1 extends Error {
  constructor(readonly code: RegistryModelInventoryParseErrorCodeV1) {
    super(code);
    this.name = "RegistryModelInventoryParseErrorV1";
  }
}

export function supportsRegistryModelInventoryParserV1(revision: string): boolean {
  return Object.hasOwn(ParserRegistry, revision);
}

export function supportsRegistryGroqModelFactsParserV1(revision: string): boolean {
  return revision === GROQ_PUBLIC_MODEL_FACTS_RESPONSE_SCHEMA;
}

type CapturedPage = {
  metadata: unknown;
  observationId: string;
  bodyBytes: Uint8Array;
};

/**
 * Parse a complete, already persisted structured inventory capture. The
 * caller supplies the provider key from the trusted registry row, not from
 * source JSON. Cursor and byte coverage are rechecked before parsing. Output
 * is suitable for review queues only; never use it as an executable route.
 */
export function parseRegistryModelInventoryCaptureV1(input: {
  manifest: unknown;
  expectedProviderId: string;
  pages: CapturedPage[];
}): RegistryModelInventoryCandidate[] {
  const manifestResult = RegistrySourceManifestV1.safeParse(input.manifest);
  if (!manifestResult.success || manifestResult.data.approvalState !== "approved"
    || manifestResult.data.credentialRole !== null) {
    throw new RegistryModelInventoryParseErrorV1("MANIFEST_INVALID");
  }
  const manifest = manifestResult.data;
  const { manifestDigest, ...manifestBody } = manifest;
  if (digestJson(manifestBody) !== manifestDigest || new Set(manifest.paths).size !== manifest.paths.length) {
    throw new RegistryModelInventoryParseErrorV1("MANIFEST_INVALID");
  }
  const registration = ParserRegistry[manifest.responseSchemaRevision as keyof typeof ParserRegistry];
  if (!registration) throw new RegistryModelInventoryParseErrorV1("PARSER_REVISION_UNSUPPORTED");
  if (manifest.responseSchemaRevision === GROQ_PUBLIC_MODELS_RESPONSE_SCHEMA
    && (manifest.sourceKey !== GROQ_PUBLIC_MODELS_SOURCE_KEY || manifest.host !== "console.groq.com"
      || manifest.paths.length !== 1 || manifest.paths[0] !== "/docs/models"
      || manifest.pagination.kind !== "none" || manifest.maxPages !== 1)) {
    throw new RegistryModelInventoryParseErrorV1("MANIFEST_INVALID");
  }
  if (manifest.providerId !== input.expectedProviderId) {
    throw new RegistryModelInventoryParseErrorV1("PROVIDER_BINDING_MISMATCH");
  }
  if (!Array.isArray(input.pages) || input.pages.length < 1 || input.pages.length > MAX_PAGES) {
    throw new RegistryModelInventoryParseErrorV1("CAPTURE_SET_INCOMPLETE");
  }

  const parsedPages = input.pages.map((page) => {
    const metadata = RegistryCapturedSourcePageMetadataV1.safeParse(page.metadata);
    if (!metadata.success || metadata.data.providerId !== manifest.providerId
      || metadata.data.sourceManifestId !== manifest.id || metadata.data.sourceKey !== manifest.sourceKey
      || metadata.data.sourceScopeDigest !== manifest.coverageScopeDigest
      || metadata.data.responseSchemaRevision !== manifest.responseSchemaRevision
      || metadata.data.decodedByteLength !== page.bodyBytes.byteLength
      || digest(page.bodyBytes) !== metadata.data.responseDigest || !z.uuid().safeParse(page.observationId).success) {
      throw new RegistryModelInventoryParseErrorV1("CAPTURE_DIGEST_MISMATCH");
    }
    return { metadata: metadata.data, observationId: page.observationId, bodyBytes: page.bodyBytes };
  }).sort((a, b) => a.metadata.pageIndex - b.metadata.pageIndex);

  const totalBytes = parsedPages.reduce((sum, page) => sum + page.bodyBytes.byteLength, 0);
  if (totalBytes > MAX_CAPTURE_BYTES || parsedPages.some((page, index) => page.metadata.pageIndex !== index)
    || new Set(parsedPages.map((page) => page.observationId)).size !== parsedPages.length) {
    throw new RegistryModelInventoryParseErrorV1("CAPTURE_SET_INCOMPLETE");
  }
  if (!hasCompleteCursorChains(parsedPages, manifest.paths)) {
    throw new RegistryModelInventoryParseErrorV1("CAPTURE_SET_INCOMPLETE");
  }

  const records = new Map<string, RegistryModelInventoryCandidate>();
  let parsedModelCount = 0;
  for (const page of parsedPages) {
    let body: unknown;
    if (manifest.responseSchemaRevision === GROQ_PUBLIC_MODELS_RESPONSE_SCHEMA) {
      if (manifest.sourceKey !== GROQ_PUBLIC_MODELS_SOURCE_KEY || manifest.host !== "console.groq.com"
        || manifest.paths.length !== 1 || manifest.paths[0] !== "/docs/models"
        || manifest.pagination.kind !== "none" || manifest.maxPages !== 1 || parsedPages.length !== 1) {
        throw new RegistryModelInventoryParseErrorV1("MANIFEST_INVALID");
      }
      try { body = new TextDecoder("utf-8", { fatal: true }).decode(page.bodyBytes); }
      catch { throw new RegistryModelInventoryParseErrorV1("CAPTURE_HTML_INVALID"); }
    } else {
      try { body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(page.bodyBytes)) as unknown; }
      catch { throw new RegistryModelInventoryParseErrorV1("CAPTURE_JSON_INVALID"); }
    }
    const parser = registration.parse as (value: unknown) => ProviderModelIdentityCandidate[] | null;
    const models = parser(body);
    if (!models) throw new RegistryModelInventoryParseErrorV1("CAPTURE_SCHEMA_INVALID");
    parsedModelCount += models.length;
    if (parsedModelCount > MAX_MODELS) throw new RegistryModelInventoryParseErrorV1("MODEL_LIMIT_EXCEEDED");
    for (const model of models) {
      const prior = records.get(model.id);
      const evidence = { observationId: page.observationId, responseDigest: page.metadata.responseDigest,
        verifiedUri: page.metadata.verifiedUri, fetchedAtUtc: page.metadata.fetchedAtUtc };
      if (prior) {
        if (prior.displayName !== model.displayName || prior.lifecycle !== model.lifecycle) {
          throw new RegistryModelInventoryParseErrorV1("MODEL_ID_CONFLICT");
        }
        if (prior.evidence.length < MAX_EVIDENCE_PER_MODEL
          && !prior.evidence.some((item) => item.observationId === evidence.observationId)) prior.evidence.push(evidence);
        continue;
      }
      records.set(model.id, {
        schemaVersion: 1, providerKey: registration.providerKey, sourceManifestId: manifest.id,
        sourceKey: manifest.sourceKey, sourceScopeDigest: manifest.coverageScopeDigest,
        parserRevision: manifest.responseSchemaRevision, modelId: model.id,
        displayName: model.displayName, lifecycle: model.lifecycle, evidence: [evidence], disposition: "candidate_only",
      });
    }
  }
  if (records.size === 0) throw new RegistryModelInventoryParseErrorV1("MODEL_INVENTORY_EMPTY");
  const output = [...records.values()].sort((a, b) => a.modelId.localeCompare(b.modelId));
  const validated = z.array(RegistryModelInventoryCandidateV1).safeParse(output);
  if (!validated.success) throw new RegistryModelInventoryParseErrorV1("CAPTURE_SCHEMA_INVALID");
  return validated.data;
}

/**
 * Parse an explicitly reviewed OpenRouter metadata source into evidence-bound
 * facts for human review. The output is not a deployment or a route and must
 * never be passed directly to route selection or provider dispatch.
 */
export function parseRegistryOpenRouterRouteFactsCaptureV1(input: {
  manifest: unknown;
  expectedProviderId: string;
  pages: CapturedPage[];
}): RegistryOpenRouterRouteFactCandidate[] {
  const parsedManifest = RegistrySourceManifestV1.safeParse(input.manifest);
  if (!parsedManifest.success || parsedManifest.data.approvalState !== "approved"
    || parsedManifest.data.credentialRole !== null) {
    throw new RegistryOpenRouterRouteFactParseErrorV1("MANIFEST_INVALID");
  }
  const manifest = parsedManifest.data;
  const { manifestDigest, ...manifestBody } = manifest;
  if (digestJson(manifestBody) !== manifestDigest) {
    throw new RegistryOpenRouterRouteFactParseErrorV1("MANIFEST_INVALID");
  }
  if (manifest.providerId !== input.expectedProviderId) {
    throw new RegistryOpenRouterRouteFactParseErrorV1("PROVIDER_BINDING_MISMATCH");
  }
  if (manifest.sourceKey !== "openrouter.public-route-facts"
    || manifest.responseSchemaRevision !== "openrouter.route-facts.v1"
    || manifest.host !== "openrouter.ai" || manifest.paths.length !== 1
    || manifest.paths[0] !== "/api/v1/models" || manifest.pagination.kind !== "none"
    || manifest.maxPages !== 1 || manifest.maxDecodedBytes > 5_242_880) {
    throw new RegistryOpenRouterRouteFactParseErrorV1("SOURCE_SCOPE_MISMATCH");
  }
  if (!Array.isArray(input.pages) || input.pages.length !== 1) {
    throw new RegistryOpenRouterRouteFactParseErrorV1("CAPTURE_SET_INCOMPLETE");
  }
  const page = input.pages[0]!;
  const metadata = RegistryCapturedSourcePageMetadataV1.safeParse(page.metadata);
  if (!metadata.success || metadata.data.providerId !== manifest.providerId
    || metadata.data.sourceManifestId !== manifest.id || metadata.data.sourceKey !== manifest.sourceKey
    || metadata.data.sourceScopeDigest !== manifest.coverageScopeDigest
    || metadata.data.responseSchemaRevision !== manifest.responseSchemaRevision
    || metadata.data.pageIndex !== 0 || metadata.data.decodedByteLength !== page.bodyBytes.byteLength
    || page.bodyBytes.byteLength > 5_242_880 || digest(page.bodyBytes) !== metadata.data.responseDigest
    || !z.uuid().safeParse(page.observationId).success) {
    throw new RegistryOpenRouterRouteFactParseErrorV1("CAPTURE_DIGEST_MISMATCH");
  }
  const verifiedUrl = new URL(metadata.data.verifiedUri);
  if (verifiedUrl.protocol !== "https:" || verifiedUrl.hostname !== "openrouter.ai"
    || verifiedUrl.pathname !== "/api/v1/models" || verifiedUrl.search || verifiedUrl.hash) {
    throw new RegistryOpenRouterRouteFactParseErrorV1("SOURCE_SCOPE_MISMATCH");
  }

  let body: unknown;
  try { body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(page.bodyBytes)) as unknown; }
  catch { throw new RegistryOpenRouterRouteFactParseErrorV1("CAPTURE_JSON_INVALID"); }
  const parsedBody = OpenRouterRouteFactsResponseV1.safeParse(body);
  if (!parsedBody.success) throw new RegistryOpenRouterRouteFactParseErrorV1("CAPTURE_SCHEMA_INVALID");

  const evidence = [{ observationId: page.observationId, responseDigest: metadata.data.responseDigest,
    verifiedUri: metadata.data.verifiedUri, fetchedAtUtc: metadata.data.fetchedAtUtc }];
  const candidates = new Map<string, RegistryOpenRouterRouteFactCandidate>();
  for (const model of parsedBody.data.data) {
    const facts = {
      providerContextLengthTokens: model.context_length ?? null,
      topProviderContextLengthTokens: model.top_provider?.context_length ?? null,
      topProviderMaxCompletionTokens: model.top_provider?.max_completion_tokens ?? null,
      inputModalities: model.architecture?.input_modalities ?? null,
      outputModalities: model.architecture?.output_modalities ?? null,
      rawPricingValues: model.pricing === undefined || model.pricing === null ? null : structuredClone(model.pricing),
      supportedParameters: model.supported_parameters ?? null,
      endpointPaths: model.endpoints ?? null,
      tokenizer: model.architecture?.tokenizer ?? null,
      topProviderModerated: model.top_provider?.is_moderated ?? null,
    };
    const candidate = RegistryOpenRouterRouteFactCandidateV1.safeParse({
      schemaVersion: 1, providerKey: "openrouter", sourceManifestId: manifest.id,
      sourceKey: manifest.sourceKey, sourceScopeDigest: manifest.coverageScopeDigest,
      parserRevision: manifest.responseSchemaRevision, modelId: model.id,
      displayName: model.name ?? model.id, facts, evidence,
      disposition: "candidate_only_no_route_authority",
    });
    if (!candidate.success) throw new RegistryOpenRouterRouteFactParseErrorV1("CAPTURE_SCHEMA_INVALID");
    const prior = candidates.get(model.id);
    if (prior) {
      if (digestJson(prior.facts) !== digestJson(candidate.data.facts)
        || prior.displayName !== candidate.data.displayName) {
        throw new RegistryOpenRouterRouteFactParseErrorV1("MODEL_ID_CONFLICT");
      }
      continue;
    }
    candidates.set(model.id, candidate.data);
  }
  if (candidates.size === 0) throw new RegistryOpenRouterRouteFactParseErrorV1("MODEL_INVENTORY_EMPTY");
  return [...candidates.values()].sort((a, b) => a.modelId.localeCompare(b.modelId));
}

type ProviderModelIdentityCandidate = { id: string; displayName: string; lifecycle: RegistryModelLifecycleCandidateV1 };

function parseList<T>(schema: z.ZodType<T>, value: unknown,
  read: (parsed: T) => ProviderModelIdentityCandidate[]): ProviderModelIdentityCandidate[] | null {
  const parsed = schema.safeParse(value);
  return parsed.success ? read(parsed.data) : null;
}
function parseOpenAi(value: unknown): ProviderModelIdentityCandidate[] | null {
  return parseList(OpenAiModelsV1, value, (body) => body.data.map((item) => ({ id: item.id, displayName: item.id, lifecycle: "unknown" })));
}
function parseAnthropic(value: unknown): ProviderModelIdentityCandidate[] | null {
  return parseList(AnthropicModelsV1, value, (body) => body.data.map((item) => ({ id: item.id,
    displayName: item.display_name ?? item.id, lifecycle: item.lifecycle ?? "unknown" })));
}
function parseGemini(value: unknown): ProviderModelIdentityCandidate[] | null {
  return parseList(GeminiModelsV1, value, (body) => body.models
    .filter((item) => !item.supportedGenerationMethods || item.supportedGenerationMethods.includes("generateContent"))
    .map((item) => ({ id: item.name,
      displayName: item.displayName ?? item.baseModelId ?? item.name, lifecycle: "unknown" })));
}
function parseCohere(value: unknown): ProviderModelIdentityCandidate[] | null {
  return parseList(CohereModelsV1, value, (body) => body.models.map((item) => ({ id: item.name,
    displayName: item.name, lifecycle: item.is_deprecated === true ? "deprecated" : "unknown" })));
}
function parseGroq(value: unknown): ProviderModelIdentityCandidate[] | null {
  return parseList(GroqModelsV1, value, (body) => body.data.map((item) => ({ id: item.id,
    displayName: item.id, lifecycle: item.active === true ? "active" : "unknown" })));
}
function parseGroqPublicModelsHtml(value: unknown): ProviderModelIdentityCandidate[] | null {
  if (typeof value !== "string" || value.length === 0 || !/<html\b/iu.test(value) || !/<table\b/iu.test(value)) return null;
  const candidates = new Map<string, ProviderModelIdentityCandidate>();
  const rows = value.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr\s*>/giu);
  for (const match of rows) {
    const row = match[1];
    if (!row) continue;
    const identityMatch = /<div\b[^>]*\bid\s*=\s*(["'])([^"']+)\1[^>]*>/iu.exec(row);
    if (!identityMatch) continue;
    const id = decodeHtmlText(identityMatch[2]!);
    const modelIdMatch = /<span\b[^>]*class\s*=\s*(["'])[^"']*\bfont-mono\b[^"']*\1[^>]*>([\s\S]*?)<\/span\s*>/iu.exec(row);
    const modelLink = /<a\b[^>]*href\s*=\s*(["'])(\/docs\/model\/[^"']+)\1[^>]*>([\s\S]*?)<\/a\s*>/iu.exec(row);
    if (!modelIdMatch || !modelLink) continue;
    const printedId = decodeHtmlText(stripHtml(modelIdMatch[2]!));
    const linkPath = decodeHtmlText(modelLink[2]!);
    const displayName = decodeHtmlText(stripHtml(modelLink[3]!)).replace(/\s+/gu, " ").trim();
    if (!ProviderModelId.safeParse(id).success || printedId !== id || linkPath !== `/docs/model/${id}`
      || !ProviderModelDisplayName.safeParse(displayName).success) return null;
    const candidate = { id, displayName, lifecycle: "unknown" as const };
    const prior = candidates.get(id);
    if (prior && prior.displayName !== displayName) return null;
    candidates.set(id, candidate);
    if (candidates.size > 10_000) return null;
  }
  return candidates.size > 0 ? [...candidates.values()].sort((a, b) => a.id.localeCompare(b.id)) : null;
}

function stripHtml(value: string): string {
  return value.replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/giu, "")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/giu, "")
    .replace(/<[^>]*>/gu, " ");
}

function decodeHtmlText(value: string): string {
  return value.replace(/&(?:amp|quot|apos|lt|gt|#39|#x27);/giu, (entity) => {
    switch (entity.toLowerCase()) {
      case "&amp;": return "&";
      case "&quot;": return '"';
      case "&apos;": case "&#39;": case "&#x27;": return "'";
      case "&lt;": return "<";
      case "&gt;": return ">";
      default: return entity;
    }
  }).trim();
}

function extractGroqModelTitle(html: string): string | null {
  const match = /<h1\b[^>]*>([\s\S]*?)<\/h1\s*>/iu.exec(html);
  if (!match?.[1]) return null;
  const title = decodeHtmlText(stripHtml(match[1])).replace(/\s+/gu, " ").trim();
  return ProviderModelDisplayName.safeParse(title).success ? title : null;
}

function extractGroqDocumentationSection(html: string, heading: "PRICING" | "LIMITS"): string | null {
  const start = new RegExp(`<h3\\b[^>]*>\\s*${heading}\\s*<\\/h3\\s*>`, "iu").exec(html);
  if (!start || start.index === undefined) return null;
  const contentStart = start.index + start[0].length;
  const nextHeading = /<h3\b/iu.exec(html.slice(contentStart));
  const nextHeadingAt = nextHeading?.index === undefined ? -1 : contentStart + nextHeading.index;
  const boundedEnd = nextHeadingAt >= 0 ? nextHeadingAt : html.length;
  return decodeHtmlText(stripHtml(html.slice(contentStart, boundedEnd)).replace(/<!--[\s\S]*?-->/gu, " "))
    .replace(/\s+/gu, " ").trim();
}

function parseGroqPublicPrices(text: string): {
  inputUsdPerMillionTokens: string;
  cachedInputUsdPerMillionTokens: string | null;
  outputUsdPerMillionTokens: string;
} | null {
  const values = new Map<string, string>();
  const pattern = /(?:^|\s)(Cached Input|Input|Output)\s+\$([0-9]+(?:\.[0-9]+)?)(?=\s|$)/giu;
  for (const match of text.matchAll(pattern)) {
    const label = match[1]!.toLowerCase();
    if (values.has(label)) return null;
    values.set(label, match[2]!);
  }
  const input = values.get("input");
  const output = values.get("output");
  const cached = values.get("cached input") ?? null;
  return input && output ? { inputUsdPerMillionTokens: input,
    cachedInputUsdPerMillionTokens: cached, outputUsdPerMillionTokens: output } : null;
}

function parseGroqPublicLimits(text: string): { contextWindowTokens: number; maxOutputTokens: number } | null {
  const context = /(?:^|\s)CONTEXT WINDOW\s+([0-9][0-9,]*)(?=\s|$)/iu.exec(text)?.[1];
  const output = /(?:^|\s)MAX OUTPUT TOKENS\s+([0-9][0-9,]*)(?=\s|$)/iu.exec(text)?.[1];
  if (!context || !output) return null;
  const contextWindowTokens = Number(context.replace(/,/gu, ""));
  const maxOutputTokens = Number(output.replace(/,/gu, ""));
  return Number.isSafeInteger(contextWindowTokens) && contextWindowTokens > 0
    && Number.isSafeInteger(maxOutputTokens) && maxOutputTokens > 0
    ? { contextWindowTokens, maxOutputTokens } : null;
}

function parseMistral(value: unknown): ProviderModelIdentityCandidate[] | null {
  return parseList(MistralModelsV1, value, (body) => body.data.map((item) => ({ id: item.id,
    displayName: item.name ?? item.id, lifecycle: item.deprecation ? "deprecated" : "unknown" })));
}
function parseXai(value: unknown): ProviderModelIdentityCandidate[] | null {
  return parseList(XaiModelsV1, value, (body) => body.models.map((item) => ({ id: item.id,
    displayName: item.id, lifecycle: "unknown" })));
}
function parseFireworks(value: unknown): ProviderModelIdentityCandidate[] | null {
  return parseList(FireworksModelsV1, value, (body) => body.models
    .filter((item) => item.public === true && item.supportsServerless === true && item.conversationConfig != null)
    .map((item) => ({ id: item.name, displayName: item.displayName ?? item.name,
      lifecycle: item.deprecationDate ? "deprecated" : item.state === "READY" ? "active" : "unknown" })));
}
function parseDeepSeek(value: unknown): ProviderModelIdentityCandidate[] | null { return parseOpenAi(value); }
function parseCerebras(value: unknown): ProviderModelIdentityCandidate[] | null { return parseOpenAi(value); }
function parseOpenRouter(value: unknown): ProviderModelIdentityCandidate[] | null {
  return parseList(OpenRouterModelsV1, value, (body) => body.data.map((item) => ({ id: item.id,
    displayName: item.name ?? item.id, lifecycle: "unknown" })));
}

function hasCompleteCursorChains(pages: Array<{ metadata: z.infer<typeof RegistryCapturedSourcePageMetadataV1> }>, paths: string[]): boolean {
  const groups = new Map<string, typeof pages>();
  for (const page of pages) {
    const path = new URL(page.metadata.verifiedUri).pathname;
    if (!paths.includes(path)) return false;
    const group = groups.get(path) ?? [];
    group.push(page);
    groups.set(path, group);
  }
  if (groups.size !== paths.length) return false;
  for (const path of paths) {
    const group = groups.get(path);
    if (!group?.length) return false;
    group.sort((a, b) => a.metadata.pageIndex - b.metadata.pageIndex);
    if (group[0]?.metadata.requestCursorDigest !== null || group.at(-1)?.metadata.nextCursorDigest !== null) return false;
    for (let index = 1; index < group.length; index += 1) {
      if (group[index]?.metadata.requestCursorDigest !== group[index - 1]?.metadata.nextCursorDigest
        || group[index - 1]?.metadata.nextCursorDigest === null) return false;
    }
  }
  return true;
}

function digest(bytes: Uint8Array): string { return createHash("sha256").update(bytes).digest("hex"); }

