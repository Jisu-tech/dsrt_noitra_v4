import { createHash } from "node:crypto";
import { z } from "zod";

const VerifierSecretV1 = z.strictObject({
  keyId: z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/),
  privateKeyPkcs8Base64Url: z.string().length(64).regex(/^[A-Za-z0-9_-]{64}$/),
});

export type EvaluationVerifierVaultQueryV1 = (
  sql: string,
  values: readonly unknown[],
) => Promise<{ rows: Array<{ secret?: unknown }> }>;

/** Opaque Vault name required by bind_evaluation_verifier_vault_secret. */
export function evaluationVerifierVaultSecretNameV1(verifierRevision: string, keyId: string): string | null {
  const revision = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/).safeParse(verifierRevision);
  const key = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/).safeParse(keyId);
  if (!revision.success || !key.success) return null;
  const identity = `${Buffer.byteLength(revision.data, "utf8")}:${revision.data}${key.data}`;
  const digest = createHash("sha256").update(identity, "utf8").digest("hex");
  return `noitra_eval_verifier_${digest}`;
}

/**
 * Read one currently active Vault signing secret through the dedicated verifier
 * RPC. Configure this adapter only in the verifier process, using
 * noitra_verifier_login; the general worker role is intentionally denied.
 */
export function createSupabaseVaultEvaluationVerifierSecretResolverV1(
  query: EvaluationVerifierVaultQueryV1,
): (input: { verifierRevision: string }) => Promise<unknown> {
  return async ({ verifierRevision }) => {
    const revision = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/).safeParse(verifierRevision);
    if (!revision.success) return null;
    try {
      const result = await query(
        "select private.resolve_evaluation_verifier_secret($1::text) as secret",
        [revision.data],
      );
      const secret = VerifierSecretV1.safeParse(result.rows[0]?.secret);
      return secret.success ? secret.data : null;
    } catch {
      return null;
    }
  };
}
