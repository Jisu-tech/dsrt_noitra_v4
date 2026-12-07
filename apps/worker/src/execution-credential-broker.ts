import {
  ExecutionCredentialLeaseMetadataV1,
  ExecutionCredentialResolutionRequestV1,
} from "@noitra/contracts/v1";
import type {
  ExecutionCredentialLeaseMetadata,
  ExecutionCredentialResolutionRequest,
} from "@noitra/contracts/v1";
import { z } from "zod";

const ResolutionResponseV1 = z.strictObject({
  schemaVersion: z.literal(1),
  metadata: ExecutionCredentialLeaseMetadataV1,
  bearerToken: z.string().min(1).max(16_384).refine((value) => !/[\s\u0000]/u.test(value)),
});

const ReleaseResponseV1 = z.strictObject({
  schemaVersion: z.literal(1),
  leaseId: z.uuid(),
  permitId: z.uuid(),
  released: z.literal(true),
});

const LeaseReferenceV1 = z.object({ leaseId: z.uuid(), permitId: z.uuid() });
const MAX_BROKER_RESPONSE_BYTES = 32_768;

export type ExecutionWorkloadIdentityTokenV1 = (input: {
  audience: string;
  signal: AbortSignal;
}) => Promise<string>;

export type ExecutionCredentialBrokerFetchV1 = typeof fetch;

export type ExecutionCredentialBrokerOptionsV1 = {
  /** Root origin of the configured broker. Request paths are fixed by this adapter. */
  baseUrl: string;
  /** Must obtain a short-lived workload identity token for the broker audience. */
  getWorkloadIdentityToken: ExecutionWorkloadIdentityTokenV1;
  fetch?: ExecutionCredentialBrokerFetchV1;
  /** HTTP is accepted only for an explicitly isolated loopback development broker. */
  allowLoopbackHttp?: boolean;
};

export type ExecutionCredentialBrokerLeaseV1 = {
  metadata: ExecutionCredentialLeaseMetadata;
  bearerToken: string;
  release(signal: AbortSignal): Promise<void>;
};

/**
 * Create the worker adapter used by the one-send provider executor. The broker
 * independently rechecks the consumed permit and current credential authority;
 * this HTTP adapter supplies only the bounded, secret-free scope and keeps the
 * returned provider token in memory for the active request.
 */
