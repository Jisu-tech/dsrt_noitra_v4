import { readVerifiedContextFragmentV1 } from "@noitra/context";
import { createHash } from "node:crypto";
import { ContextPackBodyV1, PlanCandidateV1 } from "@noitra/contracts/v1";
import type { Pool } from "pg";
import { z } from "zod";
import type { VerifiedRoutingTaskEvidenceV1 } from "./routing-task-evidence.js";
import type { VerifiedExecutionTaskEvidenceV1 } from "./execution-task-evidence.js";
import { PostgresContextReadPortV1 } from "./context-read-port.js";

type PromptTaskEvidenceV1 = VerifiedRoutingTaskEvidenceV1 | VerifiedExecutionTaskEvidenceV1;

/** Read only the text evidence explicitly listed on one plan node, with live execution-purpose receipts. */
export async function readRoutingNodeFragmentsV1(input: {
  pool: Pool;
  workerId: string;
  evidence: PromptTaskEvidenceV1;
  plan: unknown;
  nodeId: string;
  signal: AbortSignal;
}) {
  if (!z.uuid().safeParse(input.workerId).success) throw new Error("ROUTING_FRAGMENT_READER_IDENTITY_INVALID");
  const plan = PlanCandidateV1.safeParse(input.plan);
  if (!plan.success || plan.data.body.intakeDigest !== input.evidence.intake.digest
    || plan.data.body.assessmentDigest !== input.evidence.assessment.digest
    || plan.data.body.contextPackDigest !== input.evidence.contextPack.digest
    || plan.data.body.scopeDigest !== input.evidence.scope.digest) throw new Error("ROUTING_FRAGMENT_PLAN_MISMATCH");
  const node = plan.data.body.nodes.find((item) => item.id === input.nodeId);
  if (!node) throw new Error("ROUTING_FRAGMENT_NODE_NOT_FOUND");

  const requested = new Map<string, string>();
  for (const port of node.inputs) {
    if (port.kind !== "fragment") continue;
    const existing = requested.get(port.fragmentId);
    if (existing === undefined || port.objectiveId < existing) requested.set(port.fragmentId, port.objectiveId);
  }
  const port = new PostgresContextReadPortV1(input.pool, input.workerId);
  const verified: Array<{
    fragmentId: string; sourceVersionId: string; representationId: string;
    payloadDigest: string; byteLength: number; bytes: Uint8Array;
    receipt: NonNullable<Extract<Awaited<ReturnType<typeof readVerifiedContextFragmentV1>>, { ok: true }>['fragment']>['receipt'];
  }> = [];
  for (const [fragmentId, objectiveId] of requested) {
    if (input.signal.aborted) throw new Error("ROUTING_FRAGMENT_READ_ABORTED");
    const result = await readVerifiedContextFragmentV1({
      schemaVersion: 1,
      scope: input.evidence.scope,
      pack: input.evidence.contextPack,
      objectiveId,
      fragmentId,
      purpose: "execution",
    }, port, input.signal);
    if (!result.ok || result.fragment.kind !== "text") throw new Error("ROUTING_FRAGMENT_UNAVAILABLE");
    verified.push({
      fragmentId: result.fragment.fragmentId,
      sourceVersionId: result.fragment.sourceVersionId,
      representationId: result.fragment.representationId,
      payloadDigest: result.fragment.payloadDigest,
      byteLength: result.fragment.byteLength,
      bytes: result.fragment.bytes,
      receipt: result.fragment.receipt,
    });
  }
  return verified;
}

/** Return only authorized text fragments with source identity derived from the frozen pack. */
export async function readRoutingNodeCitationFragmentsV1(input: Parameters<typeof readRoutingNodeFragmentsV1>[0]) {
  const fragments = await readRoutingNodeFragmentsV1(input);
  return bindRoutingNodeCitationFragmentMetadataV1(input.evidence.contextPack, fragments);
}

/** Bind the live-read bytes to source metadata from the immutable scoped pack. */
export function bindRoutingNodeCitationFragmentMetadataV1(contextPackValue: unknown, fragmentValues: unknown[]) {
  const packBody = ContextPackBodyV1.safeParse((contextPackValue as { body?: unknown } | null)?.body);
  const liveFragments = z.array(z.object({ fragmentId: z.string(), sourceVersionId: z.string(), representationId: z.string(),
    payloadDigest: z.string(), byteLength: z.number().int(), bytes: z.instanceof(Uint8Array) })).safeParse(fragmentValues);
  if (!packBody.success || !liveFragments.success) throw new Error("ROUTING_CITATION_FRAGMENT_METADATA_INVALID");
  const pack = packBody.data;
  return liveFragments.data.map((fragment) => {
    const reference = pack.fragments.find((item) => item.fragmentId === fragment.fragmentId);
    const source = reference && pack.sources.find((item) => item.versionId === reference.sourceVersionId);
    if (!reference || reference.locator.kind !== "text" || !source
      || reference.sourceVersionId !== fragment.sourceVersionId
      || reference.representationId !== fragment.representationId
      || reference.payloadDigest !== fragment.payloadDigest
      || reference.byteLength !== fragment.byteLength
      || fragment.bytes.byteLength !== fragment.byteLength
      || createHash("sha256").update(fragment.bytes).digest("hex") !== fragment.payloadDigest
      || reference.locator.span.endByte - reference.locator.span.startByte !== fragment.byteLength) {
      throw new Error("ROUTING_CITATION_FRAGMENT_LINEAGE_MISMATCH");
    }
    return {
      fragmentId: fragment.fragmentId,
      sourceVersionId: source.versionId,
      representationId: source.representationId,
      representationDigest: source.representationDigest,
      fragmentDigest: fragment.payloadDigest,
      sourceStartByte: reference.locator.span.startByte,
      sourceEndByte: reference.locator.span.endByte,
      bytes: fragment.bytes,
    };
  });
}
