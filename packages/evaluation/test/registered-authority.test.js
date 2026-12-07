import assert from "node:assert/strict";
import test from "node:test";
import { digestJson } from "@noitra/admission";
import {
  readRegisteredEvaluationGatePolicyV1,
  readRegisteredEvaluationPredicateConfigsV1,
  sealEvaluationGatePolicyV1,
} from "../dist/index.js";

const config = {
  schemaVersion: 1,
  kind: "bounded_count",
  predicateRevision: "bounded_count.v1",
  unit: "unicode_scalars",
  minimum: 1,
  maximum: 80,
};
const rubricDigest = "2".repeat(64);
const scopeDigest = "3".repeat(64);
const gateDefinition = {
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
  eligibleVerifierIds: ["verifier.baseline"],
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
  rubricDigest,
  definitions: [gateDefinition],
});
assert.ok(policy);
const policyBody = { ...policy };
delete policyBody.digest;
const checkedAtUtc = "2026-12-03T12:00:00.000Z";

test("reads an exact immutable registered gate policy and verifies its digest", async () => {
  let query;
  const result = await readRegisteredEvaluationGatePolicyV1({
    query: async (sql, values) => {
      query = { sql, values };
      return { rows: [{ policy: {
        schemaVersion: 1,
        evaluationPolicyRevision: policy.evaluationPolicyRevision,
        rubricDigest,
        policyDigest: policy.digest,
        policyBody,
        checkedAtUtc,
      } }] };
    },
    evaluationPolicyRevision: policy.evaluationPolicyRevision,
    rubricDigest,
  });

  assert.deepEqual(query, {
    sql: "select private.read_evaluation_gate_policy($1::text,$2::text) as policy",
    values: [policy.evaluationPolicyRevision, rubricDigest],
  });
  assert.deepEqual(result, { ok: true, policy, checkedAtUtc });
});

test("withholds malformed or mismatched gate policy projections", async () => {
  for (const projection of [
    null,
    { schemaVersion: 1, evaluationPolicyRevision: "other.policy.v1", rubricDigest,
      policyDigest: policy.digest, policyBody, checkedAtUtc },
    { schemaVersion: 1, evaluationPolicyRevision: policy.evaluationPolicyRevision, rubricDigest,
      policyDigest: "9".repeat(64), policyBody, checkedAtUtc },
  ]) {
    const result = await readRegisteredEvaluationGatePolicyV1({
      query: async () => ({ rows: [{ policy: projection }] }),
      evaluationPolicyRevision: policy.evaluationPolicyRevision,
      rubricDigest,
    });
    assert.equal(result.ok, false);
  }
});

test("reads only the requested complete predicate config set and verifies every digest", async () => {
  let query;
  const result = await readRegisteredEvaluationPredicateConfigsV1({
    query: async (sql, values) => {
      query = { sql, values };
      return { rows: [{ configs: {
        schemaVersion: 1,
        checkedAtUtc,
        configs: [{
          configDigest: digestJson(config),
          predicateKind: config.kind,
          predicateRevision: config.predicateRevision,
          configBody: config,
        }],
      } }] };
    },
    configDigests: [digestJson(config)],
  });

  assert.deepEqual(query, {
    sql: "select private.read_evaluation_predicate_configs_v1($1::text[]) as configs",
    values: [[digestJson(config)]],
  });
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.deepEqual([...result.configs], [[digestJson(config), config]]);
    assert.equal(result.checkedAtUtc, checkedAtUtc);
  }
});

test("reads a registered source-span predicate configuration for extractive candidates", async () => {
  const sourceSpanConfig = {
    schemaVersion: 1,
    kind: "source_span_linkage",
    predicateRevision: "source_span_linkage.v1",
    candidateFormat: "noitra.extractive-answer.v1",
    requireEveryClaimLinked: true,
  };
  const sourceSpanDigest = digestJson(sourceSpanConfig);
  const result = await readRegisteredEvaluationPredicateConfigsV1({
    query: async () => ({ rows: [{ configs: {
      schemaVersion: 1,
      checkedAtUtc,
      configs: [{ configDigest: sourceSpanDigest, predicateKind: sourceSpanConfig.kind,
        predicateRevision: sourceSpanConfig.predicateRevision, configBody: sourceSpanConfig }],
    } }] }),
    configDigests: [sourceSpanDigest],
  });
  assert.equal(result.ok, true);
  if (result.ok) assert.deepEqual([...result.configs], [[sourceSpanDigest, sourceSpanConfig]]);
});

test("rejects reordered, duplicate, incomplete, or digest-altered predicate configs", async () => {
  let queryCount = 0;
  const query = async () => {
    queryCount += 1;
    return { rows: [{ configs: {
      schemaVersion: 1,
      checkedAtUtc,
      configs: [{ configDigest: digestJson(config), predicateKind: config.kind,
        predicateRevision: config.predicateRevision, configBody: { ...config, maximum: 81 } }],
    } }] };
  };
  assert.deepEqual(await readRegisteredEvaluationPredicateConfigsV1({ query, configDigests: ["9".repeat(64), "1".repeat(64)] }),
    { ok: false, reason: "REQUEST_INVALID" });
  assert.deepEqual(await readRegisteredEvaluationPredicateConfigsV1({ query, configDigests: [digestJson(config), digestJson(config)] }),
    { ok: false, reason: "REQUEST_INVALID" });
  assert.deepEqual(await readRegisteredEvaluationPredicateConfigsV1({ query, configDigests: [digestJson(config)] }),
    { ok: false, reason: "CONFIG_SET_INVALID" });
  assert.equal(queryCount, 1);
});
