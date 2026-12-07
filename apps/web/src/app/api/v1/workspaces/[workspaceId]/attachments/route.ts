import { NextRequest, NextResponse } from "next/server";
import { digestJson } from "@noitra/admission";
import { IntakeCreateRequestV1, IntakeCreateResponseV1, UuidV1 } from "@noitra/contracts/v1";
import { queryRows } from "@noitra/persistence";
import { webRuntimeConfig } from "@noitra/runtime-config";
import { apiError, apiFailure, authenticatedActor, checkSameOrigin, mapDatabaseError, readBoundedJson } from "@/lib/http/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ workspaceId: string }> };
type CreatedAttachment = {
  schemaVersion: 1;
  attachmentId: string;
  state: string;
  declaredBytes: number;
  expiresAt: string;
};

export async function POST(request: NextRequest, context: RouteContext) {
  if (!checkSameOrigin(request)) return apiError("ORIGIN_FORBIDDEN", 403);
  const mediaType = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (mediaType !== "application/json") return apiError("UNSUPPORTED_MEDIA_TYPE", 415);
  const raw = await readBoundedJson(request);
  if (raw === "TOO_LARGE") return apiError("BODY_TOO_LARGE", 413);
  const parsed = IntakeCreateRequestV1.safeParse(raw);
  if (!parsed.success) return apiError("INVALID_REQUEST", 400);
  const idempotencyKey = request.headers.get("idempotency-key");
  const idempotencyKeyBytes = idempotencyKey ? new TextEncoder().encode(idempotencyKey).byteLength : 0;
  if (!idempotencyKey || idempotencyKeyBytes < 8 || idempotencyKeyBytes > 180
    // Control characters cannot be allowed in idempotency values used in headers and logs.
    // eslint-disable-next-line no-control-regex
    || /[\u0000-\u001f\u007f]/u.test(idempotencyKey)) return apiError("INVALID_REQUEST", 400);

  let actor: string | null;
  try { actor = await authenticatedActor(); } catch (error) { return apiFailure(error, "auth.attachment_create", "AUTH_UNAVAILABLE"); }
  if (!actor) return apiError("AUTH_REQUIRED", 401);
  const { workspaceId } = await context.params;
  if (!UuidV1.safeParse(workspaceId).success) return apiError("NOT_FOUND", 404);
  let limitsRevision: string | undefined;
  try {
    const config = webRuntimeConfig(process.env);
    if (config.NOITRA_INTAKE_PROFILE !== "enabled") return apiError("ATTACHMENTS_UNAVAILABLE", 503);
    limitsRevision = config.NOITRA_INTAKE_POLICY_REVISION;
  }
  catch (error) { return apiFailure(error, "attachment.runtime_config", "INTAKE_UNAVAILABLE"); }
  if (!limitsRevision) return apiFailure(new Error("INTAKE_POLICY_REVISION_MISSING"), "attachment.runtime_config", "INTAKE_UNAVAILABLE");

  const requestDigest = digestJson(parsed.data);
  try {
    const rows = await queryRows<{ attachment: CreatedAttachment }>(
      "web",
      "select private.create_intake_attachment($1::uuid,$2::uuid,$3::text,$4::text,$5::text,$6::text,$7::bigint,$8::text) as attachment",
      [actor, workspaceId, idempotencyKey, requestDigest, parsed.data.declaredMediaType, parsed.data.filename, parsed.data.byteLength, limitsRevision],
    );
    const created = rows[0]?.attachment;
    if (!created || created.schemaVersion !== 1) return apiFailure(new Error("ATTACHMENT_CREATE_RESPONSE_INVALID"), "attachment.create_response", "INTAKE_UNAVAILABLE");
    const response = IntakeCreateResponseV1.safeParse({
      schemaVersion: 1,
      attachmentId: created.attachmentId,
      state: created.state,
      byteLength: created.declaredBytes,
      uploadUrl: `/api/v1/workspaces/${workspaceId.toLowerCase()}/attachments/${created.attachmentId}/content`,
      expiresAt: created.expiresAt,
    });
    if (!response.success) return apiFailure(new Error("ATTACHMENT_CREATE_CONTRACT_INVALID"), "attachment.create_response", "INTAKE_UNAVAILABLE");
    return NextResponse.json(response.data, {
      status: 201,
      headers: { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" },
    });
  } catch (error) { return mapDatabaseError(error, "INTAKE_UNAVAILABLE", "attachment.create"); }
}