export function createExecutionCredentialBrokerV1(options: ExecutionCredentialBrokerOptionsV1) {
  const origin = parseBrokerOrigin(options.baseUrl, options.allowLoopbackHttp === true);
  const requestFetch = options.fetch ?? globalThis.fetch;

  const identityHeaders = async (signal: AbortSignal): Promise<Record<string, string>> => {
    const token = await options.getWorkloadIdentityToken({ audience: origin.origin, signal });
    if (typeof token !== "string" || token.length < 1 || token.length > 16_384 || /[\s\u0000]/u.test(token)) {
      throw new Error("CREDENTIAL_BROKER_IDENTITY_UNAVAILABLE");
    }
    return { Authorization: `Bearer ${token}` };
  };

  const postJson = async (path: string, body: unknown, signal: AbortSignal): Promise<unknown> => {
    let response: Response;
    try {
      response = await requestFetch(new URL(path, origin), {
        method: "POST",
        headers: { ...(await identityHeaders(signal)), "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(body),
        cache: "no-store",
        credentials: "omit",
        redirect: "error",
        referrerPolicy: "no-referrer",
        signal,
      });
    } catch {
      throw new Error(signal.aborted ? "CREDENTIAL_BROKER_ABORTED" : "CREDENTIAL_BROKER_UNAVAILABLE");
    }
    const text = await boundedResponseText(response, MAX_BROKER_RESPONSE_BYTES);
    if (!response.ok) throw new Error("CREDENTIAL_BROKER_REJECTED");
    try { return JSON.parse(text) as unknown; }
    catch { throw new Error("CREDENTIAL_BROKER_RESPONSE_INVALID"); }
  };

  const releaseLease = async (reference: z.infer<typeof LeaseReferenceV1>, signal: AbortSignal): Promise<void> => {
    const result = await postJson("/v1/execution/credential-leases/release", {
      schemaVersion: 1,
      leaseId: reference.leaseId,
      permitId: reference.permitId,
    }, signal);
    const parsed = ReleaseResponseV1.safeParse(result);
    if (!parsed.success || parsed.data.leaseId !== reference.leaseId || parsed.data.permitId !== reference.permitId) {
      throw new Error("CREDENTIAL_LEASE_RELEASE_INVALID");
    }
  };

  return {
    async resolveCredential(input: {
      request: ExecutionCredentialResolutionRequest;
      signal: AbortSignal;
    }): Promise<ExecutionCredentialBrokerLeaseV1> {
      const request = ExecutionCredentialResolutionRequestV1.safeParse(input.request);
      if (!request.success) throw new Error("CREDENTIAL_BROKER_SCOPE_INVALID");
      const raw = await postJson("/v1/execution/credential-leases/resolve", request.data, input.signal);
      const parsed = ResolutionResponseV1.safeParse(raw);
      if (!parsed.success) {
        const rawRecord = raw !== null && typeof raw === "object" && !Array.isArray(raw)
          ? raw as Record<string, unknown> : null;
        const rawMetadata = rawRecord?.metadata;
        const reference = LeaseReferenceV1.safeParse(rawMetadata !== null && typeof rawMetadata === "object"
          ? rawMetadata : null);
        if (reference.success && reference.data.permitId === request.data.permit.permitId) {
          try { await releaseLease(reference.data, input.signal); }
          catch { throw new Error("CREDENTIAL_BROKER_RESPONSE_INVALID_RELEASE_UNCONFIRMED"); }
        }
        throw new Error("CREDENTIAL_BROKER_RESPONSE_INVALID");
      }

      const { metadata, bearerToken } = parsed.data;
      const proof = request.data.requestProof;
      if (metadata.permitId !== request.data.permit.permitId
        || metadata.authorizationRef !== request.data.authorizationRef
        || metadata.credentialSourceKind !== proof.credentialSourceKind
        || metadata.providerId !== proof.providerId
        || metadata.operation !== proof.operation
        || metadata.credentialEpoch !== proof.credentialEpoch
        || metadata.routeBindingDigest !== proof.routeBindingDigest
        || Date.parse(metadata.acquiredAtUtc) < Date.parse(request.data.consumedAtUtc)
        || Date.parse(metadata.expiresAtUtc) <= Date.parse(metadata.acquiredAtUtc)
        || Date.parse(metadata.expiresAtUtc) > Date.parse(proof.deadlineUtc)) {
        if (metadata.permitId === request.data.permit.permitId) {
          try { await releaseLease({ leaseId: metadata.leaseId, permitId: request.data.permit.permitId }, input.signal); }
          catch { throw new Error("CREDENTIAL_LEASE_SCOPE_MISMATCH_RELEASE_UNCONFIRMED"); }
        }
        throw new Error("CREDENTIAL_LEASE_SCOPE_MISMATCH");
      }

      let released = false;
      return {
        metadata,
        bearerToken,
        async release(signal: AbortSignal): Promise<void> {
          if (released) return;
          released = true;
          await releaseLease({ leaseId: metadata.leaseId, permitId: metadata.permitId }, signal);
        },
      };
    },
  };
}

function parseBrokerOrigin(value: string, allowLoopbackHttp: boolean): URL {
  let url: URL;
  try { url = new URL(value); }
  catch { throw new Error("CREDENTIAL_BROKER_URL_INVALID"); }
  const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  if ((url.protocol !== "https:" && !(allowLoopbackHttp && loopback && url.protocol === "http:"))
    || url.username || url.password || (url.pathname !== "/" && url.pathname !== "") || url.search || url.hash) {
    throw new Error("CREDENTIAL_BROKER_URL_INVALID");
  }
  return url;
}

async function boundedResponseText(response: Response, maxBytes: number): Promise<string> {
  const lengthHeader = response.headers.get("content-length");
  if (lengthHeader !== null && (!/^(0|[1-9][0-9]*)$/.test(lengthHeader) || Number(lengthHeader) > maxBytes)) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error("CREDENTIAL_BROKER_RESPONSE_TOO_LARGE");
  }
  if (!response.body) throw new Error("CREDENTIAL_BROKER_RESPONSE_EMPTY");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error("CREDENTIAL_BROKER_RESPONSE_TOO_LARGE");
      }
      chunks.push(part.value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { throw new Error("CREDENTIAL_BROKER_RESPONSE_INVALID_UTF8"); }
}
