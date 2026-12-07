import {
  ExecutionCredentialLeaseMetadataV1,
  ExecutionCredentialResolutionRequestV1,
} from "@noitra/contracts/v1";
import type { ExecutionCredentialLeaseMetadata, ExecutionCredentialResolutionRequest } from "@noitra/contracts/v1";
import type { Pool } from "pg";
import { z } from "zod";

const ResolveReceiptV1 = z.strictObject({
  schemaVersion: z.literal(1),
  metadata: ExecutionCredentialLeaseMetadataV1,
  bearerToken: z.string().min(1).max(16_384).refine((value) => !/[\s\u0000]/u.test(value)),
});
const LeaseReferenceV1 = z.strictObject({ leaseId: z.uuid(), permitId: z.uuid() });
const ReleaseReceiptV1 = z.strictObject({
  schemaVersion: z.literal(1), leaseId: z.uuid(), permitId: z.uuid(), released: z.literal(true),
});

export type SupabaseVaultCredentialLeaseV1 = {
  metadata: ExecutionCredentialLeaseMetadata;
  bearerToken: string;
  release(signal: AbortSignal): Promise<void>;
};

/**
 * Resolve a credential through the private worker-only Vault RPC. There is no
 * retry: after an ambiguous SQL acknowledgement the lease remains unusable and
 * expires in the database. The plaintext is never logged or persisted here.
 */
export function createSupabaseVaultExecutionCredentialResolverV1(input: {
  pool: Pick<Pool, "query">;
  workerId: string;
  workspaceId: string;
  executionJobId: string;
  leaseFence: string;
  attemptId: string;
}) {
  const context = z.strictObject({
    workerId: z.uuid(), workspaceId: z.uuid(), executionJobId: z.uuid(),
    leaseFence: z.string().regex(/^[1-9][0-9]{0,18}$/), attemptId: z.uuid(),
  }).parse({ workerId: input.workerId, workspaceId: input.workspaceId,
    executionJobId: input.executionJobId, leaseFence: input.leaseFence, attemptId: input.attemptId });

  const releaseLease = async (reference: z.infer<typeof LeaseReferenceV1>, _signal: AbortSignal): Promise<void> => {
    let raw: unknown;
    try {
      const result = await input.pool.query<{ receipt: unknown }>(
        "select private.release_execution_vault_credential_lease($1::uuid,$2::uuid,$3::uuid) as receipt",
        [context.workerId, reference.leaseId, reference.permitId],
      );
      raw = result.rows[0]?.receipt;
    } catch {
      throw new Error("EXECUTION_CREDENTIAL_RELEASE_FAILED");
    }
    const receipt = ReleaseReceiptV1.safeParse(raw);
    if (!receipt.success || receipt.data.leaseId !== reference.leaseId
      || receipt.data.permitId !== reference.permitId) {
      throw new Error("EXECUTION_CREDENTIAL_RELEASE_RECEIPT_INVALID");
    }
  };

  return {
    async resolveCredential(requestValue: {
      request: ExecutionCredentialResolutionRequest;
      signal: AbortSignal;
    }): Promise<SupabaseVaultCredentialLeaseV1> {
      if (!(requestValue.signal instanceof AbortSignal) || requestValue.signal.aborted) {
        throw new Error("EXECUTION_CREDENTIAL_RESOLVE_ABORTED");
      }
      const request = ExecutionCredentialResolutionRequestV1.safeParse(requestValue.request);
      if (!request.success) throw new Error("EXECUTION_CREDENTIAL_SCOPE_INVALID");
      const permit = request.data.permit;
      if (permit.workerId !== context.workerId || permit.workspaceId !== context.workspaceId
        || permit.leaseFence !== context.leaseFence || permit.attemptId !== context.attemptId) {
        throw new Error("EXECUTION_CREDENTIAL_CONTEXT_MISMATCH");
      }
      let raw: unknown;
      try {
        const result = await input.pool.query<{ receipt: unknown }>(
          "select private.resolve_execution_vault_credential($1::uuid,$2::uuid,$3::uuid,$4::bigint,$5::uuid,$6::uuid,$7::text,$8::uuid,$9::timestamptz) as receipt",
          [context.workerId, context.workspaceId, context.executionJobId, context.leaseFence,
            permit.permitId, permit.attemptId, permit.requestProofDigest,
            request.data.authorizationRef, request.data.consumedAtUtc],
        );
        raw = result.rows[0]?.receipt;
      } catch {
        throw new Error("EXECUTION_CREDENTIAL_RESOLUTION_FAILED");
      }
      const receipt = ResolveReceiptV1.safeParse(raw);
      if (!receipt.success) {
        const candidate = raw !== null && typeof raw === "object" && !Array.isArray(raw)
          ? (raw as Record<string, unknown>).metadata : null;
        const reference = LeaseReferenceV1.safeParse(candidate);
        if (reference.success && reference.data.permitId === request.data.permit.permitId) {
          await releaseLease(reference.data, requestValue.signal);
        }
        throw new Error("EXECUTION_CREDENTIAL_RECEIPT_INVALID");
      }

      const { metadata, bearerToken } = receipt.data;
      const proof = request.data.requestProof;
      const valid = metadata.permitId === permit.permitId
        && metadata.authorizationRef === request.data.authorizationRef
        && metadata.credentialSourceKind === proof.credentialSourceKind
        && metadata.providerId === proof.providerId
        && metadata.operation === proof.operation
        && metadata.credentialEpoch === proof.credentialEpoch
        && metadata.routeBindingDigest === proof.routeBindingDigest
        && Date.parse(metadata.acquiredAtUtc) >= Date.parse(request.data.consumedAtUtc)
        && Date.parse(metadata.expiresAtUtc) > Date.parse(metadata.acquiredAtUtc)
        && Date.parse(metadata.expiresAtUtc) <= Date.parse(proof.deadlineUtc);
      if (!valid || requestValue.signal.aborted) {
        await releaseLease({ leaseId: metadata.leaseId, permitId: metadata.permitId }, requestValue.signal);
        throw new Error(requestValue.signal.aborted
          ? "EXECUTION_CREDENTIAL_RESOLVE_ABORTED" : "EXECUTION_CREDENTIAL_SCOPE_MISMATCH");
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
