import { createHash } from "node:crypto";
import { digestJson } from "@noitra/admission";
import { RepairPlanV1, RepairTextEditConstraintV1, type RepairTextEditConstraint } from "@noitra/contracts/v1";

/** A byte-exact replacement authorized by an external, source-backed repair plan. */
export interface RepairTextEditV1 {
  startByte: number;
  endByte: number;
  expectedSpanSha256: string;
  replacementText: string;
}

export interface RepairTextPatchRequest {
  edits: RepairTextEditV1[];
  maxOutputBytes: number;
  authorization: RepairTextPatchAuthorizationV1;
}

/** This value must be loaded from the authorized repair source by the caller. */
export interface RepairTextPatchAuthorizationV1 {
  repairPlan: unknown;
  targetNodeId: string;
  targetArtifactDigest: string;
  constraint: RepairTextEditConstraint;
}

export type RepairTextPatchResult =
  | { status: "applied"; bytes: Uint8Array; sourceSha256: string; sha256: string;
    editManifestDigest: string; byteLength: number }
  | { status: "rejected"; reason: "INPUT_INVALID" | "SOURCE_INVALID_UTF8" | "EDIT_ORDER_INVALID"
    | "EDIT_RANGE_INVALID" | "EDIT_BOUNDARY_INVALID" | "SPAN_DIGEST_MISMATCH"
    | "OUTPUT_LIMIT_EXCEEDED" | "OUTPUT_INVALID_UTF8" | "AUTHORIZATION_INVALID" | "EDIT_NOT_AUTHORIZED" };

/**
 * Apply bounded exact-span edits after the caller resolves the current repair plan and
 * source-backed edit constraint. The caller must still enforce source freshness and
 * publication policy; this kernel does not grant authority or establish semantic correctness.
 */
export function applyRepairTextPatchV1(sourceValue: unknown, requestValue: unknown): RepairTextPatchResult {
  const request = parseRepairTextPatchRequest(requestValue);
  if (!request || !(sourceValue instanceof Uint8Array)
    || sourceValue.byteLength > 256 * 1024) return rejected("INPUT_INVALID");

  const plan = RepairPlanV1.safeParse(request.authorization.repairPlan);
  if (!plan.success || digestJson(plan.data.body) !== plan.data.digest) return rejected("AUTHORIZATION_INVALID");
  const action = plan.data.body.actions.find((item) => item.targetNodeId === request.authorization.targetNodeId);
  const constraint = request.authorization.constraint;
  if (!action || action.targetArtifactDigest !== request.authorization.targetArtifactDigest
    || action.editConstraintRef !== constraint.constraintRef
    || constraint.repairPlanDigest !== plan.data.digest
    || constraint.operationId !== action.operationId || constraint.operationKind !== "deterministic_local"
    || constraint.targetNodeId !== action.targetNodeId
    || constraint.targetArtifactDigest !== action.targetArtifactDigest
    || request.maxOutputBytes > constraint.maxOutputBytes) return rejected("AUTHORIZATION_INVALID");

  const source = new Uint8Array(sourceValue);
  if (!isValidUtf8(source)) return rejected("SOURCE_INVALID_UTF8");

  let previousEnd = -1;
  let outputLength = source.byteLength;
  const replacements: Array<{ start: number; end: number; expectedSpanSha256: string; bytes: Uint8Array }> = [];
  for (const edit of request.edits) {
    if (edit.startByte < previousEnd || edit.startByte >= edit.endByte) return rejected("EDIT_ORDER_INVALID");
    if (edit.endByte > source.byteLength) return rejected("EDIT_RANGE_INVALID");
    if (!isUtf8Boundary(source, edit.startByte) || !isUtf8Boundary(source, edit.endByte)) return rejected("EDIT_BOUNDARY_INVALID");

    const expected = sha256(source.subarray(edit.startByte, edit.endByte));
    if (expected !== edit.expectedSpanSha256) return rejected("SPAN_DIGEST_MISMATCH");

    const bytes = new TextEncoder().encode(edit.replacementText);
    if (decodeUtf8(bytes) !== edit.replacementText) return rejected("OUTPUT_INVALID_UTF8");
    const allowed = constraint.permittedEdits.find((item) => item.startByte === edit.startByte
      && item.endByte === edit.endByte && item.expectedSpanSha256 === edit.expectedSpanSha256);
    if (!allowed || !allowed.allowedReplacementSha256.includes(sha256(bytes))) return rejected("EDIT_NOT_AUTHORIZED");
    outputLength += bytes.byteLength - (edit.endByte - edit.startByte);
    if (outputLength > request.maxOutputBytes) return rejected("OUTPUT_LIMIT_EXCEEDED");
    replacements.push({ start: edit.startByte, end: edit.endByte,
      expectedSpanSha256: edit.expectedSpanSha256, bytes });
    previousEnd = edit.endByte;
  }

  const output = new Uint8Array(outputLength);
  let sourceOffset = 0;
  let outputOffset = 0;
  for (const edit of replacements) {
    const unchangedLength = edit.start - sourceOffset;
    output.set(source.subarray(sourceOffset, edit.start), outputOffset);
    outputOffset += unchangedLength;
    output.set(edit.bytes, outputOffset);
    outputOffset += edit.bytes.byteLength;
    sourceOffset = edit.end;
  }
  output.set(source.subarray(sourceOffset), outputOffset);
  if (outputOffset + source.byteLength - sourceOffset !== output.byteLength || !isValidUtf8(output)) {
    return rejected("OUTPUT_INVALID_UTF8");
  }
  const sourceSha256 = sha256(source);
  const constraintDigest = digestJson(constraint);
  const editManifestDigest = digestJson({
    schemaVersion: 1,
    repairPlanDigest: plan.data.digest,
    constraintDigest,
    targetNodeId: action.targetNodeId,
    targetArtifactDigest: action.targetArtifactDigest,
    sourceSha256,
    edits: replacements.map((edit) => ({
      startByte: edit.start,
      endByte: edit.end,
      expectedSpanSha256: edit.expectedSpanSha256,
      replacementSha256: sha256(edit.bytes),
    })),
  });
  return { status: "applied", bytes: output, sourceSha256, sha256: sha256(output),
    editManifestDigest, byteLength: output.byteLength };
}

