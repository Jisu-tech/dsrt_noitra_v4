import { NextRequest, NextResponse } from "next/server";
import { WorkspaceCreateRequestV1, WorkspaceCreateResponseV1, WorkspaceListV1 } from "@noitra/contracts/v1";
import { queryRows } from "@noitra/persistence";
import { apiError, apiFailure, authenticatedActor, checkSameOrigin, mapDatabaseError, readBoundedJson } from "@/lib/http/api";
import { projectExecutableWorkspaceModeList } from "@/lib/workspace-capabilities";
import { webRuntimeConfig } from "@noitra/runtime-config";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  let actor: string | null;
  try { actor = await authenticatedActor(); } catch (error) { return apiFailure(error, "auth.workspaces", "AUTH_UNAVAILABLE"); }
  if (!actor) return apiError("AUTH_REQUIRED", 401);
  try {
    const rows = await queryRows<{ workspaces: unknown }>("web", "select private.list_workspaces($1::uuid) as workspaces", [actor]);
    const projection = WorkspaceListV1.safeParse({ schemaVersion: 1, workspaces: rows[0]?.workspaces ?? [] });
    if (!projection.success) return apiFailure(new Error("WORKSPACE_LIST_CONTRACT_INVALID"), "workspace.list_projection", "ADMISSION_UNAVAILABLE");
    const result = WorkspaceListV1.parse({ ...projection.data,
      workspaces: projectExecutableWorkspaceModeList(projection.data.workspaces) });
    return NextResponse.json(result, { headers: { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" } });
  } catch (error) { return mapDatabaseError(error, "ADMISSION_UNAVAILABLE", "workspace.list"); }
}

export async function POST(request: NextRequest) {
  if (!checkSameOrigin(request)) return apiError("ORIGIN_FORBIDDEN", 403);
  if (request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") {
    return apiError("UNSUPPORTED_MEDIA_TYPE", 415);
  }
  const raw = await readBoundedJson(request);
  if (raw === "TOO_LARGE") return apiError("BODY_TOO_LARGE", 413);
  const parsed = WorkspaceCreateRequestV1.safeParse(raw);
  if (!parsed.success) return apiError("INVALID_REQUEST", 400);
  let actor: string | null;
  try { actor = await authenticatedActor(); }
  catch (error) { return apiFailure(error, "workspace.bootstrap.auth", "AUTH_UNAVAILABLE"); }
  if (!actor) return apiError("AUTH_REQUIRED", 401);
  try {
    const config = webRuntimeConfig(process.env);
    const rpc = config.NOITRA_PRODUCT_PROFILE === "live"
      ? "private.create_first_owner_workspace_live_v1($1::uuid,$2::text)"
      : "private.create_first_owner_workspace($1::uuid,$2::text)";
    const rows = await queryRows<{ workspace: unknown }>("web",
      `select ${rpc} as workspace`, [actor, parsed.data.name]);
    const result = WorkspaceCreateResponseV1.safeParse(rows[0]?.workspace);
    if (!result.success) return apiFailure(new Error("WORKSPACE_BOOTSTRAP_RESPONSE_INVALID"), "workspace.bootstrap.contract", "ADMISSION_UNAVAILABLE");
    return NextResponse.json(result.data, { status: 201, headers: { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" } });
  } catch (error) { return mapDatabaseError(error, "ADMISSION_UNAVAILABLE", "workspace.bootstrap.create"); }
}
