import { createHash } from "node:crypto";
import { digestJson } from "@noitra/admission";
import {
  SealedIntakeBodyV1,
  SealedIntakeV1,
  type SealedIntakeBodyV1 as SealedBody,
  type SealedIntakeV1 as SealedIntake,
} from "@noitra/contracts/v1";

export type SealIntakeResultV1 =
  | { ok: true; intake: SealedIntake }
  | { ok: false; reason: "BODY_INVALID" };

export type ValidateIntakeResultV1 =
  | { ok: true; intake: SealedIntake }
  | { ok: false; reason: "SCHEMA_INVALID" | "DIGEST_MISMATCH" };

export type PromptSourceV1 = {
  sourceId: "prompt.original";
  text: string;
  bytes: Uint8Array;
  digestSha256: string;
  byteLength: number;
  normalizerRevision: "n4-02-prompt-identity-1";
};

export type CapturePromptSourceResultV1 =
  | { ok: true; source: PromptSourceV1 }
  | { ok: false; reason: "INPUT_INVALID" | "INVALID_UNICODE" | "PROMPT_TOO_LARGE" };

const MAX_PROMPT_SOURCE_BYTES = 16 * 1024;
const PROMPT_SOURCE_REVISION = "n4-02-prompt-identity-1" as const;
const hasUnpairedSurrogateV1 = (value: string): boolean => {
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      index += 1;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) return true;
  }
  return false;
};

/** Capture the exact decoded prompt as a byte-addressable source without textual normalization. */
export function capturePromptSourceV1(value: unknown): CapturePromptSourceResultV1 {
  if (typeof value !== "string") return { ok: false, reason: "INPUT_INVALID" };
  if (hasUnpairedSurrogateV1(value)) return { ok: false, reason: "INVALID_UNICODE" };
  const bytes = new TextEncoder().encode(value);
  if (bytes.byteLength > MAX_PROMPT_SOURCE_BYTES) return { ok: false, reason: "PROMPT_TOO_LARGE" };
  return {
    ok: true,
    source: {
      sourceId: "prompt.original",
      text: value,
      bytes,
      digestSha256: createHash("sha256").update(bytes).digest("hex"),
      byteLength: bytes.byteLength,
      normalizerRevision: PROMPT_SOURCE_REVISION,
    },
  };
}

/** Seal only a fully validated immutable snapshot body using the repository's RFC 8785 digest helper. */
export function sealIntakeV1(bodyValue: unknown): SealIntakeResultV1 {
  const parsed = SealedIntakeBodyV1.safeParse(bodyValue);
  if (!parsed.success) return { ok: false, reason: "BODY_INVALID" };
  return { ok: true, intake: { schemaVersion: 1, digest: digestJson(parsed.data), body: parsed.data } };
}

export function validateSealedIntakeV1(value: unknown): ValidateIntakeResultV1 {
  const parsed = SealedIntakeV1.safeParse(value);
  if (!parsed.success) return { ok: false, reason: "SCHEMA_INVALID" };
  if (digestJson(parsed.data.body) !== parsed.data.digest) return { ok: false, reason: "DIGEST_MISMATCH" };
  return { ok: true, intake: parsed.data };
}

export function sealedIntakeBodyDigestV1(body: SealedBody): string {
  return digestJson(SealedIntakeBodyV1.parse(body));
}

export type NormalizedTextAttachmentV1 = {
  originalDigestSha256: string;
  originalByteLength: number;
  mediaType: "text/plain" | "text/markdown";
  text: string;
  bytes: Uint8Array;
  digestSha256: string;
  byteLength: number;
  /** Source byte and derived byte line starts, stored as interleaved unsigned 32-bit integers. */
  lineStartOffsets: Uint32Array;
  normalizerRevision: "n4-02-text-1";
};

export type NormalizeTextAttachmentResultV1 =
  | { ok: true; value: NormalizedTextAttachmentV1 }
  | { ok: false; reason: "INPUT_INVALID" | "ORIGINAL_TOO_LARGE" | "INVALID_UTF8" | "NUL_BYTE" | "DERIVED_TEXT_EMPTY" | "DERIVED_TEXT_TOO_LARGE" };

