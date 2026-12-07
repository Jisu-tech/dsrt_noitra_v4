import { createHash } from "node:crypto";
import { z } from "zod";
import { digestJson } from "@noitra/admission";
import { ContextSourceVersionRefV1 } from "@noitra/contracts/v1";

const Id = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
const Digest = z.string().regex(/^[0-9a-f]{64}$/);
const UniqueIds = z.array(Id).max(128).refine((items) => new Set(items).size === items.length);
const Utf8 = new TextEncoder();

export const TEXT_CHUNKER_POLICY_V2 = Object.freeze({
  revision: "text-chunker-2048-v2",
  searchNormalizerRevision: "unicode-nfkc-lower-v1",
  targetBytes: 2_048,
  maxBytes: 4_096,
  overlapBytes: 256,
  maxRepresentationBytes: 256 * 1024,
  maxRegions: 512,
});

export const TextRegionV1 = z.strictObject({
  id: Id,
  startByte: z.number().int().min(0).max(2_147_483_647),
  endByte: z.number().int().min(1).max(2_147_483_647),
  locationRef: Id,
});

export const TextEvidenceBindingV1 = z.strictObject({
  objectiveId: Id,
  requirementId: Id,
  startByte: z.number().int().min(0).max(2_147_483_647),
  endByte: z.number().int().min(1).max(2_147_483_647),
}).refine((binding) => binding.startByte < binding.endByte);

export const ChunkTextRequestV1 = z.strictObject({
  schemaVersion: z.literal(1),
  source: ContextSourceVersionRefV1,
  text: z.string(),
  regions: z.array(TextRegionV1).max(TEXT_CHUNKER_POLICY_V2.maxRegions),
  chunkerRevision: z.literal("text-chunker-2048-v2"),
  visibleToObjectiveIds: UniqueIds.min(1),
  requiredForIds: UniqueIds,
  evidenceBindings: z.array(TextEvidenceBindingV1).max(256),
  trust: z.enum(["task_instruction", "source_data", "historical_data", "preference"]),
});

export const TextChunkV1 = z.strictObject({
  chunkId: Digest,
  storageId: z.uuid(),
  sourceId: Id,
  sourceVersionId: Id,
  representationId: Id,
  representationDigest: Digest,
  accessEpoch: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  startByte: z.number().int().min(0).max(2_147_483_647),
  endByte: z.number().int().min(1).max(2_147_483_647),
  locationRef: Id,
  logicalRegionId: Id,
  payloadDigest: Digest,
  byteLength: z.number().int().min(1).max(TEXT_CHUNKER_POLICY_V2.maxBytes),
  text: z.string().max(TEXT_CHUNKER_POLICY_V2.maxBytes),
  searchProjection: z.string().max(65_536),
  searchNormalizerRevision: z.literal("unicode-nfkc-lower-v1"),
  chunkerRevision: z.literal("text-chunker-2048-v2"),
  authority: ContextSourceVersionRefV1.shape.authority,
  trust: ChunkTextRequestV1.shape.trust,
  visibleToObjectiveIds: UniqueIds.min(1),
  requiredForIds: UniqueIds,
}).refine((chunk) => chunk.startByte < chunk.endByte && chunk.endByte - chunk.startByte === chunk.byteLength,
  "Chunk byte span must match its byte length.");

export type TextChunkV1 = z.infer<typeof TextChunkV1>;

export type ChunkTextResultV1 =
  | { ok: true; sourceBytes: number; chunks: TextChunkV1[] }
  | { ok: false; reason: "INPUT_INVALID" | "SOURCE_DIGEST_MISMATCH" | "REPRESENTATION_TOO_LARGE" | "INVALID_REGION_MAP" };

type Point = { char: string; byteStart: number; byteEnd: number; utf16Start: number; utf16End: number };

function isWellFormedUnicode(text: string): boolean {
  return !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(text);
}

function buildPoints(text: string): Point[] {
  const result: Point[] = [];
  let byteOffset = 0;
  let utf16Offset = 0;
  for (const char of text) {
    const byteLength = Utf8.encode(char).byteLength;
    result.push({ char, byteStart: byteOffset, byteEnd: byteOffset + byteLength, utf16Start: utf16Offset, utf16End: utf16Offset + char.length });
    byteOffset += byteLength;
    utf16Offset += char.length;
  }
  return result;
}

