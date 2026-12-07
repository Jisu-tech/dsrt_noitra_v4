import { createHash } from "node:crypto";
import { canonicalJson, digestJson } from "@noitra/admission";
import {
  ExecutionNodeArtifactV1,
  LocalOperationDefinitionV1,
  PlanCandidateV1,
  EXECUTION_MAX_OUTPUT_BYTES_V1,
  type ExecutionNodeArtifact,
} from "@noitra/contracts/v1";
import { z } from "zod";

const Identifier = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);

/** Qualification pin for the exact semantics implemented below; revise when behavior changes. */
export const LOCAL_OPERATION_IMPLEMENTATION_DIGESTS_V1 = Object.freeze({
  "json.object_merge.v1": digestJson({
    schemaVersion: 1,
    id: "json.object_merge.v1",
    revision: "1.0.0",
    input: "all declared predecessor edge ports, each schema-validated application/json object",
    parser: { duplicateKeys: "reject", maxDepth: 64, maxValues: 100_000, utf8: "fatal" },
    merge: { scope: "top_level", identicalDuplicates: "retain", differingDuplicates: "reject",
      keyOrder: "rfc8785-utf16-code-unit-order", numericValues: "finite-json-numbers" },
    output: { mediaType: "application/json", serialization: "canonical-json", byteLimit: EXECUTION_MAX_OUTPUT_BYTES_V1 },
  }),
  "text.concat.v1": digestJson({
    schemaVersion: 1,
    id: "text.concat.v1",
    revision: "1.0.0",
    input: "all declared predecessor edge ports, each schema-validated text/plain artifact",
    decoding: { utf8: "fatal", preserveBom: true, rejectNul: true },
    assembly: { ordering: "declared_edge_order", separator: "\n\n", unicodeNormalization: "none" },
    output: { mediaType: "text/plain", encoding: "utf-8", byteLimit: EXECUTION_MAX_OUTPUT_BYTES_V1 },
  }),
});

export type LocalOperationResultV1 =
  | { ok: false; reason: "INPUT_INVALID" | "OPERATION_UNSUPPORTED" | "PLAN_MISMATCH"
      | "PREDECESSOR_SET_MISMATCH" | "PREDECESSOR_OUTPUT_INVALID" | "INPUT_JSON_INVALID"
      | "INPUT_NOT_OBJECT" | "MERGE_CONFLICT" | "OUTPUT_LIMIT_EXCEEDED" }
  | { ok: true; mediaType: "application/json" | "text/plain"; bytes: Uint8Array };

