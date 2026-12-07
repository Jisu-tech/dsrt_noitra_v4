import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { digestJson } from "@noitra/admission";
import { readVerifierAuthorizedSourceFragmentsV1 } from "../src/evaluation-source-fragments.js";

const uuid = (tail: string) => `00000000-0000-4000-8000-${tail.padStart(12, "0")}`;
const bytes = Buffer.from("Invoice total: ₹42", "utf8");
const payloadDigest = createHash("sha256").update(bytes).digest("hex");
const representationDigest = "a".repeat(64);
const scopeDigest = "c".repeat(64);
const intakeDigest = "d".repeat(64);
const assessmentDigest = "e".repeat(64);
const workspaceId = uuid("10");
const runId = uuid("11");
const laneId = uuid("12");
const attemptId = uuid("13");
const evaluationId = uuid("14");
const sourceVersionId = uuid("15");
const representationId = uuid("16");
const locationRef = uuid("17");

const packBody = {
  schemaVersion: 1 as const, intakeDigest, assessmentDigest, scopeDigest,
  policyRevision: "policy.context.v1", rankerRevision: "ranker.v1", chunkerRevision: "chunker.v1", lane: "noitra" as const,
  sources: [{ sourceId: "task.source", assessmentSourceId: "prompt.original", versionId: sourceVersionId,
    kind: "task" as const, representationId, representationDigest, accessEpoch: 0, authority: "user_supplied" as const }],
  fragments: [{ fragmentId: "fragment.invoice.1", sourceVersionId, representationId,
    locator: { kind: "text" as const, span: { startByte: 512, endByte: 512 + bytes.byteLength },
      locationRef, sourceLocationRef: "region.invoice.1" }, payloadDigest, byteLength: bytes.byteLength,
    trust: "source_data" as const, visibleToObjectiveIds: ["objective.answer"], requiredForIds: [] }],
  coverage: [], admittedObjectiveIds: ["objective.answer"], continuedObjectiveIds: ["objective.answer"], disposition: "ready" as const,
};
const packDigest = digestJson(packBody);
const planBody = {
  schemaVersion: 1 as const, mode: "work" as const, lane: "noitra" as const, intakeDigest, assessmentDigest,
  contextPackDigest: packDigest, scopeDigest, policyRevision: "policy.v1", recipeCatalogRevision: "catalog.v1",
  recipeRevision: "recipe.v1", templateId: "template.v1", templateRevision: "1", strategy: "direct" as const,
  nodes: [
    { id: "generate.01", kind: "generate" as const, recipeStepRef: "recipe.v1@generate", objectiveIds: ["objective.answer"],
      deliverableIds: ["deliverable.answer"], dependsOn: [], inputs: [{ kind: "fragment" as const,
        fragmentId: "fragment.invoice.1", objectiveId: "objective.answer" }], outputs: [{ port: "answer", schemaRef: "answer.v1" }],
      capabilityRequirementIds: [], requiredGateIds: [], limits: { maxMaterializedBytes: 4096, maxOutputTokens: 1024,
        maxDispatches: 1, maxAttempts: 1, maxWallMs: 30000 }, required: true },
    { id: "verify.01", kind: "verify" as const, recipeStepRef: "recipe.v1@verify", objectiveIds: ["objective.answer"],
      deliverableIds: ["deliverable.answer"], dependsOn: ["generate.01"],
      inputs: [{ kind: "edge" as const, producerId: "generate.01", port: "answer", schemaRef: "answer.v1" }],
      outputs: [{ port: "receipt", schemaRef: "receipt.v1" }], capabilityRequirementIds: [], requiredGateIds: ["gate.citations"],
      limits: { maxMaterializedBytes: 4096, maxOutputTokens: 0, maxDispatches: 0, maxAttempts: 1, maxWallMs: 30000 }, required: true },
  ],
  finalPorts: [{ deliverableId: "deliverable.answer", nodeId: "generate.01", port: "answer" }],
  mandatoryChecks: [{ gateId: "gate.citations", nodeId: "verify.01", targetIds: ["generate.01"] }],
  evaluationProfile: { evaluationPolicyRevision: "evaluation.policy.v1", rubricDigest: "f".repeat(64),
    policyDigest: "9".repeat(64), gates: [{ gateId: "gate.citations", verifierId: "verifier.source-span",
      verifierRevision: "verifier.source-span.v1", objectiveIds: ["objective.answer"] }] },
  continuedObjectiveIds: ["objective.answer"], omittedObjectiveIds: [],
};
const planCandidate = { schemaVersion: 1 as const, digest: digestJson(planBody), body: planBody,
  resourceUpperBound: { maxMaterializedBytes: 8192, maxOutputTokens: 1024, maxDispatchAttempts: 1, maxWallMs: 30000 } };
const candidateBytes = Buffer.from("{}", "utf8");
const candidateDigest = createHash("sha256").update(candidateBytes).digest("hex");
const candidate = {
  source: { workspaceId, attemptId, evaluationId, planCandidate,
    evaluationInput: { runId, laneId, stageGeneration: 1, intakeDigest, scopeDigest } },
  candidateBytes, candidateBytesDigest: candidateDigest,
} as never;
const gate = { gateId: "gate.citations", gateRevision: "v1", obligationIds: ["obligation.citations"],
  targetArtifactDigest: candidateDigest, verifierRevision: "verifier.source-span.v1", independencePolicyRevision: null,
  mandatory: true, applicability: "applicable", applicabilityEvidenceDigest: null };

function databaseQuery(receiptPurpose = "verification") {
  const calls: string[] = [];
  const query = async (sql: string) => {
    calls.push(sql);
    if (sql.includes("read_evaluation_context_pack_v1")) {
      return { rows: [{ value: { schemaVersion: 1, digest: packDigest, body: packBody } }] };
    }
    return { rows: [{ value: { ok: true, fragment: {
      kind: "text", fragmentId: "fragment.invoice.1", sourceVersionId, representationId,
      locator: packBody.fragments[0]!.locator, payloadDigest, byteLength: bytes.byteLength, text: bytes.toString("utf8"),
      receipt: { schemaVersion: 1, workspaceId, principalId: uuid("20"), runId, laneId, scopeDigest,
        purpose: receiptPurpose, membershipEpoch: 1, sourceVersionId, sourceAccessEpoch: 0,
        grantId: uuid("21"), grantEpoch: 1, checkedAtUtc: "2026-12-06T12:00:00.000Z" },
    } } }] };
  };
  return { query, calls };
}

test("independent verifier reloads source fragments only through current-scope RPCs", async () => {
  const { query, calls } = databaseQuery();
  const fragments = await readVerifierAuthorizedSourceFragmentsV1({ query: query as never, candidate, gate });
  assert.ok(fragments);
  assert.deepEqual(calls.map((sql) => sql.match(/private\.([a-z0-9_]+)/u)?.[1]), [
    "read_evaluation_context_pack_v1", "read_context_fragment",
  ]);
  assert.deepEqual(fragments[0], {
    fragmentId: "fragment.invoice.1", sourceVersionId, representationId, representationDigest,
    fragmentDigest: payloadDigest, sourceStartByte: 512, sourceEndByte: 512 + bytes.byteLength, bytes: new Uint8Array(bytes),
  });
});

test("independent verifier withholds a fragment whose purpose receipt is not verification", async () => {
  const { query } = databaseQuery("execution");
  assert.equal(await readVerifierAuthorizedSourceFragmentsV1({ query: query as never, candidate, gate }), null);
});
