import { NextRequest, NextResponse } from "next/server";
import {
  ByokCredentialCreateRequestV1,
  ByokCredentialManagementV1,
  ByokCredentialMutationResponseV1,
  UuidV1,
} from "@noitra/contracts/v1";
import { queryRows } from "@noitra/persistence";
import { apiError, apiFailure, authenticatedActor, checkSameOrigin, mapDatabaseError, readBoundedJson } from "@/lib/http/api";
import { ByokModelCatalogError, listByokAccountModelsV1 } from "@/lib/providers/byok-account-models";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
type RouteContext = { params: Promise<{ workspaceId: string }> };
const privateHeaders = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" };

/** Log only schema paths and Zod issue codes; never include returned values. */
function logCredentialProjectionIssues(event: string, requestId: string | undefined, issues: readonly { path: PropertyKey[]; code: string }[]) {
  const safeIssues = issues.slice(0, 16).map((issue) => ({
    path: issue.path.map((part) => typeof part === "number" ? part
      : typeof part === "string" && /^[A-Za-z][A-Za-z0-9_]{0,63}$/u.test(part) ? part : "_"),
    code: /^[A-Za-z][A-Za-z0-9_]{0,63}$/u.test(issue.code) ? issue.code : "invalid",
  }));
  console.error(JSON.stringify({ level: "error", event, ...(requestId ? { requestId } : {}), issues: safeIssues }));
}

export async function GET(_request: NextRequest, context: RouteContext) {
  let actor: string | null;
  try { actor = await authenticatedActor(); }
  catch (error) { return apiFailure(error, "credentials.auth", "AUTH_UNAVAILABLE"); }
  if (!actor) return apiError("AUTH_REQUIRED", 401);
  const { workspaceId } = await context.params;
  if (!UuidV1.safeParse(workspaceId).success) return apiError("NOT_FOUND", 404);
  try {
    const rows = await queryRows<{ options: unknown }>("web",
      "select private.list_byok_credential_options($1::uuid,$2::uuid) as options", [actor, workspaceId]);
    const result = ByokCredentialManagementV1.safeParse(rows[0]?.options);
    if (!result.success) {
      logCredentialProjectionIssues("credential_list_projection_invalid", undefined, result.error.issues);
      return apiFailure(new Error("CREDENTIALS_RESPONSE_INVALID"), "credentials.list_projection", "CREDENTIALS_UNAVAILABLE");
    }
    return NextResponse.json(result.data, { headers: privateHeaders });
  } catch (error) { return mapDatabaseError(error, "CREDENTIALS_UNAVAILABLE", "credentials.list"); }
}

