import { randomUUID } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import { createServerClient } from "@supabase/ssr";
import { cookies } from "next/headers";
import type { ApiErrorCode } from "@noitra/contracts/v1";
import { supabasePublicConfig } from "@noitra/runtime-config";
import { originForbiddenMessage } from "./origin-message";

export const MAX_JSON_BYTES = 32 * 1024;
export type ApiCode = ApiErrorCode;

const SAFE_TRANSPORT_ERROR_CODES = new Set([
  "EACCES", "EAI_AGAIN", "ECONNREFUSED", "ECONNRESET", "EHOSTUNREACH", "ENETUNREACH",
  "ENOTFOUND", "EPROTO", "ETIMEDOUT", "CERT_HAS_EXPIRED", "DEPTH_ZERO_SELF_SIGNED_CERT",
  "ERR_TLS_CERT_ALTNAME_INVALID", "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
]);

function safeRequestId(value: string | undefined): string | undefined {
  return value && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value)
    ? value.toLowerCase()
    : undefined;
}

export function apiError(code: ApiCode, status: number, requestId?: string): NextResponse {
  const correlationId = safeRequestId(requestId) ?? randomUUID();
  const headers = new Headers({ "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" });
  if (code === "RATE_LIMITED" || code === "PROVIDER_RATE_LIMITED") headers.set("Retry-After", "60");
  headers.set("X-Request-ID", correlationId);
  return NextResponse.json({ error: { code, message: messageFor(code), requestId: correlationId } }, { status, headers });
}

/** Identify BYOK attachment requests before strict text-only request parsing. */
export function hasWorkAttachments(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const input = (value as Record<string, unknown>).input;
  if (!input || typeof input !== "object" || Array.isArray(input)) return false;
  const attachmentIds = (input as Record<string, unknown>).attachmentIds;
  return Array.isArray(attachmentIds) && attachmentIds.length > 0;
}

function logApiFailure(requestId: string, operation: string, error: unknown): void {
  const errorType = error instanceof Error && /^[A-Za-z][A-Za-z0-9_.]{0,63}$/.test(error.name) ? error.name : "UnknownError";
  const messageCode = error instanceof Error && /^[A-Z][A-Z0-9_:-]{0,79}$/.test(error.message) ? error.message : undefined;
  const codeValue = error && typeof error === "object" && "code" in error ? error.code : undefined;
  const databaseCode = typeof codeValue === "string" && /^[0-9A-Z]{5}$/.test(codeValue) ? codeValue : undefined;
  const transportCode = typeof codeValue === "string" && SAFE_TRANSPORT_ERROR_CODES.has(codeValue) ? codeValue : undefined;
  const nestedTransportCodes = collectNestedTransportCodes(error).filter((code) => code !== transportCode);
  const safeOperation = /^[a-z][a-z0-9_.-]{0,79}$/.test(operation) ? operation : "api.operation";
  console.error(JSON.stringify({
    level: "error",
    event: "api_request_failed",
    requestId,
    operation: safeOperation,
    errorType,
    ...(messageCode ? { failureCode: messageCode } : {}),
    ...(databaseCode ? { databaseCode } : {}),
    ...(transportCode ? { transportCode } : {}),
    ...(nestedTransportCodes.length > 0 ? { nestedTransportCodes } : {}),
  }));
}

function collectNestedTransportCodes(error: unknown): string[] {
  const codes = new Set<string>();
  const visited = new WeakSet<object>();
  if (error === null || typeof error !== "object") return [];
  visited.add(error);
  let inspected = 1;
  const visit = (value: unknown, depth: number): void => {
    if (depth > 3 || inspected >= 16 || value === null || typeof value !== "object" || visited.has(value)) return;
    inspected += 1;
    visited.add(value);
    const record = value as { code?: unknown; cause?: unknown; errors?: unknown };
    if (typeof record.code === "string" && SAFE_TRANSPORT_ERROR_CODES.has(record.code)) codes.add(record.code);
    visit(record.cause, depth + 1);
    if (Array.isArray(record.errors)) {
      for (const nested of record.errors.slice(0, 8)) visit(nested, depth + 1);
    }
  };
  const root = error as { cause?: unknown; errors?: unknown };
  visit(root.cause, 1);
  if (Array.isArray(root.errors)) {
    for (const nested of root.errors.slice(0, 8)) visit(nested, 1);
  }
  return [...codes].sort().slice(0, 8);
}

