import { createHash } from "node:crypto";
import { z } from "zod";
import { RegistrySourceManifestV1 } from "@noitra/contracts/v1";
import { RegistryCapturedSourcePageMetadataV1 } from "./source-capture.js";

/** Source-bound candidate parsed from Groq's public Chat Completions API reference. */
export const RegistryGroqEndpointFactsCandidateV1 = z.strictObject({
  schemaVersion: z.literal(1),
  providerKey: z.literal("groq"),
  sourceManifestId: z.uuid(),
  sourceKey: z.literal("groq.public-api-reference"),
  sourceScopeDigest: z.string().regex(/^[0-9a-f]{64}$/u),
  parserRevision: z.literal("groq.api-reference.html.v1"),
  operation: z.strictObject({
    method: z.literal("POST"),
    endpointUrl: z.literal("https://api.groq.com/openai/v1/chat/completions"),
    path: z.literal("/openai/v1/chat/completions"),
    requiredModelField: z.literal("model"),
    requestMessagesField: z.literal("messages"),
    nonStreamingJsonResponse: z.literal(true),
    returnedModelIdentity: z.literal(true),
    returnedTokenUsage: z.literal(true),
  }),
  evidence: z.strictObject({
    observationId: z.uuid(),
    responseDigest: z.string().regex(/^[0-9a-f]{64}$/u),
    verifiedUri: z.literal("https://console.groq.com/docs/api-reference"),
    fetchedAtUtc: z.iso.datetime(),
  }),
  disposition: z.literal("candidate_only_no_route_authority"),
});

export type RegistryGroqEndpointFactsCandidate = z.infer<typeof RegistryGroqEndpointFactsCandidateV1>;

export type RegistryGroqEndpointFactsParseErrorCodeV1 =
  | "MANIFEST_INVALID" | "PROVIDER_BINDING_MISMATCH" | "CAPTURE_SET_INCOMPLETE"
  | "CAPTURE_DIGEST_MISMATCH" | "CAPTURE_HTML_INVALID" | "CAPTURE_SCHEMA_INVALID";

export class RegistryGroqEndpointFactsParseErrorV1 extends Error {
  constructor(readonly code: RegistryGroqEndpointFactsParseErrorCodeV1) {
    super(code);
    this.name = "RegistryGroqEndpointFactsParseErrorV1";
  }
}

type CapturedPage = { metadata: unknown; observationId: string; bodyBytes: Uint8Array };