/** Execute only the fixed, app-owned JSON object merge operation. No inputs are inferred or discarded. */
export function executeLocalOperationV1(input: {
  operation: unknown;
  plan: unknown;
  nodeId: string;
  predecessorArtifacts: unknown[];
  inputBytesByEdge: ReadonlyMap<string, Uint8Array>;
  maxOutputBytes: number;
}): LocalOperationResultV1 {
  const operation = LocalOperationDefinitionV1.safeParse(input.operation);
  const plan = PlanCandidateV1.safeParse(input.plan);
  const nodeId = Identifier.safeParse(input.nodeId);
  if (!operation.success || !plan.success || !nodeId.success || !Array.isArray(input.predecessorArtifacts)
    || !(input.inputBytesByEdge instanceof Map) || !Number.isSafeInteger(input.maxOutputBytes)
    || input.maxOutputBytes < 1 || input.maxOutputBytes > EXECUTION_MAX_OUTPUT_BYTES_V1) {
    return { ok: false, reason: "INPUT_INVALID" };
  }
  if (digestJson(plan.data.body) !== plan.data.digest) return { ok: false, reason: "PLAN_MISMATCH" };

  const node = plan.data.body.nodes.find((candidate) => candidate.id === nodeId.data);
  if (!node || node.kind !== "assemble" || node.outputs.length !== 1 || !node.localOperation
    || canonicalJson(node.localOperation) !== canonicalJson(operation.data)) {
    return { ok: false, reason: "PLAN_MISMATCH" };
  }
  const predecessors = input.predecessorArtifacts.map((value) => {
    const artifact = ExecutionNodeArtifactV1.safeParse(value);
    return artifact.success && digestJson(artifact.data.body) === artifact.data.digest ? artifact.data : null;
  });
  if (predecessors.some((artifact) => artifact === null)) {
    return { ok: false, reason: "PREDECESSOR_SET_MISMATCH" };
  }
  const verified = predecessors as ExecutionNodeArtifact[];
  const edges = node.inputs.filter((item) => item.kind === "edge");
  if (edges.length !== node.inputs.length) return { ok: false, reason: "PREDECESSOR_SET_MISMATCH" };
  const expectedKeys = edges.map((edge) => `${edge.producerId}\u0000${edge.port}`).sort();
  const actualKeys = [...input.inputBytesByEdge.keys()].sort();
  const predecessorIds = [...new Set(verified.map((artifact) => artifact.body.nodeId))].sort();
  const expectedPredecessorIds = [...new Set(edges.map((edge) => edge.producerId))].sort();
  if (JSON.stringify(expectedKeys) !== JSON.stringify(actualKeys)
    || new Set(verified.map((artifact) => artifact.body.nodeId)).size !== verified.length
    || JSON.stringify(predecessorIds) !== JSON.stringify(expectedPredecessorIds)
    || verified.some((artifact) => artifact.body.planDigest !== plan.data.digest
      || artifact.body.workspaceId !== verified[0]?.body.workspaceId
      || artifact.body.runId !== verified[0]?.body.runId
      || artifact.body.laneId !== verified[0]?.body.laneId)) {
    return { ok: false, reason: "PREDECESSOR_SET_MISMATCH" };
  }
  if (edges.length === 0) return { ok: false, reason: "PREDECESSOR_SET_MISMATCH" };

  if (operation.data.id === "text.concat.v1") {
    const fragments: string[] = [];
    for (const edge of edges) {
      const parent = verified.find((artifact) => artifact.body.nodeId === edge.producerId);
      const output = parent?.body.outputs.find((candidate) => candidate.port === edge.port);
      const bytes = input.inputBytesByEdge.get(`${edge.producerId}\u0000${edge.port}`);
      if (!parent || !output || output.schemaRef !== edge.schemaRef || output.declaredMediaType !== operation.data.inputMediaType
        || output.schemaValidation.verdict !== "pass" || output.schemaValidation.validatedContentSha256 !== output.contentSha256
        || !(bytes instanceof Uint8Array) || bytes.byteLength !== output.byteLength
        || createHash("sha256").update(bytes).digest("hex") !== output.contentSha256) {
        return { ok: false, reason: "PREDECESSOR_OUTPUT_INVALID" };
      }
      let fragment: string;
      try { fragment = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
      catch { return { ok: false, reason: "PREDECESSOR_OUTPUT_INVALID" }; }
      if (fragment.includes("\u0000")) return { ok: false, reason: "PREDECESSOR_OUTPUT_INVALID" };
      fragments.push(fragment);
    }
    const bytes = new TextEncoder().encode(fragments.join(operation.data.separator));
    return bytes.byteLength > input.maxOutputBytes
      ? { ok: false, reason: "OUTPUT_LIMIT_EXCEEDED" }
      : { ok: true, mediaType: operation.data.outputMediaType, bytes };
  }
  if (operation.data.id !== "json.object_merge.v1") return { ok: false, reason: "OPERATION_UNSUPPORTED" };

  const merged = new Map<string, unknown>();
  for (const edge of edges) {
    const parent = verified.find((artifact) => artifact.body.nodeId === edge.producerId);
    const output = parent?.body.outputs.find((candidate) => candidate.port === edge.port);
    const bytes = input.inputBytesByEdge.get(`${edge.producerId}\u0000${edge.port}`);
    if (!parent || !output || output.schemaRef !== edge.schemaRef || output.declaredMediaType !== operation.data.inputMediaType
      || output.schemaValidation.verdict !== "pass" || output.schemaValidation.validatedContentSha256 !== output.contentSha256
      || !(bytes instanceof Uint8Array) || bytes.byteLength !== output.byteLength
      || createHash("sha256").update(bytes).digest("hex") !== output.contentSha256) {
      return { ok: false, reason: "PREDECESSOR_OUTPUT_INVALID" };
    }
    const parsed = parseJsonWithoutDuplicateKeysV1(bytes);
    if (!parsed.ok) return { ok: false, reason: "INPUT_JSON_INVALID" };
    if (!isRecord(parsed.value)) return { ok: false, reason: "INPUT_NOT_OBJECT" };
    for (const [key, value] of Object.entries(parsed.value)) {
      if (!merged.has(key)) {
        merged.set(key, value);
      } else if (canonicalJson(merged.get(key)) !== canonicalJson(value)) {
        return { ok: false, reason: "MERGE_CONFLICT" };
      }
    }
  }

  const result: Record<string, unknown> = {};
  for (const [key, value] of [...merged.entries()].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)) {
    Object.defineProperty(result, key, { value, enumerable: true, configurable: true, writable: true });
  }
  const bytes = new TextEncoder().encode(canonicalJson(result));
  return bytes.byteLength > input.maxOutputBytes
    ? { ok: false, reason: "OUTPUT_LIMIT_EXCEEDED" }
    : { ok: true, mediaType: operation.data.outputMediaType, bytes };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export type JsonParseResultV1 = { ok: true; value: unknown } | { ok: false };

/** Parse bounded JSON while rejecting duplicate object keys before JavaScript can overwrite them. */
export function parseJsonWithoutDuplicateKeysV1(bytes: Uint8Array): JsonParseResultV1 {
  let source: string;
  try { source = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
  catch { return { ok: false }; }
  let offset = 0;
  let visited = 0;
  const skipWhitespace = () => {
    while (offset < source.length && (source[offset] === " " || source[offset] === "\n"
      || source[offset] === "\r" || source[offset] === "\t")) offset += 1;
  };
  const parseString = (): string | null => {
    if (source[offset] !== '"') return null;
    const start = offset++;
    while (offset < source.length) {
      const code = source.charCodeAt(offset);
      if (code === 0x22) {
        offset += 1;
        try {
          const value: unknown = JSON.parse(source.slice(start, offset));
          return typeof value === "string" ? value : null;
        } catch { return null; }
      }
      if (code < 0x20) return null;
      if (code === 0x5c) {
        offset += 1;
        const escaped = source[offset];
        if (escaped === "u") {
          const hex = source.slice(offset + 1, offset + 5);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) return null;
          offset += 5;
          continue;
        }
        if (escaped === undefined || !'"\\/bfnrt'.includes(escaped)) return null;
      }
      offset += 1;
    }
    return null;
  };
  const parseValue = (depth: number): { ok: true; value: unknown } | { ok: false } => {
    skipWhitespace();
    visited += 1;
    if (depth > 64 || visited > 100_000 || offset >= source.length) return { ok: false };
    const current = source[offset];
    if (current === '"') {
      const value = parseString();
      return value === null ? { ok: false } : { ok: true, value };
    }
    if (current === "{") {
      offset += 1;
      skipWhitespace();
      const value: Record<string, unknown> = {};
      const keys = new Set<string>();
      if (source[offset] === "}") { offset += 1; return { ok: true, value }; }
      while (offset < source.length) {
        skipWhitespace();
        const key = parseString();
        if (key === null || keys.has(key)) return { ok: false };
        keys.add(key);
        skipWhitespace();
        if (source[offset] !== ":") return { ok: false };
        offset += 1;
        const child = parseValue(depth + 1);
        if (!child.ok) return child;
        Object.defineProperty(value, key, { value: child.value, enumerable: true, configurable: true, writable: true });
        skipWhitespace();
        if (source[offset] === "}") { offset += 1; return { ok: true, value }; }
        if (source[offset] !== ",") return { ok: false };
        offset += 1;
      }
      return { ok: false };
    }
    if (current === "[") {
      offset += 1;
      skipWhitespace();
      const value: unknown[] = [];
      if (source[offset] === "]") { offset += 1; return { ok: true, value }; }
      while (offset < source.length) {
        const child = parseValue(depth + 1);
        if (!child.ok) return child;
        value.push(child.value);
        skipWhitespace();
        if (source[offset] === "]") { offset += 1; return { ok: true, value }; }
        if (source[offset] !== ",") return { ok: false };
        offset += 1;
      }
      return { ok: false };
    }
    for (const [literal, value] of [["true", true], ["false", false], ["null", null]] as const) {
      if (source.startsWith(literal, offset)) { offset += literal.length; return { ok: true, value }; }
    }
    const number = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/.exec(source.slice(offset));
    if (!number) return { ok: false };
    offset += number[0].length;
    const value: unknown = JSON.parse(number[0]);
    return typeof value === "number" && Number.isFinite(value) ? { ok: true, value } : { ok: false };
  };

  const parsed = parseValue(0);
  skipWhitespace();
  return parsed.ok && offset === source.length ? parsed : { ok: false };
}
