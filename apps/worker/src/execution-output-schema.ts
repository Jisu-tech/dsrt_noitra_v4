import { createHash } from "node:crypto";
import { canonicalJson } from "@noitra/admission";
import Ajv, { type AnySchemaObject, type ValidateFunction } from "ajv";
import { parseJsonWithoutDuplicateKeysV1 } from "@noitra/execution";
import { ExecutionNodeJobClaimV1, ExecutionNodeJobInputsV1, PlanCandidateV1 } from "@noitra/contracts/v1";
import type { Pool } from "pg";
import { z } from "zod";
import type { ExecutionOutputSchemaValidatorV1 } from "./execution-provider-dispatch.js";

export const EXECUTION_OUTPUT_SCHEMA_VALIDATOR_REVISION_V2 = "noitra-ajv-draft07-8.20.0-v2" as const;
const Draft07 = "http://json-schema.org/draft-07/schema#";
const Digest = z.string().regex(/^[0-9a-f]{64}$/);
const Identifier = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
const SchemaSourceV1 = z.strictObject({
  schemaVersion: z.literal(1),
  workerId: z.uuid(),
  workspaceId: z.uuid(),
  executionJobId: z.uuid(),
  routeBindingId: z.uuid(),
  routeBindingDigest: Digest,
  runId: z.uuid(),
  laneId: z.uuid(),
  stageGeneration: z.number().int().min(1).max(2_147_483_647),
  nodeId: Identifier,
  leaseFence: z.string().regex(/^[1-9][0-9]{0,18}$/),
  planDigest: Digest,
  candidateId: z.uuid(),
  schemaRevisionId: z.uuid(),
  schemaRef: Identifier,
  schemaRevision: Identifier,
  schemaDigest: Digest,
  schemaBody: z.record(z.string(), z.unknown()),
  canonicalBody: z.string().min(1).max(32_768),
  outputPort: z.string().min(1).max(64).regex(/^[A-Za-z][A-Za-z0-9_-]*$/),
});

type CompiledSchemaValidator = ValidateFunction<unknown>;
const compiledValidators = new Map<string, CompiledSchemaValidator>();
const MAX_COMPILED_VALIDATORS = 128;

/** Resolve a schema only from the immutable plan candidate pinned to this live model-node lease. */
export async function readExecutionOutputSchemaV1(input: {
  pool: Pool;
  workerId: string;
  claim: unknown;
  nodeInputs: unknown;
  signal?: AbortSignal;
}) {
  if (input.signal?.aborted) throw input.signal.reason instanceof Error ? input.signal.reason : new Error("EXECUTION_OUTPUT_SCHEMA_READ_ABORTED");
  const claim = ExecutionNodeJobClaimV1.safeParse(input.claim);
  const nodeInputs = ExecutionNodeJobInputsV1.safeParse(input.nodeInputs);
  if (!claim.success || !nodeInputs.success || !z.uuid().safeParse(input.workerId).success
    || claim.data.executionKind !== "model" || nodeInputs.data.executionKind !== "model"
    || input.workerId !== nodeInputs.data.leaseOwner
    || claim.data.workspaceId !== nodeInputs.data.workspaceId
    || claim.data.executionJobId !== nodeInputs.data.executionJobId
    || claim.data.routeBindingId !== nodeInputs.data.routeBindingId
    || claim.data.runId !== nodeInputs.data.runId || claim.data.laneId !== nodeInputs.data.laneId
    || claim.data.stageGeneration !== nodeInputs.data.stageGeneration
    || claim.data.nodeId !== nodeInputs.data.nodeId || claim.data.leaseFence !== nodeInputs.data.leaseFence) {
    throw new Error("EXECUTION_OUTPUT_SCHEMA_SCOPE_INVALID");
  }
  const routeDecisionInput = nodeInputs.data.routeDecisionInput;
  const planValue = routeDecisionInput && typeof routeDecisionInput === "object" && !Array.isArray(routeDecisionInput)
    ? (routeDecisionInput as Record<string, unknown>).plan : null;
  const plan = PlanCandidateV1.safeParse(planValue);
  const planNode = plan.success ? plan.data.body.nodes.find((node) => node.id === claim.data.nodeId) : undefined;
  if (!plan.success || plan.data.digest !== nodeInputs.data.routeBinding.planDigest || !planNode
    || planNode.kind !== "generate" || planNode.outputs.length !== 1) {
    throw new Error("EXECUTION_OUTPUT_SCHEMA_PLAN_INVALID");
  }

  const result = await input.pool.query<{ source: unknown }>(
    "select private.read_execution_output_schema_v1($1::uuid,$2::uuid,$3::uuid,$4::bigint) as source",
    [input.workerId, claim.data.workspaceId, claim.data.executionJobId, claim.data.leaseFence],
  );
  if (input.signal?.aborted) throw input.signal.reason instanceof Error ? input.signal.reason : new Error("EXECUTION_OUTPUT_SCHEMA_READ_ABORTED");
  const source = SchemaSourceV1.safeParse(result.rows[0]?.source);
  if (!source.success) throw new Error("EXECUTION_OUTPUT_SCHEMA_SOURCE_INVALID");
  const value = source.data;
  const output = planNode.outputs[0]!;
  const canonicalBody = canonicalJson(value.schemaBody);
  const sourceDigest = createHash("sha256").update(canonicalBody, "utf8").digest("hex");
  if (value.workerId !== input.workerId || value.workspaceId !== claim.data.workspaceId
    || value.executionJobId !== claim.data.executionJobId || value.routeBindingId !== claim.data.routeBindingId
    || value.routeBindingDigest !== nodeInputs.data.routeBindingDigest
    || value.runId !== claim.data.runId || value.laneId !== claim.data.laneId
    || value.stageGeneration !== claim.data.stageGeneration || value.nodeId !== claim.data.nodeId
    || value.leaseFence !== claim.data.leaseFence || value.planDigest !== plan.data.digest
    || value.schemaRef !== output.schemaRef || value.outputPort !== output.port
    || canonicalBody !== value.canonicalBody || sourceDigest !== value.schemaDigest
    || !supportedSchemaDialect(value.schemaBody) || !outputMediaType(value.schemaBody)
    || !schemaStructureSupported(value.schemaBody)) {
    throw new Error("EXECUTION_OUTPUT_SCHEMA_BINDING_INVALID");
  }
  return { ...value, schemaBody: value.schemaBody };
}

