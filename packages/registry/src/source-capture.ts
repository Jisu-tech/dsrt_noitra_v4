import { createHash } from "node:crypto";
import { digestJson } from "@noitra/admission";
import { RegistrySourceManifestV1 } from "@noitra/contracts/v1";
import { z } from "zod";

const ApprovedRegistrySourceManifestV1 = z.strictObject({
  ...RegistrySourceManifestV1.shape,
  approvalState: z.literal("approved"),
});

const MAX_CAPTURE_BYTES_PER_JOB = 20 * 1024 * 1024;
const MAX_CURSOR_BYTES = 2_048;
const GROQ_PUBLIC_MODELS_SOURCE_KEY = "groq.public-models";
const GROQ_PUBLIC_MODELS_RESPONSE_SCHEMA = "groq.public-models.html.v1";
const GROQ_PUBLIC_MODEL_FACTS_SOURCE_KEY = "groq.public-model-facts";
const GROQ_PUBLIC_MODEL_FACTS_RESPONSE_SCHEMA = "groq.public-model-facts.html.v1";
const GROQ_PUBLIC_API_REFERENCE_SOURCE_KEY = "groq.public-api-reference";
const GROQ_PUBLIC_API_REFERENCE_RESPONSE_SCHEMA = "groq.api-reference.html.v1";

export const RegistryCapturedSourcePageMetadataV1 = z.strictObject({
  schemaVersion: z.literal(1),
  providerId: z.uuid(),
  sourceManifestId: z.uuid(),
  sourceKey: z.string().min(1).max(128).regex(/^[a-z0-9][a-z0-9._:-]*$/u),
  sourceScopeDigest: z.string().regex(/^[0-9a-f]{64}$/u),
  pageIndex: z.number().int().min(0).max(49),
  verifiedUri: z.url().refine((value) => {
    const url = new URL(value);
    return url.protocol === "https:" && url.username === "" && url.password === ""
      && url.search === "" && url.hash === "";
  }),
  requestCursorDigest: z.string().regex(/^[0-9a-f]{64}$/u).nullable(),
  responseDigest: z.string().regex(/^[0-9a-f]{64}$/u),
  nextCursorDigest: z.string().regex(/^[0-9a-f]{64}$/u).nullable(),
  responseSchemaRevision: z.string().min(1).max(128).regex(/^[a-z0-9][a-z0-9._:-]*$/u),
  fetchedAtUtc: z.iso.datetime(),
  decodedByteLength: z.number().int().min(1).max(5_242_880),
});

export type RegistryCapturedSourcePageV1 = z.infer<typeof RegistryCapturedSourcePageMetadataV1> & {
  bodyBytes: Uint8Array;
};

export type RegistrySourceCaptureFailureV1 =
  | "SOURCE_MANIFEST_INVALID"
  | "SOURCE_PATH_INVALID"
  | "SOURCE_FETCH_FAILED"
  | "SOURCE_TIMEOUT"
  | "SOURCE_REDIRECT_REJECTED"
  | "SOURCE_HTTP_STATUS_REJECTED"
  | "SOURCE_CONTENT_TYPE_REJECTED"
  | "SOURCE_CONTENT_LENGTH_REJECTED"
  | "SOURCE_BODY_LIMIT_EXCEEDED"
  | "SOURCE_BODY_READ_FAILED"
  | "SOURCE_JSON_INVALID"
  | "SOURCE_HTML_INVALID"
  | "SOURCE_CURSOR_INVALID"
  | "SOURCE_CURSOR_REPEATED"
  | "SOURCE_PAGE_LIMIT_EXCEEDED"
  | "SOURCE_TOTAL_LIMIT_EXCEEDED";

export class RegistrySourceCaptureErrorV1 extends Error {
  constructor(readonly code: RegistrySourceCaptureFailureV1) {
    super(code);
    this.name = "RegistrySourceCaptureErrorV1";
  }
}

/**
 * Fetches only paths from an approved HTTPS manifest. It rejects redirects,
 * bounds both decoded bytes and total job bytes, and returns evidence bytes for
 * the caller to upload privately before recording any observation. This helper
 * does not approve model facts or persist the captured response.
 */
