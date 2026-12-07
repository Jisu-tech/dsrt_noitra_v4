import { NextRequest, NextResponse } from "next/server";
import { ProviderBillingExportPreviewV1, ProviderBillingExportUploadReceiptV1, UuidV1 } from "@noitra/contracts/v1";
import { parseProviderBillingCsvV1 } from "@noitra/evaluation/billing-csv";
import { webRuntimeConfig } from "@noitra/runtime-config";
import { queryRows } from "@noitra/persistence";
import { apiError, apiFailure, authenticatedActor, checkSameOrigin, mapDatabaseError } from "@/lib/http/api";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 150;
type RouteContext = { params: Promise<{ workspaceId: string; uploadId: string }> };
const MAX_EXPORT_BYTES = 8 * 1024 * 1024;
const privateHeaders = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" };

async function readBoundedResponseBody(response: Response, maxBytes: number): Promise<Uint8Array | null> {
  if (!response.body) return null;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}

/** Return a bounded raw CSV preview to the authenticated workspace owner. */
export async function GET(request: NextRequest, context: RouteContext) {
  if (!checkSameOrigin(request)) return apiError("ORIGIN_FORBIDDEN", 403);
  let actor: string | null;
  try { actor = await authenticatedActor(); }
  catch (error) { return apiFailure(error, "billing_export.preview_auth", "PROVIDER_BILLING_EXPORT_UNAVAILABLE"); }
  if (!actor) return apiError("AUTH_REQUIRED", 401);
  const { workspaceId, uploadId } = await context.params;
  if (!UuidV1.safeParse(workspaceId).success || !UuidV1.safeParse(uploadId).success) return apiError("NOT_FOUND", 404);

  let receipt: ReturnType<typeof ProviderBillingExportUploadReceiptV1.parse>;
  try {
    const rows = await queryRows<{ receipt: unknown }>("web",
      "select private.read_provider_billing_export_upload_for_owner_v1($1::uuid,$2::uuid,$3::uuid) as receipt",
      [actor, workspaceId, uploadId]);
    const parsed = ProviderBillingExportUploadReceiptV1.safeParse(rows[0]?.receipt);
    if (!parsed.success || parsed.data.uploadId !== uploadId.toLowerCase() || parsed.data.state !== "review_required") {
      return apiError("NOT_FOUND", 404);
    }
    receipt = parsed.data;
  } catch (error) { return mapDatabaseError(error, "PROVIDER_BILLING_EXPORT_UNAVAILABLE", "billing_export.preview_owner_read"); }

  let brokerUrlText: string | undefined;
  let brokerToken: string | undefined;
  try {
    const config = webRuntimeConfig(process.env);
    brokerUrlText = config.NOITRA_STORAGE_BROKER_URL;
    brokerToken = config.NOITRA_STORAGE_BROKER_TOKEN;
  } catch (error) { return apiFailure(error, "billing_export.preview_broker_config", "PROVIDER_BILLING_EXPORT_UNAVAILABLE"); }
  if (!brokerUrlText || !brokerToken) return apiFailure(new Error("BROKER_CREDENTIALS_UNAVAILABLE"), "billing_export.preview_broker_config", "PROVIDER_BILLING_EXPORT_UNAVAILABLE");
  let brokerUrl: URL;
  try {
    brokerUrl = new URL(brokerUrlText);
    if ((brokerUrl.protocol !== "https:" && brokerUrl.hostname !== "127.0.0.1" && brokerUrl.hostname !== "localhost")
      || brokerUrl.username || brokerUrl.password || brokerUrl.search || brokerUrl.hash) throw new Error("BROKER_URL_INVALID");
  } catch (error) { return apiFailure(error, "billing_export.preview_broker_url", "PROVIDER_BILLING_EXPORT_UNAVAILABLE"); }
  const target = new URL(`/internal/v1/provider-billing-exports/${workspaceId.toLowerCase()}/${uploadId.toLowerCase()}/content`, brokerUrl);
  try {
    const upstream = await fetch(target, { method: "GET", headers: { authorization: `Bearer ${brokerToken}`,
      accept: "application/octet-stream", "x-noitra-actor": actor, "x-noitra-workspace": workspaceId.toLowerCase() },
      cache: "no-store", signal: AbortSignal.timeout(30_000) });
    if (!upstream.ok) return apiFailure(new Error(`BROKER_PREVIEW_HTTP_${upstream.status}`), "billing_export.preview_broker_response", "PROVIDER_BILLING_EXPORT_UNAVAILABLE");
    const contentLength = upstream.headers.get("content-length");
    if (!contentLength || !/^\d{1,8}$/.test(contentLength) || Number(contentLength) !== receipt.byteLength
      || upstream.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/octet-stream") {
      return apiFailure(new Error("BROKER_PREVIEW_RESPONSE_INVALID"), "billing_export.preview_broker_response", "PROVIDER_BILLING_EXPORT_UNAVAILABLE");
    }
    const bytes = await readBoundedResponseBody(upstream, MAX_EXPORT_BYTES);
    if (!bytes || bytes.byteLength !== receipt.byteLength) return apiFailure(new Error("BROKER_PREVIEW_LENGTH_MISMATCH"), "billing_export.preview_integrity", "PROVIDER_BILLING_EXPORT_UNAVAILABLE");
    const digestInput = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(digestInput).set(bytes);
    const digest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", digestInput)), (value) => value.toString(16).padStart(2, "0")).join("");
    if (digest !== receipt.sha256) return apiFailure(new Error("BROKER_PREVIEW_DIGEST_MISMATCH"), "billing_export.preview_integrity", "PROVIDER_BILLING_EXPORT_UNAVAILABLE");
    const csv = parseProviderBillingCsvV1(bytes);
    if (!csv.ok) return apiError("PROVIDER_BILLING_EXPORT_INVALID", 422);
    const preview = ProviderBillingExportPreviewV1.safeParse({ schemaVersion: 1, uploadId: receipt.uploadId,
      provider: receipt.provider, sha256: receipt.sha256, byteLength: receipt.byteLength,
      headers: csv.headers, sampleRows: csv.rows.slice(0, 20), totalRows: csv.rows.length,
      hadUtf8Bom: csv.hadUtf8Bom, reviewOnly: true });
    if (!preview.success) return apiFailure(new Error("PROVIDER_BILLING_EXPORT_PREVIEW_INVALID"), "billing_export.preview_contract", "PROVIDER_BILLING_EXPORT_UNAVAILABLE");
    return NextResponse.json(preview.data, { headers: privateHeaders });
  } catch (error) { return apiFailure(error, "billing_export.preview_fetch", "PROVIDER_BILLING_EXPORT_UNAVAILABLE"); }
}

