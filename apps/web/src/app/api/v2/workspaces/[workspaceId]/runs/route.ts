import { NextRequest, NextResponse } from "next/server";
import {
  QuoteIntakeSnapshotV1,
  SealedIntakeBodyV1,
  UuidV1,
  type SealedIntakeV1,
} from "@noitra/contracts/v1";
import {
  WorkRouteAdmissionReceiptV2,
  WorkRouteAdmissionRequestV2,
} from "@noitra/contracts/v2";
import { canonicalJson, digestJson } from "@noitra/admission";
import { materializeTextIntakeSnapshotV1, sealIntakeV1 } from "@noitra/intake";
import { queryRows } from "@noitra/persistence";
import { MODEL_EXECUTION_RELEASED_V1, webRuntimeConfig } from "@noitra/runtime-config";
import {
  apiError,
  apiFailure,
  authenticatedActor,
  checkSameOrigin,
  hasWorkAttachments,
  mapDatabaseError,
  readBoundedJson,
} from "@/lib/http/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type RouteContext = { params: Promise<{ workspaceId: string }> };

export async function POST(request: NextRequest, context: RouteContext) {
  if (!checkSameOrigin(request)) return apiError("ORIGIN_FORBIDDEN", 403);
  if (!request.headers.get("content-type")?.toLowerCase().startsWith("application/json")) {
    return apiError("UNSUPPORTED_MEDIA_TYPE", 415);
  }
  const key = request.headers.get("idempotency-key");
  if (!key || key.length < 8 || key.length > 180 || /[\r\n]/.test(key)) {
    return apiError("INVALID_REQUEST", 400);
  }

  const raw = await readBoundedJson(request);
  if (raw === "TOO_LARGE") return apiError("BODY_TOO_LARGE", 413);
  if (hasWorkAttachments(raw)) return apiError("ATTACHMENTS_UNAVAILABLE", 422);
  const parsed = WorkRouteAdmissionRequestV2.safeParse(raw);
  if (!parsed.success || parsed.data.mode.kind !== "work") return apiError("INVALID_REQUEST", 400);
  if (parsed.data.mode.routeSelection.kind !== "byok_model") {
    return apiError("ADMISSION_UNAVAILABLE", 503);
  }

  let actor: string | null;
  try {
    actor = await authenticatedActor();
  } catch (error) {
    return apiFailure(error, "auth.run_admission_v2", "AUTH_UNAVAILABLE");
  }
  if (!actor) return apiError("AUTH_REQUIRED", 401);

  const { workspaceId } = await context.params;
  if (!UuidV1.safeParse(workspaceId).success) return apiError("NOT_FOUND", 404);

  const proposal = {
    schemaVersion: parsed.data.schemaVersion,
    mode: parsed.data.mode,
    input: parsed.data.input,
  };
  const proposalDigest = digestJson(proposal);
  const submitDigest = digestJson(parsed.data);

  try {
    const config = webRuntimeConfig(process.env);
    if (config.NOITRA_PRODUCT_PROFILE !== "live" || config.NOITRA_WORK_BYOK_PROFILE !== "enabled") return apiError("ADMISSION_UNAVAILABLE", 503);
    if (!MODEL_EXECUTION_RELEASED_V1) return apiError("MODEL_EXECUTION_NOT_RELEASED", 503);

    const snapshotRows = await queryRows<{ snapshot: unknown }>("web",
      "select private.get_quote_intake_snapshot($1::uuid,$2::uuid,$3::uuid,$4::jsonb) as snapshot",
      [actor, workspaceId, parsed.data.quoteId, JSON.stringify(parsed.data.input.attachmentIds)]);
    const snapshot = QuoteIntakeSnapshotV1.safeParse(snapshotRows[0]?.snapshot);
    if (!snapshot.success || snapshot.data.quoteId !== parsed.data.quoteId) {
      return apiFailure(new Error("QUOTE_INTAKE_SNAPSHOT_CONTRACT_INVALID"), "run.v2_intake_snapshot", "ADMISSION_UNAVAILABLE");
    }

    const intakePolicyRevision = snapshot.data.intakePolicyRevision ?? config.NOITRA_ADMISSION_POLICY_REVISION;
    if (snapshot.data.attachments.length > 0 && intakePolicyRevision !== config.NOITRA_ADMISSION_POLICY_REVISION) {
      return apiError("ATTACHMENTS_UNAVAILABLE", 422);
    }

    let intake: SealedIntakeV1;
    if (snapshot.data.attachments.length === 0) {
      const materialized = materializeTextIntakeSnapshotV1({
        originalText: parsed.data.input.text,
        intakePolicyRevision,
        attachments: [],
      });
      if (!materialized.ok) return apiError("INVALID_REQUEST", 400);
      intake = materialized.intake;
    } else {
      const sealed = sealIntakeV1({
        schemaVersion: 1,
        originalText: parsed.data.input.text,
        taskTextSource: { kind: "prompt" },
        attachments: snapshot.data.attachments,
        intakePolicyRevision,
      });
      if (!sealed.ok) return apiError("INVALID_REQUEST", 400);
      intake = sealed.intake;
    }
    if (!SealedIntakeBodyV1.safeParse(intake.body).success) return apiError("INVALID_REQUEST", 400);

    const canonicalBody = Buffer.from(canonicalJson(intake.body), "utf8");
    const rows = await queryRows<{ receipt: unknown }>("web",
      "select private.admit_live_work_byok_sealed_v2($1::uuid,$2::uuid,$3::jsonb,$4::jsonb,$5::bytea,$6::uuid,$7::text,$8::text,$9::text,$10::text) as receipt",
      [actor, workspaceId, JSON.stringify(parsed.data), JSON.stringify(intake.body), canonicalBody,
        parsed.data.quoteId, proposalDigest, submitDigest, intake.digest, key]);
    const receipt = WorkRouteAdmissionReceiptV2.safeParse(rows[0]?.receipt);
    if (!receipt.success) {
      return apiFailure(new Error("WORK_BYOK_ADMISSION_RECEIPT_INVALID"), "run.v2_admission_projection", "ADMISSION_UNAVAILABLE");
    }
    return NextResponse.json(receipt.data, {
      status: 202,
      headers: { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" },
    });
  } catch (error) {
    return mapDatabaseError(error, "ADMISSION_UNAVAILABLE", "run.v2_admit");
  }
}