const MAX_TEXT_ORIGINAL_BYTES = 8 * 1024 * 1024;
const MAX_TEXT_DERIVED_BYTES = 256 * 1024;
const TextDecoderV1 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const TextEncoderV1 = new TextEncoder();

function utf8BytesForCodePoint(codePoint: number): number {
  if (codePoint <= 0x7f) return 1;
  if (codePoint <= 0x7ff) return 2;
  if (codePoint <= 0xffff) return 3;
  return 4;
}

/**
 * Normalize one already media-classified TXT/Markdown byte stream. It verifies the actual bytes,
 * preserves their digest, strips only a leading UTF-8 BOM in the derived text, and maps line starts
 * back to exact source bytes. It does not choose the parser from a filename or client MIME header.
 */
export function normalizeTextAttachmentV1(input: {
  bytes: Uint8Array;
  mediaType: "text/plain" | "text/markdown";
}): NormalizeTextAttachmentResultV1 {
  if (!input || !(input.bytes instanceof Uint8Array)
    || (input.mediaType !== "text/plain" && input.mediaType !== "text/markdown")) {
    return { ok: false, reason: "INPUT_INVALID" };
  }
  if (input.bytes.byteLength === 0) return { ok: false, reason: "INPUT_INVALID" };
  if (input.bytes.byteLength > MAX_TEXT_ORIGINAL_BYTES) return { ok: false, reason: "ORIGINAL_TOO_LARGE" };

  let originalBytes: Uint8Array;
  let sourceText: string;
  try {
    originalBytes = new Uint8Array(input.bytes);
    sourceText = TextDecoderV1.decode(originalBytes);
  } catch {
    return { ok: false, reason: "INVALID_UTF8" };
  }
  if (sourceText.includes("\u0000")) return { ok: false, reason: "NUL_BYTE" };

  const sourceDigest = createHash("sha256").update(originalBytes).digest("hex");
  const sourceOffsets: number[] = [];
  const derivedOffsets: number[] = [];
  const output: string[] = [];
  let sourceByteOffset = 0;
  let derivedByteOffset = 0;
  let index = 0;
  if (sourceText.startsWith("\uFEFF")) {
    sourceByteOffset = 3;
    index = 1;
  }
  sourceOffsets.push(sourceByteOffset);
  derivedOffsets.push(derivedByteOffset);

  while (index < sourceText.length) {
    const codePoint = sourceText.codePointAt(index);
    if (codePoint === undefined) return { ok: false, reason: "INVALID_UTF8" };
    const char = String.fromCodePoint(codePoint);
    const sourceWidth = utf8BytesForCodePoint(codePoint);
    index += char.length;
    if (codePoint === 0x0d || codePoint === 0x0a) {
      sourceByteOffset += sourceWidth;
      if (codePoint === 0x0d && sourceText.codePointAt(index) === 0x0a) {
        index += 1;
        sourceByteOffset += 1;
      }
      output.push("\n");
      derivedByteOffset += 1;
      sourceOffsets.push(sourceByteOffset);
      derivedOffsets.push(derivedByteOffset);
      continue;
    }
    output.push(char);
    sourceByteOffset += sourceWidth;
    derivedByteOffset += sourceWidth;
    if (derivedByteOffset > MAX_TEXT_DERIVED_BYTES) {
      return { ok: false, reason: "DERIVED_TEXT_TOO_LARGE" };
    }
  }

  if (sourceByteOffset !== originalBytes.byteLength || derivedByteOffset > MAX_TEXT_DERIVED_BYTES) {
    return { ok: false, reason: "INPUT_INVALID" };
  }
  if (derivedByteOffset === 0) return { ok: false, reason: "DERIVED_TEXT_EMPTY" };
  const text = output.join("");
  const bytes = TextEncoderV1.encode(text);
  if (bytes.byteLength !== derivedByteOffset || bytes.byteLength > MAX_TEXT_DERIVED_BYTES) {
    return { ok: false, reason: "INPUT_INVALID" };
  }
  const lineStartOffsets = new Uint32Array(sourceOffsets.length * 2);
  for (let lineIndex = 0; lineIndex < sourceOffsets.length; lineIndex += 1) {
    lineStartOffsets[lineIndex * 2] = sourceOffsets[lineIndex]!;
    lineStartOffsets[lineIndex * 2 + 1] = derivedOffsets[lineIndex]!;
  }
  return {
    ok: true,
    value: {
      originalDigestSha256: sourceDigest,
      originalByteLength: originalBytes.byteLength,
      mediaType: input.mediaType,
      text,
      bytes,
      digestSha256: createHash("sha256").update(bytes).digest("hex"),
      byteLength: bytes.byteLength,
      lineStartOffsets,
      normalizerRevision: "n4-02-text-1",
    },
  };
}