function boundaryMap(points: readonly Point[], totalBytes: number): Map<number, number> {
  const map = new Map<number, number>([[0, 0], [totalBytes, points.at(-1)?.utf16End ?? 0]]);
  for (const point of points) {
    map.set(point.byteStart, point.utf16Start);
    map.set(point.byteEnd, point.utf16End);
  }
  return map;
}

function firstPointEndingAtOrAfter(points: readonly Point[], byteOffset: number): number {
  let low = 0;
  let high = points.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if (points[middle]!.byteEnd < byteOffset) low = middle + 1;
    else high = middle;
  }
  return low;
}

function firstPointStartingAtOrAfter(points: readonly Point[], byteOffset: number): number {
  let low = 0;
  let high = points.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if (points[middle]!.byteStart < byteOffset) low = middle + 1;
    else high = middle;
  }
  return low;
}

function pickChunkEnd(points: readonly Point[], startByte: number, regionEnd: number): number {
  const maxTarget = Math.min(startByte + TEXT_CHUNKER_POLICY_V2.targetBytes, regionEnd);
  if (regionEnd - startByte <= TEXT_CHUNKER_POLICY_V2.targetBytes) return regionEnd;
  const minBoundary = startByte + Math.floor(TEXT_CHUNKER_POLICY_V2.targetBytes / 2);
  let paragraph = 0;
  let sentence = 0;
  let whitespace = 0;
  for (let i = firstPointEndingAtOrAfter(points, minBoundary); i < points.length; i += 1) {
    const point = points[i]!;
    if (point.byteEnd > maxTarget || point.byteEnd > regionEnd) break;
    if (point.byteEnd < minBoundary) continue;
    const previous = points[i - 1]?.char;
    const next = points[i + 1]?.char;
    if (point.char === "\n" && previous === "\n") paragraph = point.byteEnd;
    else if ((point.char === "." || point.char === "!" || point.char === "?") && (next === " " || next === "\n" || next === undefined)) sentence = point.byteEnd;
    else if (/\s/u.test(point.char)) whitespace = point.byteEnd;
  }
  let end = paragraph || sentence || whitespace || maxTarget;
  if (end <= startByte) end = maxTarget;
  const tailBytes = regionEnd - end;
  if (tailBytes > 0 && tailBytes <= TEXT_CHUNKER_POLICY_V2.overlapBytes) end = regionEnd;
  return end;
}

function overlapStart(points: readonly Point[], endByte: number, priorStartByte: number, regionStartByte: number): number {
  const desired = Math.max(regionStartByte, endByte - TEXT_CHUNKER_POLICY_V2.overlapBytes);
  let start = regionStartByte;
  const candidate = points[firstPointStartingAtOrAfter(points, desired)];
  if (candidate && candidate.byteStart < endByte) start = candidate.byteStart;
  if (start <= priorStartByte || start >= endByte) return endByte;
  return start;
}

function digestBytes(text: string): string { return createHash("sha256").update(text, "utf8").digest("hex"); }

