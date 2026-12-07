import assert from "node:assert/strict";
import test from "node:test";
import { analyzeRegisteredGuardrailsV1, digestRegisteredGuardrailSetV1, verifyRegisteredGuardrailsV1 } from "../dist/index.js";

const digest = (value) => value.repeat(64);

function registration(findings) {
  const value = {
    schemaVersion: 1,
    studyId: "d914ea33-9a61-46a1-8f41-16554ea3122c",
    claimSlotId: "claim.demo.quality",
    manifestDigest: digest("1"),
    registrationDigest: digest("0"),
    familyClaimCount: 1,
    requirements: [{
      gateId: "gate.quality",
      populationDigest: digest("2"),
      boundSide: "lower",
      threshold: 0.5,
      strict: true,
      alpha: 0.05,
      minimumIndependentUnitCount: 10,
      boundMethodRevision: "paired.bootstrap.v1",
    }],
    findings,
  };
  const registrationDigest = digestRegisteredGuardrailSetV1(value);
  assert.ok(registrationDigest);
  return { ...value, registrationDigest };
}

test("registered guardrails pass only when authenticated summaries clear strict boundaries", () => {
  const input = registration([{
    gateId: "gate.quality", populationDigest: digest("2"), evidenceDigest: digest("3"),
    independentUnitCount: 20, boundMethodRevision: "paired.bootstrap.v1", alpha: 0.05,
    status: "measured", lowerBound: 0.51, upperBound: 0.72,
  }]);
  const result = analyzeRegisteredGuardrailsV1(input);
  assert.equal(result?.decision, "PASS");
  assert.equal(result?.findings[0]?.decision, "PASS");
  assert.equal(verifyRegisteredGuardrailsV1(input, result), true);
});

test("a missing registered gate stays inconclusive and cannot be omitted from the result", () => {
  const input = registration([]);
  const result = analyzeRegisteredGuardrailsV1(input);
  assert.equal(result?.decision, "INCONCLUSIVE");
  assert.equal(result?.findings[0]?.reasonCode, "EVIDENCE_UNRESOLVED");
});

test("a confidence bound on a strict threshold is inconclusive, not a pass", () => {
  const input = registration([{
    gateId: "gate.quality", populationDigest: digest("2"), evidenceDigest: digest("3"),
    independentUnitCount: 20, boundMethodRevision: "paired.bootstrap.v1", alpha: 0.05,
    status: "measured", lowerBound: 0.5, upperBound: 0.6,
  }]);
  const result = analyzeRegisteredGuardrailsV1(input);
  assert.equal(result?.decision, "INCONCLUSIVE");
  assert.equal(result?.findings[0]?.reasonCode, "BOUNDARY_NOT_ESTABLISHED");
});

test("a result cannot be replayed against a different frozen registration", () => {
  const input = registration([{
    gateId: "gate.quality", populationDigest: digest("2"), evidenceDigest: digest("3"),
    independentUnitCount: 20, boundMethodRevision: "paired.bootstrap.v1", alpha: 0.05,
    status: "measured", lowerBound: 0.51, upperBound: 0.72,
  }]);
  const result = analyzeRegisteredGuardrailsV1(input);
  assert.ok(result);
  const changed = { ...input, manifestDigest: digest("4") };
  assert.equal(verifyRegisteredGuardrailsV1(changed, result), false);
});
