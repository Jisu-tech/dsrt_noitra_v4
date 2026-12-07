import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { classifyExecutionNodeArtifactUploadErrorV1, retryExecutionNodeArtifactStorageV1 } from "./execution-node-artifact-finalization.js";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";
import { canonicalJson, digestJson } from "@noitra/admission";
import { ContextAttachmentSourceClaimV1, ContextJobClaimV1, ContextJobPreparationV1, ExecutionCandidateArtifactV1, ExecutionNodeArtifactV1, ExecutionRequestProofV1, EXECUTION_MAX_OUTPUT_BYTES_V1, IntakeScanClaimV1, PlanCandidateV1, type ExecutionNodeArtifact } from "@noitra/contracts/v1";
import { normalizeTextAttachmentV1 } from "@noitra/intake";
import type { Pool } from "pg";
import { verifyExecutionCandidateArtifactV1, verifyExecutionNodeArtifactManifestV1, verifyExecutionNodeArtifactV1 } from "@noitra/execution";
import { RegistryCapturedSourcePageMetadataV1 } from "@noitra/registry";
import { scanWithClamAv } from "./intake/clamav.js";
import { sealObservedIntakeScanV1 } from "./intake/scan-receipt.js";

const MAX_UPLOAD_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_MS = 120_000;
const IDLE_TIMEOUT_MS = 30_000;
const LEASE_RENEW_INTERVAL_MS = 15_000;
const ORIGINALS_BUCKET = "noitra-input-originals";
const DERIVED_BUCKET = "noitra-input-derived";
const EXECUTION_CANDIDATES_BUCKET = "noitra-execution-candidates";
const BILLING_SOURCE_BUCKET = "noitra-billing-source";
const MAX_BILLING_SOURCE_BYTES = 8 * 1024 * 1024;
const REGISTRY_EVIDENCE_BUCKET = "noitra-registry-evidence";
const MAX_REGISTRY_EVIDENCE_BYTES = 5 * 1024 * 1024;

type UploadCommand =
  | { schemaVersion: 1; mode: "write"; attemptId: string; versionId: string; objectKey: string; expectedBytes: number; fence: string; leaseUntil: string }
  | { schemaVersion: 1; mode: "recover"; attemptId: string; versionId: string; objectKey: string; expectedBytes: number; expectedSha256: string; fence: string; leaseUntil: string }
  | { schemaVersion: 1; mode: "verify_replay"; attemptId: string; versionId: string; expectedBytes: number; expectedSha256: string; fence: string };

type PreparedCommand = {
  schemaVersion: 1;
  state: "prepared";
  attemptId: string;
  objectKey: string;
  expectedBytes: number;
  sha256: string;
  fence: string;
  leaseUntil: string;
};

type RecoveredUpload = {
  schemaVersion: 1;
  actorId: string;
  workspaceId: string;
  attachmentId: string;
  attemptId: string;
  versionId: string;
  objectKey: string;
  expectedBytes: number;
  expectedSha256: string;
  accessEpoch: number | string;
  fence: string;
};

type StorageDeletion = {
  schemaVersion: 1;
  workspaceId: string;
  attachmentId: string;
  deletionId: string;
  bucket: "noitra-input-originals" | "noitra-input-derived";
  objectKey: string;
  fence: string;
};

type IntakeScannerConfig = { host: string; port: number };

type BrokerErrorCode =
  | "INVALID_REQUEST" | "BODY_TOO_LARGE" | "NOT_FOUND" | "UPLOAD_IN_PROGRESS"
  | "IDEMPOTENCY_CONFLICT" | "ATTACHMENT_NOT_READY" | "UPLOAD_LENGTH_MISMATCH"
  | "UPLOAD_ALREADY_COMMITTED" | "LEASE_LOST" | "QUOTA_EXCEEDED" | "RATE_LIMITED" | "INTAKE_UNAVAILABLE"
  | "STORAGE_UNAVAILABLE" | "OBJECT_MISSING" | "PAYLOAD_INTEGRITY_INVALID";

class BrokerError extends Error {
  constructor(readonly code: BrokerErrorCode, readonly status: number) { super(code); }
}

type BrokerConfig = { host: string; port: number; maxConcurrent: number; token: Buffer; verifierToken: Buffer | null;
  supabaseUrl: string; serviceKey: string; pool: Pool };
let brokerServer: Server | null = null;
let activeUploads = 0;
let brokerShutdownController: AbortController | null = null;
const activeBrokerTasks = new Set<Promise<void>>();

function readConfig(pool: Pool): BrokerConfig | null {
  const values = [process.env.NOITRA_STORAGE_BROKER_PORT, process.env.NOITRA_STORAGE_BROKER_TOKEN,
    process.env.NOITRA_STORAGE_SERVICE_KEY, process.env.NOITRA_STORAGE_BROKER_MAX_CONCURRENT];
  if (values.every((value) => !value)) return null;
  if (values.some((value) => !value)) throw new Error("STORAGE_BROKER_CONFIGURATION_INCOMPLETE");
  const port = Number(process.env.NOITRA_STORAGE_BROKER_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("STORAGE_BROKER_PORT_INVALID");
  const maxConcurrent = Number(process.env.NOITRA_STORAGE_BROKER_MAX_CONCURRENT);
  if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1 || maxConcurrent > 3) throw new Error("STORAGE_BROKER_CONCURRENCY_INVALID");
  const tokenText = process.env.NOITRA_STORAGE_BROKER_TOKEN!;
  if (Buffer.byteLength(tokenText, "utf8") < 32) throw new Error("STORAGE_BROKER_TOKEN_TOO_SHORT");
  const verifierTokenText = process.env.NOITRA_VERIFIER_STORAGE_BROKER_TOKEN;
  if (verifierTokenText && (verifierTokenText === tokenText || Buffer.byteLength(verifierTokenText, "utf8") < 32)) {
    throw new Error("VERIFIER_STORAGE_BROKER_TOKEN_INVALID");
  }
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  if (!supabaseUrl) throw new Error("SUPABASE_URL_MISSING");
  const parsedUrl = new URL(supabaseUrl);
  if (parsedUrl.protocol !== "https:" && parsedUrl.hostname !== "127.0.0.1" && parsedUrl.hostname !== "localhost") {
    throw new Error("SUPABASE_URL_REQUIRES_HTTPS");
  }
  return {
    host: process.env.NOITRA_STORAGE_BROKER_HOST ?? "127.0.0.1", port, maxConcurrent, token: Buffer.from(tokenText),
    verifierToken: verifierTokenText ? Buffer.from(verifierTokenText) : null,
    supabaseUrl: parsedUrl.origin, serviceKey: process.env.NOITRA_STORAGE_SERVICE_KEY!, pool,
  };
}

function createStorageClient(config: BrokerConfig, signal: AbortSignal): SupabaseClient {
  const fetchWithDeadline: typeof fetch = (input, init) => {
    const headers = new Headers(init?.headers);
    // Opaque Supabase sb_secret_* keys are API keys, not JWTs. Sending one as
    // a Bearer token makes the gateway reject it as an invalid JWT. The
    // legacy service_role JWT is also accepted through the apikey header.
    headers.set("apikey", config.serviceKey);
    headers.delete("Authorization");
    return fetch(input, {
      ...init,
      headers,
      signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal,
    });
  };
  return createClient(config.supabaseUrl, config.serviceKey, {
    auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false },
    global: { fetch: fetchWithDeadline },
  });
}

async function validateStorageConfiguration(config: BrokerConfig, signal?: AbortSignal): Promise<void> {
  let listing: Awaited<ReturnType<SupabaseClient["storage"]["listBuckets"]>>;
  const timeoutSignal = AbortSignal.timeout(5_000);
  const requestSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  try {
    listing = await createStorageClient(config, requestSignal).storage.listBuckets();
  } catch {
    if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error("STORAGE_READ_ABORTED");
    throw new Error("STORAGE_BUCKET_CONFIGURATION_UNAVAILABLE");
  }
  if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error("STORAGE_READ_ABORTED");
  if (listing.error || !Array.isArray(listing.data)) {
    throw new Error("STORAGE_BUCKET_CONFIGURATION_UNAVAILABLE");
  }
  const buckets = new Map(listing.data.map((bucket) => [bucket.name, bucket]));
  for (const name of [ORIGINALS_BUCKET, DERIVED_BUCKET]) {
    const bucket = buckets.get(name);
    if (!bucket || bucket.id !== name || bucket.name !== name || bucket.public !== false
      || bucket.file_size_limit !== MAX_UPLOAD_BYTES) {
      throw new Error("STORAGE_BUCKET_CONFIGURATION_INVALID");
    }
  }
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
  res.end(JSON.stringify(body));
}

function publicMessage(code: BrokerErrorCode): string {
  const messages: Record<BrokerErrorCode, string> = {
    INVALID_REQUEST: "Check the upload request and try again.",
    BODY_TOO_LARGE: "This file exceeds the 8 MiB upload limit.",
    NOT_FOUND: "This workspace or attachment was not found.",
    UPLOAD_IN_PROGRESS: "This upload is still being processed. Retry with the same key after it finishes.",
    IDEMPOTENCY_CONFLICT: "This upload key was already used for different file contents.",
    ATTACHMENT_NOT_READY: "This attachment reservation has expired or is not ready.",
    UPLOAD_LENGTH_MISMATCH: "The received byte length does not match the declared file size.",
    UPLOAD_ALREADY_COMMITTED: "This attachment already has a committed upload.",
    LEASE_LOST: "The upload attempt expired. Retry with the same key.",
    QUOTA_EXCEEDED: "The workspace attachment quota has been reached.",
    INTAKE_UNAVAILABLE: "Attachment intake is temporarily unavailable.",
    STORAGE_UNAVAILABLE: "Private file storage is temporarily unavailable. Retry with the same key.",
    OBJECT_MISSING: "The stored upload could not be recovered. Start a new upload.",
    PAYLOAD_INTEGRITY_INVALID: "The stored upload failed an integrity check. Start a new upload.",
    RATE_LIMITED: "Attachment uploads are busy. Wait briefly and retry with the same key.",
  };
  return messages[code];
}

function authorized(req: IncomingMessage, token: Buffer): boolean {
  const candidate = req.headers.authorization?.startsWith("Bearer ")
    ? Buffer.from(req.headers.authorization.slice(7)) : Buffer.alloc(0);
  return candidate.length === token.length && timingSafeEqual(candidate, token);
}

function digest(bytes: Buffer): string { return createHash("sha256").update(bytes).digest("hex"); }

function isPostgresFence(value: unknown): value is string {
  return typeof value === "string" && /^[1-9][0-9]{0,18}$/.test(value)
    && BigInt(value) <= 9_223_372_036_854_775_807n;
}

function parseCommand(value: unknown, context: { workspaceId: string; attachmentId: string; expectedBytes: number }): UploadCommand {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new BrokerError("INTAKE_UNAVAILABLE", 503);
  const item = value as Record<string, unknown>;
  const hasOnlyKeys = (allowed: readonly string[]) => Object.keys(item).every((key) => allowed.includes(key));
  const validUuid = (candidate: unknown) => typeof candidate === "string"
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(candidate);
  const validLeaseUntil = (candidate: unknown) => typeof candidate === "string" && Number.isFinite(Date.parse(candidate));
  if (item.schemaVersion !== 1 || !validUuid(item.attemptId) || !validUuid(item.versionId)
    || typeof item.expectedBytes !== "number" || !Number.isSafeInteger(item.expectedBytes)
    || item.expectedBytes !== context.expectedBytes || item.expectedBytes < 1 || item.expectedBytes > MAX_UPLOAD_BYTES || !isPostgresFence(item.fence)) {
    throw new BrokerError("INTAKE_UNAVAILABLE", 503);
  }
  const validObjectKey = (candidate: unknown) => typeof candidate === "string"
    && candidate === `${context.workspaceId}/${context.attachmentId}/${item.attemptId}`;
  if (item.mode === "write" && hasOnlyKeys(["schemaVersion", "mode", "attemptId", "versionId", "objectKey", "expectedBytes", "fence", "leaseUntil"])
    && validObjectKey(item.objectKey) && validLeaseUntil(item.leaseUntil)) {
    return item as UploadCommand;
  }
  if (item.mode === "recover" && hasOnlyKeys(["schemaVersion", "mode", "attemptId", "versionId", "objectKey", "expectedBytes", "expectedSha256", "fence", "leaseUntil"])
    && validObjectKey(item.objectKey) && typeof item.expectedSha256 === "string"
    && /^[0-9a-f]{64}$/.test(item.expectedSha256) && validLeaseUntil(item.leaseUntil)) {
    return item as UploadCommand;
  }
  if (item.mode === "verify_replay" && hasOnlyKeys(["schemaVersion", "mode", "attemptId", "versionId", "expectedBytes", "expectedSha256", "fence"])
    && typeof item.expectedSha256 === "string" && /^[0-9a-f]{64}$/.test(item.expectedSha256)) {
    return item as UploadCommand;
  }
  throw new BrokerError("INTAKE_UNAVAILABLE", 503);
}