/** Parse only the exact public Groq API-reference page into review-only evidence. */
export function parseRegistryGroqEndpointFactsCaptureV1(input: {
  manifest: unknown;
  expectedProviderId: string;
  pages: CapturedPage[];
}): RegistryGroqEndpointFactsCandidate {
  const manifestResult = RegistrySourceManifestV1.safeParse(input.manifest);
  if (!manifestResult.success || manifestResult.data.approvalState !== "approved"
    || manifestResult.data.credentialRole !== null || manifestResult.data.sourceKey !== "groq.public-api-reference"
    || manifestResult.data.host !== "console.groq.com" || manifestResult.data.paths.length !== 1
    || manifestResult.data.paths[0] !== "/docs/api-reference"
    || manifestResult.data.responseSchemaRevision !== "groq.api-reference.html.v1"
    || manifestResult.data.pagination.kind !== "none" || manifestResult.data.maxPages !== 1) {
    throw new RegistryGroqEndpointFactsParseErrorV1("MANIFEST_INVALID");
  }
  const manifest = manifestResult.data;
  if (manifest.providerId !== input.expectedProviderId) {
    throw new RegistryGroqEndpointFactsParseErrorV1("PROVIDER_BINDING_MISMATCH");
  }
  if (!Array.isArray(input.pages) || input.pages.length !== 1) {
    throw new RegistryGroqEndpointFactsParseErrorV1("CAPTURE_SET_INCOMPLETE");
  }
  const page = input.pages[0]!;
  const metadata = RegistryCapturedSourcePageMetadataV1.safeParse(page.metadata);
  if (!metadata.success || metadata.data.providerId !== manifest.providerId
    || metadata.data.sourceManifestId !== manifest.id || metadata.data.sourceKey !== manifest.sourceKey
    || metadata.data.sourceScopeDigest !== manifest.coverageScopeDigest || metadata.data.pageIndex !== 0
    || metadata.data.requestCursorDigest !== null || metadata.data.nextCursorDigest !== null
    || metadata.data.responseSchemaRevision !== manifest.responseSchemaRevision
    || metadata.data.verifiedUri !== "https://console.groq.com/docs/api-reference"
    || metadata.data.decodedByteLength !== page.bodyBytes.byteLength
    || sha256(page.bodyBytes) !== metadata.data.responseDigest || !z.uuid().safeParse(page.observationId).success) {
    throw new RegistryGroqEndpointFactsParseErrorV1("CAPTURE_DIGEST_MISMATCH");
  }
  let html: string;
  try { html = new TextDecoder("utf-8", { fatal: true }).decode(page.bodyBytes); }
  catch { throw new RegistryGroqEndpointFactsParseErrorV1("CAPTURE_HTML_INVALID"); }
  const text = decodeHtml(stripHtml(html)).replace(/\s+/gu, " ").trim();
  const endpointStart = text.indexOf("POST https://api.groq.com/openai/v1/chat/completions");
  const endpointPattern = /\b(?:GET|POST|PUT|PATCH|DELETE)\s+https:\/\/api\.groq\.com\//giu;
  const subsequentEndpoints = [...text.matchAll(endpointPattern)]
    .map((match) => match.index ?? -1)
    .filter((offset) => offset > endpointStart);
  const endpointSection = endpointStart >= 0
    ? text.slice(endpointStart, subsequentEndpoints[0] ?? text.length)
    : "";
  const responseSchemaStart = endpointSection.indexOf("Response Object");
  const exampleResponseStart = endpointSection.indexOf("Example Response", responseSchemaStart);
  const requestAndResponse = endpointSection.slice(0, responseSchemaStart);
  const responseSchema = responseSchemaStart >= 0
    ? endpointSection.slice(responseSchemaStart, exampleResponseStart >= 0 ? exampleResponseStart : undefined)
    : "";
  const responseExample = exampleResponseStart >= 0 ? endpointSection.slice(exampleResponseStart) : "";
  const requiredRequestFacts = ["messages array Required", "model string Required"];
  const nonStreamingDefault = /\bstream\s+boolean(?:\s+or\s+null)?\s+Optional\s+Defaults\s+to\s+false\b/iu.test(requestAndResponse);
  if (!/<html\b/iu.test(html) || endpointStart < 0
    || requiredRequestFacts.some((term) => !requestAndResponse.toLowerCase().includes(term.toLowerCase()))
    || !nonStreamingDefault
    || responseSchemaStart < 0 || exampleResponseStart < 0
    || !/\bmodel string\b/iu.test(responseSchema)
    || !/\busage object\b/iu.test(responseSchema)
    || !/"model"\s*:/iu.test(responseExample)
    || !/"usage"\s*:/iu.test(responseExample)
    || !/\bprompt_tokens\b/iu.test(responseExample)
    || !/\bcompletion_tokens\b/iu.test(responseExample)) {
    throw new RegistryGroqEndpointFactsParseErrorV1("CAPTURE_SCHEMA_INVALID");
  }
  const candidate = RegistryGroqEndpointFactsCandidateV1.safeParse({
    schemaVersion: 1,
    providerKey: "groq",
    sourceManifestId: manifest.id,
    sourceKey: manifest.sourceKey,
    sourceScopeDigest: manifest.coverageScopeDigest,
    parserRevision: manifest.responseSchemaRevision,
    operation: {
      method: "POST", endpointUrl: "https://api.groq.com/openai/v1/chat/completions",
      path: "/openai/v1/chat/completions", requiredModelField: "model", requestMessagesField: "messages",
      nonStreamingJsonResponse: true, returnedModelIdentity: /\bmodel string\b/iu.test(responseSchema)
        && /"model"\s*:/iu.test(responseExample),
      returnedTokenUsage: /\busage object\b/iu.test(responseSchema) && /"usage"\s*:/iu.test(responseExample)
        && /\bprompt_tokens\b/iu.test(responseExample) && /\bcompletion_tokens\b/iu.test(responseExample),
    },
    evidence: { observationId: page.observationId, responseDigest: metadata.data.responseDigest,
      verifiedUri: metadata.data.verifiedUri, fetchedAtUtc: metadata.data.fetchedAtUtc },
    disposition: "candidate_only_no_route_authority",
  });
  if (!candidate.success) throw new RegistryGroqEndpointFactsParseErrorV1("CAPTURE_SCHEMA_INVALID");
  return candidate.data;
}

function stripHtml(value: string): string {
  return value.replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/giu, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/giu, " ").replace(/<[^>]*>/gu, " ");
}

function decodeHtml(value: string): string {
  return value.replace(/&(?:amp|quot|apos|lt|gt|#39|#x27);/giu, (entity) => {
    switch (entity.toLowerCase()) {
      case "&amp;": return "&";
      case "&quot;": return '"';
      case "&apos;": case "&#39;": case "&#x27;": return "'";
      case "&lt;": return "<";
      case "&gt;": return ">";
      default: return entity;
    }
  });
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}