export async function POST(request: NextRequest, context: RouteContext) {
  if (!checkSameOrigin(request)) return apiError("ORIGIN_FORBIDDEN", 403);
  const suppliedRequestId = UuidV1.safeParse(request.headers.get("x-noitra-request-id"));
  const requestId = suppliedRequestId.success ? suppliedRequestId.data : undefined;
  if (request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") {
    return apiError("UNSUPPORTED_MEDIA_TYPE", 415, requestId);
  }
  const raw = await readBoundedJson(request);
  if (raw === "TOO_LARGE") return apiError("BODY_TOO_LARGE", 413, requestId);
  const parsed = ByokCredentialCreateRequestV1.safeParse(raw);
  if (!parsed.success) return apiError("INVALID_REQUEST", 400, requestId);
  let actor: string | null;
  try { actor = await authenticatedActor(); }
  catch (error) { return apiFailure(error, "credentials.auth", "AUTH_UNAVAILABLE", requestId); }
  if (!actor) return apiError("AUTH_REQUIRED", 401, requestId);
  const { workspaceId } = await context.params;
  if (!UuidV1.safeParse(workspaceId).success) return apiError("NOT_FOUND", 404, requestId);
  let management: ReturnType<typeof ByokCredentialManagementV1.parse>;
  try {
    const rows = await queryRows<{ options: unknown }>("web",
      "select private.list_byok_credential_options($1::uuid,$2::uuid) as options", [actor, workspaceId]);
    const parsedManagement = ByokCredentialManagementV1.safeParse(rows[0]?.options);
    if (!parsedManagement.success) {
      logCredentialProjectionIssues("credential_list_projection_invalid", requestId, parsedManagement.error.issues);
      return apiFailure(new Error("CREDENTIALS_RESPONSE_INVALID"), "credentials.provider_preflight", "CREDENTIALS_UNAVAILABLE", requestId);
    }
    management = parsedManagement.data;
  } catch (error) { return mapDatabaseError(error, "CREDENTIAL_VERIFICATION_UNAVAILABLE", "credentials.provider_preflight", requestId); }
  if (!management.canManageCredentials) return apiError("CREDENTIALS_READ_ONLY", 403, requestId);
  if (!management.providers.some((provider) => provider.providerKey === parsed.data.providerKey)) return apiError("NOT_FOUND", 404, requestId);

  try {
    await queryRows("web",
      "select private.assert_byok_credential_write_access($1::uuid,$2::uuid) as authorized", [actor, workspaceId]);
  } catch (error) { return mapDatabaseError(error, "CREDENTIAL_VERIFICATION_UNAVAILABLE", "credentials.provider_authorization", requestId); }
  try {
    await queryRows("web",
      "select private.assert_byok_provider_preflight_rate_limit($1::uuid,$2::uuid) as allowed", [actor, workspaceId]);
  } catch (error) { return mapDatabaseError(error, "CREDENTIAL_VERIFICATION_UNAVAILABLE", "credentials.provider_preflight_rate_limit", requestId); }

  let catalog: Awaited<ReturnType<typeof listByokAccountModelsV1>>;
  try {
    catalog = await listByokAccountModelsV1(parsed.data.providerKey, parsed.data.apiKey);
  } catch (error) {
    if (error instanceof ByokModelCatalogError) {
      if (error.code === "PROVIDER_KEY_REJECTED") return apiError("PROVIDER_KEY_REJECTED", 400, requestId);
      if (error.code === "PROVIDER_RATE_LIMITED") return apiError("PROVIDER_RATE_LIMITED", 429, requestId);
      if (error.code === "PROVIDER_CATALOG_INVALID") return apiError("PROVIDER_CATALOG_INVALID", 502, requestId);
      return apiError("PROVIDER_CATALOG_UNAVAILABLE", 502, requestId);
    }
    return apiFailure(error, "credentials.provider_catalog", "PROVIDER_CATALOG_UNAVAILABLE", requestId);
  }
  try {
    // The provider accepted this key before Vault stores it. Only bounded model
    // IDs/names and the verification time are persisted; the key stays in Vault.
    const rows = await queryRows<{ credential: unknown }>("web",
      "select private.create_verified_byok_vault_credential($1::uuid,$2::uuid,$3::text,$4::text,$5::jsonb,$6::jsonb,$7::boolean) as credential",
      [actor, workspaceId, parsed.data.providerKey, parsed.data.apiKey, JSON.stringify(parsed.data.allowedDataClasses), JSON.stringify(catalog.models), catalog.truncated]);
    const result = ByokCredentialMutationResponseV1.safeParse(rows[0]?.credential);
    if (!result.success || result.data.state !== "active") {
      if (!result.success) logCredentialProjectionIssues("credential_create_projection_invalid", requestId, result.error.issues);
      return apiFailure(new Error("CREDENTIAL_CREATE_RESPONSE_INVALID"), "credentials.create_projection", "CREDENTIALS_UNAVAILABLE", requestId);
    }
    return NextResponse.json(result.data, { status: 201, headers: { ...privateHeaders, ...(requestId ? { "X-Request-ID": requestId } : {}) } });
  } catch (error) {
    // A SQLSTATE returned by PostgreSQL means the single credential RPC
    // statement was rejected and rolled back. Keep transport failures
    // ambiguous because the server may have committed before losing the reply.
    const code = error && typeof error === "object" && "code" in error
      ? (error as { code?: unknown }).code
      : undefined;
    if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) {
      return apiFailure(error, "credentials.create_database", "CREDENTIAL_SAVE_REJECTED", requestId);
    }
    return mapDatabaseError(error, "CREDENTIALS_UNAVAILABLE", "credentials.create", requestId);
  }
}
