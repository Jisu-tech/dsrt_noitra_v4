import { randomUUID } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { IntakeErrorCodeV1, IntakeUploadResponseV1, UuidV1 } from "@noitra/contracts/v1";
import { webRuntimeConfig } from "@noitra/runtime-config";
import { apiError, apiFailure, authenticatedActor, checkSameOrigin, reportApiFailure } from "@/lib/http/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 150;

type RouteContext = { params: Promise<{ workspaceId: string; attachmentId: string }> };
const MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024;

export async function PUT(request: NextRequest, context: RouteContext) {
  if (!checkSameOrigin(request)) return apiError("ORIGIN_FORBIDDEN", 403);
  const mediaType = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (mediaType !== "application/octet-stream") return apiError("UNSUPPORTED_MEDIA_TYPE", 415);
  const lengthText = request.headers.get("content-length");
  if (!lengthText || !/^\d{1,8}$/.test(lengthText)) return apiError("INVALID_REQUEST", 400);
  const length = Number(lengthText);
  if (length < 1) return apiError("INVALID_REQUEST", 400);
  if (length > MAX_ATTACHMENT_BYTES) return apiError("BODY_TOO_LARGE", 413);
  const key = request.headers.get("idempotency-key");
  const keyLength = key ? new TextEncoder().encode(key).byteLength : 0;
  // Control characters are rejected here so keys cannot carry hidden delimiters into logs or headers.
  // eslint-disable-next-line no-control-regex
  if (!key || keyLength < 8 || keyLength > 180 || /[\u0000-\u001f\u007f]/u.test(key)) return apiError("INVALID_REQUEST", 400);
  if (!request.body) return apiError("INVALID_REQUEST", 400);

  let actor: string | null;
  try { actor = await authenticatedActor(); } catch (error) { return apiFailure(error, "auth.attachment_upload", "AUTH_UNAVAILABLE"); }
  if (!actor) return apiError("AUTH_REQUIRED", 401);
  const { workspaceId, attachmentId } = await context.params;
  if (!UuidV1.safeParse(workspaceId).success || !UuidV1.safeParse(attachmentId).success) return apiError("NOT_FOUND", 404);

  let brokerUrlText: string | undefined;
  let brokerToken: string | undefined;
  try {
    const config = webRuntimeConfig(process.env);
    brokerUrlText = config.NOITRA_STORAGE_BROKER_URL;
    brokerToken = config.NOITRA_STORAGE_BROKER_TOKEN;
  } catch (error) { return apiFailure(error, "attachment.broker_config", "INTAKE_UNAVAILABLE"); }
  if (!brokerUrlText || !brokerToken) return apiFailure(new Error("BROKER_CREDENTIALS_UNAVAILABLE"), "attachment.broker_config", "INTAKE_UNAVAILABLE");
  let brokerUrl: URL;
  try {
    brokerUrl = new URL(brokerUrlText);
    if ((brokerUrl.protocol !== "https:" && brokerUrl.hostname !== "127.0.0.1" && brokerUrl.hostname !== "localhost")
      || brokerUrl.username || brokerUrl.password || brokerUrl.search || brokerUrl.hash) return apiFailure(new Error("BROKER_URL_INVALID"), "attachment.broker_url", "INTAKE_UNAVAILABLE");
  } catch (error) { return apiFailure(error, "attachment.broker_url", "INTAKE_UNAVAILABLE"); }
  const target = new URL(`/internal/v1/workspaces/${workspaceId.toLowerCase()}/attachments/${attachmentId.toLowerCase()}/content`, brokerUrl);
  try {
    const upstream = await fetch(target, {
      method: "POST",
      headers: {
        authorization: `Bearer ${brokerToken}`,
        "content-type": "application/octet-stream",
        "content-length": String(length),
        "idempotency-key": key,
        "x-noitra-actor": actor,
      },
      body: request.body,
      signal: AbortSignal.timeout(130_000),
      duplex: "half",
    } as RequestInit & { duplex: "half" });
    const payload: unknown = await upstream.json().catch(() => null);
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return apiFailure(new Error("BROKER_RESPONSE_INVALID"), "attachment.broker_response", "INTAKE_UNAVAILABLE");
    const value = payload as Record<string, unknown>;
    if (upstream.ok) {
      if (value.schemaVersion !== 1 || value.state !== "stored" || value.attachmentId !== attachmentId.toLowerCase()
        || (value.versionId !== undefined && value.versionId !== null && !UuidV1.safeParse(value.versionId).success)
        || (value.replay !== undefined && typeof value.replay !== "boolean")) return apiFailure(new Error("BROKER_UPLOAD_RESPONSE_INVALID"), "attachment.broker_response", "INTAKE_UNAVAILABLE");
      const response = IntakeUploadResponseV1.safeParse({
        schemaVersion: 1,
        state: "stored",
        attachmentId: attachmentId.toLowerCase(),
        versionId: value.versionId ?? null,
        replay: value.replay ?? false,
      });
      if (!response.success) return apiFailure(new Error("BROKER_UPLOAD_CONTRACT_INVALID"), "attachment.broker_response", "INTAKE_UNAVAILABLE");
      return NextResponse.json(response.data, {
        status: 202,
        headers: { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff", "X-Request-Id": randomUUID() },
      });
    }
    if (!upstream.ok) {
      if (!value.error || typeof value.error !== "object" || Array.isArray(value.error)) return apiFailure(new Error("BROKER_ERROR_RESPONSE_INVALID"), "attachment.broker_response", "INTAKE_UNAVAILABLE");
      const error = value.error as Record<string, unknown>;
      const code = IntakeErrorCodeV1.safeParse(error.code);
      if (!code.success) return apiFailure(new Error("BROKER_ERROR_CODE_INVALID"), "attachment.broker_response", "INTAKE_UNAVAILABLE");
      const messages: Partial<Record<typeof code.data, string>> = {
        NOT_FOUND: "This workspace or attachment was not found.",
        INVALID_REQUEST: "Check the upload request and try again.",
        BODY_TOO_LARGE: "This file exceeds the 8 MiB upload limit.",
        UPLOAD_IN_PROGRESS: "This upload is still being processed. Retry with the same key after it finishes.",
        IDEMPOTENCY_CONFLICT: "This upload key was already used for different file contents.",
        ATTACHMENT_NOT_READY: "This attachment reservation has expired or is not ready.",
        UPLOAD_LENGTH_MISMATCH: "The received byte length does not match the declared file size.",
        UPLOAD_ALREADY_COMMITTED: "This attachment already has a committed upload.",
        LEASE_LOST: "The upload attempt expired. Retry with the same key.",
        QUOTA_EXCEEDED: "The workspace attachment quota has been reached.",
        STORAGE_UNAVAILABLE: "Private file storage is temporarily unavailable. Retry with the same key.",
        OBJECT_MISSING: "The stored upload could not be recovered. Start a new upload.",
        PAYLOAD_INTEGRITY_INVALID: "The stored upload failed an integrity check. Start a new upload.",
        RATE_LIMITED: "Attachment uploads are busy. Wait briefly and retry with the same key.",
      };
      const status = code.data === "NOT_FOUND" ? 404
        : code.data === "INVALID_REQUEST" ? 400
          : code.data === "BODY_TOO_LARGE" ? 413
              : ["QUOTA_EXCEEDED", "RATE_LIMITED"].includes(code.data) ? 429
              : ["UPLOAD_IN_PROGRESS", "IDEMPOTENCY_CONFLICT", "ATTACHMENT_NOT_READY", "UPLOAD_LENGTH_MISMATCH", "UPLOAD_ALREADY_COMMITTED", "LEASE_LOST"].includes(code.data) ? 409 : 503;
      const headers = new Headers({ "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" });
      if (code.data === "RATE_LIMITED") headers.set("Retry-After", "5");
      const requestId = status >= 500
        ? reportApiFailure(`attachment.broker.${code.data.toLowerCase()}`, new Error(`BROKER_${code.data}`))
        : randomUUID();
      return NextResponse.json({ error: { code: code.data, message: messages[code.data] ?? "Attachment intake is temporarily unavailable.", requestId } }, {
        status,
        headers,
      });
    }
    return apiFailure(new Error("BROKER_STATUS_UNCLASSIFIED"), "attachment.broker_response", "INTAKE_UNAVAILABLE");
  } catch (error) {
    // The broker may have committed after this connection timed out; retrying the same key resolves by digest.
    return apiFailure(error, "attachment.broker_upload", "INTAKE_UNAVAILABLE");
  }
}
