import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { assessSealedPromptIntakeV1 } from "@noitra/assessment";
import { prepareTaskContextWorkV1 } from "@noitra/context";
import { sealIntakeV1 } from "@noitra/intake";
import { validateContextJobPreparationV1 } from "../src/context-input.js";

const sha256 = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");

function preparedTask(text: string) {
  const sealed = sealIntakeV1({ schemaVersion: 1, originalText: text, taskTextSource: { kind: "prompt" },
    attachments: [], intakePolicyRevision: "intake.policy.v1" });
  assert.equal(sealed.ok, true);
  if (!sealed.ok) throw new Error("TEST_INTAKE_INVALID");
  const workspaceId = randomUUID();
  const runId = randomUUID();
  const jobId = randomUUID();
  const laneId = randomUUID();
  const inputId = randomUUID();
  const policyRevisionId = randomUUID();
  const taxonomyRevisionId = randomUUID();
  const sourceDigest = sha256(text);
  const assessed = assessSealedPromptIntakeV1({ schemaVersion: 1, intake: sealed.intake, lane: "noitra",
    policyRevision: "policy.v1", taxonomyRevision: taxonomyRevisionId, rulesRevision: "assessment-en-basic-v1" });
  assert.equal(assessed.ok, true);
  if (!assessed.ok) throw new Error("TEST_ASSESSMENT_INVALID");
  const claim = { schemaVersion: 1, workspaceId, runId, jobId, laneId, stageGeneration: "1", fence: "1",
    inputDigest: sealed.intake.digest, assessmentDigest: assessed.assessment.digest,
    policyRevisionId, taxonomyRevisionId };
  const preparation = {
    schemaVersion: 1, workspaceId, runId, jobId, laneId, stageGeneration: "1", fence: "1", inputId,
    inputDigest: sealed.intake.digest, inputBody: sealed.intake.body, assessment: assessed.assessment,
    principalId: randomUUID(), membershipEpoch: 1, mode: "work", lane: "noitra", policyRevisionId,
    policyRevision: "policy.v1", taxonomyRevisionId, admissionReferenceTimeUtc: "2026-12-07T00:00:00.000Z",
    source: { sourceId: runId, assessmentSourceId: "prompt.original", versionId: runId, kind: "task",
      representationId: inputId, representationDigest: sourceDigest, accessEpoch: 0, authority: "user_supplied" },
    grantId: randomUUID(), grantEpoch: 1, attachmentSources: [],
  };
  return { claim, preparation, sourceDigest, text };
}

test("context workload binds intake and assessment before producing a task-only pack", () => {
  const input = preparedTask("Summarize this: The launch starts on Monday and the budget is $12.");
  const validated = validateContextJobPreparationV1(input.claim, input.preparation);
  assert.equal(validated.ok, true);
  if (!validated.ok) return;

  const workload = prepareTaskContextWorkV1(validated.preparation, []);
  assert.equal(workload.ok, true);
  if (!workload.ok) return;
  assert.equal(workload.scope.body.members.length, 1);
  assert.equal(workload.scope.body.members[0]?.source.representationDigest, input.sourceDigest);
  assert.equal(workload.pack.body.disposition, "ready");
  assert.equal(workload.pack.body.sources.length, 1);
  assert.equal(workload.pack.body.sources[0]?.representationDigest, input.sourceDigest);
  const textRequirement = workload.pack.body.coverage.find((item) => item.requirementId === "requirement.01");
  assert.equal(textRequirement?.state, "present");
  assert.equal(textRequirement?.fragmentIds.length, 1);
  const witness = workload.chunks.find((chunk) => chunk.chunkId === textRequirement?.fragmentIds[0]);
  assert.ok(witness);
  assert.equal(Buffer.from(input.text, "utf8").subarray(witness.startByte, witness.endByte).toString("utf8"), witness.text);
  assert.ok(witness.requiredForIds.includes("requirement.01"));
  assert.equal(workload.pack.digest.length, 64);
  assert.equal(workload.plan.digest.length, 64);
});

test("context job preparation refuses a lease-fence change before workload preparation", () => {
  const input = preparedTask("Summarize this: The launch starts on Monday and the budget is $12.");
  const changed = { ...input.preparation, fence: "2" };
  const validated = validateContextJobPreparationV1(input.claim, changed);
  assert.deepEqual(validated, { ok: false, reason: "LEASE_BINDING_MISMATCH" });
});

test("context workload refuses attachment text without a matching authorized claim", () => {
  const input = preparedTask("Summarize this: The launch starts on Monday and the budget is $12.");
  const validated = validateContextJobPreparationV1(input.claim, input.preparation);
  assert.equal(validated.ok, true);
  if (!validated.ok) return;
  const workload = prepareTaskContextWorkV1(validated.preparation, [{ position: 0, sourceVersionId: randomUUID(),
    representationId: randomUUID(), sha256: sha256("unclaimed attachment"), byteLength: 20, text: "unclaimed attachment" }]);
  assert.deepEqual(workload, { ok: false, stage: "preparation", reason: "ATTACHMENT_TEXT_NOT_MATERIALIZED" });
});

test("a task-only output request is ready even when objective wording does not match the task text lexically", () => {
  const input = preparedTask("Write a brief poem about sunrise.");
  const validated = validateContextJobPreparationV1(input.claim, input.preparation);
  assert.equal(validated.ok, true);
  if (!validated.ok) return;
  const workload = prepareTaskContextWorkV1(validated.preparation, []);
  assert.equal(workload.ok, true);
  if (!workload.ok) return;
  assert.equal(workload.pack.body.disposition, "ready");
  assert.equal(workload.pack.body.coverage.every((item) => item.state === "present"), true);
});

test("task text cannot satisfy separate citation evidence requirements", () => {
  const input = preparedTask("Summarize this and cite sources: Revenue grew by 5 percent.");
  const validated = validateContextJobPreparationV1(input.claim, input.preparation);
  assert.equal(validated.ok, true);
  if (!validated.ok) return;
  const workload = prepareTaskContextWorkV1(validated.preparation, []);
  assert.equal(workload.ok, true);
  if (!workload.ok) return;
  assert.equal(workload.pack.body.disposition, "blocked");
  assert.equal(workload.pack.body.coverage.find((item) => item.requirementId === "requirement.01")?.state, "present");
  assert.equal(workload.pack.body.coverage.find((item) => item.requirementId === "requirement.02")?.state, "missing");
});
