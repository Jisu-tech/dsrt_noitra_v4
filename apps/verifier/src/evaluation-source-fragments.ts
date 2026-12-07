import { createHash, randomUUID } from "node:crypto";
import { digestJson } from "@noitra/admission";
import { ContextAccessReceiptV1, ContextFragmentLocatorV1, ContextPackBodyV1, PlanCandidateV1 } from "@noitra/contracts/v1";
import type { EvaluationGateRequirementV1 } from "@noitra/contracts/v1";
import { z } from "zod";
import type { EvaluationCandidateReadResultV1 } from "./evaluation-candidate-read.js";
import type { EvaluationVerifierSourceQueryV1 } from "./evaluation-source-authority.js";

type Candidate = Extract<EvaluationCandidateReadResultV1, { ok: true }>;

const PackReadV1 = z.strictObject({
  schemaVersion: z.literal(1),
  digest: z.string().regex(/^[0-9a-f]{64}$/),
  body: ContextPackBodyV1,
});
const FragmentReadV1 = z.discriminatedUnion("ok", [
  z.strictObject({
    ok: z.literal(true),
    fragment: z.strictObject({
      kind: z.literal("text"),
      fragmentId: z.string().min(1).max(128),
      sourceVersionId: z.uuid(),
      representationId: z.uuid(),
      locator: ContextFragmentLocatorV1,
      payloadDigest: z.string().regex(/^[0-9a-f]{64}$/),
      byteLength: z.number().int().min(1).max(512 * 1024),
      text: z.string(),
      receipt: ContextAccessReceiptV1,
    }),
  }),
  z.strictObject({
    ok: z.literal(false),
    reason: z.enum(["NOT_FOUND", "ACCESS_REVOKED", "SOURCE_STALE", "RETENTION_EXPIRED", "PAYLOAD_UNAVAILABLE"]),
  }),
]);

/**
 * Independently reload only the fragments pinned to the generated node and
 * recheck them through the verifier role's scoped, current-ACL database reader.
 * This does not trust the dispatch worker's earlier evidence bytes or receipts.
 */
export async function readVerifierAuthorizedSourceFragmentsV1(input: {
  query: EvaluationVerifierSourceQueryV1;
  candidate: Candidate;
  gate: z.infer<typeof EvaluationGateRequirementV1>;
}): Promise<unknown[] | null> {
  try {
    const source = input.candidate.source;
    const plan = PlanCandidateV1.safeParse(source.planCandidate);
    if (!plan.success || !input.gate.mandatory
      || input.gate.targetArtifactDigest !== input.candidate.candidateBytesDigest
      || plan.data.body.intakeDigest !== source.evaluationInput.intakeDigest
      || plan.data.body.scopeDigest !== source.evaluationInput.scopeDigest) return null;

    const checks = plan.data.body.mandatoryChecks.filter((item) => item.gateId === input.gate.gateId);
    if (checks.length !== 1 || checks[0]!.targetIds.length !== 1) return null;
    const targetId = checks[0]!.targetIds[0]!;
    const node = plan.data.body.nodes.find((item) => item.id === targetId);
    const verifyNode = plan.data.body.nodes.find((item) => item.id === checks[0]!.nodeId);
    if (!node || node.kind !== "generate" || !verifyNode || verifyNode.kind !== "verify"
      || !verifyNode.required || !verifyNode.requiredGateIds.includes(input.gate.gateId)
      || !verifyNode.dependsOn.includes(node.id)) return null;

    const fragmentInputs = node.inputs.filter((item) => item.kind === "fragment");
    if (fragmentInputs.length === 0 || fragmentInputs.length > 64
      || new Set(fragmentInputs.map((item) => item.fragmentId)).size !== fragmentInputs.length) return null;

    const packResult = await input.query(
      "select private.read_evaluation_context_pack_v1($1::uuid,$2::uuid,$3::uuid) as value",
      [source.workspaceId, source.attemptId, source.evaluationId],
    );
    const pack = PackReadV1.safeParse(packResult.rows[0]?.value);
    if (!pack.success || digestJson(pack.data.body) !== pack.data.digest
      || pack.data.digest !== plan.data.body.contextPackDigest
      || pack.data.body.intakeDigest !== source.evaluationInput.intakeDigest
      || pack.data.body.assessmentDigest !== source.planCandidate.body.assessmentDigest
      || pack.data.body.scopeDigest !== source.evaluationInput.scopeDigest
      || pack.data.body.disposition === "blocked") return null;

    const workerProjectionId = randomUUID();
    const authorized: Array<{
      fragmentId: string;
      sourceVersionId: string;
      representationId: string;
      representationDigest: string;
      fragmentDigest: string;
      sourceStartByte: number;
      sourceEndByte: number;
      bytes: Uint8Array;
    }> = [];
    let totalBytes = 0;
    for (const item of fragmentInputs) {
      const reference = pack.data.body.fragments.find((fragment) => fragment.fragmentId === item.fragmentId);
      const sourceRef = reference && pack.data.body.sources.find((ref) => ref.versionId === reference.sourceVersionId);
      if (!reference || reference.locator.kind !== "text" || !sourceRef
        || reference.representationId !== sourceRef.representationId
        || !reference.visibleToObjectiveIds.includes(item.objectiveId)
        || !pack.data.body.continuedObjectiveIds.includes(item.objectiveId)) return null;

      const result = await input.query(
        "select private.read_context_fragment($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::text,$6::text,$7::text,$8::text) as value",
        [workerProjectionId, source.workspaceId, source.evaluationInput.runId, source.evaluationInput.laneId,
          pack.data.digest, item.objectiveId, item.fragmentId, "verification"],
      );
      const read = FragmentReadV1.safeParse(result.rows[0]?.value);
      if (!read.success || !read.data.ok || read.data.fragment.locator.kind !== "text") return null;
      const fragment = read.data.fragment;
      const receipt = fragment.receipt;
      const bytes = new TextEncoder().encode(fragment.text);
      const expected = reference.locator;
      const actual = fragment.locator;
      if (receipt.workspaceId !== source.workspaceId || receipt.runId !== source.evaluationInput.runId
        || receipt.laneId !== source.evaluationInput.laneId || receipt.scopeDigest !== source.evaluationInput.scopeDigest
        || receipt.purpose !== "verification" || receipt.sourceVersionId !== reference.sourceVersionId
        || fragment.fragmentId !== reference.fragmentId || fragment.sourceVersionId !== reference.sourceVersionId
        || fragment.representationId !== reference.representationId
        || fragment.payloadDigest !== reference.payloadDigest || fragment.byteLength !== reference.byteLength
        || actual.kind !== expected.kind || actual.span.startByte !== expected.span.startByte
        || actual.span.endByte !== expected.span.endByte || actual.locationRef !== expected.locationRef
        || actual.sourceLocationRef !== expected.sourceLocationRef || bytes.byteLength !== reference.byteLength
        || createHash("sha256").update(bytes).digest("hex") !== reference.payloadDigest) return null;
      totalBytes += bytes.byteLength;
      if (totalBytes > 2 * 1024 * 1024) return null;
      authorized.push({
        fragmentId: reference.fragmentId,
        sourceVersionId: sourceRef.versionId,
        representationId: sourceRef.representationId,
        representationDigest: sourceRef.representationDigest,
        fragmentDigest: reference.payloadDigest,
        sourceStartByte: expected.span.startByte,
        sourceEndByte: expected.span.endByte,
        bytes,
      });
    }
    return authorized;
  } catch {
    return null;
  }
}