export async function captureRegistrySourcePagesV1(input: {
  manifest: unknown;
  fetchImpl?: typeof fetch;
  maxPages?: number;
  maxTotalBytes?: number;
}): Promise<RegistryCapturedSourcePageV1[]> {
  const parsed = ApprovedRegistrySourceManifestV1.safeParse(input.manifest);
  if (!parsed.success) throw new RegistrySourceCaptureErrorV1("SOURCE_MANIFEST_INVALID");
  const manifest = parsed.data;
  const pageLimit = input.maxPages ?? manifest.maxPages;
  const totalByteLimit = input.maxTotalBytes ?? MAX_CAPTURE_BYTES_PER_JOB;
  if (!Number.isSafeInteger(pageLimit) || pageLimit < 1 || pageLimit > manifest.maxPages
    || !Number.isSafeInteger(totalByteLimit) || totalByteLimit < 1 || totalByteLimit > MAX_CAPTURE_BYTES_PER_JOB) {
    throw new RegistrySourceCaptureErrorV1("SOURCE_MANIFEST_INVALID");
  }
  const { manifestDigest, ...manifestBody } = manifest;
  if (digestJson(manifestBody) !== manifestDigest) throw new RegistrySourceCaptureErrorV1("SOURCE_MANIFEST_INVALID");
  if (new Set(manifest.paths).size !== manifest.paths.length) {
    throw new RegistrySourceCaptureErrorV1("SOURCE_MANIFEST_INVALID");
  }
  const isGroqPublicModelsSource = manifest.sourceKey === GROQ_PUBLIC_MODELS_SOURCE_KEY
    || manifest.responseSchemaRevision === GROQ_PUBLIC_MODELS_RESPONSE_SCHEMA;
  const isGroqModelFactsSource = manifest.sourceKey === GROQ_PUBLIC_MODEL_FACTS_SOURCE_KEY
    || manifest.responseSchemaRevision === GROQ_PUBLIC_MODEL_FACTS_RESPONSE_SCHEMA;
  const isGroqApiReferenceSource = manifest.sourceKey === GROQ_PUBLIC_API_REFERENCE_SOURCE_KEY
    || manifest.responseSchemaRevision === GROQ_PUBLIC_API_REFERENCE_RESPONSE_SCHEMA;
  const isGroqPublicHtmlSource = isGroqPublicModelsSource || isGroqModelFactsSource || isGroqApiReferenceSource;
  const groqModelPath = manifest.paths.length === 1 ? manifest.paths[0]! : "";
  const modelIdFromPath = groqModelPath.startsWith("/docs/model/") ? groqModelPath.slice("/docs/model/".length) : "";
  const validModelFactsPath = modelIdFromPath.length > 0 && /^[^\u0000-\u0020\u007f?#]+$/u.test(modelIdFromPath)
    && !modelIdFromPath.includes("\\") && !modelIdFromPath.split("/").some((part) => part === "." || part === "..");
  if (isGroqPublicHtmlSource && (manifest.host !== "console.groq.com" || manifest.paths.length !== 1
    || manifest.pagination.kind !== "none" || manifest.maxPages !== 1
    || isGroqPublicModelsSource && (manifest.sourceKey !== GROQ_PUBLIC_MODELS_SOURCE_KEY
      || manifest.responseSchemaRevision !== GROQ_PUBLIC_MODELS_RESPONSE_SCHEMA || groqModelPath !== "/docs/models")
    || isGroqModelFactsSource && (manifest.sourceKey !== GROQ_PUBLIC_MODEL_FACTS_SOURCE_KEY
      || manifest.responseSchemaRevision !== GROQ_PUBLIC_MODEL_FACTS_RESPONSE_SCHEMA || !validModelFactsPath)
    || isGroqApiReferenceSource && (manifest.sourceKey !== GROQ_PUBLIC_API_REFERENCE_SOURCE_KEY
      || manifest.responseSchemaRevision !== GROQ_PUBLIC_API_REFERENCE_RESPONSE_SCHEMA
      || manifest.paths.length !== 1 || manifest.paths[0] !== "/docs/api-reference"))) {
    throw new RegistrySourceCaptureErrorV1("SOURCE_MANIFEST_INVALID");
  }
  const fetchImpl = input.fetchImpl ?? fetch;
  const pages: RegistryCapturedSourcePageV1[] = [];
  let totalBytes = 0;

  for (const path of manifest.paths) {
    let cursor: string | null = null;
    const pathCursors = new Set<string>();
    for (;;) {
      if (pages.length >= pageLimit) throw new RegistrySourceCaptureErrorV1("SOURCE_PAGE_LIMIT_EXCEEDED");
      const url = new URL(path, `https://${manifest.host}`);
      if (url.protocol !== "https:" || url.hostname !== manifest.host || url.username || url.password
        || url.hash || url.pathname !== path || !manifest.paths.includes(url.pathname)) {
        throw new RegistrySourceCaptureErrorV1("SOURCE_PATH_INVALID");
      }
      if (cursor !== null) {
        if (manifest.pagination.kind === "none") throw new RegistrySourceCaptureErrorV1("SOURCE_CURSOR_INVALID");
        url.searchParams.set(manifest.pagination.requestField, cursor);
      }

      const remainingBytes = totalByteLimit - totalBytes;
      if (remainingBytes < 1) throw new RegistrySourceCaptureErrorV1("SOURCE_TOTAL_LIMIT_EXCEEDED");
      const bytes = await readBoundedResponse({ fetchImpl, url, timeoutMs: manifest.requestTimeoutMs,
        maxBytes: Math.min(manifest.maxDecodedBytes, remainingBytes),
        groqHtmlKind: isGroqPublicModelsSource ? "model_list" : isGroqModelFactsSource ? "model_facts"
          : isGroqApiReferenceSource ? "api_reference" : null });
      const fetchedAt = new Date().toISOString();
      totalBytes += bytes.byteLength;
      if (totalBytes > totalByteLimit) throw new RegistrySourceCaptureErrorV1("SOURCE_TOTAL_LIMIT_EXCEEDED");

      const nextCursor = readNextCursor(bytes, manifest.pagination);
      if (nextCursor !== null) {
        const cursorDigest = sha256(new TextEncoder().encode(nextCursor));
        if (pathCursors.has(cursorDigest)) throw new RegistrySourceCaptureErrorV1("SOURCE_CURSOR_REPEATED");
        pathCursors.add(cursorDigest);
      }
      const requestCursorDigest = cursor === null ? null : sha256(new TextEncoder().encode(cursor));
      pages.push({
        schemaVersion: 1,
        providerId: manifest.providerId,
        sourceManifestId: manifest.id,
        sourceKey: manifest.sourceKey,
        sourceScopeDigest: manifest.coverageScopeDigest,
        pageIndex: pages.length,
        verifiedUri: url.origin + url.pathname,
        requestCursorDigest,
        responseDigest: sha256(bytes),
        nextCursorDigest: nextCursor === null ? null : sha256(new TextEncoder().encode(nextCursor)),
        responseSchemaRevision: manifest.responseSchemaRevision,
        fetchedAtUtc: fetchedAt,
        decodedByteLength: bytes.byteLength,
        bodyBytes: bytes,
      });

      if (nextCursor === null) break;
      cursor = nextCursor;
    }
  }
  return pages;
}

async function readBoundedResponse(input: {
  fetchImpl: typeof fetch;
  url: URL;
  timeoutMs: number;
  maxBytes: number;
  groqHtmlKind: "model_list" | "model_facts" | "api_reference" | null;
}): Promise<Uint8Array> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), input.timeoutMs);
  let response: Response;
  try {
    response = await input.fetchImpl(input.url, {
      method: "GET",
      headers: { accept: input.groqHtmlKind ? "text/html" : "application/json" },
      redirect: "manual",
      signal: controller.signal,
    });
  } catch {
    clearTimeout(timeout);
    throw new RegistrySourceCaptureErrorV1(controller.signal.aborted ? "SOURCE_TIMEOUT" : "SOURCE_FETCH_FAILED");
  }
  if (response.status >= 300 && response.status < 400) {
    clearTimeout(timeout);
    await response.body?.cancel().catch(() => undefined);
    throw new RegistrySourceCaptureErrorV1("SOURCE_REDIRECT_REJECTED");
  }
  if (!response.ok) {
    clearTimeout(timeout);
    await response.body?.cancel().catch(() => undefined);
    throw new RegistrySourceCaptureErrorV1("SOURCE_HTTP_STATUS_REJECTED");
  }
  const contentType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  const htmlResponse = input.groqHtmlKind !== null && contentType === "text/html";
  const validContentType = input.groqHtmlKind !== null
    ? htmlResponse
    : contentType === "application/json" || contentType?.endsWith("+json") === true;
  if (!validContentType) {
    clearTimeout(timeout);
    await response.body?.cancel().catch(() => undefined);
    throw new RegistrySourceCaptureErrorV1("SOURCE_CONTENT_TYPE_REJECTED");
  }
  const advertisedLength = response.headers.get("content-length");
  if (advertisedLength !== null && (!/^(0|[1-9][0-9]*)$/u.test(advertisedLength)
    || Number(advertisedLength) > input.maxBytes)) {
    clearTimeout(timeout);
    await response.body?.cancel().catch(() => undefined);
    throw new RegistrySourceCaptureErrorV1("SOURCE_CONTENT_LENGTH_REJECTED");
  }
  if (!response.body) {
    clearTimeout(timeout);
    throw new RegistrySourceCaptureErrorV1("SOURCE_BODY_READ_FAILED");
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      length += value.byteLength;
      if (length > input.maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new RegistrySourceCaptureErrorV1("SOURCE_BODY_LIMIT_EXCEEDED");
      }
      chunks.push(value);
    }
  } catch (error) {
    clearTimeout(timeout);
    if (error instanceof RegistrySourceCaptureErrorV1) throw error;
    throw new RegistrySourceCaptureErrorV1(controller.signal.aborted ? "SOURCE_TIMEOUT" : "SOURCE_BODY_READ_FAILED");
  }
  clearTimeout(timeout);
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  if (htmlResponse) {
    try {
      const html = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      const visibleText = html.replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/giu, " ")
        .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/giu, " ").replace(/<[^>]*>/gu, " ")
        .replace(/&amp;/giu, "&").replace(/&quot;/giu, "\"").replace(/&apos;|&#39;|&#x27;/giu, "'")
        .replace(/&lt;/giu, "<").replace(/&gt;/giu, ">").replace(/&nbsp;/giu, " ").replace(/\s+/gu, " ");
      const expectedShape = (input.groqHtmlKind === "model_list" && /<table\b/iu.test(html))
        || (input.groqHtmlKind === "model_facts" && /<h1\b/iu.test(html)
          && /<h3\b[^>]*>\s*PRICING\s*<\/h3\s*>/iu.test(html)
          && /<h3\b[^>]*>\s*LIMITS\s*<\/h3\s*>/iu.test(html))
        || (input.groqHtmlKind === "api_reference"
          && /POST\s+https:\/\/api\.groq\.com\/openai\/v1\/chat\/completions/iu.test(visibleText));
      if (!/<html\b/iu.test(html) || !expectedShape) throw new Error("HTML_DOCUMENT_INVALID");
    } catch { throw new RegistrySourceCaptureErrorV1("SOURCE_HTML_INVALID"); }
  } else {
    try { JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
    catch { throw new RegistrySourceCaptureErrorV1("SOURCE_JSON_INVALID"); }
  }
  return bytes;
}

function readNextCursor(bytes: Uint8Array, pagination: z.infer<typeof RegistrySourceManifestV1>["pagination"]): string | null {
  if (pagination.kind === "none") return null;
  let value: unknown;
  try { value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { throw new RegistrySourceCaptureErrorV1("SOURCE_JSON_INVALID"); }
  for (const part of pagination.responseField.split(".")) {
    if (!value || typeof value !== "object" || Array.isArray(value) || !(part in value)) return null;
    value = (value as Record<string, unknown>)[part];
  }
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "string" || value.length > MAX_CURSOR_BYTES || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new RegistrySourceCaptureErrorV1("SOURCE_CURSOR_INVALID");
  }
  return value;
}

function sha256(value: Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}