function parsePrepared(value: unknown): PreparedCommand {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new BrokerError("INTAKE_UNAVAILABLE", 503);
  const item = value as Record<string, unknown>;
  const allowedKeys = ["schemaVersion", "state", "attemptId", "objectKey", "expectedBytes", "sha256", "fence", "leaseUntil"];
  if (item.schemaVersion !== 1 || item.state !== "prepared"
    || typeof item.attemptId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(item.attemptId)
    || Object.keys(item).some((key) => !allowedKeys.includes(key))
    || typeof item.objectKey !== "string" || typeof item.expectedBytes !== "number" || !Number.isSafeInteger(item.expectedBytes)
    || item.expectedBytes < 1 || item.expectedBytes > MAX_UPLOAD_BYTES
    || typeof item.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(item.sha256)
    || !isPostgresFence(item.fence)
    || typeof item.leaseUntil !== "string" || !Number.isFinite(Date.parse(item.leaseUntil))) {
    throw new BrokerError("INTAKE_UNAVAILABLE", 503);
  }
  return item as PreparedCommand;
}

function parseRecoveredUpload(value: unknown): RecoveredUpload | null {
  if (value === null) return null;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new BrokerError("INTAKE_UNAVAILABLE", 503);
  const item = value as Record<string, unknown>;
  const ids = [item.actorId, item.workspaceId, item.attachmentId, item.attemptId, item.versionId];
  if (item.schemaVersion !== 1 || ids.some((id) => typeof id !== "string" || !/^[0-9a-f-]{36}$/i.test(id))
    || typeof item.objectKey !== "string" || typeof item.expectedBytes !== "number"
    || !Number.isSafeInteger(item.expectedBytes) || item.expectedBytes < 1 || item.expectedBytes > MAX_UPLOAD_BYTES
    || typeof item.expectedSha256 !== "string" || !/^[0-9a-f]{64}$/.test(item.expectedSha256)
    || !isPostgresFence(item.fence)) {
    throw new BrokerError("INTAKE_UNAVAILABLE", 503);
  }
  return item as RecoveredUpload;
}

function parseStorageDeletion(value: unknown): StorageDeletion | null {
  if (value === null) return null;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new BrokerError("INTAKE_UNAVAILABLE", 503);
  const item = value as Record<string, unknown>;
  const ids = [item.workspaceId, item.attachmentId, item.deletionId];
  if (item.schemaVersion !== 1 || ids.some((id) => typeof id !== "string" || !/^[0-9a-f-]{36}$/i.test(id))
    || (item.bucket !== "noitra-input-originals" && item.bucket !== "noitra-input-derived")
    || typeof item.objectKey !== "string" || !isPostgresFence(item.fence)) {
    throw new BrokerError("INTAKE_UNAVAILABLE", 503);
  }
  const parts = item.objectKey.split("/");
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const validKey = parts[0] === item.workspaceId && parts[1] === item.attachmentId
    && (item.bucket === "noitra-input-originals" ? parts.length === 3 && uuid.test(parts[2]!)
      : parts.length === 4 && uuid.test(parts[2]!) && uuid.test(parts[3]!));
  if (!validKey) throw new BrokerError("INTAKE_UNAVAILABLE", 503);
  return item as StorageDeletion;
}

function storageStatusCode(error: unknown): string {
  return error && typeof error === "object" && "statusCode" in error ? String(error.statusCode) : "";
}

async function readBody(req: IncomingMessage, expected: number, signal: AbortSignal): Promise<Buffer> {
  if (signal.aborted || req.destroyed) throw new BrokerError("STORAGE_UNAVAILABLE", 503);
  const lengthText = req.headers["content-length"];
  if (typeof lengthText !== "string" || !/^\d{1,8}$/.test(lengthText)) throw new BrokerError("INVALID_REQUEST", 400);
  const declared = Number(lengthText);
  if (declared > MAX_UPLOAD_BYTES) throw new BrokerError("BODY_TOO_LARGE", 413);
  if (declared !== expected) throw new BrokerError("UPLOAD_LENGTH_MISMATCH", 409);

  let total = 0;
  req.setTimeout(IDLE_TIMEOUT_MS, () => req.destroy(new Error("UPLOAD_IDLE_TIMEOUT")));
  const onAbort = () => req.destroy(new Error("UPLOAD_TOTAL_TIMEOUT"));
  signal.addEventListener("abort", onAbort, { once: true });
  const chunks: Buffer[] = [];
  try {
    for await (const chunk of req) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      total += bytes.byteLength;
      if (total > expected || total > MAX_UPLOAD_BYTES) throw new BrokerError("BODY_TOO_LARGE", 413);
      chunks.push(bytes);
    }
  } catch (error) {
    if (error instanceof BrokerError) throw error;
    throw new BrokerError("STORAGE_UNAVAILABLE", 503);
  } finally {
    signal.removeEventListener("abort", onAbort);
    req.setTimeout(0);
  }
  if (total !== expected) throw new BrokerError("UPLOAD_LENGTH_MISMATCH", 409);
  return Buffer.concat(chunks, total);
}

function startLeaseHeartbeat(renew: () => Promise<void>): { assertActive(): void; stop(): void } {
  let failure: unknown;
  let busy = false;
  const timer = setInterval(() => {
    if (busy || failure) return;
    busy = true;
    void renew().catch((error: unknown) => { failure = error; }).finally(() => { busy = false; });
  }, LEASE_RENEW_INTERVAL_MS);
  return {
    assertActive() { if (failure) throw new BrokerError("LEASE_LOST", 409); },
    stop() { clearInterval(timer); },
  };
}

function createBrokerRequestAbortScope(req: IncomingMessage): { signal: AbortSignal; dispose(): void } {
  const controller = new AbortController();
  const shutdownSignal = brokerShutdownController?.signal;
  const onBrokerShutdown = () => controller.abort();
  const onRequestAborted = () => controller.abort();
  if (shutdownSignal?.aborted) controller.abort();
  else shutdownSignal?.addEventListener("abort", onBrokerShutdown, { once: true });
  req.once("aborted", onRequestAborted);
  const totalTimer = setTimeout(() => controller.abort(), MAX_TOTAL_MS);
  return {
    signal: controller.signal,
    dispose() {
      clearTimeout(totalTimer);
      shutdownSignal?.removeEventListener("abort", onBrokerShutdown);
      req.removeListener("aborted", onRequestAborted);
      controller.abort();
    },
  };
}

async function verifyStoredObject(supabase: SupabaseClient, bucket: string, objectKey: string, expectedBytes: number, expectedSha256: string): Promise<void> {
  const { data, error } = await supabase.storage.from(bucket).download(objectKey);
  if (error || !data) {
    throw new BrokerError(storageStatusCode(error) === "404" ? "OBJECT_MISSING" : "STORAGE_UNAVAILABLE", 503);
  }
  const bytes = Buffer.from(await data.arrayBuffer());
  if (bytes.byteLength !== expectedBytes || digest(bytes) !== expectedSha256) {
    throw new BrokerError("PAYLOAD_INTEGRITY_INVALID", 503);
  }
}

export type ContextAttachmentTextReadResultV1 =
  | { ok: true; position: number; sourceVersionId: string; representationId: string; sha256: string; byteLength: number; text: string }
  | { ok: false; reason: "AUTHORIZATION_STALE" | "STORAGE_CONFIGURATION_UNAVAILABLE" | "STORAGE_UNAVAILABLE" | "PAYLOAD_INTEGRITY_INVALID" | "PAYLOAD_ENCODING_INVALID" | "ABORTED" };