/** Map the full content-derived chunk digest to a stable UUID used by PostgreSQL foreign keys. */
export function contextChunkStorageIdV1(chunkId: string): string | null {
  if (!Digest.safeParse(chunkId).success) return null;
  const bytes = Buffer.from(chunkId.slice(0, 32), "hex");
  // UUIDv8 marks the identifier as application-defined; the source digest remains the full 256-bit chunkId.
  bytes[6] = (bytes[6]! & 0x0f) | 0x80;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Chunk an already-authorized, digest-verified text representation; this function does not grant source access. */
export function chunkTextRepresentationV1(inputValue: unknown): ChunkTextResultV1 {
  const parsed = ChunkTextRequestV1.safeParse(inputValue);
  if (!parsed.success || !isWellFormedUnicode(parsed.data.text)) return { ok: false, reason: "INPUT_INVALID" };
  const input = parsed.data;
  const sourceBytes = Utf8.encode(input.text).byteLength;
  if (sourceBytes === 0) return { ok: false, reason: "INPUT_INVALID" };
  if (sourceBytes > TEXT_CHUNKER_POLICY_V2.maxRepresentationBytes) return { ok: false, reason: "REPRESENTATION_TOO_LARGE" };
  if (digestBytes(input.text) !== input.source.representationDigest) return { ok: false, reason: "SOURCE_DIGEST_MISMATCH" };
  if (input.trust === "task_instruction" && input.source.kind !== "task") return { ok: false, reason: "INPUT_INVALID" };
  const points = buildPoints(input.text);
  const boundaries = boundaryMap(points, sourceBytes);
  const regions = input.regions.length ? input.regions : [{ id: "region.full", startByte: 0, endByte: sourceBytes, locationRef: "location.full" }];
  let previousEnd = 0;
  const regionIds = new Set<string>();
  for (const region of regions) {
    if (region.startByte < previousEnd || region.startByte >= region.endByte || region.endByte > sourceBytes
      || !boundaries.has(region.startByte) || !boundaries.has(region.endByte)) return { ok: false, reason: "INVALID_REGION_MAP" };
    previousEnd = region.endByte;
    if (regionIds.has(region.id)) return { ok: false, reason: "INVALID_REGION_MAP" };
    regionIds.add(region.id);
  }
  const admittedObjectives = new Set(input.visibleToObjectiveIds);
  for (const binding of input.evidenceBindings) {
    const coveredRegion = regions.some((region) => binding.startByte >= region.startByte && binding.endByte <= region.endByte);
    if (!admittedObjectives.has(binding.objectiveId) || !coveredRegion
      || binding.endByte > sourceBytes || !boundaries.has(binding.startByte) || !boundaries.has(binding.endByte)) {
      return { ok: false, reason: "INVALID_REGION_MAP" };
    }
  }
  const chunks: TextChunkV1[] = [];
  const chunkIds = new Set<string>();
  for (const region of regions) {
    let startByte = region.startByte;
    while (startByte < region.endByte) {
      let endByte = pickChunkEnd(points, startByte, region.endByte);
      if (endByte <= startByte) return { ok: false, reason: "INVALID_REGION_MAP" };
      if (endByte - startByte > TEXT_CHUNKER_POLICY_V2.maxBytes) return { ok: false, reason: "INVALID_REGION_MAP" };
      const utf16Start = boundaries.get(startByte);
      const utf16End = boundaries.get(endByte);
      if (utf16Start === undefined || utf16End === undefined || utf16End <= utf16Start) return { ok: false, reason: "INVALID_REGION_MAP" };
      const text = input.text.slice(utf16Start, utf16End);
      const payloadDigest = digestBytes(text);
      const chunkId = digestJson({
        chunkerRevision: input.chunkerRevision,
        endByte,
        representationDigest: input.source.representationDigest,
        representationId: input.source.representationId,
        sourceVersionId: input.source.versionId,
        startByte,
      });
      if (!chunkIds.has(chunkId)) {
        chunks.push({
          chunkId,
          storageId: contextChunkStorageIdV1(chunkId)!,
          sourceId: input.source.sourceId,
          sourceVersionId: input.source.versionId,
          representationId: input.source.representationId,
          representationDigest: input.source.representationDigest,
          accessEpoch: input.source.accessEpoch,
          startByte,
          endByte,
          locationRef: region.locationRef,
          logicalRegionId: region.id,
          payloadDigest,
          byteLength: endByte - startByte,
          text,
          searchProjection: text.normalize("NFKC").toLowerCase(),
          searchNormalizerRevision: TEXT_CHUNKER_POLICY_V2.searchNormalizerRevision,
          chunkerRevision: input.chunkerRevision,
          authority: input.source.authority,
          trust: input.trust,
          visibleToObjectiveIds: [...input.visibleToObjectiveIds].sort(),
          requiredForIds: [...new Set([
            ...input.requiredForIds,
            ...input.evidenceBindings.filter((binding) => binding.startByte < endByte && binding.endByte > startByte)
              .map((binding) => binding.requirementId),
          ])].sort(),
        });
        chunkIds.add(chunkId);
      }
      if (endByte >= region.endByte) break;
      const nextStart = overlapStart(points, endByte, startByte, region.startByte);
      if (nextStart <= startByte || nextStart >= endByte) return { ok: false, reason: "INVALID_REGION_MAP" };
      startByte = nextStart;
    }
  }
  return { ok: true, sourceBytes, chunks };
}