/** Construct a validator that re-reads approval and plan binding before validating each result. */
export function createExecutionOutputSchemaValidatorV2(input: {
  pool: Pool;
  workerId: string;
  claim: unknown;
  nodeInputs: unknown;
}): ExecutionOutputSchemaValidatorV1 {
  return async (request) => {
    if (request.signal.aborted || request.validatorRevision !== EXECUTION_OUTPUT_SCHEMA_VALIDATOR_REVISION_V2) {
      return { schemaDigest: request.schemaDigest, validatorRevision: request.validatorRevision,
        status: "unavailable", declaredMediaType: "application/json" };
    }
    let source: Awaited<ReturnType<typeof readExecutionOutputSchemaV1>>;
    try { source = await readExecutionOutputSchemaV1(input); }
    catch {
      return { schemaDigest: request.schemaDigest, validatorRevision: request.validatorRevision,
        status: "unavailable", declaredMediaType: "application/json" };
    }
    if (request.signal.aborted || source.schemaDigest !== request.schemaDigest) {
      return { schemaDigest: request.schemaDigest, validatorRevision: request.validatorRevision,
        status: "unavailable", declaredMediaType: "application/json" };
    }

    const result = validateExecutionOutputBytesAgainstSchemaV2({ schemaDigest: source.schemaDigest,
      schemaBody: source.schemaBody, bytes: request.bytes });
    return { schemaDigest: source.schemaDigest, validatorRevision: EXECUTION_OUTPUT_SCHEMA_VALIDATOR_REVISION_V2,
      status: result.status, declaredMediaType: result.declaredMediaType };
  };
}

function compileValidator(schemaDigest: string, schema: Record<string, unknown>): CompiledSchemaValidator | null {
  const cached = compiledValidators.get(schemaDigest);
  if (cached) return cached;
  try {
    const ajv = new Ajv({ strict: true, allErrors: false, coerceTypes: false, useDefaults: false,
      removeAdditional: false, validateSchema: true, addUsedSchema: false });
    ajv.addKeyword({ keyword: "x-noitra-output-media-type", schemaType: "string",
      metaSchema: { enum: ["text/plain", "application/json"] } });
    const validate = ajv.compile(schema as AnySchemaObject) as ValidateFunction<unknown>;
    if (compiledValidators.size >= MAX_COMPILED_VALIDATORS) {
      const oldest = compiledValidators.keys().next().value;
      if (oldest !== undefined) compiledValidators.delete(oldest);
    }
    compiledValidators.set(schemaDigest, validate);
    return validate;
  } catch { return null; }
}