/** Read one derived text object only while its exact context lease and current attachment epoch still match. */
export async function readContextAttachmentTextV1(input: {
  pool: Pool;
  workerId: string;
  claim: unknown;
  sourceClaim: unknown;
  signal?: AbortSignal;
}): Promise<ContextAttachmentTextReadResultV1> {
  const workerId = z.uuid().safeParse(input.workerId);
  const claim = ContextJobClaimV1.safeParse(input.claim);
  const sourceClaim = ContextAttachmentSourceClaimV1.safeParse(input.sourceClaim);
  if (!workerId.success || !claim.success || !sourceClaim.success
    || claim.data.workspaceId !== sourceClaim.data.workspaceId
    || sourceClaim.data.expectedByteLength > 256 * 1024) {
    return { ok: false, reason: "AUTHORIZATION_STALE" };
  }
  if (input.signal?.aborted) return { ok: false, reason: "ABORTED" };

  const currentClaimMatches = async (): Promise<boolean> => {
    const result = await input.pool.query<{ preparation: unknown }>(
      "select private.prepare_context_job($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6::bigint) as preparation",
      [workerId.data, claim.data.workspaceId, claim.data.runId, claim.data.laneId, claim.data.jobId, claim.data.fence],
    );
    const preparation = ContextJobPreparationV1.safeParse(result.rows[0]?.preparation);
    if (!preparation.success || preparation.data.workspaceId !== claim.data.workspaceId
      || preparation.data.runId !== claim.data.runId || preparation.data.jobId !== claim.data.jobId
      || preparation.data.laneId !== claim.data.laneId || preparation.data.stageGeneration !== claim.data.stageGeneration
      || preparation.data.fence !== claim.data.fence || preparation.data.inputDigest !== claim.data.inputDigest) return false;
    const current = preparation.data.attachmentSources.find((item) => item.position === sourceClaim.data.position);
    return current !== undefined && digestJson(current) === digestJson(sourceClaim.data);
  };

  if (!await currentClaimMatches()) return { ok: false, reason: "AUTHORIZATION_STALE" };
  if (input.signal?.aborted) return { ok: false, reason: "ABORTED" };
  let config: BrokerConfig | null;
  try { config = readConfig(input.pool); }
  catch { return { ok: false, reason: "STORAGE_CONFIGURATION_UNAVAILABLE" }; }
  if (!config) return { ok: false, reason: "STORAGE_CONFIGURATION_UNAVAILABLE" };
  try { await validateStorageConfiguration(config); }
  catch { return { ok: false, reason: "STORAGE_CONFIGURATION_UNAVAILABLE" }; }

  const signal = input.signal ? AbortSignal.any([input.signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000);
  let downloaded: Awaited<ReturnType<ReturnType<SupabaseClient["storage"]["from"]>["download"]>>;
  try { downloaded = await createStorageClient(config, signal).storage.from(sourceClaim.data.bucket).download(sourceClaim.data.objectRef); }
  catch { return { ok: false, reason: input.signal?.aborted ? "ABORTED" : "STORAGE_UNAVAILABLE" }; }
  if (downloaded.error || !downloaded.data) return { ok: false, reason: "STORAGE_UNAVAILABLE" };
  if (downloaded.data.size !== sourceClaim.data.expectedByteLength) return { ok: false, reason: "PAYLOAD_INTEGRITY_INVALID" };

  let bytes: Buffer;
  try { bytes = Buffer.from(await downloaded.data.arrayBuffer()); }
  catch { return { ok: false, reason: "STORAGE_UNAVAILABLE" }; }
  if (input.signal?.aborted) return { ok: false, reason: "ABORTED" };
  if (bytes.byteLength !== sourceClaim.data.expectedByteLength || digest(bytes) !== sourceClaim.data.expectedSha256) {
    return { ok: false, reason: "PAYLOAD_INTEGRITY_INVALID" };
  }
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { return { ok: false, reason: "PAYLOAD_ENCODING_INVALID" }; }
  if (!text || text.includes("\u0000")) return { ok: false, reason: "PAYLOAD_ENCODING_INVALID" };
  if (!await currentClaimMatches()) return { ok: false, reason: "AUTHORIZATION_STALE" };
  if (input.signal?.aborted) return { ok: false, reason: "ABORTED" };
  return {
    ok: true,
    position: sourceClaim.data.position,
    sourceVersionId: sourceClaim.data.source.versionId,
    representationId: sourceClaim.data.source.representationId,
    sha256: sourceClaim.data.expectedSha256,
    byteLength: bytes.byteLength,
    text,
  };
}

/** Persist one bounded, query-free registry response under a digest-derived immutable object key. */
export async function stageRegistrySourceCapturePageV1(input: {
  pool: Pool;
  scanJobId: string;
  leaseFence: string;
  page: unknown;
}): Promise<{ bucket: "noitra-registry-evidence"; objectKey: string; sha256: string; byteLength: number }> {
  if (!z.uuid().safeParse(input.scanJobId).success || !isPostgresFence(input.leaseFence)
    || !input.page || typeof input.page !== "object" || Array.isArray(input.page)) {
    throw new Error("REGISTRY_SOURCE_CAPTURE_PAGE_INVALID");
  }
  const raw = input.page as Record<string, unknown>;
  const { bodyBytes, ...metadataValue } = raw;
  const metadata = RegistryCapturedSourcePageMetadataV1.safeParse(metadataValue);
  if (!metadata.success || !(bodyBytes instanceof Uint8Array)
    || bodyBytes.byteLength !== metadata.data.decodedByteLength
    || digest(Buffer.from(bodyBytes)) !== metadata.data.responseDigest) {
    throw new Error("REGISTRY_SOURCE_CAPTURE_PAGE_INVALID");
  }

  const config = readConfig(input.pool);
  if (!config) throw new Error("STORAGE_BROKER_CONFIGURATION_INCOMPLETE");
  const access = await input.pool.query<{ ready: boolean }>(
    "select private.assert_registry_evidence_storage_access_v1() as ready",
  );
  if (access.rows.length !== 1 || access.rows[0]?.ready !== true) throw new Error("REGISTRY_EVIDENCE_STORAGE_ACCESS_POLICY_INVALID");
  const client = createStorageClient(config, AbortSignal.timeout(30_000));
  let listing: Awaited<ReturnType<SupabaseClient["storage"]["listBuckets"]>>;
  try { listing = await client.storage.listBuckets(); }
  catch (error) { throw new Error("REGISTRY_EVIDENCE_BUCKET_LIST_FAILED", { cause: error }); }
  const bucket = listing.data?.find((item) => item.id === REGISTRY_EVIDENCE_BUCKET);
  if (listing.error || !bucket || bucket.name !== REGISTRY_EVIDENCE_BUCKET || bucket.public !== false
    || bucket.file_size_limit !== MAX_REGISTRY_EVIDENCE_BYTES
    || JSON.stringify(bucket.allowed_mime_types ?? []) !== JSON.stringify(["application/json"])) {
    throw new Error("REGISTRY_EVIDENCE_BUCKET_NOT_READY");
  }
  const page = metadata.data;
  const objectKey = `${page.providerId}/${page.sourceManifestId}/${input.scanJobId}/${input.leaseFence}/${page.pageIndex}-${page.responseDigest}.json`;
  let uploaded: Awaited<ReturnType<ReturnType<SupabaseClient["storage"]["from"]>["upload"]>>;
  try { uploaded = await client.storage.from(REGISTRY_EVIDENCE_BUCKET).upload(objectKey, Buffer.from(bodyBytes), {
    contentType: "application/json",
    cacheControl: "0",
    upsert: false,
    metadata: {
      sha256: page.responseDigest,
      byteLength: page.decodedByteLength,
      providerId: page.providerId,
      sourceManifestId: page.sourceManifestId,
      scanJobId: input.scanJobId,
      leaseFence: input.leaseFence,
      pageIndex: page.pageIndex,
      sourceScopeDigest: page.sourceScopeDigest,
    },
  }); } catch (error) { throw new Error("REGISTRY_EVIDENCE_UPLOAD_FAILED", { cause: error }); }
  if (uploaded.error) {
    // A prior attempt may have completed the immutable upload but lost its acknowledgment.
    // Only an exact read-back digest/length match converts that ambiguity to success.
    try { await verifyStoredObject(client, REGISTRY_EVIDENCE_BUCKET, objectKey,
      page.decodedByteLength, page.responseDigest); }
    catch (error) { throw new Error("REGISTRY_EVIDENCE_READBACK_FAILED", { cause: error }); }
  } else {
    try { await verifyStoredObject(client, REGISTRY_EVIDENCE_BUCKET, objectKey,
      page.decodedByteLength, page.responseDigest); }
    catch (error) { throw new Error("REGISTRY_EVIDENCE_READBACK_FAILED", { cause: error }); }
  }
  return { bucket: "noitra-registry-evidence", objectKey, sha256: page.responseDigest,
    byteLength: page.decodedByteLength };
}

/** Store one immutable provider billing response page in the restricted evidence bucket. */
export async function stageProviderBillingSourcePageV1(input: {
  pool: Pool;
  importId: string;
  pageIndex: number;
  provider: "openai" | "anthropic";
  sourceBodyBytes: Uint8Array;
  sourceBodyDigest: string;
}): Promise<{ bucket: "noitra-billing-source"; objectKey: string; sha256: string; byteLength: number }> {
  if (!z.uuid().safeParse(input.importId).success || !Number.isInteger(input.pageIndex)
    || input.pageIndex < 0 || input.pageIndex > 999
    || (input.provider !== "openai" && input.provider !== "anthropic")
    || !(input.sourceBodyBytes instanceof Uint8Array) || input.sourceBodyBytes.byteLength < 1
    || input.sourceBodyBytes.byteLength > MAX_BILLING_SOURCE_BYTES
    || !/^[0-9a-f]{64}$/.test(input.sourceBodyDigest)
    || createHash("sha256").update(input.sourceBodyBytes).digest("hex") !== input.sourceBodyDigest) {
    throw new Error("PROVIDER_BILLING_SOURCE_PAGE_INVALID");
  }
  const config = readConfig(input.pool);
  if (!config) throw new Error("STORAGE_BROKER_CONFIGURATION_INCOMPLETE");
  const access = await input.pool.query<{ rlsEnabled: boolean; permissiveBrowserPolicy: boolean }>(
    `select c.relrowsecurity as "rlsEnabled",
       exists(select 1 from pg_catalog.pg_policies p
         where p.schemaname='storage' and p.tablename='objects'
           and p.permissive='PERMISSIVE'
           and p.roles && array['public','anon','authenticated']::name[]) as "permissiveBrowserPolicy"
     from pg_catalog.pg_class c where c.oid=to_regclass('storage.objects')`,
  );
  if (access.rows.length !== 1 || access.rows[0]?.rlsEnabled !== true
    || access.rows[0].permissiveBrowserPolicy !== false) {
    throw new Error("PROVIDER_BILLING_STORAGE_ACCESS_POLICY_INVALID");
  }
  const client = createStorageClient(config, AbortSignal.timeout(30_000));
  const listing = await client.storage.listBuckets();
  const bucket = listing.data?.find((item) => item.id === BILLING_SOURCE_BUCKET);
  if (listing.error || !bucket || bucket.name !== BILLING_SOURCE_BUCKET || bucket.public !== false
    || bucket.file_size_limit !== MAX_BILLING_SOURCE_BYTES) {
    throw new Error("PROVIDER_BILLING_SOURCE_BUCKET_NOT_READY");
  }
  const objectKey = `${input.provider}/${input.importId}/${input.pageIndex}/${input.sourceBodyDigest}`;
  await client.storage.from(BILLING_SOURCE_BUCKET).upload(objectKey, Buffer.from(input.sourceBodyBytes), {
    contentType: "application/json",
    cacheControl: "0",
    upsert: false,
    metadata: { sha256: input.sourceBodyDigest, byteLength: input.sourceBodyBytes.byteLength,
      importId: input.importId, pageIndex: input.pageIndex, provider: input.provider },
  });
  await verifyStoredObject(client, BILLING_SOURCE_BUCKET, objectKey,
    input.sourceBodyBytes.byteLength, input.sourceBodyDigest);
  return { bucket: "noitra-billing-source", objectKey, sha256: input.sourceBodyDigest,
    byteLength: input.sourceBodyBytes.byteLength };
}

/**
 * Stage one verified execution candidate in private, non-overwritable Storage.
 * This stores bytes only; the caller must still commit the manifest under the
 * attempt lease and the evaluation path must independently read and verify it.
 */
export async function stageExecutionCandidateObjectV1(input: {
  pool: Pool;
  requestProof: unknown;
  manifest: unknown;
  bytes: Uint8Array;
}): Promise<{ objectRef: string; sha256: string; byteLength: number }> {
  const proof = ExecutionRequestProofV1.safeParse(input.requestProof);
  const manifest = ExecutionCandidateArtifactV1.safeParse(input.manifest);
  if (!proof.success || !manifest.success || !(input.bytes instanceof Uint8Array)
    || input.bytes.byteLength > EXECUTION_MAX_OUTPUT_BYTES_V1
    || !verifyExecutionCandidateArtifactV1(manifest.data, proof.data, input.bytes)) {
    throw new Error("EXECUTION_CANDIDATE_INTEGRITY_INVALID");
  }

  const body = manifest.data.body;
  const config = readConfig(input.pool);
  if (!config) throw new Error("STORAGE_BROKER_CONFIGURATION_INCOMPLETE");
  await validateStorageConfiguration(config);
  const access = await input.pool.query<{ rlsEnabled: boolean; permissiveBrowserPolicy: boolean }>(
    `select c.relrowsecurity as "rlsEnabled",
       exists(select 1 from pg_catalog.pg_policies p
         where p.schemaname='storage' and p.tablename='objects'
           and p.permissive='PERMISSIVE'
           and p.roles && array['public','anon','authenticated']::name[]) as "permissiveBrowserPolicy"
     from pg_catalog.pg_class c where c.oid=to_regclass('storage.objects')`,
  );
  if (access.rows.length !== 1 || access.rows[0]?.rlsEnabled !== true
    || access.rows[0].permissiveBrowserPolicy !== false) {
    throw new Error("EXECUTION_CANDIDATE_STORAGE_ACCESS_POLICY_INVALID");
  }
  const signal = AbortSignal.timeout(30_000);
  const client = createStorageClient(config, signal);
  const listing = await client.storage.listBuckets();
  const bucket = listing.data?.find((item) => item.id === EXECUTION_CANDIDATES_BUCKET);
  if (listing.error || !bucket || bucket.name !== EXECUTION_CANDIDATES_BUCKET || bucket.public !== false
    || bucket.file_size_limit !== EXECUTION_MAX_OUTPUT_BYTES_V1) {
    throw new Error("EXECUTION_CANDIDATE_BUCKET_NOT_READY");
  }

  const objectKey = `${body.workspaceId}/${body.runId}/${body.laneId}/${body.attemptId}/${body.objectRef}`;
  const bytes = Buffer.from(input.bytes);
  await client.storage.from(EXECUTION_CANDIDATES_BUCKET).upload(objectKey, bytes, {
    contentType: body.declaredMediaType,
    cacheControl: "0",
    upsert: false,
    metadata: { sha256: body.contentSha256, byteLength: body.byteLength, artifactId: body.artifactId, attemptId: body.attemptId },
  });
  // An exact, already-written object is an idempotent recovery. Different bytes
  // at the same immutable reference fail integrity verification and never win.
  // Verify regardless of the upload acknowledgment: a timeout can occur after
  // Storage commits, while a conflicting pre-existing object must be rejected.
  await verifyStoredObject(client, EXECUTION_CANDIDATES_BUCKET, objectKey, body.byteLength, body.contentSha256);

  return { objectRef: body.objectRef, sha256: body.contentSha256, byteLength: body.byteLength };
}

/** Read a staged candidate only for trusted worker evaluation and verify it again against its request proof. */
export async function readExecutionCandidateObjectV1(input: {
  pool: Pool;
  requestProof: unknown;
  manifest: unknown;
  signal?: AbortSignal;
}): Promise<Buffer> {
  if (input.signal?.aborted) throw input.signal.reason instanceof Error ? input.signal.reason : new Error("STORAGE_READ_ABORTED");
  const proof = ExecutionRequestProofV1.safeParse(input.requestProof);
  const manifest = ExecutionCandidateArtifactV1.safeParse(input.manifest);
  if (!proof.success || !manifest.success) throw new Error("EXECUTION_CANDIDATE_INTEGRITY_INVALID");
  const body = manifest.data.body;
  const config = readConfig(input.pool);
  if (!config) throw new Error("STORAGE_BROKER_CONFIGURATION_INCOMPLETE");
  await validateStorageConfiguration(config, input.signal);
  const timeoutSignal = AbortSignal.timeout(30_000);
  const signal = input.signal ? AbortSignal.any([input.signal, timeoutSignal]) : timeoutSignal;
  const client = createStorageClient(config, signal);
  const objectKey = `${body.workspaceId}/${body.runId}/${body.laneId}/${body.attemptId}/${body.objectRef}`;
  const { data, error } = await client.storage.from(EXECUTION_CANDIDATES_BUCKET).download(objectKey);
  if (input.signal?.aborted) throw input.signal.reason instanceof Error ? input.signal.reason : new Error("STORAGE_READ_ABORTED");
  if (error || !data) throw new BrokerError(storageStatusCode(error) === "404" ? "OBJECT_MISSING" : "STORAGE_UNAVAILABLE", 503);
  const bytes = Buffer.from(await data.arrayBuffer());
  if (input.signal?.aborted) throw input.signal.reason instanceof Error ? input.signal.reason : new Error("STORAGE_READ_ABORTED");
  if (bytes.byteLength !== body.byteLength || digest(bytes) !== body.contentSha256
      || !verifyExecutionCandidateArtifactV1(manifest.data, proof.data, bytes)) {
    throw new BrokerError("PAYLOAD_INTEGRITY_INVALID", 503);
  }
  return bytes;
}

const VerifierCandidateReadRequestV1 = z.strictObject({
  schemaVersion: z.literal(1),
  requestProof: ExecutionRequestProofV1,
  candidateManifest: ExecutionCandidateArtifactV1,
});

async function handleVerifierCandidateRead(req: IncomingMessage, res: ServerResponse, config: BrokerConfig,
  ids: { workspace: string; attempt: string; evaluation: string }): Promise<void> {
  if (req.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") {
    throw new BrokerError("INVALID_REQUEST", 400);
  }
  const length = req.headers["content-length"];
  if (typeof length !== "string" || !/^\d{1,6}$/.test(length) || Number(length) < 2 || Number(length) > 128 * 1024) {
    throw new BrokerError("BODY_TOO_LARGE", 413);
  }
  const scope = createBrokerRequestAbortScope(req);
  try {
    const requestBytes = await readBody(req, Number(length), scope.signal);
    let raw: unknown;
    try { raw = JSON.parse(requestBytes.toString("utf8")); }
    catch { throw new BrokerError("INVALID_REQUEST", 400); }
    const request = VerifierCandidateReadRequestV1.safeParse(raw);
    if (!request.success || request.data.requestProof.workspaceId !== ids.workspace
      || request.data.requestProof.attemptId !== ids.attempt
      || request.data.candidateManifest.body.workspaceId !== ids.workspace
      || request.data.candidateManifest.body.attemptId !== ids.attempt
      || request.data.candidateManifest.body.requestProofDigest !== request.data.requestProof.digest) {
      throw new BrokerError("INVALID_REQUEST", 400);
    }

    let source: unknown;
    try {
      const result = await config.pool.query<{ source: unknown }>(
        "select private.read_evaluation_deliverable_sources_v1($1::uuid,$2::uuid,$3::uuid) as source",
        [ids.workspace, ids.attempt, ids.evaluation]);
      source = result.rows[0]?.source;
    } catch {
      throw new BrokerError("NOT_FOUND", 404);
    }
    const settled = z.strictObject({ requestProof: ExecutionRequestProofV1,
      candidateManifest: ExecutionCandidateArtifactV1 }).safeParse(source);
    if (!settled.success
      || canonicalJson(settled.data.requestProof) !== canonicalJson(request.data.requestProof)
      || canonicalJson(settled.data.candidateManifest) !== canonicalJson(request.data.candidateManifest)) {
      throw new BrokerError("NOT_FOUND", 404);
    }

    const bytes = await readExecutionCandidateObjectV1({ pool: config.pool,
      requestProof: settled.data.requestProof, manifest: settled.data.candidateManifest });
    if (res.destroyed) return;
    res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": String(bytes.byteLength),
      "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" });
    res.end(bytes);
  } finally { scope.dispose(); }
}

