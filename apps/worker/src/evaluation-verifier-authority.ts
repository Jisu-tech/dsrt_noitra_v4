import {
  EvaluationGateAttestationV1,
  EvaluationVerifierPublicKeyV1,
  verifyEvaluationGateAttestationV1,
  verifyEvaluationGateReceiptV1,
} from "@noitra/evaluation";
import type { EvaluationGateAttestationResultV1 } from "@noitra/evaluation";
import { z } from "zod";

export type EvaluationVerifierAuthorityQueryV1 = (
  sql: string,
  values: readonly unknown[],
) => Promise<{ rows: Array<{ key?: unknown; assessment?: unknown }> }>;

const KeyReadV1 = z.strictObject({
  key: EvaluationVerifierPublicKeyV1,
  checkedAtUtc: z.iso.datetime(),
});

/** Load one exact verifier key from the current database authority projection. */
export async function readCurrentEvaluationVerifierKeyV1(input: {
  query: EvaluationVerifierAuthorityQueryV1;
  verifierRevision: string;
  keyId: string;
}): Promise<{ key: z.infer<typeof EvaluationVerifierPublicKeyV1>; checkedAtUtc: string } | null> {
  const identity = z.object({ verifierRevision: z.string().min(1).max(128), keyId: z.string().min(1).max(128) })
    .safeParse({ verifierRevision: input.verifierRevision, keyId: input.keyId });
  if (!identity.success) return null;
  const result = await input.query(
    "select private.read_evaluation_verifier_key($1::text,$2::text) as key",
    [identity.data.verifierRevision, identity.data.keyId],
  );
  const parsed = KeyReadV1.safeParse(result.rows[0]?.key);
  return parsed.success ? parsed.data : null;
}

/**
 * Read the exact registered public key through its security-definer RPC and
 * verify one gate receipt. The key bytes are public; trust is anchored by the
 * private operator publication/revocation commands and this database boundary.
 */
export async function verifyPersistedEvaluationGateAttestationV1(input: {
  query: EvaluationVerifierAuthorityQueryV1;
  receiptValue: unknown;
  attestationValue: unknown;
}): Promise<EvaluationGateAttestationResultV1 | { ok: false; reason: "KEY_UNAVAILABLE" }> {
  const receipt = verifyEvaluationGateReceiptV1(input.receiptValue);
  if (!receipt) return { ok: false, reason: "RECEIPT_INVALID" };
  const attestation = EvaluationGateAttestationV1.safeParse(input.attestationValue);
  if (!attestation.success) return { ok: false, reason: "ATTESTATION_INVALID" };
  if (attestation.data.body.verifierRevision !== receipt.body.verifierRevision
    || attestation.data.body.receiptDigest !== receipt.digest) {
    return { ok: false, reason: "IDENTITY_MISMATCH" };
  }
  const keyRead = await readCurrentEvaluationVerifierKeyV1({ query: input.query,
    verifierRevision: attestation.data.body.verifierRevision, keyId: attestation.data.body.keyId });
  if (!keyRead) return { ok: false, reason: "KEY_UNAVAILABLE" };
  return verifyEvaluationGateAttestationV1({
    receipt,
    attestation: attestation.data,
    key: keyRead.key,
    nowUtc: keyRead.checkedAtUtc,
  });
}