/** Validate locally-produced bytes against an already authenticated pinned schema source. */
export function validateExecutionOutputBytesAgainstSchemaV2(input: {
  schemaDigest: string;
  schemaBody: Record<string, unknown>;
  bytes: Uint8Array;
}): {
  status: "valid" | "invalid" | "unavailable";
  declaredMediaType: "text/plain" | "application/json";
  schemaValidation: null | {
    schemaDigest: string;
    validatorRevision: typeof EXECUTION_OUTPUT_SCHEMA_VALIDATOR_REVISION_V2;
    validatedContentSha256: string;
    verdict: "pass";
  };
} {
  const unavailable = (declaredMediaType: "text/plain" | "application/json" = "application/json") => ({
    status: "unavailable" as const, declaredMediaType, schemaValidation: null,
  });
  if (!Digest.safeParse(input.schemaDigest).success || !(input.bytes instanceof Uint8Array)
    || input.bytes.byteLength < 1 || input.bytes.byteLength > 2_097_152
    || !input.schemaBody || typeof input.schemaBody !== "object" || Array.isArray(input.schemaBody)
    || !supportedSchemaDialect(input.schemaBody) || !schemaStructureSupported(input.schemaBody)) {
    return unavailable();
  }
  let canonicalBody: string;
  try { canonicalBody = canonicalJson(input.schemaBody); }
  catch { return unavailable(); }
  const schemaDigest = createHash("sha256").update(canonicalBody, "utf8").digest("hex");
  if (schemaDigest !== input.schemaDigest) return unavailable();
  const mediaType = outputMediaType(input.schemaBody);
  if (!mediaType) return unavailable();
  let value: unknown;
  if (mediaType === "application/json") {
    // RFC 8259 does not permit a UTF-8 BOM, and duplicate object members have
    // ambiguous semantics across parsers. Reject both before schema validation.
    if (input.bytes[0] === 0xef && input.bytes[1] === 0xbb && input.bytes[2] === 0xbf) {
      return { status: "invalid", declaredMediaType: mediaType, schemaValidation: null };
    }
    const parsed = parseJsonWithoutDuplicateKeysV1(input.bytes);
    if (!parsed.ok) return { status: "invalid", declaredMediaType: mediaType, schemaValidation: null };
    value = parsed.value;
  } else {
    try { value = new TextDecoder("utf-8", { fatal: true }).decode(input.bytes); }
    catch { return { status: "invalid", declaredMediaType: mediaType, schemaValidation: null }; }
  }
  const validate = compileValidator(schemaDigest, input.schemaBody);
  if (!validate) return unavailable(mediaType);
  let valid = false;
  try { valid = validate(value); }
  catch { return unavailable(mediaType); }
  if (!valid) return { status: "invalid", declaredMediaType: mediaType, schemaValidation: null };
  return {
    status: "valid", declaredMediaType: mediaType,
    schemaValidation: {
      schemaDigest, validatorRevision: EXECUTION_OUTPUT_SCHEMA_VALIDATOR_REVISION_V2,
      validatedContentSha256: createHash("sha256").update(input.bytes).digest("hex"), verdict: "pass",
    },
  };
}

function supportedSchemaDialect(schema: Record<string, unknown>): boolean {
  return (schema.$schema === undefined || schema.$schema === Draft07) && schema.$async !== true;
}

function outputMediaType(schema: Record<string, unknown>): "text/plain" | "application/json" | null {
  return schema["x-noitra-output-media-type"] === "text/plain"
    ? "text/plain" : schema["x-noitra-output-media-type"] === "application/json" ? "application/json" : null;
}

function schemaStructureSupported(root: unknown): boolean {
  const pending: Array<{ value: unknown; depth: number }> = [{ value: root, depth: 0 }];
  let inspected = 0;
  while (pending.length > 0) {
    const current = pending.pop()!;
    inspected += 1;
    if (inspected > 8_192 || current.depth > 64) return false;
    if (Array.isArray(current.value)) {
      for (const child of current.value) pending.push({ value: child, depth: current.depth + 1 });
      continue;
    }
    if (typeof current.value !== "object" || current.value === null) continue;
    for (const [key, child] of Object.entries(current.value)) {
      if (key === "$ref" && (typeof child !== "string" || !child.startsWith("#"))) return false;
      pending.push({ value: child, depth: current.depth + 1 });
    }
  }
  return true;
}
