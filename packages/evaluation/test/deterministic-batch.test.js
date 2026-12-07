import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { digestJson } from "@noitra/admission";
import {
  evaluateDeterministicGateBatchV1,
  sealEvaluationGatePolicyV1,
} from "../dist/index.js";

const ids = {
  run: "00000000-0000-4000-8000-000000000001",
  lane: "00000000-0000-4000-8000-000000000002",
};
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

function boundedCountCase({ bytes = Buffer.from("Noitra", "utf8"), minimum = 1, maximum = 32 } = {}) {
  const targetDigest = digest(bytes);
  const scopeDigest = "1".repeat(64);
  const config = {
    schemaVersion: 1,
    kind: "bounded_count",
    predicateRevision: "bounded_count.v1",
    unit: "unicode_scalars",
    minimum,
    maximum,
  };
  const definition = {
    gateId: "gate.output_length",
    gateRevision: "v1",
    obligationIds: ["obligation.output_length"],
    targetKind: "artifact",
    classification: "mandatory",
    conditionalActivationPredicateDigest: null,
    acceptancePredicate: {
      kind: "bounded_count",
      revision: config.predicateRevision,
      configDigest: digestJson(config),
    },
    eligibleVerifierIds: ["verifier.bounded_count"],
    independencePolicyRevision: null,
    requiredSourceScopeDigest: scopeDigest,
    resourceLimits: {
      maxWallMs: 1000,
      maxInputBytes: 4096,
      maxOutputBytes: 4096,
      maxAttempts: 1,
      maxCostMicrosUsd: "0",
    },
    failureSemantics: {
      missingEvidence: "insufficient_evidence",
      timeout: "insufficient_evidence",
      malformedVerifierResult: "insufficient_evidence",
    },
  };
  const policy = sealEvaluationGatePolicyV1({
    schemaVersion: 1,
    evaluationPolicyRevision: "evaluation.policy.v1",
    rubricDigest: "2".repeat(64),
    definitions: [definition],
  });
  assert.ok(policy);

  return {
    bytes,
    request: {
      schemaVersion: 1,
      policy,
      runId: ids.run,
      laneId: ids.lane,
      stageGeneration: 1,
      candidateManifestDigest: "3".repeat(64),
      subjectManifestDigest: "4".repeat(64),
      intakeDigest: "5".repeat(64),
      rubricDigest: policy.rubricDigest,
      scopeDigest,
      gates: [{
        gateId: definition.gateId,
        gateRevision: definition.gateRevision,
        obligationIds: definition.obligationIds,
        targetArtifactDigest: targetDigest,
        verifierRevision: "verifier.revision.v1",
        independencePolicyRevision: null,
        mandatory: true,
        applicability: "applicable",
        applicabilityEvidenceDigest: null,
      }],
      predicateConfigs: [{ gateId: definition.gateId, config }],
      verifierIds: [{ gateId: definition.gateId, verifierId: "verifier.bounded_count" }],
    },
  };
}

function coverageSetCase({ itemIds = ["obligation.a", "obligation.b"], requiredItemIds = ["obligation.a", "obligation.b"] } = {}) {
  const bytes = Buffer.from(JSON.stringify(itemIds), "utf8");
  const targetDigest = digest(bytes);
  const scopeDigest = "1".repeat(64);
  const config = { schemaVersion: 1, kind: "coverage_set", predicateRevision: "coverage_set.v1", requiredItemIds };
  const definition = {
    gateId: "gate.required_items",
    gateRevision: "v1",
    obligationIds: ["obligation.required_items"],
    targetKind: "artifact",
    classification: "mandatory",
    conditionalActivationPredicateDigest: null,
    acceptancePredicate: { kind: "coverage_set", revision: config.predicateRevision, configDigest: digestJson(config) },
    eligibleVerifierIds: ["verifier.coverage_set"],
    independencePolicyRevision: null,
    requiredSourceScopeDigest: scopeDigest,
    resourceLimits: { maxWallMs: 1000, maxInputBytes: 4096, maxOutputBytes: 4096, maxAttempts: 1, maxCostMicrosUsd: "0" },
    failureSemantics: { missingEvidence: "insufficient_evidence", timeout: "insufficient_evidence", malformedVerifierResult: "insufficient_evidence" },
  };
  const policy = sealEvaluationGatePolicyV1({ schemaVersion: 1,
    evaluationPolicyRevision: "evaluation.policy.v1", rubricDigest: "2".repeat(64), definitions: [definition] });
  assert.ok(policy);
  return {
    bytes,
    request: {
      schemaVersion: 1, policy, runId: ids.run, laneId: ids.lane, stageGeneration: 1,
      candidateManifestDigest: "3".repeat(64), subjectManifestDigest: "4".repeat(64),
      intakeDigest: "5".repeat(64), rubricDigest: policy.rubricDigest, scopeDigest,
      gates: [{ gateId: definition.gateId, gateRevision: definition.gateRevision,
        obligationIds: definition.obligationIds, targetArtifactDigest: targetDigest,
        verifierRevision: "verifier.revision.v1", independencePolicyRevision: null, mandatory: true,
        applicability: "applicable", applicabilityEvidenceDigest: null }],
      predicateConfigs: [{ gateId: definition.gateId, config }],
      verifierIds: [{ gateId: definition.gateId, verifierId: "verifier.coverage_set" }],
    },
  };
}

