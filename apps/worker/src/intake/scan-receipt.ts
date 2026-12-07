import { createHash } from "node:crypto";
import { sealIntakeScanReceiptV1, validateIntakeScanClaimV1 } from "@noitra/intake";
import type { ClamAvScanReceipt } from "./clamav.js";

export type SealObservedScanResultV1 =
  | { ok: true; receipt: NonNullable<ReturnType<typeof sealIntakeScanReceiptV1>> }
  | { ok: false; reason: "CLAIM_INVALID" | "SOURCE_METADATA_MISMATCH" | "SCAN_METADATA_INVALID" | "RECEIPT_INVALID" };

/** Bind an observed ClamAV verdict to the exact database claim and byte stream before persistence. */
export function sealObservedIntakeScanV1(input: {
  claim: unknown;
  bytes: Uint8Array;
  detectedMediaType: string;
  scan: ClamAvScanReceipt;
  startedAt: Date;
  completedAt: Date;
}): SealObservedScanResultV1 {
  const claim = validateIntakeScanClaimV1(input.claim);
  if (!claim) return { ok: false, reason: "CLAIM_INVALID" };
  const { bytes, scan, startedAt, completedAt } = input;
  if (!(bytes instanceof Uint8Array) || bytes.byteLength !== claim.expectedByteLength
    || createHash("sha256").update(bytes).digest("hex") !== claim.expectedSha256) {
    return { ok: false, reason: "SOURCE_METADATA_MISMATCH" };
  }
  if (!(startedAt instanceof Date) || !(completedAt instanceof Date) || !(scan.signatureDatabaseUpdatedAt instanceof Date)
    || !Number.isFinite(startedAt.getTime()) || !Number.isFinite(completedAt.getTime())
    || !Number.isFinite(scan.signatureDatabaseUpdatedAt.getTime())
    || !(scan.signatureDatabaseVersion >= 1) || !Number.isSafeInteger(scan.signatureDatabaseVersion)) {
    return { ok: false, reason: "SCAN_METADATA_INVALID" };
  }
  const receipt = sealIntakeScanReceiptV1({
    schemaVersion: 1,
    workspaceId: claim.workspaceId,
    attachmentId: claim.attachmentId,
    jobId: claim.jobId,
    uploadAttemptId: claim.uploadAttemptId,
    versionId: claim.versionId,
    workerId: claim.workerId,
    leaseFence: claim.leaseFence,
    originalSha256: claim.expectedSha256,
    originalByteLength: claim.expectedByteLength,
    detectedMediaType: input.detectedMediaType,
    scannerFamily: "clamav_instream",
    scannerVersion: scan.scannerVersion,
    signatureDatabaseVersion: scan.signatureDatabaseVersion,
    signatureDatabaseUpdatedAtUtc: scan.signatureDatabaseUpdatedAt.toISOString(),
    verdict: scan.verdict,
    startedAtUtc: startedAt.toISOString(),
    completedAtUtc: completedAt.toISOString(),
    policyRevision: claim.intakePolicyRevision,
  });
  return receipt ? { ok: true, receipt } : { ok: false, reason: "RECEIPT_INVALID" };
}