/** Write the exact validated output-port bytes to immutable private Storage objects. */
export async function stageExecutionNodeArtifactObjectsV1(input: {
  pool: Pool;
  artifact: unknown;
  plan: unknown;
  predecessorArtifacts: unknown[];
  outputs: Array<{ port: string; bytes: Uint8Array }>;
  signal?: AbortSignal;
}): Promise<Array<{ port: string; objectRef: string; sha256: string; byteLength: number }>> {
  if (input.signal?.aborted) throw input.signal.reason instanceof Error ? input.signal.reason : new Error("STORAGE_WRITE_ABORTED");
  const artifact = ExecutionNodeArtifactV1.safeParse(input.artifact);
  const plan = PlanCandidateV1.safeParse(input.plan);
  const bytesByPort = new Map(input.outputs.map((output) => [output.port, output.bytes]));
  if (!artifact.success || !plan.success || bytesByPort.size !== input.outputs.length
    || input.outputs.some((output) => !(output.bytes instanceof Uint8Array))
    || !verifyExecutionNodeArtifactV1({ artifact: artifact.data, plan: plan.data,
      predecessorArtifacts: input.predecessorArtifacts, outputBytes: bytesByPort })) {
    throw new Error("EXECUTION_NODE_ARTIFACT_INTEGRITY_INVALID");
  }

  const config = readConfig(input.pool);
  if (!config) throw new Error("STORAGE_BROKER_CONFIGURATION_INCOMPLETE");
  const timeoutSignal = AbortSignal.timeout(30_000);
  const signal = input.signal ? AbortSignal.any([input.signal, timeoutSignal]) : timeoutSignal;
  const client = createStorageClient(config, signal);
  await assertExecutionArtifactStorageReady(input.pool, client);
  if (input.signal?.aborted) throw input.signal.reason instanceof Error ? input.signal.reason : new Error("STORAGE_WRITE_ABORTED");

  const body = artifact.data.body;
  const storage = client.storage.from(EXECUTION_CANDIDATES_BUCKET);
  const staged: Array<{ port: string; objectRef: string; sha256: string; byteLength: number }> = [];
  for (const output of body.outputs) {
    const outputBytes = bytesByPort.get(output.port)!;
    const objectKey = executionNodeObjectKey(body, output.objectRef);
    const upload = await storage.upload(objectKey, Buffer.from(outputBytes), {
      contentType: output.declaredMediaType, cacheControl: "0", upsert: false,
      metadata: { sha256: output.contentSha256, byteLength: output.byteLength,
        artifactId: body.artifactId, executionJobId: body.executionJobId, nodeId: body.nodeId, port: output.port },
    });
    if (upload.error) {
      const disposition = classifyExecutionNodeArtifactUploadErrorV1(upload.error);
      if (disposition === "retryable") throw new Error("STORAGE_UNAVAILABLE");
      if (disposition === "rejected") throw new Error("EXECUTION_NODE_OUTPUT_UPLOAD_REJECTED");
      // A non-upsert upload may report a conflict after a prior attempt wrote
      // this immutable key. Verify the existing bytes below before accepting it.
    }
    if (input.signal?.aborted) throw input.signal.reason instanceof Error ? input.signal.reason : new Error("STORAGE_WRITE_ABORTED");
    await verifyStoredObject(client, EXECUTION_CANDIDATES_BUCKET, objectKey,
      output.byteLength, output.contentSha256);
    if (input.signal?.aborted) throw input.signal.reason instanceof Error ? input.signal.reason : new Error("STORAGE_WRITE_ABORTED");
    staged.push({ port: output.port, objectRef: output.objectRef,
      sha256: output.contentSha256, byteLength: output.byteLength });
  }
  return staged;
}

/** Read all output ports only after exact manifest, plan, predecessor, and byte verification. */
export async function readExecutionNodeArtifactObjectsV1(input: {
  pool: Pool;
  artifact: unknown;
  plan: unknown;
  predecessorArtifacts: unknown[];
  signal?: AbortSignal;
}): Promise<Map<string, Buffer>> {
  if (input.signal?.aborted) throw input.signal.reason instanceof Error ? input.signal.reason : new Error("STORAGE_READ_ABORTED");
  const artifact = ExecutionNodeArtifactV1.safeParse(input.artifact);
  const plan = PlanCandidateV1.safeParse(input.plan);
  if (!artifact.success || !plan.success || !verifyExecutionNodeArtifactManifestV1({
    artifact: artifact.data, plan: plan.data, predecessorArtifacts: input.predecessorArtifacts,
  })) throw new Error("EXECUTION_NODE_ARTIFACT_INTEGRITY_INVALID");
  const config = readConfig(input.pool);
  if (!config) throw new Error("STORAGE_BROKER_CONFIGURATION_INCOMPLETE");
  const timeoutSignal = AbortSignal.timeout(30_000);
  const signal = input.signal ? AbortSignal.any([input.signal, timeoutSignal]) : timeoutSignal;
  const client = createStorageClient(config, signal);
  await assertExecutionArtifactStorageReady(input.pool, client);
  if (input.signal?.aborted) throw input.signal.reason instanceof Error ? input.signal.reason : new Error("STORAGE_READ_ABORTED");
  const body = artifact.data.body;
  const outputBytes = new Map<string, Buffer>();
  for (const output of body.outputs) {
    const { data, error } = await client.storage.from(EXECUTION_CANDIDATES_BUCKET)
      .download(executionNodeObjectKey(body, output.objectRef));
    if (input.signal?.aborted) throw input.signal.reason instanceof Error ? input.signal.reason : new Error("STORAGE_READ_ABORTED");
    if (error || !data) throw new BrokerError(storageStatusCode(error) === "404" ? "OBJECT_MISSING" : "STORAGE_UNAVAILABLE", 503);
    const bytes = Buffer.from(await data.arrayBuffer());
    if (input.signal?.aborted) throw input.signal.reason instanceof Error ? input.signal.reason : new Error("STORAGE_READ_ABORTED");
    if (bytes.byteLength !== output.byteLength || digest(bytes) !== output.contentSha256) {
      throw new BrokerError("PAYLOAD_INTEGRITY_INVALID", 503);
    }
    outputBytes.set(output.port, bytes);
  }
  if (!verifyExecutionNodeArtifactV1({ artifact: artifact.data, plan: plan.data,
    predecessorArtifacts: input.predecessorArtifacts, outputBytes })) {
    throw new BrokerError("PAYLOAD_INTEGRITY_INVALID", 503);
  }
  return outputBytes;
}

/** Stage and reread immutable node outputs, retrying one transient Storage failure under the same lease. */
export async function stageAndVerifyExecutionNodeArtifactObjectsV1(input: {
  pool: Pool;
  artifact: unknown;
  plan: unknown;
  predecessorArtifacts: unknown[];
  outputs: Array<{ port: string; bytes: Uint8Array }>;
  signal?: AbortSignal;
}): Promise<Map<string, Buffer>> {
  return retryExecutionNodeArtifactStorageV1({ ...(input.signal ? { signal: input.signal } : {}), operation: async () => {
    await stageExecutionNodeArtifactObjectsV1(input);
    return readExecutionNodeArtifactObjectsV1(input);
  } });
}

/** Read one direct predecessor port after its manifest was returned by the active-lease RPC. */
export async function readExecutionNodePredecessorOutputBytesV1(input: {
  pool: Pool;
  artifact: unknown;
  plan: unknown;
  consumerNodeId: string;
  port: string;
}): Promise<Buffer> {
  const artifact = ExecutionNodeArtifactV1.safeParse(input.artifact);
  const plan = PlanCandidateV1.safeParse(input.plan);
  if (!artifact.success || !plan.success || digestJson(plan.data.body) !== plan.data.digest
    || digestJson(artifact.data.body) !== artifact.data.digest
    || artifact.data.body.planDigest !== plan.data.digest) {
    throw new Error("EXECUTION_NODE_PREDECESSOR_ARTIFACT_INVALID");
  }
  const consumer = plan.data.body.nodes.find((node) => node.id === input.consumerNodeId);
  const edge = consumer?.inputs.find((value) => value.kind === "edge"
    && value.producerId === artifact.data.body.nodeId && value.port === input.port);
  const producer = plan.data.body.nodes.find((node) => node.id === artifact.data.body.nodeId);
  const output = artifact.data.body.outputs.find((value) => value.port === input.port);
  const declaredOutput = producer?.outputs.find((value) => value.port === input.port);
  if (!edge || edge.kind !== "edge" || !output || !declaredOutput || edge.schemaRef !== output.schemaRef
    || declaredOutput.schemaRef !== output.schemaRef
    || output.schemaValidation.verdict !== "pass"
    || output.schemaValidation.validatedContentSha256 !== output.contentSha256) {
    throw new Error("EXECUTION_NODE_PREDECESSOR_PORT_INVALID");
  }
  const config = readConfig(input.pool);
  if (!config) throw new Error("STORAGE_BROKER_CONFIGURATION_INCOMPLETE");
  const client = createStorageClient(config, AbortSignal.timeout(30_000));
  await assertExecutionArtifactStorageReady(input.pool, client);
  const { data, error } = await client.storage.from(EXECUTION_CANDIDATES_BUCKET)
    .download(executionNodeObjectKey(artifact.data.body, output.objectRef));
  if (error || !data) throw new BrokerError(storageStatusCode(error) === "404" ? "OBJECT_MISSING" : "STORAGE_UNAVAILABLE", 503);
  const bytes = Buffer.from(await data.arrayBuffer());
  if (bytes.byteLength !== output.byteLength || digest(bytes) !== output.contentSha256) {
    throw new BrokerError("PAYLOAD_INTEGRITY_INVALID", 503);
  }
  return bytes;
}

