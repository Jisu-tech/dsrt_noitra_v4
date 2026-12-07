import { createHash } from "node:crypto";
import { z } from "zod";
import { canonicalJson, digestJson } from "@noitra/admission";
import {
  ContextAccessReceiptV1,
  ContextPackV1,
  ContextScopeV1,
  type ContextAccessReceiptV1 as AccessReceipt,
  type ContextFragmentV1 as ContextFragment,
  type ContextPackV1 as ContextPack,
  type ContextScopeV1 as ContextScope,
} from "@noitra/contracts/v1";
import { validateContextScopeV1 } from "./scope.js";

const Id = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
const ReadRequestV1 = z.strictObject({
  schemaVersion: z.literal(1),
  scope: ContextScopeV1,
  pack: ContextPackV1,
  objectiveId: Id,
  fragmentId: Id,
  purpose: z.enum(["planning", "execution", "verification", "citation"]),
});
const PayloadDigest = z.string().regex(/^[0-9a-f]{64}$/);
const ByteArray = z.custom<Uint8Array>((value) => value instanceof Uint8Array);
const PortResultSchemaV1 = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true), fragment: z.discriminatedUnion("kind", [
    z.strictObject({
      kind: z.literal("text"), fragmentId: Id, sourceVersionId: Id, representationId: Id,
      locator: z.strictObject({ kind: z.literal("text"), span: z.strictObject({ startByte: z.number().int().min(0), endByte: z.number().int().min(1) }).refine((span) => span.startByte < span.endByte), locationRef: z.uuid(), sourceLocationRef: Id }),
      payloadDigest: PayloadDigest, byteLength: z.number().int().min(1).max(512 * 1024), bytes: ByteArray,
      receipt: ContextAccessReceiptV1,
    }),
    z.strictObject({
      kind: z.literal("raster"), fragmentId: Id, sourceVersionId: Id, representationId: Id,
      locator: z.strictObject({ kind: z.literal("raster"), locationRef: Id }),
      payloadDigest: PayloadDigest, byteLength: z.number().int().min(1).max(512 * 1024),
      mediaHandle: Id.refine((value) => !/^(?:https?:|gs:|s3:|file:)/iu.test(value)), receipt: ContextAccessReceiptV1,
    }),
  ]) }),
  z.strictObject({ ok: z.literal(false), reason: z.enum(["NOT_FOUND", "ACCESS_REVOKED", "SOURCE_STALE", "RETENTION_EXPIRED", "PAYLOAD_UNAVAILABLE", "ABORTED"]) }),
]);

export type ContextReadPurpose = z.infer<typeof ReadRequestV1>["purpose"];

export type VerifiedTextFragmentV1 = {
  kind: "text";
  fragmentId: string;
  sourceVersionId: string;
  representationId: string;
  locator: Extract<ContextFragment["locator"], { kind: "text" }>;
  payloadDigest: string;
  byteLength: number;
  bytes: Uint8Array;
  receipt: AccessReceipt;
};

export type VerifiedRasterFragmentV1 = {
  kind: "raster";
  fragmentId: string;
  sourceVersionId: string;
  representationId: string;
  locator: Extract<ContextFragment["locator"], { kind: "raster" }>;
  payloadDigest: string;
  byteLength: number;
  mediaHandle: string;
  receipt: AccessReceipt;
};

export type VerifiedFragmentV1 = VerifiedTextFragmentV1 | VerifiedRasterFragmentV1;

export type ContextReadUnavailableReasonV1 = "NOT_FOUND" | "ACCESS_REVOKED" | "SOURCE_STALE" | "RETENTION_EXPIRED" | "PAYLOAD_UNAVAILABLE";
export type ContextReadPortResultV1 =
  | { ok: true; fragment: VerifiedFragmentV1 }
  | { ok: false; reason: ContextReadUnavailableReasonV1 | "ABORTED" };

/** Construct this port inside a trusted worker/request context; callers do not pass workspace or principal IDs as identity proof. */
export interface ContextReadPortV1 {
  readFragment(input: {
    workspaceId: string;
    runId: string;
    laneId: string;
    packDigest: string;
    objectiveId: string;
    fragmentId: string;
    purpose: ContextReadPurpose;
  }, signal: AbortSignal): Promise<ContextReadPortResultV1>;
}

export type ReadVerifiedFragmentResultV1 =
  | { ok: true; fragment: VerifiedFragmentV1 }
  | { ok: false; reason: ContextReadUnavailableReasonV1 | "INPUT_INVALID" | "SCOPE_INVALID" | "PACK_INVALID" | "BINDING_MISMATCH" | "OBJECTIVE_NOT_AUTHORIZED" | "FRAGMENT_NOT_AUTHORIZED" | "ACCESS_RECEIPT_INVALID" | "PAYLOAD_INTEGRITY_INVALID" | "PAYLOAD_ENCODING_INVALID" | "ABORTED" };

function sha256(bytes: Uint8Array): string { return createHash("sha256").update(bytes).digest("hex"); }

function verifiedReceiptMatches(receipt: AccessReceipt, scope: ContextScope, sourceVersionId: string, purpose: ContextReadPurpose): boolean {
  const member = scope.body.members.find((item) => item.source.versionId === sourceVersionId);
  return member !== undefined
    && receipt.workspaceId === scope.body.workspaceId
    && receipt.principalId === scope.body.principalId
    && receipt.runId === scope.body.runId
    && receipt.laneId === scope.body.laneId
    && receipt.scopeDigest === scope.digest
    && receipt.purpose === purpose
    && receipt.membershipEpoch === scope.body.membershipEpoch
    && receipt.sourceVersionId === member.source.versionId
    && receipt.sourceAccessEpoch === member.source.accessEpoch
    && receipt.grantId === member.grantId
    && receipt.grantEpoch === member.grantEpoch
    && Date.parse(receipt.checkedAtUtc) >= Date.parse(scope.body.admissionReferenceTimeUtc);
}