export function reportApiFailure(operation: string, error: unknown, requestId?: string): string {
  const correlationId = safeRequestId(requestId) ?? randomUUID();
  logApiFailure(correlationId, operation, error);
  return correlationId;
}

/** Log only bounded metadata and return the same correlation ID to the caller. */
export function apiFailure(error: unknown, operation: string, code: ApiCode, requestId?: string): NextResponse {
  const correlationId = reportApiFailure(operation, error, requestId);
  return apiError(code, 503, correlationId);
}

function messageFor(code: ApiCode): string {
  const messages: Record<ApiCode, string> = {
    INVALID_REQUEST: "Check the request and try again.", BODY_TOO_LARGE: "This request is too large.",
    UNSUPPORTED_MEDIA_TYPE: "Send a JSON request.", AUTH_REQUIRED: "Sign in to continue.",
    AUTH_UNAVAILABLE: "Authentication is temporarily unavailable.",
    ORIGIN_FORBIDDEN: originForbiddenMessage(process.env.APP_ORIGIN),
    NOT_FOUND: "This workspace or run was not found.",
    MODE_FORBIDDEN: "This mode is not available in this workspace.", ATTACHMENTS_UNAVAILABLE: "Attachments are not available yet.",
    QUOTE_STALE: "This quote has expired. Request a new one.", QUOTE_MISMATCH: "The request changed after it was quoted.",
    ROUTE_UNAVAILABLE: "The selected model route is no longer available. Refresh provider routes and choose an available model.",
    BASELINE_INELIGIBLE: "The selected comparison baseline is not available for this request.",
    DESTINATION_INELIGIBLE: "The requested destination is not eligible for this route.",
    IDEMPOTENCY_CONFLICT: "This submission key was already used for a different request.",
    ATTACHMENT_REVISION_CONFLICT: "This attachment changed. Refresh its status and try again.",
    QUOTA_EXCEEDED: "The workspace usage limit has been reached.",
    RATE_LIMITED: "There have been too many requests. Wait before trying again.",
    PROVIDER_RATE_LIMITED: "The provider is temporarily rate limiting key verification. Wait before trying again.",
    PROVIDER_KEY_REJECTED: "The provider rejected this key. Check it and try again; the key was not saved.",
    PROVIDER_CATALOG_UNAVAILABLE: "Could not verify the provider key or retrieve its model list. The key was not saved.",
    PROVIDER_CATALOG_INVALID: "The provider returned an invalid model catalog. The key was not saved; retry later or contact the provider.",
    ADMISSION_UNAVAILABLE: "Task admission is temporarily unavailable.",
    MODEL_EXECUTION_NOT_RELEASED: "Model execution is not available yet. Your task was not submitted.",
    BYOK_EXECUTION_POLICY_UNAVAILABLE: "Approved BYOK execution limits are not configured for this workspace.",
    BYOK_EXECUTION_POLICY_INVALID: "The approved BYOK execution limits are invalid. Ask a workspace administrator to review the policy.",
    BYOK_EXECUTION_POLICY_EXCEEDS_ROUTE_EXPOSURE: "The BYOK run limit exceeds the selected model route's internal exposure ceiling.",
    ATTACHMENT_LIMIT: "This file exceeds the configured attachment limit.",
    INTAKE_UNAVAILABLE: "Attachment intake is temporarily unavailable.",
    CREDENTIALS_UNAVAILABLE: "Credential management is temporarily unavailable.",
    CREDENTIAL_VERIFICATION_UNAVAILABLE: "Noitra could not finish provider-key verification before saving. The key was not saved; retry after service availability recovers.",
    CREDENTIAL_SAVE_REJECTED: "Supabase rejected the key save and rolled it back. No key was saved. Share the reference shown with this message to identify the database issue.",
    WORKSPACE_ALREADY_ASSIGNED: "This account already has a workspace.",
    PROVIDER_BILLING_EXPORT_INVALID: "Check the provider billing export details and file, then try again.",
    PROVIDER_BILLING_EXPORT_FORBIDDEN: "Only an active workspace owner can manage billing exports.",
    PROVIDER_BILLING_EXPORT_UNAVAILABLE: "Provider billing export storage is temporarily unavailable.",
    PROVIDER_BILLING_ATTRIBUTION_INVALID: "Check the credential and provider billing account details, then try again.",
    PROVIDER_BILLING_ATTRIBUTION_FORBIDDEN: "Only the active workspace owner can attest a provider billing account mapping.",
    PROVIDER_BILLING_ATTRIBUTION_CONFLICT: "This credential epoch already has a current billing account mapping. Revoke it before replacing it.",
    PROVIDER_BILLING_ATTRIBUTION_UNAVAILABLE: "Provider billing account attribution is temporarily unavailable.",
    CREDENTIALS_READ_ONLY: "Your workspace role cannot add or revoke provider keys.",
    REGISTRY_REVIEW_FORBIDDEN: "Only an active workspace owner can review the provider identity list.",
    REGISTRY_REVIEW_NOT_READY: "There is no completed provider identity scan ready for review.",
    REGISTRY_REVIEW_CONFLICT: "The provider identity list changed or was already reviewed. Refresh the page before continuing.",
  };
  return messages[code];
}