function executionNodeObjectKey(body: ExecutionNodeArtifact["body"], objectRef: string): string {
  return `${body.workspaceId}/${body.runId}/${body.laneId}/${body.executionJobId}/${body.artifactId}/${objectRef}`;
}

async function assertExecutionArtifactStorageReady(pool: Pool, client: SupabaseClient): Promise<void> {
  const access = await pool.query<{ rlsEnabled: boolean; permissiveBrowserPolicy: boolean }>(
    `select c.relrowsecurity as "rlsEnabled",
       exists(select 1 from pg_catalog.pg_policies p
         where p.schemaname='storage' and p.tablename='objects'
           and p.permissive='PERMISSIVE'
           and p.roles && array['public','anon','authenticated']::name[]) as "permissiveBrowserPolicy"
     from pg_catalog.pg_class c where c.oid=to_regclass('storage.objects')`,
  );
  if (access.rows.length !== 1 || access.rows[0]?.rlsEnabled !== true
    || access.rows[0].permissiveBrowserPolicy !== false) {
    throw new Error("EXECUTION_CANDIDATE_STORAGE_ACCESS_POLICY_INVALID");
  }
  const listing = await client.storage.listBuckets();
  const bucket = listing.data?.find((item) => item.id === EXECUTION_CANDIDATES_BUCKET);
  if (listing.error || !bucket || bucket.name !== EXECUTION_CANDIDATES_BUCKET || bucket.public !== false
    || bucket.file_size_limit !== EXECUTION_MAX_OUTPUT_BYTES_V1) {
    throw new Error("EXECUTION_CANDIDATE_BUCKET_NOT_READY");
  }
}

export async function deleteOneQueuedIntakeObject(pool: Pool, workerId: string): Promise<boolean> {
  const config = readConfig(pool);
  if (!config) return false;
  const reaped = await pool.query<{ command: unknown }>(
    "select private.reap_exhausted_intake_storage_deletions($1::integer) as command", [100],
  );
  const reapCommand = reaped.rows[0]?.command;
  if (!reapCommand || typeof reapCommand !== "object" || Array.isArray(reapCommand)
    || (reapCommand as { schemaVersion?: unknown }).schemaVersion !== 1
    || !Array.isArray((reapCommand as { items?: unknown }).items)
    || (reapCommand as { items: unknown[] }).items.length > 100) {
    throw new BrokerError("INTAKE_UNAVAILABLE", 503);
  }
  for (const raw of (reapCommand as { items: unknown[] }).items) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new BrokerError("INTAKE_UNAVAILABLE", 503);
    const item = raw as Record<string, unknown>;
    const ids = [item.workspaceId, item.attachmentId, item.deletionId];
    if (ids.some((id) => typeof id !== "string" || !/^[0-9a-f-]{36}$/i.test(id))
      || (item.bucket !== ORIGINALS_BUCKET && item.bucket !== DERIVED_BUCKET)
      || !Number.isSafeInteger(item.attempts) || typeof item.failureCode !== "string"
      || !/^[A-Z][A-Z0-9_]{0,79}$/.test(item.failureCode)) {
      throw new BrokerError("INTAKE_UNAVAILABLE", 503);
    }
    console.error(JSON.stringify({ level: "error", event: "intake_storage_deletion_terminal_failure",
      workspaceId: item.workspaceId, attachmentId: item.attachmentId, deletionId: item.deletionId,
      bucket: item.bucket, attempts: item.attempts, code: item.failureCode }));
  }
  const claimResult = await pool.query<{ command: unknown }>(
    "select private.claim_intake_storage_deletion($1::uuid) as command", [workerId],
  );
  const task = parseStorageDeletion(claimResult.rows[0]?.command);
  if (!task) return false;

  const renew = async (): Promise<void> => {
    const result = await pool.query<{ command: unknown }>(
      "select private.renew_intake_storage_deletion($1::uuid,$2::uuid,$3::uuid,$4::bigint) as command",
      [task.workspaceId, task.deletionId, workerId, task.fence],
    );
    if (!result.rows[0]?.command) throw new BrokerError("LEASE_LOST", 409);
  };

  try {
    const signal = AbortSignal.timeout(30_000);
    const storage = createStorageClient(config, signal).storage.from(task.bucket);
    const heartbeat = startLeaseHeartbeat(renew);
    try {
      heartbeat.assertActive();
      const removed = await storage.remove([task.objectKey]);
      if (removed.error && storageStatusCode(removed.error) !== "404") throw new BrokerError("STORAGE_UNAVAILABLE", 503);
      const verification = await storage.download(task.objectKey);
      if (!verification.error || storageStatusCode(verification.error) !== "404") {
        throw new BrokerError("STORAGE_UNAVAILABLE", 503);
      }
      heartbeat.assertActive();
      const completed = await pool.query<{ command: unknown }>(
        "select private.complete_intake_storage_deletion($1::uuid,$2::uuid,$3::uuid,$4::bigint) as command",
        [task.workspaceId, task.deletionId, workerId, task.fence],
      );
      if ((completed.rows[0]?.command as { state?: unknown } | null)?.state !== "completed") {
        throw new BrokerError("INTAKE_UNAVAILABLE", 503);
      }
    } finally {
      heartbeat.stop();
    }
    console.info(JSON.stringify({ level: "info", event: "intake_storage_deletion_completed", workspaceId: task.workspaceId,
      attachmentId: task.attachmentId, deletionId: task.deletionId, bucket: task.bucket }));
    return true;
  } catch (error) {
    const code = error instanceof BrokerError ? error.code : "STORAGE_UNAVAILABLE";
    if (code === "LEASE_LOST") {
      console.error(JSON.stringify({ level: "error", event: "intake_storage_deletion_fenced_out", workspaceId: task.workspaceId,
        attachmentId: task.attachmentId, deletionId: task.deletionId, fence: task.fence }));
      return true;
    }
    const failed = await pool.query<{ command: unknown }>(
      "select private.fail_intake_storage_deletion($1::uuid,$2::uuid,$3::uuid,$4::bigint,$5::text) as command",
      [task.workspaceId, task.deletionId, workerId, task.fence, code],
    );
    const disposition = (failed.rows[0]?.command as { state?: unknown } | null)?.state;
    if (disposition === "terminal_failure") {
      const attempts = (failed.rows[0]?.command as { attempts?: unknown } | null)?.attempts;
      if (!Number.isSafeInteger(attempts) || (attempts as number) < 1) throw new BrokerError("INTAKE_UNAVAILABLE", 503);
      console.error(JSON.stringify({ level: "error", event: "intake_storage_deletion_terminal_failure",
        workspaceId: task.workspaceId, attachmentId: task.attachmentId, deletionId: task.deletionId,
        bucket: task.bucket, attempts, code }));
      return true;
    }
    if (disposition !== "retry_scheduled") {
      throw new BrokerError("INTAKE_UNAVAILABLE", 503);
    }
    console.error(JSON.stringify({ level: "error", event: "intake_storage_deletion_retry_scheduled", workspaceId: task.workspaceId,
      attachmentId: task.attachmentId, deletionId: task.deletionId, code }));
    return true;
  }
}

function detectScannedMediaType(bytes: Buffer, declared: string): string | null {
  if (bytes.byteLength >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.byteLength >= 5 && bytes.subarray(0, 5).toString("ascii") === "%PDF-") return "application/pdf";
  if (bytes.byteLength >= 12 && bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WAVE") return "audio/wav";
  if (bytes.byteLength >= 4 && bytes.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))) return "audio/webm";
  if (bytes.byteLength >= 12 && bytes.subarray(4, 8).toString("ascii") === "ftyp") return "audio/mp4";
  if (bytes.byteLength >= 4 && bytes.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]))) {
    return isDocxContainer(bytes) ? "application/vnd.openxmlformats-officedocument.wordprocessingml.document" : null;
  }
  if (declared === "text/plain" || declared === "text/markdown") {
    try {
      new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      for (const byte of bytes) {
        if (byte === 0 || (byte < 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0d) || byte === 0x7f) return null;
      }
      return declared;
    } catch { return null; }
  }
  return null;
}

function isDocxContainer(bytes: Buffer): boolean {
  const minimumEocdOffset = Math.max(0, bytes.byteLength - 65_557);
  let eocd = -1;
  for (let offset = bytes.byteLength - 22; offset >= minimumEocdOffset; offset -= 1) {
    if (bytes.readUInt32LE(offset) === 0x06054b50) { eocd = offset; break; }
  }
  if (eocd < 0) return false;
  const disk = bytes.readUInt16LE(eocd + 4);
  const centralDisk = bytes.readUInt16LE(eocd + 6);
  const diskEntries = bytes.readUInt16LE(eocd + 8);
  const totalEntries = bytes.readUInt16LE(eocd + 10);
  const centralBytes = bytes.readUInt32LE(eocd + 12);
  const centralOffset = bytes.readUInt32LE(eocd + 16);
  const commentBytes = bytes.readUInt16LE(eocd + 20);
  if (disk !== 0 || centralDisk !== 0 || diskEntries !== totalEntries || totalEntries < 2 || totalEntries > 4096
    || diskEntries === 0xffff || centralBytes === 0xffffffff || centralOffset === 0xffffffff
    || eocd + 22 + commentBytes !== bytes.byteLength || centralOffset + centralBytes !== eocd) return false;
  let cursor = centralOffset;
  let hasContentTypes = false;
  let hasDocumentXml = false;
  for (let index = 0; index < totalEntries; index += 1) {
    if (cursor + 46 > eocd || bytes.readUInt32LE(cursor) !== 0x02014b50) return false;
    const flags = bytes.readUInt16LE(cursor + 8);
    const nameBytes = bytes.readUInt16LE(cursor + 28);
    const extraBytes = bytes.readUInt16LE(cursor + 30);
    const commentLength = bytes.readUInt16LE(cursor + 32);
    const localOffset = bytes.readUInt32LE(cursor + 42);
    const entryEnd = cursor + 46 + nameBytes + extraBytes + commentLength;
    if ((flags & 0x0001) !== 0 || nameBytes < 1 || entryEnd > eocd || localOffset >= centralOffset) return false;
    const name = bytes.subarray(cursor + 46, cursor + 46 + nameBytes).toString("ascii");
    if (name === "[Content_Types].xml") hasContentTypes = true;
    if (name === "word/document.xml") hasDocumentXml = true;
    cursor = entryEnd;
  }
  return cursor === eocd && hasContentTypes && hasDocumentXml;
}

