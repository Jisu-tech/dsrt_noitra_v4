import { digestJson } from "@noitra/admission";
import {
  IntakeScanClaimV1,
  IntakeScanReceiptBodyV1,
  IntakeScanReceiptV1,
  type IntakeScanClaimV1 as IntakeScanClaim,
  type IntakeScanReceiptV1 as IntakeScanReceipt,
} from "@noitra/contracts/v1";

/** Parse the untrusted result returned by the database claim RPC. */
export function validateIntakeScanClaimV1(value: unknown): IntakeScanClaim | null {
  const claim = IntakeScanClaimV1.safeParse(value);
  return claim.success ? claim.data : null;
}

/** Seal a ClamAV receipt after the worker has verified the exact stored object bytes. */
export function sealIntakeScanReceiptV1(value: unknown): IntakeScanReceipt | null {
  const body = IntakeScanReceiptBodyV1.safeParse(value);
  if (!body.success) return null;
  return { schemaVersion: 1, digest: digestJson(body.data), body: body.data };
}

/** Verify receipt structure and canonical digest. This does not authenticate the worker or persist the verdict. */
export function verifyIntakeScanReceiptV1(value: unknown): IntakeScanReceipt | null {
  const receipt = IntakeScanReceiptV1.safeParse(value);
  if (!receipt.success || digestJson(receipt.data.body) !== receipt.data.digest) return null;
  return receipt.data;
}