export function checkSameOrigin(request: NextRequest): boolean {
  const origin = request.headers.get("origin");
  const appOrigin = process.env.APP_ORIGIN;
  if (!origin || !appOrigin) return false;
  try { return new URL(origin).origin === new URL(appOrigin).origin; } catch { return false; }
}

function parseJsonRejectingDuplicateMembers(source: string): unknown {
  let index = 0;
  let duplicateFound = false;
  const hasUnpairedSurrogate = (value: string): boolean => {
    for (let offset = 0; offset < value.length; offset += 1) {
      const unit = value.charCodeAt(offset);
      if (unit >= 0xd800 && unit <= 0xdbff) {
        const next = value.charCodeAt(offset + 1);
        if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
        offset += 1;
      } else if (unit >= 0xdc00 && unit <= 0xdfff) return true;
    }
    return false;
  };
  const whitespace = (): void => {
    while (source[index] === " " || source[index] === "\t" || source[index] === "\n" || source[index] === "\r") index += 1;
  };
  const readString = (): string => {
    const start = index;
    if (source[index] !== '"') throw new SyntaxError("JSON_STRING_EXPECTED");
    index += 1;
    while (index < source.length) {
      const char = source[index]!;
      if (char === '"') {
        index += 1;
        const value = JSON.parse(source.slice(start, index)) as string;
        if (hasUnpairedSurrogate(value)) throw new SyntaxError("JSON_UNPAIRED_SURROGATE");
        return value;
      }
      if (char === "\\") index += 2;
      else index += 1;
    }
    throw new SyntaxError("JSON_STRING_UNTERMINATED");
  };
  const readValue = (): void => {
    whitespace();
    const char = source[index];
    if (char === '"') { readString(); return; }
    if (char === "{") {
      index += 1;
      whitespace();
      if (source[index] === "}") { index += 1; return; }
      const keys = new Set<string>();
      while (index < source.length) {
        whitespace();
        const key = readString();
        if (keys.has(key)) duplicateFound = true;
        keys.add(key);
        whitespace();
        if (source[index] !== ":") throw new SyntaxError("JSON_COLON_EXPECTED");
        index += 1;
        readValue();
        whitespace();
        if (source[index] === "}") { index += 1; return; }
        if (source[index] !== ",") throw new SyntaxError("JSON_OBJECT_SEPARATOR_EXPECTED");
        index += 1;
      }
      throw new SyntaxError("JSON_OBJECT_UNTERMINATED");
    }
    if (char === "[") {
      index += 1;
      whitespace();
      if (source[index] === "]") { index += 1; return; }
      while (index < source.length) {
        readValue();
        whitespace();
        if (source[index] === "]") { index += 1; return; }
        if (source[index] !== ",") throw new SyntaxError("JSON_ARRAY_SEPARATOR_EXPECTED");
        index += 1;
      }
      throw new SyntaxError("JSON_ARRAY_UNTERMINATED");
    }
    const start = index;
    while (index < source.length && ![",", "]", "}", " ", "\t", "\n", "\r"].includes(source[index]!)) index += 1;
    if (start === index) throw new SyntaxError("JSON_VALUE_EXPECTED");
  };

  readValue();
  whitespace();
  if (index !== source.length) throw new SyntaxError("JSON_TRAILING_CONTENT");
  if (duplicateFound) throw new SyntaxError("JSON_DUPLICATE_MEMBER");
  return JSON.parse(source) as unknown;
}