/** Claims and completes at most one durable malware-scan job. */
export async function processOneIntakeScanJob(pool: Pool, workerId: string, scanner: IntakeScannerConfig): Promise<boolean> {
  const config = readConfig(pool);
  if (!config) throw new Error("INTAKE_SCAN_STORAGE_CONFIGURATION_MISSING");
  if (!scanner.host || !Number.isInteger(scanner.port) || scanner.port < 1 || scanner.port > 65_535) {
    throw new Error("INTAKE_SCANNER_CONFIGURATION_INVALID");
  }
  const claimed = await pool.query<{ command: unknown }>(
    "select private.claim_intake_scan_job($1::uuid,$2::integer) as command", [workerId, 60],
  );
  const claim = claimed.rows[0]?.command;
  if (!claim || typeof claim !== "object") return false;
  const claimWorker = (claim as { workerId?: unknown }).workerId;
  const jobId = (claim as { jobId?: unknown }).jobId;
  const workspaceId = (claim as { workspaceId?: unknown }).workspaceId;
  const attachmentId = (claim as { attachmentId?: unknown }).attachmentId;
  const fence = (claim as { leaseFence?: unknown }).leaseFence;
  if (typeof claimWorker !== "string" || typeof jobId !== "string" || typeof workspaceId !== "string"
    || typeof attachmentId !== "string" || typeof fence !== "string") {
    throw new Error("INTAKE_SCAN_CLAIM_INVALID");
  }
  const signal = AbortSignal.timeout(45_000);
  const heartbeat = startLeaseHeartbeat(async () => {
    const renewed = await pool.query<{ command: unknown }>(
      "select private.renew_intake_scan_job($1::uuid,$2::uuid,$3::uuid,$4::bigint) as command",
      [workspaceId, jobId, workerId, fence],
    );
    if (!renewed.rows[0]?.command) throw new BrokerError("LEASE_LOST", 409);
  });
  try {
    if (claimWorker !== workerId) throw new Error("INTAKE_SCAN_CLAIM_WORKER_MISMATCH");
    const typedClaim = IntakeScanClaimV1.safeParse(claim);
    if (!typedClaim.success) throw new Error("INTAKE_SCAN_CLAIM_INVALID");
    const storage = createStorageClient(config, signal).storage.from(ORIGINALS_BUCKET);
    const downloaded = await storage.download(typedClaim.data.objectKey);
    if (downloaded.error || !downloaded.data) throw new BrokerError("STORAGE_UNAVAILABLE", 503);
    if (downloaded.data.size !== typedClaim.data.expectedByteLength) throw new Error("PAYLOAD_INTEGRITY_INVALID");
    const bytes = Buffer.from(await downloaded.data.arrayBuffer());
    if (bytes.byteLength !== typedClaim.data.expectedByteLength || digest(bytes) !== typedClaim.data.expectedSha256) {
      throw new Error("PAYLOAD_INTEGRITY_INVALID");
    }
    heartbeat.assertActive();
    const detectedMediaType = detectScannedMediaType(bytes, typedClaim.data.declaredMediaType);
    if (!detectedMediaType) throw new Error("MEDIA_TYPE_UNSUPPORTED");
    const scanStartedAt = new Date();
    const scan = await scanWithClamAv(scanner.host, scanner.port, bytes, signal);
    const completedAt = new Date();
    heartbeat.assertActive();
    const sealed = sealObservedIntakeScanV1({
      claim, bytes, detectedMediaType, scan, startedAt: scanStartedAt, completedAt,
    });
    if (!sealed.ok) throw new Error(sealed.reason);
    const result = await pool.query<{ command: unknown }>(
      "select private.record_intake_scan_result($1::uuid,$2::uuid,$3::uuid,$4::bigint,$5::jsonb) as command",
      [workspaceId, jobId, workerId, fence, JSON.stringify(sealed.receipt)],
    );
    if (!result.rows[0]?.command) throw new Error("INTAKE_SCAN_RESULT_NOT_RECORDED");
    console.info(JSON.stringify({ level: "info", event: "intake_scan_completed", workspaceId, attachmentId, jobId,
      fence, verdict: scan.verdict, mediaType: detectedMediaType }));
    return true;
  } catch (error) {
    const rawCode = error instanceof Error ? error.message : "SCAN_WORKER_FAILURE";
    const code = /^[A-Z][A-Z0-9_]{0,79}$/.test(rawCode) ? rawCode : "SCAN_WORKER_FAILURE";
    if (code === "LEASE_LOST") return true;
    const retryable = code === "STORAGE_UNAVAILABLE" || code === "CLAMD_TIMEOUT" || code === "CLAMD_UNAVAILABLE"
      || code === "CLAMD_REQUEST_CANCELLED" || code === "CLAMD_STREAM_FAILED";
    const failed = await pool.query<{ command: unknown }>(
      "select private.fail_intake_scan_job($1::uuid,$2::uuid,$3::uuid,$4::bigint,$5::text,$6::boolean) as command",
      [workspaceId, jobId, workerId, fence, code, retryable],
    );
    if (!failed.rows[0]?.command) throw new Error("INTAKE_SCAN_FAILURE_NOT_RECORDED");
    console.error(JSON.stringify({ level: "error", event: "intake_scan_failed", workspaceId, attachmentId, jobId,
      fence, code, retryable }));
    return true;
  } finally {
    heartbeat.stop();
  }
}

const IntakeNormalizationClaimV1 = z.strictObject({
  schemaVersion: z.literal(1), workspaceId: z.uuid(), attachmentId: z.uuid(), jobId: z.uuid(),
  uploadAttemptId: z.uuid(), versionId: z.uuid(), workerId: z.uuid(),
  leaseFence: z.string().regex(/^[1-9][0-9]{0,18}$/), leaseUntilUtc: z.iso.datetime(),
  sourceObjectKey: z.string().min(1).max(512), sourceSha256: z.string().regex(/^[0-9a-f]{64}$/),
  sourceByteLength: z.number().int().min(1).max(MAX_UPLOAD_BYTES),
  declaredMediaType: z.enum(["text/plain", "text/markdown"]),
  detectedMediaType: z.enum(["text/plain", "text/markdown"]),
  accessEpoch: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  intakePolicyRevision: z.string().min(1).max(128),
  scanReceiptId: z.uuid(), scanReceiptDigest: z.string().regex(/^[0-9a-f]{64}$/),
}).refine((claim) => claim.sourceObjectKey === `${claim.workspaceId}/${claim.attachmentId}/${claim.uploadAttemptId}`
  && claim.declaredMediaType === claim.detectedMediaType);

const IntakeNormalizationCompletionV1 = z.strictObject({
  schemaVersion: z.literal(1), state: z.literal("ready"), replayed: z.boolean(), jobId: z.uuid(),
  representationId: z.uuid(), representationSha256: z.string().regex(/^[0-9a-f]{64}$/),
});

/** Claims one clean text attachment, normalizes it deterministically, stages verified
 * private text and line-map objects, then publishes both under the current DB fence.
 */
export async function processOneIntakeNormalizationJob(pool: Pool, workerId: string): Promise<boolean> {
  const config = readConfig(pool);
  if (!config) throw new Error("INTAKE_NORMALIZATION_STORAGE_CONFIGURATION_MISSING");
  if (!z.uuid().safeParse(workerId).success) throw new Error("INTAKE_NORMALIZATION_WORKER_INVALID");
  const claimed = await pool.query<{ command: unknown }>(
    "select private.claim_intake_normalization_job($1::uuid,$2::integer) as command", [workerId, 90],
  );
  const rawClaim = claimed.rows[0]?.command;
  if (!rawClaim || typeof rawClaim !== "object") return false;
  const claim = IntakeNormalizationClaimV1.safeParse(rawClaim);
  if (!claim.success || claim.data.workerId !== workerId) throw new Error("INTAKE_NORMALIZATION_CLAIM_INVALID");

  const stagedRefs: string[] = [];
  const heartbeat = startLeaseHeartbeat(async () => {
    const renewed = await pool.query<{ command: unknown }>(
      "select private.renew_intake_normalization_job($1::uuid,$2::uuid,$3::uuid,$4::bigint,$5::integer) as command",
      [claim.data.workspaceId, claim.data.jobId, workerId, claim.data.leaseFence, 90],
    );
    if (!renewed.rows[0]?.command) throw new BrokerError("LEASE_LOST", 409);
  });
  try {
    if (claim.data.sourceObjectKey !== `${claim.data.workspaceId}/${claim.data.attachmentId}/${claim.data.uploadAttemptId}`) {
      throw new Error("INTAKE_NORMALIZATION_SOURCE_KEY_INVALID");
    }
    const signal = AbortSignal.timeout(60_000);
    const client = createStorageClient(config, signal);
    await validateStorageConfiguration(config);
    const downloaded = await client.storage.from(ORIGINALS_BUCKET).download(claim.data.sourceObjectKey);
    if (downloaded.error || !downloaded.data) throw new BrokerError("STORAGE_UNAVAILABLE", 503);
    const sourceBytes = Buffer.from(await downloaded.data.arrayBuffer());
    if (sourceBytes.byteLength !== claim.data.sourceByteLength || digest(sourceBytes) !== claim.data.sourceSha256) {
      throw new Error("INTAKE_NORMALIZATION_SOURCE_INTEGRITY_INVALID");
    }
    heartbeat.assertActive();

    const normalized = normalizeTextAttachmentV1({ bytes: sourceBytes, mediaType: claim.data.detectedMediaType });
    if (!normalized.ok) throw new Error(`INTAKE_NORMALIZATION_${normalized.reason}`);
    // One normalize job exists per immutable upload version, so the version UUID
    // provides a stable object identity across lease recovery and upload replay.
    const representationId = claim.data.versionId;
    const internalRef = `${claim.data.workspaceId}/${claim.data.attachmentId}/${claim.data.versionId}/${representationId}`;
    const lineMapRef = `${internalRef}.line-map`;
    const lineMap = {
      schemaVersion: 1 as const,
      representationId,
      sourceSha256: normalized.value.originalDigestSha256,
      sourceByteLength: normalized.value.originalByteLength,
      derivedSha256: normalized.value.digestSha256,
      derivedByteLength: normalized.value.byteLength,
      lineStartOffsets: Array.from(normalized.value.lineStartOffsets),
    };
    const canonicalLineMap = Buffer.from(canonicalJson(lineMap), "utf8");
    if (canonicalLineMap.byteLength < 1 || canonicalLineMap.byteLength > MAX_UPLOAD_BYTES) {
      throw new Error("INTAKE_NORMALIZATION_LINE_MAP_TOO_LARGE");
    }
    const representation = {
      schemaVersion: 1,
      workspaceId: claim.data.workspaceId,
      attachmentId: claim.data.attachmentId,
      versionId: claim.data.versionId,
      jobId: claim.data.jobId,
      workerId,
      leaseFence: claim.data.leaseFence,
      accessEpoch: claim.data.accessEpoch,
      scanReceiptId: claim.data.scanReceiptId,
      scanReceiptDigest: claim.data.scanReceiptDigest,
      kind: "text",
      normalizerRevision: normalized.value.normalizerRevision,
      sourceSha256: normalized.value.originalDigestSha256,
      sourceByteLength: normalized.value.originalByteLength,
      detectedMediaType: normalized.value.mediaType,
      sha256: normalized.value.digestSha256,
      byteLength: normalized.value.byteLength,
      representationId,
      internalRef,
      lineMapRef,
      lineMapSha256: digest(canonicalLineMap),
      lineMapByteLength: canonicalLineMap.byteLength,
    };
    const storage = client.storage.from(DERIVED_BUCKET);
    for (const object of [
      { ref: internalRef, bytes: Buffer.from(normalized.value.bytes), mediaType: normalized.value.mediaType },
      { ref: lineMapRef, bytes: canonicalLineMap, mediaType: "application/json" },
    ]) {
      stagedRefs.push(object.ref);
      const uploaded = await storage.upload(object.ref, object.bytes, {
        contentType: object.mediaType, cacheControl: "0", upsert: false,
      });
      if (uploaded.error) {
        // A previous lease may have committed the exact object before it expired.
        // Reuse only after a fresh byte and digest readback succeeds. If no object
        // exists, retry the bounded job: the failed upload may have stopped before
        // creating it. A mismatching existing object remains terminal.
        try {
          await verifyStoredObject(client, DERIVED_BUCKET, object.ref, object.bytes.byteLength, digest(object.bytes));
        } catch (error) {
          if (error instanceof BrokerError && error.code === "OBJECT_MISSING") {
            throw new BrokerError("STORAGE_UNAVAILABLE", 503);
          }
          throw error;
        }
      } else {
        await verifyStoredObject(client, DERIVED_BUCKET, object.ref, object.bytes.byteLength, digest(object.bytes));
      }
      heartbeat.assertActive();
    }

    const completionSql = "select private.complete_intake_normalization_job($1::uuid,$2::uuid,$3::uuid,$4::bigint,$5::jsonb,$6::jsonb,$7::bytea) as command";
    const completionValues = [claim.data.workspaceId, claim.data.jobId, workerId, claim.data.leaseFence,
      JSON.stringify(representation), JSON.stringify(lineMap), canonicalLineMap];
    let completed: { rows: Array<{ command: unknown }> };
    try { completed = await pool.query<{ command: unknown }>(completionSql, completionValues); }
    catch {
      // The transaction may have committed while its response was lost. The SQL
      // command accepts only an exact replay of the persisted immutable result.
      completed = await pool.query<{ command: unknown }>(completionSql, completionValues);
    }
    const acknowledgement = IntakeNormalizationCompletionV1.safeParse(completed.rows[0]?.command);
    if (!acknowledgement.success || acknowledgement.data.jobId !== claim.data.jobId
      || acknowledgement.data.representationId !== representationId
      || acknowledgement.data.representationSha256 !== normalized.value.digestSha256) {
      throw new Error("INTAKE_NORMALIZATION_COMPLETION_INVALID");
    }
    console.info(JSON.stringify({ level: "info", event: "intake_text_normalization_completed",
      workspaceId: claim.data.workspaceId, attachmentId: claim.data.attachmentId,
      jobId: claim.data.jobId, fence: claim.data.leaseFence,
      representationId, sourceByteLength: sourceBytes.byteLength,
      representationByteLength: normalized.value.byteLength }));
    return true;
  } catch (error) {
    const rawCode = error instanceof Error ? error.message : "NORMALIZATION_WORKER_FAILURE";
    const code = /^[A-Z][A-Z0-9_]{0,79}$/.test(rawCode) ? rawCode : "NORMALIZATION_WORKER_FAILURE";
    if (code === "LEASE_LOST") return true;
    const retryable = code === "STORAGE_UNAVAILABLE";
    const failed = await pool.query<{ command: unknown }>(
      "select private.fail_intake_normalization_job($1::uuid,$2::uuid,$3::uuid,$4::bigint,$5::text,$6::boolean,$7::text[]) as command",
      [claim.data.workspaceId, claim.data.jobId, workerId, claim.data.leaseFence,
        code, retryable, stagedRefs],
    );
    if (!failed.rows[0]?.command) throw new Error("INTAKE_NORMALIZATION_FAILURE_NOT_RECORDED");
    console.error(JSON.stringify({ level: "error", event: "intake_text_normalization_failed",
      workspaceId: claim.data.workspaceId, attachmentId: claim.data.attachmentId,
      jobId: claim.data.jobId, fence: claim.data.leaseFence, code, retryable }));
    return true;
  } finally {
    heartbeat.stop();
  }
}