test("records a mandatory deterministic result against the exact authorized bytes", async () => {
  const fixture = boundedCountCase();
  const result = await evaluateDeterministicGateBatchV1(fixture.request, {
    readAuthorizedTargetBytes: async (gate) => {
      assert.equal(gate.targetArtifactDigest, digest(fixture.bytes));
      return fixture.bytes;
    },
  });

  assert.equal(result.status, "evaluated");
  assert.deepEqual(result.outcomes, [{
    gateId: "gate.output_length",
    status: "recorded",
    receiptDigest: result.assessmentInput.receipts[0].digest,
    verdict: "pass",
  }]);
  assert.equal(result.assessment.overall, "all_pass");
  assert.equal(result.assessmentInput.receipts[0].body.targetArtifactDigest, digest(fixture.bytes));
});

test("records a failed predicate without converting it into missing evidence", async () => {
  const fixture = boundedCountCase({ minimum: 20, maximum: 32 });
  const result = await evaluateDeterministicGateBatchV1(fixture.request, {
    readAuthorizedTargetBytes: async () => fixture.bytes,
  });

  assert.equal(result.status, "evaluated");
  assert.equal(result.outcomes[0].status, "recorded");
  assert.equal(result.outcomes[0].verdict, "fail");
  assert.equal(result.assessment.overall, "failed");
});

test("keeps the assessment incomplete when the authorized artifact is unavailable", async () => {
  const fixture = boundedCountCase();
  const result = await evaluateDeterministicGateBatchV1(fixture.request, {
    readAuthorizedTargetBytes: async () => null,
  });

  assert.equal(result.status, "evaluated");
  assert.deepEqual(result.outcomes, [{
    gateId: "gate.output_length",
    status: "unavailable",
    reason: "TARGET_BYTES_UNAVAILABLE",
  }]);
  assert.equal(result.assessment.overall, "incomplete");
  assert.equal(result.assessmentInput.receipts.length, 0);
});

test("rejects a target whose supplied bytes do not match the frozen artifact digest", async () => {
  const fixture = boundedCountCase();
  const result = await evaluateDeterministicGateBatchV1(fixture.request, {
    readAuthorizedTargetBytes: async () => Buffer.from("different bytes", "utf8"),
  });

  assert.equal(result.status, "evaluated");
  assert.equal(result.outcomes[0].status, "unavailable");
  assert.equal(result.outcomes[0].reason, "OBSERVATION_TARGET_MISMATCH");
  assert.equal(result.assessment.overall, "incomplete");
});

test("rejects an altered policy digest before reading any artifact", async () => {
  const fixture = boundedCountCase();
  const request = {
    ...fixture.request,
    policy: { ...fixture.request.policy, digest: "f".repeat(64) },
  };
  let reads = 0;
  const result = await evaluateDeterministicGateBatchV1(request, {
    readAuthorizedTargetBytes: async () => { reads += 1; return fixture.bytes; },
  });

  assert.deepEqual(result, { status: "invalid", reason: "POLICY_INVALID" });
  assert.equal(reads, 0);
});

test("records a passing coverage set only for a canonical ordered ID array bound to the candidate", async () => {
  const fixture = coverageSetCase();
  const result = await evaluateDeterministicGateBatchV1(fixture.request, {
    readAuthorizedTargetBytes: async (gate) => {
      assert.equal(gate.targetArtifactDigest, digest(fixture.bytes));
      return fixture.bytes;
    },
  });

  assert.equal(result.status, "evaluated");
  assert.equal(result.assessment.overall, "all_pass");
  assert.equal(result.assessmentInput.receipts[0].body.verdict, "pass");
  assert.ok(result.assessmentInput.receipts[0].body.evidenceRefs.includes(digest(fixture.bytes)));
});

test("records missing required IDs as a failed coverage gate", async () => {
  const fixture = coverageSetCase({ itemIds: ["obligation.a"], requiredItemIds: ["obligation.a", "obligation.b"] });
  const result = await evaluateDeterministicGateBatchV1(fixture.request, {
    readAuthorizedTargetBytes: async () => fixture.bytes,
  });

  assert.equal(result.status, "evaluated");
  assert.equal(result.assessment.overall, "failed");
  assert.equal(result.assessmentInput.receipts[0].body.verdict, "fail");
  assert.deepEqual(result.assessmentInput.receipts[0].body.reasonCodes, ["COVERAGE_INCOMPLETE"]);
});

test("withholds malformed or noncanonical coverage artifacts as insufficient evidence", async () => {
  const fixture = coverageSetCase({ itemIds: ["obligation.b", "obligation.a"] });
  const result = await evaluateDeterministicGateBatchV1(fixture.request, {
    readAuthorizedTargetBytes: async () => fixture.bytes,
  });

  assert.equal(result.status, "evaluated");
  assert.deepEqual(result.outcomes, [{ gateId: "gate.required_items", status: "unavailable", reason: "TARGET_JSON_INVALID" }]);
  assert.equal(result.assessment.overall, "incomplete");
});