export async function readBoundedJson(request: Request): Promise<unknown | "TOO_LARGE" | "INVALID_JSON"> {
  const length = request.headers.get("content-length");
  if (length && (!/^\d+$/.test(length) || Number(length) > MAX_JSON_BYTES)) return "TOO_LARGE";
  if (!request.body) return "INVALID_JSON";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_JSON_BYTES) { await reader.cancel(); return "TOO_LARGE"; }
      chunks.push(value);
    }
  } catch { return "INVALID_JSON"; }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { merged.set(chunk, offset); offset += chunk.byteLength; }
  try { return parseJsonRejectingDuplicateMembers(new TextDecoder("utf-8", { fatal: true }).decode(merged)); }
  catch { return "INVALID_JSON"; }
}

export async function authenticatedActor(): Promise<string | null> {
  const config = supabasePublicConfig({
    NEXT_PUBLIC_SUPABASE_URL: process.env.NEXT_PUBLIC_SUPABASE_URL,
    NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY,
  });
  const cookieStore = await cookies();
  const client = createServerClient(config.NEXT_PUBLIC_SUPABASE_URL, config.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY, {
    cookies: { getAll: () => cookieStore.getAll(), setAll: (values) => { try { for (const item of values) cookieStore.set(item.name, item.value, item.options); } catch { /* No cookie mutation in read-only contexts. */ } } },
  });
  const { data, error } = await client.auth.getUser();
  if (error) {
    if (error.name === "AuthSessionMissingError" || error.status === 401 || error.status === 403) return null;
    throw new Error("AUTH_SERVICE_UNAVAILABLE", { cause: error });
  }
  if (!data.user?.email_confirmed_at) return null;
  return data.user.id;
}