export async function recoverOnePreparedUpload(pool: Pool, workerId: string): Promise<boolean> {
  const config = readConfig(pool);
  if (!config) return false;
  const claimResult = await pool.query<{ command: unknown }>(
    "select private.claim_prepared_intake_upload($1::uuid) as command", [workerId],
  );
  const claim = parseRecoveredUpload(claimResult.rows[0]?.command);
  if (!claim) return false;
  const objectParts = claim.objectKey.split("/");
  if (objectParts.length !== 3 || objectParts[0] !== claim.workspaceId || objectParts[1] !== claim.attachmentId
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(objectParts[2]!)) {
    throw new BrokerError("INTAKE_UNAVAILABLE", 503);
  }
  const renew = async (): Promise<void> => {
    const result = await pool.query<{ command: unknown }>(
      "select private.renew_intake_upload($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6::bigint) as command",
      [claim.actorId, claim.workspaceId, claim.attachmentId, claim.attemptId, workerId, claim.fence],
    );
    if (!result.rows[0]?.command) throw new BrokerError("LEASE_LOST", 409);
  };

  try {
    await renew();
    const storage = createStorageClient(config, AbortSignal.timeout(30_000));
    const heartbeat = startLeaseHeartbeat(renew);
    try {
      heartbeat.assertActive();
      await verifyStoredObject(storage, ORIGINALS_BUCKET, claim.objectKey, claim.expectedBytes, claim.expectedSha256);
      heartbeat.assertActive();
      const result = await pool.query<{ command: unknown }>(
        "select private.commit_intake_upload($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6::bigint,$7::bigint,$8::text) as command",
        [claim.actorId, claim.workspaceId, claim.attachmentId, claim.attemptId, workerId, claim.fence, claim.expectedBytes, claim.expectedSha256],
      );
      if (!result.rows[0]?.command || (result.rows[0].command as { state?: unknown }).state !== "stored") {
        throw new BrokerError("INTAKE_UNAVAILABLE", 503);
      }
    } finally {
      heartbeat.stop();
    }
    console.info(JSON.stringify({ level: "info", event: "intake_upload_recovered", workspaceId: claim.workspaceId,
      attachmentId: claim.attachmentId, attemptId: claim.attemptId, fence: claim.fence }));
    return true;
  } catch (error) {
    const code = error instanceof BrokerError ? error.code : "RECOVERY_FAILURE";
    if (code === "LEASE_LOST") {
      console.error(JSON.stringify({ level: "error", event: "intake_upload_recovery_fenced_out", workspaceId: claim.workspaceId,
        attachmentId: claim.attachmentId, attemptId: claim.attemptId, fence: claim.fence, code }));
      return true;
    }
    const transient = code !== "OBJECT_MISSING" && code !== "PAYLOAD_INTEGRITY_INVALID";
    const failure = await pool.query<{ command: unknown }>(
      "select private.fail_intake_upload_recovery($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6::bigint,$7::text,$8::boolean) as command",
      [claim.actorId, claim.workspaceId, claim.attachmentId, claim.attemptId, workerId, claim.fence, code, transient],
    );
    const command = failure.rows[0]?.command;
    const disposition = command && typeof command === "object" ? (command as { state?: unknown }).state : null;
    if (disposition !== "retry_scheduled" && disposition !== "delete_pending" && disposition !== "committed") {
      throw new BrokerError("INTAKE_UNAVAILABLE", 503);
    }
    console.error(JSON.stringify({ level: "error", event: "intake_upload_recovery_failure_recorded", workspaceId: claim.workspaceId,
      attachmentId: claim.attachmentId, attemptId: claim.attemptId, fence: claim.fence, code, disposition }));
    return true;
  }
}

async function handleUpload(req: IncomingMessage, res: ServerResponse, config: BrokerConfig, ids: { workspace: string; attachment: string }): Promise<void> {
  const actor = req.headers["x-noitra-actor"];
  const key = req.headers["idempotency-key"];
  if (typeof actor !== "string" || !/^[0-9a-f-]{36}$/i.test(actor) || typeof key !== "string"
    || Buffer.byteLength(key, "utf8") < 8 || Buffer.byteLength(key, "utf8") > 180 || /[\u0000-\u001f\u007f]/u.test(key)) {
    throw new BrokerError("INVALID_REQUEST", 400);
  }
  if (req.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() !== "application/octet-stream") {
    throw new BrokerError("INVALID_REQUEST", 400);
  }
  const lengthText = req.headers["content-length"];
  if (typeof lengthText !== "string" || !/^\d{1,8}$/.test(lengthText) || Number(lengthText) < 1) {
    throw new BrokerError("INVALID_REQUEST", 400);
  }
  const requestBytes = Number(lengthText);
  if (requestBytes > MAX_UPLOAD_BYTES) throw new BrokerError("BODY_TOO_LARGE", 413);
  const request = createBrokerRequestAbortScope(req);
  let heartbeat: ReturnType<typeof startLeaseHeartbeat> | null = null;
  try {
    const uploadOwner = randomUUID();
    const started = await config.pool.query<{ command: unknown }>(
      "select private.begin_intake_upload($1::uuid,$2::uuid,$3::uuid,$4::text,$5::uuid,$6::bigint) as command",
      [actor, ids.workspace, ids.attachment, key, uploadOwner, requestBytes],
    );
    if (request.signal.aborted || req.destroyed) throw new BrokerError("STORAGE_UNAVAILABLE", 503);
    const command = parseCommand(started.rows[0]?.command, {
      workspaceId: ids.workspace, attachmentId: ids.attachment, expectedBytes: requestBytes,
    });
    const expectedSha = command.mode === "write" ? undefined : command.expectedSha256;
    const renew = async (): Promise<void> => {
      const renewed = await config.pool.query<{ command: unknown }>(
        "select private.renew_intake_upload($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6::bigint) as command",
        [actor, ids.workspace, ids.attachment, command.attemptId, uploadOwner, command.fence],
      );
      if (!renewed.rows[0]?.command) throw new BrokerError("LEASE_LOST", 409);
    };
    heartbeat = command.mode === "verify_replay" ? null : startLeaseHeartbeat(renew);
    const storageClient = createStorageClient(config, request.signal);
    const bytes = await readBody(req, command.expectedBytes, request.signal);
    heartbeat?.assertActive();
    const sha256 = digest(bytes);
    if (command.mode === "verify_replay") {
      if (expectedSha !== sha256) throw new BrokerError("IDEMPOTENCY_CONFLICT", 409);
      json(res, 200, { schemaVersion: 1, state: "stored", attachmentId: ids.attachment, versionId: command.versionId, replay: true });
      return;
    }
    if (command.mode === "recover" && expectedSha !== sha256) throw new BrokerError("IDEMPOTENCY_CONFLICT", 409);

    const preparedResult = await config.pool.query<{ command: unknown }>(
      "select private.prepare_intake_upload($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6::bigint,$7::bigint,$8::text) as command",
      [actor, ids.workspace, ids.attachment, command.attemptId, uploadOwner, command.fence, bytes.byteLength, sha256],
    );
    if (request.signal.aborted || req.destroyed) throw new BrokerError("STORAGE_UNAVAILABLE", 503);
    const prepared = parsePrepared(preparedResult.rows[0]?.command);
    if (prepared.attemptId !== command.attemptId || prepared.objectKey !== command.objectKey
      || prepared.expectedBytes !== bytes.byteLength || prepared.sha256 !== sha256
      || String(prepared.fence) !== String(command.fence)) {
      throw new BrokerError("INTAKE_UNAVAILABLE", 503);
    }
    heartbeat?.assertActive();
    const objectParts = prepared.objectKey.split("/");
    if (objectParts.length !== 3 || objectParts[0] !== ids.workspace || objectParts[1] !== ids.attachment
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(objectParts[2]!)) {
      throw new BrokerError("INTAKE_UNAVAILABLE", 503);
    }

    const storage = storageClient.storage.from(ORIGINALS_BUCKET);
    const { error: uploadError } = await storage.upload(prepared.objectKey, bytes, {
      contentType: "application/octet-stream", cacheControl: "0", upsert: false,
      metadata: { sha256, byteLength: bytes.byteLength, attachmentId: ids.attachment, versionId: command.versionId },
    });
    if (uploadError) {
      // A prior fenced worker may have completed the object write before losing its DB acknowledgment.
      await verifyStoredObject(storageClient, ORIGINALS_BUCKET, prepared.objectKey, bytes.byteLength, sha256);
    } else {
      await verifyStoredObject(storageClient, ORIGINALS_BUCKET, prepared.objectKey, bytes.byteLength, sha256);
    }
    heartbeat?.assertActive();

    const committed = await config.pool.query<{ command: unknown }>(
      "select private.commit_intake_upload($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6::bigint,$7::bigint,$8::text) as command",
      [actor, ids.workspace, ids.attachment, command.attemptId, uploadOwner, command.fence, bytes.byteLength, sha256],
    );
    const result = committed.rows[0]?.command;
    if (!result || typeof result !== "object" || (result as { state?: unknown }).state !== "stored") {
      throw new BrokerError("INTAKE_UNAVAILABLE", 503);
    }
    json(res, 200, { schemaVersion: 1, state: "stored", attachmentId: ids.attachment, versionId: command.versionId, replay: false });
  } finally {
    heartbeat?.stop();
    request.dispose();
  }
}

const ProviderBillingExportStorageRecordV1 = z.strictObject({
  schemaVersion: z.literal(1), uploadId: z.uuid(), state: z.enum(["prepared", "review_required"]),
  workspaceId: z.uuid(), provider: z.enum(["openai", "anthropic"]), sha256: z.string().regex(/^[0-9a-f]{64}$/),
  byteLength: z.number().int().min(1).max(MAX_BILLING_SOURCE_BYTES),
});
const ProviderBillingExportStorageReceiptV1 = z.strictObject({
  schemaVersion: z.literal(1), uploadId: z.uuid(), state: z.literal("review_required"),
  provider: z.enum(["openai", "anthropic"]), billingAccountRef: z.string().min(1).max(256),
  exportKind: z.enum(["openai_cost_csv", "anthropic_platform_cost_csv", "anthropic_enterprise_analytics_csv"]),
  periodStartUtc: z.iso.datetime(), periodEndUtc: z.iso.datetime(), fileName: z.string().min(5).max(255),
  sha256: z.string().regex(/^[0-9a-f]{64}$/), byteLength: z.number().int().min(1).max(MAX_BILLING_SOURCE_BYTES),
  reviewRequired: z.literal(true), storedAtUtc: z.iso.datetime().nullable(), replayed: z.boolean(),
});

