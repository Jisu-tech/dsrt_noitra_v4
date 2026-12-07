import { NextRequest, NextResponse } from "next/server";
import { IntakeAttachmentRemovalV1, IntakeAttachmentStatusV1, UuidV1 } from "@noitra/contracts/v1";
import { queryRows } from "@noitra/persistence";
import { webRuntimeConfig } from "@noitra/runtime-config";
import { apiError, apiFailure, authenticatedActor, checkSameOrigin, mapDatabaseError } from "@/lib/http/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ workspaceId: string; attachmentId: string }> };

export async function GET(_request: NextRequest, context: RouteContext) {
  let actor: string | null;
  try {
    actor = await authenticatedActor();
  } catch (error) {
    return apiFailure(error, "auth.attachment_status", "AUTH_UNAVAILABLE");
  }
  if (!actor) return apiError("AUTH_REQUIRED", 401);
  const { workspaceId, attachmentId } = await context.params;
  if (!UuidV1.safeParse(workspaceId).success || !UuidV1.safeParse(attachmentId).success) return apiError("NOT_FOUND", 404);
  try {
    const config = webRuntimeConfig(process.env);
    if (config.NOITRA_INTAKE_PROFILE !== "enabled") return apiError("ATTACHMENTS_UNAVAILABLE", 503);
  } catch (error) {
    return apiFailure(error, "attachment.status_config", "INTAKE_UNAVAILABLE");
  }
  try {
    const rows = await queryRows<{ status: unknown }>(
      "web",
      "select private.get_intake_attachment_status($1::uuid,$2::uuid,$3::uuid) as status",
      [actor, workspaceId, attachmentId],
    );
    const raw = rows[0]?.status;
    if (raw === null || raw === undefined) return apiError("NOT_FOUND", 404);
    const status = IntakeAttachmentStatusV1.safeParse(raw);
    if (!status.success) return apiFailure(new Error("ATTACHMENT_STATUS_CONTRACT_INVALID"), "attachment.status_projection", "INTAKE_UNAVAILABLE");
    return NextResponse.json(status.data, { status: 200, headers: { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" } });
  } catch (error) {
    return mapDatabaseError(error, "INTAKE_UNAVAILABLE", "attachment.status");
  }
}

const INT64_MAX = 9_223_372_036_854_775_807n;

export async function DELETE(request: NextRequest, context: RouteContext) {
  let actor: string | null;
  try { actor = await authenticatedActor(); }
  catch (error) { return apiFailure(error, "auth.attachment_removal", "AUTH_UNAVAILABLE"); }
  if (!actor) return apiError("AUTH_REQUIRED", 401);
  if (!checkSameOrigin(request)) return apiError("ORIGIN_FORBIDDEN", 403);

  const { workspaceId, attachmentId } = await context.params;
  if (!UuidV1.safeParse(workspaceId).success || !UuidV1.safeParse(attachmentId).success) return apiError("NOT_FOUND", 404);
  const idempotencyKey = request.headers.get("idempotency-key");
  const ifMatch = request.headers.get("if-match");
  const epoch = ifMatch?.match(/^"([1-9][0-9]{0,18})"$/u)?.[1];
  if (!idempotencyKey || idempotencyKey.length < 8 || idempotencyKey.length > 180
    // eslint-disable-next-line no-control-regex -- reject HTTP control bytes in the idempotency key
    || /[\u0000-\u001f\u007f]/u.test(idempotencyKey) || !epoch || BigInt(epoch) > INT64_MAX
    || (request.headers.has("content-length") && request.headers.get("content-length") !== "0") || request.body) {
    return apiError("INVALID_REQUEST", 400);
  }
  try {
    const config = webRuntimeConfig(process.env);
    if (config.NOITRA_INTAKE_PROFILE !== "enabled") return apiError("ATTACHMENTS_UNAVAILABLE", 503);
  } catch (error) { return apiFailure(error, "attachment.removal_config", "INTAKE_UNAVAILABLE"); }

  try {
    const rows = await queryRows<{ removal: unknown }>(
      "web",
      "select private.remove_intake_attachment($1::uuid,$2::uuid,$3::uuid,$4::bigint,$5::text) as removal",
      [actor, workspaceId, attachmentId, epoch, idempotencyKey],
    );
    const removal = IntakeAttachmentRemovalV1.safeParse(rows[0]?.removal);
    if (!removal.success) return apiFailure(new Error("ATTACHMENT_REMOVAL_CONTRACT_INVALID"), "attachment.removal_projection", "INTAKE_UNAVAILABLE");
    return NextResponse.json(removal.data, { status: 202, headers: { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" } });
  } catch (error) { return mapDatabaseError(error, "INTAKE_UNAVAILABLE", "attachment.remove"); }
}