/** Upload exact CSV bytes to the private broker after the owner-scoped record is prepared. */
export async function PUT(request: NextRequest, context: RouteContext) {
  if (!checkSameOrigin(request)) return apiError("ORIGIN_FORBIDDEN", 403);
  if (request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/octet-stream") {
    return apiError("UNSUPPORTED_MEDIA_TYPE", 415);
  }
  const lengthText = request.headers.get("content-length");
  if (!lengthText || !/^\d{1,8}$/.test(lengthText)) return apiError("PROVIDER_BILLING_EXPORT_INVALID", 400);
  const length = Number(lengthText);
  if (length < 1) return apiError("PROVIDER_BILLING_EXPORT_INVALID", 400);
  if (length > MAX_EXPORT_BYTES) return apiError("BODY_TOO_LARGE", 413);
  if (!request.body) return apiError("PROVIDER_BILLING_EXPORT_INVALID", 400);
  let actor: string | null;
  try { actor = await authenticatedActor(); }
  catch (error) { return apiFailure(error, "billing_export.auth", "PROVIDER_BILLING_EXPORT_UNAVAILABLE"); }
  if (!actor) return apiError("AUTH_REQUIRED", 401);
  const { workspaceId, uploadId } = await context.params;
  if (!UuidV1.safeParse(workspaceId).success || !UuidV1.safeParse(uploadId).success) return apiError("NOT_FOUND", 404);

  let prepared: ReturnType<typeof ProviderBillingExportUploadReceiptV1.parse>;
  try {
    const rows = await queryRows<{ receipt: unknown }>("web",
      "select private.read_provider_billing_export_upload_for_owner_v1($1::uuid,$2::uuid,$3::uuid) as receipt",
      [actor, workspaceId, uploadId]);
    const receipt = ProviderBillingExportUploadReceiptV1.safeParse(rows[0]?.receipt);
    if (!receipt.success || receipt.data.uploadId !== uploadId.toLowerCase()) return apiError("NOT_FOUND", 404);
    prepared = receipt.data;
  } catch (error) { return mapDatabaseError(error, "PROVIDER_BILLING_EXPORT_UNAVAILABLE", "billing_export.owner_read"); }
  if (prepared.byteLength !== length) return apiError("PROVIDER_BILLING_EXPORT_INVALID", 409);
  if (prepared.state === "review_required") return NextResponse.json({ ...prepared, replayed: true }, { headers: privateHeaders });

  let brokerUrlText: string | undefined;
  let brokerToken: string | undefined;
  try {
    const config = webRuntimeConfig(process.env);
    brokerUrlText = config.NOITRA_STORAGE_BROKER_URL;
    brokerToken = config.NOITRA_STORAGE_BROKER_TOKEN;
  } catch (error) { return apiFailure(error, "billing_export.broker_config", "PROVIDER_BILLING_EXPORT_UNAVAILABLE"); }
  if (!brokerUrlText || !brokerToken) return apiFailure(new Error("BROKER_CREDENTIALS_UNAVAILABLE"), "billing_export.broker_config", "PROVIDER_BILLING_EXPORT_UNAVAILABLE");
  let brokerUrl: URL;
  try {
    brokerUrl = new URL(brokerUrlText);
    if ((brokerUrl.protocol !== "https:" && brokerUrl.hostname !== "127.0.0.1" && brokerUrl.hostname !== "localhost")
      || brokerUrl.username || brokerUrl.password || brokerUrl.search || brokerUrl.hash) throw new Error("BROKER_URL_INVALID");
  } catch (error) { return apiFailure(error, "billing_export.broker_url", "PROVIDER_BILLING_EXPORT_UNAVAILABLE"); }
  const target = new URL(`/internal/v1/provider-billing-exports/${workspaceId.toLowerCase()}/${uploadId.toLowerCase()}/content`, brokerUrl);
  try {
    const upstream = await fetch(target, {
      method: "POST",
      headers: { authorization: `Bearer ${brokerToken}`, "content-type": "application/octet-stream",
        "content-length": String(length), "x-noitra-actor": actor, "x-noitra-workspace": workspaceId.toLowerCase() },
      body: request.body, signal: AbortSignal.timeout(130_000), duplex: "half",
    } as RequestInit & { duplex: "half" });
    const payload: unknown = await upstream.json().catch(() => null);
    const receipt = ProviderBillingExportUploadReceiptV1.safeParse(payload);
    if (upstream.ok && receipt.success && receipt.data.uploadId === uploadId.toLowerCase()
      && receipt.data.state === "review_required" && receipt.data.sha256 === prepared.sha256
      && receipt.data.byteLength === prepared.byteLength && receipt.data.reviewRequired) {
      return NextResponse.json(receipt.data, { status: 202, headers: privateHeaders });
    }
    if (upstream.status === 409) return apiError("PROVIDER_BILLING_EXPORT_INVALID", 409);
    return apiFailure(new Error(receipt.success ? "BROKER_UPLOAD_SCOPE_MISMATCH" : "BROKER_UPLOAD_RESPONSE_INVALID"),
      "billing_export.broker_response", "PROVIDER_BILLING_EXPORT_UNAVAILABLE");
  } catch (error) { return apiFailure(error, "billing_export.broker_upload", "PROVIDER_BILLING_EXPORT_UNAVAILABLE"); }
}