/** Resolve a 1-based normalized text line to its exact source and derived UTF-8 byte spans. */
export function resolveNormalizedLineSpanV1(
  normalized: Pick<NormalizedTextAttachmentV1, "originalByteLength" | "byteLength" | "lineStartOffsets">,
  lineNumber: number,
): { ok: true; source: { startByte: number; endByte: number }; derived: { startByte: number; endByte: number } } | { ok: false; reason: "LINE_NOT_FOUND" | "MAP_INVALID" } {
  if (!Number.isSafeInteger(lineNumber) || lineNumber < 1) return { ok: false, reason: "LINE_NOT_FOUND" };
  const starts = normalized.lineStartOffsets;
  if (!(starts instanceof Uint32Array) || starts.length === 0 || starts.length % 2 !== 0
    || !Number.isSafeInteger(normalized.byteLength) || normalized.byteLength < 0
    || !Number.isSafeInteger(normalized.originalByteLength) || normalized.originalByteLength < 1) {
    return { ok: false, reason: "MAP_INVALID" };
  }
  const lineIndex = lineNumber - 1;
  const lineCount = starts.length / 2;
  if (lineIndex >= lineCount) return { ok: false, reason: "LINE_NOT_FOUND" };
  const derivedStart = starts[lineIndex * 2 + 1]!;
  const nextDerivedStart = lineIndex + 1 < lineCount ? starts[(lineIndex + 1) * 2 + 1]! : normalized.byteLength;
  if (derivedStart > normalized.byteLength || nextDerivedStart < derivedStart || nextDerivedStart > normalized.byteLength) {
    return { ok: false, reason: "MAP_INVALID" };
  }
  if (lineIndex === 0 && (derivedStart !== 0 || (starts[0] !== 0 && starts[0] !== 3))) return { ok: false, reason: "MAP_INVALID" };
  const hasFollowingLine = lineIndex + 1 < lineCount;
  if (hasFollowingLine && nextDerivedStart <= derivedStart) return { ok: false, reason: "MAP_INVALID" };
  const contentLength = nextDerivedStart - derivedStart - (hasFollowingLine ? 1 : 0);
  const sourceStart = starts[lineIndex * 2]!;
  const sourceEnd = sourceStart + contentLength;
  const nextSourceStart = hasFollowingLine ? starts[(lineIndex + 1) * 2]! : sourceEnd;
  if (sourceStart > normalized.originalByteLength || sourceEnd > normalized.originalByteLength
    || nextSourceStart > normalized.originalByteLength || sourceEnd > nextSourceStart
    || (hasFollowingLine && nextSourceStart - sourceEnd !== 1 && nextSourceStart - sourceEnd !== 2)) {
    return { ok: false, reason: "MAP_INVALID" };
  }
  return {
    ok: true,
    source: { startByte: sourceStart, endByte: sourceEnd },
    derived: { startByte: derivedStart, endByte: derivedStart + contentLength },
  };
}

export * from "./text-snapshot.js";
