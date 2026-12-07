import assert from "node:assert/strict";
import test from "node:test";
import { digestJson } from "@noitra/admission";
import { assessSealedPromptIntakeV1 } from "../dist/index.js";

function assess(text) {
  const body = {
    schemaVersion: 1,
    originalText: text,
    taskTextSource: { kind: "prompt" },
    attachments: [],
    intakePolicyRevision: "intake.policy.v1",
  };
  const intake = { schemaVersion: 1, digest: digestJson(body), body };
  return assessSealedPromptIntakeV1({
    schemaVersion: 1,
    intake,
    lane: "noitra",
    policyRevision: "policy.v1",
    taxonomyRevision: "taxonomy.v1",
    rulesRevision: "assessment-en-basic-v1",
  });
}

test("keeps a single supported action eligible for normal assessment", () => {
  const result = assess("Summarize the report.");
  assert.equal(result.ok, true);
  assert.equal(result.assessment.body.decision.kind, "proceed");
  assert.deepEqual(result.assessment.body.objectives[0].secondaryFamilies, []);
});

test("asks before silently dropping a second task family", () => {
  const text = "Summarize the report and translate it into Spanish.";
  const result = assess(text);
  assert.equal(result.ok, true);
  assert.equal(result.assessment.body.decision.kind, "clarify");
  assert.equal(result.assessment.body.decision.ambiguityId, "ambiguity.07");
  assert.match(result.assessment.body.decision.question, /Which single action should I handle first/u);

  const ambiguity = result.assessment.body.ambiguities.find((item) => item.id === "ambiguity.07");
  assert.equal(ambiguity.reasonCode, "intent.multiple_actions_not_decomposed");
  assert.deepEqual(ambiguity.evidence[0], {
    kind: "span",
    sourceId: "prompt.original",
    sha256: ambiguity.evidence[0].sha256,
    startByte: 0,
    endByte: Buffer.byteLength(text, "utf8"),
  });
});

test("emits separate, source-evidenced objectives only for explicitly independent actions", () => {
  const text = "Independently summarize the report and extract every date in JSON.";
  const result = assess(text);
  assert.equal(result.ok, true);
  const body = result.assessment.body;
  assert.equal(body.decision.kind, "proceed");
  assert.deepEqual(body.decision.allowedIds, ["objective.01", "objective.02"]);
  assert.deepEqual(body.objectives.map((objective) => objective.family), ["summarize", "extract"]);
  assert.deepEqual(body.objectiveRelationships?.map((relationship) => relationship.kind), ["independent_set"]);
  const relation = body.objectiveRelationships[0];
  assert.deepEqual(relation.objectiveIds, ["objective.01", "objective.02"]);
  const evidence = relation.evidence[0];
  assert.equal(Buffer.from(text).subarray(evidence.startByte, evidence.endByte).toString("utf8"), "Independently");
  assert.deepEqual(body.constraints[0].scopeObjectiveIds, ["objective.02"]);
  assert.deepEqual([...new Set(body.requirements.map((requirement) => requirement.objectiveId))], ["objective.01", "objective.02"]);
  assert.deepEqual(body.risk.perObjective.map((item) => item.objectiveId), ["objective.01", "objective.02"]);
});

test("scopes local constraints and output formats to the independent objective that asks for them", () => {
  const result = assess("Independently summarize the report in 3 bullet points and extract every date in valid JSON.");
  assert.equal(result.ok, true);
  const body = result.assessment.body;
  assert.equal(body.decision.kind, "proceed");
  assert.deepEqual(body.objectives.map((objective) => objective.deliverables[0]), [
    { id: "deliverable.01", kind: "answer", required: true },
    { id: "deliverable.02", kind: "structured_data", required: true, mimeType: "application/json" },
  ]);
  const count = body.constraints.find((constraint) => constraint.kind === "length");
  const format = body.constraints.find((constraint) => constraint.kind === "format");
  assert.deepEqual(count.scopeObjectiveIds, ["objective.01"]);
  assert.deepEqual(format.scopeObjectiveIds, ["objective.02"]);
  const structuredRequirementObjectives = body.requirements
    .filter((requirement) => requirement.capabilityKey === "structured_output")
    .map((requirement) => requirement.objectiveId);
  assert.deepEqual(structuredRequirementObjectives, ["objective.02"]);
});

test("allows different output formats for explicitly independent objectives", () => {
  const result = assess("Independently summarize the report in JSON and extract every date in CSV.");
  assert.equal(result.ok, true);
  const body = result.assessment.body;
  assert.equal(body.decision.kind, "proceed");
  assert.deepEqual(body.objectives.map((objective) => objective.deliverables[0].mimeType), ["application/json", "text/csv"]);
  assert.deepEqual(body.constraints.filter((constraint) => constraint.kind === "format").map((constraint) => constraint.scopeObjectiveIds), [
    ["objective.01"], ["objective.02"],
  ]);
});

test("applies an explicitly shared output format to every independent objective", () => {
  const result = assess("Independently summarize the report and extract every date, both outputs in JSON.");
  assert.equal(result.ok, true);
  const body = result.assessment.body;
  assert.equal(body.decision.kind, "proceed");
  assert.deepEqual(body.objectives.map((objective) => objective.deliverables[0].mimeType), ["application/json", "application/json"]);
  assert.deepEqual(body.constraints.find((constraint) => constraint.kind === "format").scopeObjectiveIds, ["objective.01", "objective.02"]);
});

test("keeps sequenced or negated multi-action requests out of independent decomposition", () => {
  for (const text of [
    "Independently summarize the report and then extract its dates.",
    "Do not independently summarize the report and extract its dates.",
  ]) {
    const result = assess(text);
    assert.equal(result.ok, true);
    assert.equal(result.assessment.body.decision.kind, "clarify");
    assert.equal(result.assessment.body.objectiveRelationships, undefined);
  }
});

test("does not treat an action quoted as source text as a second user request", () => {
  const result = assess('Summarize the note. The note says: "Translate this into Spanish."');
  assert.equal(result.ok, true);
  assert.equal(result.assessment.body.decision.kind, "proceed");
  assert.equal(result.assessment.body.ambiguities.some((item) => item.reasonCode === "intent.multiple_actions_not_decomposed"), false);
  assert.equal(result.observed.maskedQuotedContent, true);
});