function parseRepairTextPatchRequest(value: unknown): RepairTextPatchRequest | null {
  if (!isRecord(value) || !hasExactKeys(value, ["edits", "maxOutputBytes", "authorization"])
    || !Number.isInteger(value.maxOutputBytes) || (value.maxOutputBytes as number) < 1
    || (value.maxOutputBytes as number) > 256 * 1024 || !Array.isArray(value.edits)
    || value.edits.length < 1 || value.edits.length > 64 || !isRecord(value.authorization)
    || !hasExactKeys(value.authorization, ["repairPlan", "targetNodeId", "targetArtifactDigest", "constraint"])
    || typeof value.authorization.targetNodeId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value.authorization.targetNodeId)
    || typeof value.authorization.targetArtifactDigest !== "string" || !/^[0-9a-f]{64}$/.test(value.authorization.targetArtifactDigest)
    || !isRecord(value.authorization.constraint)) return null;
  const constraintResult = RepairTextEditConstraintV1.safeParse(value.authorization.constraint);
  if (!constraintResult.success) return null;
  const constraintValue = constraintResult.data;
  const edits: RepairTextEditV1[] = [];
  for (const valueEdit of value.edits) {
    if (!isRecord(valueEdit) || !hasExactKeys(valueEdit,
      ["startByte", "endByte", "expectedSpanSha256", "replacementText"])
      || !Number.isInteger(valueEdit.startByte) || !Number.isInteger(valueEdit.endByte)
      || typeof valueEdit.expectedSpanSha256 !== "string" || !/^[0-9a-f]{64}$/.test(valueEdit.expectedSpanSha256)
      || typeof valueEdit.replacementText !== "string"
      || new TextEncoder().encode(valueEdit.replacementText).byteLength > 256 * 1024) return null;
    const startByte = valueEdit.startByte as number;
    const endByte = valueEdit.endByte as number;
    if (startByte < 0 || endByte < 1 || startByte > 256 * 1024 || endByte > 256 * 1024) return null;
    edits.push({ startByte, endByte, expectedSpanSha256: valueEdit.expectedSpanSha256,
      replacementText: valueEdit.replacementText });
  }
  return {
    edits,
    maxOutputBytes: value.maxOutputBytes as number,
    authorization: {
      repairPlan: value.authorization.repairPlan,
      targetNodeId: value.authorization.targetNodeId,
      targetArtifactDigest: value.authorization.targetArtifactDigest,
      constraint: {
        ...constraintValue,
      },
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, expected: string[]): boolean {
  const keys = Object.keys(value).sort();
  const sortedExpected = [...expected].sort();
  return keys.length === sortedExpected.length && keys.every((key, index) => key === sortedExpected[index]);
}

function isUtf8Boundary(bytes: Uint8Array, offset: number): boolean {
  return offset === 0 || offset === bytes.byteLength || (bytes[offset]! & 0xc0) !== 0x80;
}

function isValidUtf8(bytes: Uint8Array): boolean {
  return decodeUtf8(bytes) !== null;
}

function decodeUtf8(bytes: Uint8Array): string | null {
  try { return new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { return null; }
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function rejected(reason: Extract<RepairTextPatchResult, { status: "rejected" }> ["reason"]): RepairTextPatchResult {
  return { status: "rejected", reason };
}