async function handleProviderBillingExportUpload(req: IncomingMessage, res: ServerResponse, config: BrokerConfig,
  ids: { workspace: string; upload: string }): Promise<void> {
  const actor = req.headers["x-noitra-actor"];
  const workspace = req.headers["x-noitra-workspace"];
  if (typeof actor !== "string" || !z.uuid().safeParse(actor).success
    || typeof workspace !== "string" || workspace.toLowerCase() !== ids.workspace) {
    throw new BrokerError("INVALID_REQUEST", 400);
  }
  if (req.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase() !== "application/octet-stream") {
    throw new BrokerError("INVALID_REQUEST", 400);
  }
  const lengthText = req.headers["content-length"];
  if (typeof lengthText !== "string" || !/^\d{1,8}$/.test(lengthText) || Number(lengthText) < 1) {
    throw new BrokerError("INVALID_REQUEST", 400);
  }
  const expectedBytes = Number(lengthText);
  if (expectedBytes > MAX_BILLING_SOURCE_BYTES) throw new BrokerError("BODY_TOO_LARGE", 413);
  const scope = createBrokerRequestAbortScope(req);
  try {
    const workerId = randomUUID();
    const selected = await config.pool.query<{ receipt: unknown }>(
      "select private.read_provider_billing_export_upload_for_storage_v1($1::uuid,$2::uuid,$3::uuid,$4::uuid) as receipt",
      [workerId, actor, ids.workspace, ids.upload]);
    const record = ProviderBillingExportStorageRecordV1.safeParse(selected.rows[0]?.receipt);
    if (!record.success || record.data.uploadId !== ids.upload || record.data.workspaceId !== ids.workspace) {
      throw new BrokerError("NOT_FOUND", 404);
    }
    if (record.data.byteLength !== expectedBytes) throw new BrokerError("UPLOAD_LENGTH_MISMATCH", 409);
    const bytes = await readBody(req, record.data.byteLength, scope.signal);
    const sha256 = digest(bytes);
    if (sha256 !== record.data.sha256) throw new BrokerError("IDEMPOTENCY_CONFLICT", 409);

    const storage = createStorageClient(config, scope.signal);
    const listing = await storage.storage.listBuckets();
    const bucket = listing.data?.find((item) => item.id === BILLING_SOURCE_BUCKET);
    if (listing.error || !bucket || bucket.name !== BILLING_SOURCE_BUCKET || bucket.public !== false
      || bucket.file_size_limit !== MAX_BILLING_SOURCE_BYTES) throw new BrokerError("STORAGE_UNAVAILABLE", 503);
    const objectKey = `exports/${record.data.provider}/${record.data.uploadId}/${sha256}`;
    if (record.data.state === "prepared") {
      const { error } = await storage.storage.from(BILLING_SOURCE_BUCKET).upload(objectKey, bytes, {
        contentType: "text/csv", cacheControl: "0", upsert: false,
        metadata: { sha256, byteLength: bytes.byteLength, uploadId: record.data.uploadId, provider: record.data.provider },
      });
      if (error) {
        // A prior request may have completed the immutable object write before losing its DB acknowledgement.
        await verifyStoredObject(storage, BILLING_SOURCE_BUCKET, objectKey, bytes.byteLength, sha256);
      } else {
        await verifyStoredObject(storage, BILLING_SOURCE_BUCKET, objectKey, bytes.byteLength, sha256);
      }
    } else {
      await verifyStoredObject(storage, BILLING_SOURCE_BUCKET, objectKey, bytes.byteLength, sha256);
    }

    const committed = await config.pool.query<{ receipt: unknown }>(
      "select private.commit_provider_billing_export_upload_v1($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::text,$6::text,$7::integer) as receipt",
      [workerId, actor, ids.workspace, ids.upload, objectKey, sha256, bytes.byteLength]);
    const receipt = ProviderBillingExportStorageReceiptV1.safeParse(committed.rows[0]?.receipt);
    if (!receipt.success || receipt.data.uploadId !== ids.upload || receipt.data.sha256 !== sha256
      || receipt.data.byteLength !== bytes.byteLength || receipt.data.provider !== record.data.provider) {
      throw new BrokerError("INTAKE_UNAVAILABLE", 503);
    }
    json(res, 200, receipt.data);
  } finally { scope.dispose(); }
}

async function handleProviderBillingExportPreview(req: IncomingMessage, res: ServerResponse, config: BrokerConfig,
  ids: { workspace: string; upload: string }): Promise<void> {
  const actor = req.headers["x-noitra-actor"];
  const workspace = req.headers["x-noitra-workspace"];
  if (typeof actor !== "string" || !z.uuid().safeParse(actor).success
    || typeof workspace !== "string" || workspace.toLowerCase() !== ids.workspace) {
    throw new BrokerError("INVALID_REQUEST", 400);
  }
  const scope = createBrokerRequestAbortScope(req);
  try {
    const workerId = randomUUID();
    const selected = await config.pool.query<{ receipt: unknown }>(
      "select private.read_provider_billing_export_upload_for_storage_v1($1::uuid,$2::uuid,$3::uuid,$4::uuid) as receipt",
      [workerId, actor, ids.workspace, ids.upload]);
    const record = ProviderBillingExportStorageRecordV1.safeParse(selected.rows[0]?.receipt);
    if (!record.success || record.data.uploadId !== ids.upload || record.data.workspaceId !== ids.workspace
      || record.data.state !== "review_required") throw new BrokerError("NOT_FOUND", 404);

    const storage = createStorageClient(config, scope.signal);
    const listing = await storage.storage.listBuckets();
    const bucket = listing.data?.find((item) => item.id === BILLING_SOURCE_BUCKET);
    if (listing.error || !bucket || bucket.name !== BILLING_SOURCE_BUCKET || bucket.public !== false
      || bucket.file_size_limit !== MAX_BILLING_SOURCE_BYTES) throw new BrokerError("STORAGE_UNAVAILABLE", 503);
    const objectKey = `exports/${record.data.provider}/${record.data.uploadId}/${record.data.sha256}`;
    const { data, error } = await storage.storage.from(BILLING_SOURCE_BUCKET).download(objectKey);
    if (error || !data) throw new BrokerError(storageStatusCode(error) === "404" ? "OBJECT_MISSING" : "STORAGE_UNAVAILABLE", 503);
    const bytes = Buffer.from(await data.arrayBuffer());
    if (bytes.byteLength !== record.data.byteLength || digest(bytes) !== record.data.sha256) {
      throw new BrokerError("PAYLOAD_INTEGRITY_INVALID", 503);
    }
    if (res.destroyed) return;
    res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": String(bytes.byteLength),
      "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" });
    res.end(bytes);
  } finally { scope.dispose(); }
}

function handleRequest(req: IncomingMessage, res: ServerResponse, config: BrokerConfig): void {
  const requestId = randomUUID();
  const pathname = new URL(req.url ?? "/", "http://broker.local").pathname;
  const verifierCandidateMatch = /^\/internal\/v1\/verifier\/workspaces\/([0-9a-f-]{36})\/attempts\/([0-9a-f-]{36})\/evaluations\/([0-9a-f-]{36})\/candidate-content$/i.exec(pathname);
  if (verifierCandidateMatch) {
    if (!config.verifierToken || !authorized(req, config.verifierToken)) {
      json(res, 401, { error: { code: "BROKER_AUTH_REQUIRED", message: "The storage broker rejected this request.", requestId } }); return;
    }
    if (req.method !== "POST") { json(res, 404, { error: { code: "NOT_FOUND", requestId } }); return; }
  } else if (!authorized(req, config.token)) {
    json(res, 401, { error: { code: "BROKER_AUTH_REQUIRED", message: "The storage broker rejected this request.", requestId } }); return;
  }
  const match = /^\/internal\/v1\/workspaces\/([0-9a-f-]{36})\/attachments\/([0-9a-f-]{36})\/content$/i.exec(pathname);
  const billingExportMatch = /^\/internal\/v1\/provider-billing-exports\/([0-9a-f-]{36})\/([0-9a-f-]{36})\/content$/i.exec(pathname);
  const billingPreview = req.method === "GET" && billingExportMatch;
  if ((!match && !billingExportMatch && !verifierCandidateMatch) || (match && req.method !== "POST")
    || (billingExportMatch && req.method !== "POST" && req.method !== "GET")) {
    json(res, 404, { error: { code: "NOT_FOUND", requestId } }); return;
  }
  if (activeUploads >= config.maxConcurrent) {
    res.setHeader("Retry-After", "5");
    json(res, 429, { error: { code: "RATE_LIMITED", message: publicMessage("RATE_LIMITED"), requestId } });
    req.resume();
    return;
  }
  activeUploads += 1;
  const task = (billingPreview
    ? handleProviderBillingExportPreview(req, res, config, { workspace: billingExportMatch![1]!.toLowerCase(), upload: billingExportMatch![2]!.toLowerCase() })
    : match
    ? handleUpload(req, res, config, { workspace: match[1]!.toLowerCase(), attachment: match[2]!.toLowerCase() })
    : verifierCandidateMatch
    ? handleVerifierCandidateRead(req, res, config, { workspace: verifierCandidateMatch[1]!.toLowerCase(),
      attempt: verifierCandidateMatch[2]!.toLowerCase(), evaluation: verifierCandidateMatch[3]!.toLowerCase() })
    : handleProviderBillingExportUpload(req, res, config, { workspace: billingExportMatch![1]!.toLowerCase(), upload: billingExportMatch![2]!.toLowerCase() })).catch((error: unknown) => {
    const brokerError = error instanceof BrokerError ? error : mapDatabaseFailure(error);
    console.error(JSON.stringify({ level: "error", event: "storage_broker_request_failed", requestId, code: brokerError.code }));
    if (!res.destroyed && !res.headersSent) json(res, brokerError.status, { error: { code: brokerError.code, message: publicMessage(brokerError.code), requestId } });
    else if (!res.destroyed) res.destroy();
  }).finally(() => { activeUploads -= 1; activeBrokerTasks.delete(task); });
  activeBrokerTasks.add(task);
}

function mapDatabaseFailure(error: unknown): BrokerError {
  const code = error instanceof Error ? error.message : "";
  const entries: Array<[string, BrokerErrorCode, number]> = [
    ["INVALID_REQUEST", "INVALID_REQUEST", 400], ["BODY_TOO_LARGE", "BODY_TOO_LARGE", 413],
    ["NOT_FOUND", "NOT_FOUND", 404], ["UPLOAD_IN_PROGRESS", "UPLOAD_IN_PROGRESS", 409],
    ["IDEMPOTENCY_CONFLICT", "IDEMPOTENCY_CONFLICT", 409], ["ATTACHMENT_NOT_READY", "ATTACHMENT_NOT_READY", 409],
    ["UPLOAD_ALREADY_COMMITTED", "UPLOAD_ALREADY_COMMITTED", 409], ["PAYLOAD_INTEGRITY_INVALID", "PAYLOAD_INTEGRITY_INVALID", 503],
    ["UPLOAD_LENGTH_MISMATCH", "UPLOAD_LENGTH_MISMATCH", 409], ["LEASE_LOST", "LEASE_LOST", 409],
    ["QUOTA_EXCEEDED", "QUOTA_EXCEEDED", 429], ["RATE_LIMITED", "RATE_LIMITED", 429], ["INTAKE_POLICY_UNAVAILABLE", "INTAKE_UNAVAILABLE", 503],
    ["QUOTA_STATE_INCONSISTENT", "INTAKE_UNAVAILABLE", 503], ["INTAKE_QUOTA_STATE_STALE", "INTAKE_UNAVAILABLE", 503],
  ];
  const match = entries.find(([needle]) => code.includes(needle));
  return new BrokerError(match?.[1] ?? "INTAKE_UNAVAILABLE", match?.[2] ?? 503);
}

export async function startStorageBroker(pool: Pool): Promise<Server | null> {
  const config = readConfig(pool);
  if (!config) return null;
  if (brokerServer) throw new Error("STORAGE_BROKER_ALREADY_STARTED");
  await validateStorageConfiguration(config);
  brokerShutdownController = new AbortController();
  const server = createServer((req, res) => handleRequest(req, res, config));
  server.headersTimeout = 10_000;
  server.requestTimeout = MAX_TOTAL_MS + 10_000;
  server.keepAliveTimeout = 5_000;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, config.host, () => { server.removeListener("error", reject); resolve(); });
  });
  brokerServer = server;
  console.info(JSON.stringify({ level: "info", event: "storage_broker_ready", host: config.host, port: config.port, maxConcurrent: config.maxConcurrent }));
  return server;
}

export async function closeStorageBroker(): Promise<void> {
  const server = brokerServer;
  brokerServer = null;
  if (!server) {
    brokerShutdownController?.abort();
    brokerShutdownController = null;
    return;
  }
  const closeServer = new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  if (activeBrokerTasks.size > 0) await new Promise<void>((resolve) => setTimeout(resolve, 2_000));
  brokerShutdownController?.abort();
  brokerShutdownController = null;
  server.closeAllConnections();
  const closeResults = await Promise.allSettled([closeServer, Promise.allSettled([...activeBrokerTasks]).then(() => undefined)]);
  if (closeResults[0]?.status === "rejected") throw closeResults[0].reason;
}