function validPackDigest(pack: ContextPack): boolean {
  if (digestJson(pack.body) !== pack.digest) return false;
  const manifest = pack.body.coverageManifest;
  return manifest === undefined || (manifest.digest === pack.body.coverageManifestDigest
    && digestJson({ schemaVersion: manifest.schemaVersion, segments: manifest.segments }) === manifest.digest);
}

/** Validate the frozen pack assignment, perform the scoped port read, then verify its fresh receipt and exact payload. */
export async function readVerifiedContextFragmentV1(
  inputValue: unknown,
  port: ContextReadPortV1,
  signal: AbortSignal,
): Promise<ReadVerifiedFragmentResultV1> {
  const parsed = ReadRequestV1.safeParse(inputValue);
  if (!parsed.success) return { ok: false, reason: "INPUT_INVALID" };
  if (signal.aborted) return { ok: false, reason: "ABORTED" };
  const input = parsed.data;
  const scopeResult = validateContextScopeV1(input.scope);
  if (!scopeResult.ok) return { ok: false, reason: "SCOPE_INVALID" };
  if (!validPackDigest(input.pack)) return { ok: false, reason: "PACK_INVALID" };
  const scope = scopeResult.scope;
  const pack = input.pack;
  if (pack.body.scopeDigest !== scope.digest || pack.body.intakeDigest !== scope.body.intakeDigest
    || pack.body.assessmentDigest !== scope.body.assessmentDigest || pack.body.lane !== scope.body.lane
    || pack.body.admittedObjectiveIds.join("\u0000") !== scope.body.admittedObjectiveIds.join("\u0000")
    || pack.body.sources.length !== scope.body.members.length
    || pack.body.sources.some((source, index) => {
      const scopedSource = scope.body.members.find((member) => member.source.versionId === source.versionId)?.source;
      return scopedSource === undefined || canonicalJson(scopedSource) !== canonicalJson(source);
    })) return { ok: false, reason: "BINDING_MISMATCH" };
  if (!pack.body.continuedObjectiveIds.includes(input.objectiveId)) return { ok: false, reason: "OBJECTIVE_NOT_AUTHORIZED" };
  const ref = pack.body.fragments.find((fragment) => fragment.fragmentId === input.fragmentId);
  const member = ref && scope.body.members.find((item) => item.source.versionId === ref.sourceVersionId);
  if (!ref || !member || !ref.visibleToObjectiveIds.includes(input.objectiveId)
    || !member.visibleToObjectiveIds.includes(input.objectiveId) || !member.purposes.includes(input.purpose)) {
    return { ok: false, reason: "FRAGMENT_NOT_AUTHORIZED" };
  }
  if (signal.aborted) return { ok: false, reason: "ABORTED" };
  const rawResult = await port.readFragment({
    workspaceId: scope.body.workspaceId,
    runId: scope.body.runId,
    laneId: scope.body.laneId,
    packDigest: pack.digest,
    objectiveId: input.objectiveId,
    fragmentId: ref.fragmentId,
    purpose: input.purpose,
  }, signal);
  if (signal.aborted) return { ok: false, reason: "ABORTED" };
  const result = PortResultSchemaV1.safeParse(rawResult);
  if (!result.success) return { ok: false, reason: "PAYLOAD_INTEGRITY_INVALID" };
  if (!result.data.ok) return result.data;
  const parsedReceipt = ContextAccessReceiptV1.safeParse(result.data.fragment.receipt);
  if (!parsedReceipt.success || !verifiedReceiptMatches(parsedReceipt.data, scope, ref.sourceVersionId, input.purpose)) {
    return { ok: false, reason: "ACCESS_RECEIPT_INVALID" };
  }
  const fragment = result.data.fragment;
  if (fragment.fragmentId !== ref.fragmentId || fragment.sourceVersionId !== ref.sourceVersionId
    || fragment.representationId !== ref.representationId || fragment.payloadDigest !== ref.payloadDigest
    || fragment.byteLength !== ref.byteLength || canonicalJson(fragment.locator) !== canonicalJson(ref.locator)) {
    return { ok: false, reason: "PAYLOAD_INTEGRITY_INVALID" };
  }
  if (fragment.kind === "text") {
    if (ref.locator.kind !== "text" || fragment.bytes.byteLength !== fragment.byteLength || sha256(fragment.bytes) !== fragment.payloadDigest) {
      return { ok: false, reason: "PAYLOAD_INTEGRITY_INVALID" };
    }
    try {
      new TextDecoder("utf-8", { fatal: true }).decode(fragment.bytes);
    } catch {
      return { ok: false, reason: "PAYLOAD_ENCODING_INVALID" };
    }
    return { ok: true, fragment: { ...fragment, bytes: new Uint8Array(fragment.bytes), receipt: parsedReceipt.data } };
  }
  if (ref.locator.kind !== "raster" || !Id.safeParse(fragment.mediaHandle).success) return { ok: false, reason: "PAYLOAD_INTEGRITY_INVALID" };
  return { ok: true, fragment: { ...fragment, receipt: parsedReceipt.data } };
}