export function mapDatabaseError(error: unknown, fallback: ApiCode = "ADMISSION_UNAVAILABLE", operation = "database.operation", requestId?: string): NextResponse {
  const message = error instanceof Error ? error.message : "";
  const known: Partial<Record<string, [ApiCode, number]>> = {
    INVALID_REQUEST: ["INVALID_REQUEST", 400],
    INVALID_CREDENTIAL: ["INVALID_REQUEST", 400],
    PROVIDER_NOT_FOUND: ["NOT_FOUND", 404],
    NOT_FOUND: ["NOT_FOUND", 404], MODE_FORBIDDEN: ["MODE_FORBIDDEN", 403],
    ATTACHMENTS_UNAVAILABLE: ["ATTACHMENTS_UNAVAILABLE", 422], QUOTE_STALE: ["QUOTE_STALE", 409],
    QUOTE_MISMATCH: ["QUOTE_MISMATCH", 409], IDEMPOTENCY_CONFLICT: ["IDEMPOTENCY_CONFLICT", 409],
    BYOK_ROUTE_AUTHORITY_UNAVAILABLE: ["ROUTE_UNAVAILABLE", 409],
    BYOK_MODEL_NOT_IN_CURRENT_VERIFIED_CATALOG: ["ROUTE_UNAVAILABLE", 409],
    WORK_BYOK_SELECTION_NOT_CURRENT: ["ROUTE_UNAVAILABLE", 409],
    BYOK_EXECUTION_POLICY_UNAVAILABLE: ["BYOK_EXECUTION_POLICY_UNAVAILABLE", 503],
    BYOK_EXECUTION_POLICY_INVALID: ["BYOK_EXECUTION_POLICY_INVALID", 503],
    BYOK_EXECUTION_POLICY_EXCEEDS_ROUTE_EXPOSURE: ["BYOK_EXECUTION_POLICY_EXCEEDS_ROUTE_EXPOSURE", 503],
    ATTACHMENT_REVISION_CONFLICT: ["ATTACHMENT_REVISION_CONFLICT", 409],
    QUOTA_EXCEEDED: ["QUOTA_EXCEEDED", 429],
    RATE_LIMITED: ["RATE_LIMITED", 429],
    ADMISSION_UNAVAILABLE: ["ADMISSION_UNAVAILABLE", 503],
    UNSUPPORTED_MEDIA_TYPE: ["UNSUPPORTED_MEDIA_TYPE", 415],
    INVALID_DISPLAY_NAME: ["INVALID_REQUEST", 400], WORKSPACE_ALREADY_ASSIGNED: ["WORKSPACE_ALREADY_ASSIGNED", 409],
    ATTACHMENT_LIMIT: ["ATTACHMENT_LIMIT", 413],
    INTAKE_POLICY_UNAVAILABLE: ["INTAKE_UNAVAILABLE", 503],
    INTAKE_QUOTA_STATE_STALE: ["INTAKE_UNAVAILABLE", 503],
    PROVIDER_BILLING_EXPORT_FORBIDDEN: ["PROVIDER_BILLING_EXPORT_FORBIDDEN", 403],
    INVALID_PROVIDER_BILLING_EXPORT_UPLOAD: ["PROVIDER_BILLING_EXPORT_INVALID", 400],
    PROVIDER_BILLING_EXPORT_SCOPE_INVALID: ["PROVIDER_BILLING_EXPORT_INVALID", 400],
    PROVIDER_BILLING_EXPORT_IDEMPOTENCY_CONFLICT: ["IDEMPOTENCY_CONFLICT", 409],
    PROVIDER_BILLING_ATTRIBUTION_FORBIDDEN: ["PROVIDER_BILLING_ATTRIBUTION_FORBIDDEN", 403],
    PROVIDER_BILLING_ATTRIBUTION_INVALID: ["PROVIDER_BILLING_ATTRIBUTION_INVALID", 400],
    PROVIDER_BILLING_ATTRIBUTION_CREDENTIAL_STALE: ["PROVIDER_BILLING_ATTRIBUTION_INVALID", 409],
    PROVIDER_BILLING_ATTRIBUTION_IDEMPOTENCY_CONFLICT: ["IDEMPOTENCY_CONFLICT", 409],
    PROVIDER_BILLING_ATTRIBUTION_EXISTS: ["PROVIDER_BILLING_ATTRIBUTION_CONFLICT", 409],
    // The credential RPC validates the provider catalog before creating its
    // Vault secret. This rejection is therefore definite: no credential was saved.
    INVALID_PROVIDER_MODEL_CATALOG: ["PROVIDER_CATALOG_INVALID", 502],
  };
  const match = Object.entries(known).find(([key]) => message.includes(key));
  const mapped = match?.[1];
  const code = mapped?.[0] ?? fallback;
  const status = mapped?.[1] ?? 503;
  if (status >= 500) {
    const correlationId = reportApiFailure(operation, error, requestId);
    return apiError(code, status, correlationId);
  }
  return apiError(code, status, requestId);
}
