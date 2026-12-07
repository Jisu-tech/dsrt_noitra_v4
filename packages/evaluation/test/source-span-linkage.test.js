import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { canonicalJson, digestJson } from "@noitra/admission";
import { verifyExactSourceSpanLinkageV1, evaluateDeterministicGateBatchV1, sealEvaluationGatePolicyV1 } from "../dist/index.js";

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const sourceText = "Total: ₹42. The invoice is unpaid.";
const sourceBytes = Buffer.from(sourceText, "utf8");
const fragmentId = "fragment.invoice.1";
const sourceVersionId = "source.invoice.v1";
const quote = "₹42";
const startByte = Buffer.byteLength(sourceText.slice(0, sourceText.indexOf(quote)), "utf8");
const endByte = startByte + Buffer.byteLength(quote, "utf8");
const sourceStartByte = 128;
const source = (bytes = sourceBytes) => ({ fragmentId, sourceVersionId, representationId: "representation.invoice.v1",
  representationDigest: "a".repeat(64), fragmentDigest: digest(bytes), sourceStartByte,
  sourceEndByte: sourceStartByte + bytes.byteLength, bytes });

function candidateBytes(quoteValue = quote, fragment = fragmentId, start = startByte, end = endByte) {
  return Buffer.from(canonicalJson({ schemaVersion: 1, claims: [{ claimId: "claim.amount",
    text: "The invoice total is ₹42.", evidence: [{ fragmentId: fragment, startByte: start, endByte: end, quote: quoteValue }] }] }), "utf8");
}

function extractiveCandidateBytes(text = quote, fragment = fragmentId, start = startByte, end = endByte) {
  return Buffer.from(canonicalJson({ schemaVersion: 1, kind: "noitra.extractive-answer.v1", excerpts: [{
    excerptId: "excerpt.amount", fragmentId: fragment, startByte: start, endByte: end, text,
  }] }), "utf8");
}

test("confirms an exact quote and binds fragment and source offsets", () => {
  const bytes = candidateBytes();
  const result = verifyExactSourceSpanLinkageV1({ candidateBytes: bytes, authorizedFragments: [source()] });
  assert.equal(result.status, "evaluated");
  assert.equal(result.overall, "all_linked");
  assert.equal(result.interpretation, "exact_source_span_linkage_only");
  assert.equal(result.candidateDigest, digest(bytes));
  assert.equal(result.claims[0].links[0].verdict, "exact_match");
  assert.equal(result.claims[0].links[0].sourceStartByte, sourceStartByte);
  assert.equal(result.claims[0].links[0].sourceEndByte, sourceStartByte + sourceBytes.byteLength);
});

test("verifies extractive-answer excerpts against exact UTF-8 source bytes", () => {
  const bytes = extractiveCandidateBytes();
  const result = verifyExactSourceSpanLinkageV1({ candidateBytes: bytes, authorizedFragments: [source()] });
  assert.equal(result.status, "evaluated");
  assert.equal(result.candidateFormat, "noitra.extractive-answer.v1");
  assert.equal(result.overall, "all_linked");
  assert.equal(result.claims[0].claimId, "excerpt.amount");
  assert.equal(result.claims[0].links[0].verdict, "exact_match");
  const mismatch = verifyExactSourceSpanLinkageV1({ candidateBytes: extractiveCandidateBytes("wrong"), authorizedFragments: [source()] });
  assert.equal(mismatch.status, "evaluated");
  assert.equal(mismatch.overall, "unlinked_evidence");
});

test("reports quote, payload-digest, and missing-fragment failures explicitly", () => {
  const quoteMismatch = verifyExactSourceSpanLinkageV1({ candidateBytes: candidateBytes("unpaid"), authorizedFragments: [source()] });
  assert.equal(quoteMismatch.claims[0].links[0].verdict, "quote_mismatch");
  const tamperedDigestSource = { ...source(), fragmentDigest: "0".repeat(64) };
  const digestMismatch = verifyExactSourceSpanLinkageV1({ candidateBytes: candidateBytes(), authorizedFragments: [tamperedDigestSource] });
  assert.equal(digestMismatch.claims[0].links[0].verdict, "fragment_digest_mismatch");
  const missing = verifyExactSourceSpanLinkageV1({ candidateBytes: candidateBytes(quote, "fragment.missing"), authorizedFragments: [source()] });
  assert.equal(missing.claims[0].links[0].verdict, "fragment_missing");
});

test("rejects noncanonical candidate bytes and UTF-8 codepoint-splitting spans", () => {
  const canonical = candidateBytes();
  const noncanonical = Buffer.from(` ${canonical.toString("utf8")}`, "utf8");
  const result = verifyExactSourceSpanLinkageV1({ candidateBytes: noncanonical, authorizedFragments: [source()] });
  assert.equal(result.status, "unavailable");
  assert.equal(result.reason, "CANDIDATE_NOT_CANONICAL_JSON");
  const split = verifyExactSourceSpanLinkageV1({ candidateBytes: candidateBytes(quote.slice(1), fragmentId, startByte + 1, endByte),
    authorizedFragments: [source()] });
  assert.equal(split.status, "evaluated");
  assert.equal(split.claims[0].links[0].verdict, "span_invalid");
});

test("records a source-linkage result as a gate pass only for exact scoped fragments", async () => {
  const bytes = candidateBytes();
  const config = { schemaVersion: 1, kind: "source_span_linkage", predicateRevision: "source_span_linkage.v1",
    candidateFormat: "noitra.claims.v1", requireEveryClaimLinked: true };
  const scopeDigest = "1".repeat(64);
  const definition = { gateId: "gate.citations", gateRevision: "v1", obligationIds: ["obligation.citations"],
    targetKind: "source_span", classification: "mandatory", conditionalActivationPredicateDigest: null,
    acceptancePredicate: { kind: config.kind, revision: config.predicateRevision, configDigest: digestJson(config) },
    eligibleVerifierIds: ["verifier.source_span"], independencePolicyRevision: null, requiredSourceScopeDigest: scopeDigest,
    resourceLimits: { maxWallMs: 1000, maxInputBytes: 262144, maxOutputBytes: 262144, maxAttempts: 1, maxCostMicrosUsd: "0" },
    failureSemantics: { missingEvidence: "insufficient_evidence", timeout: "insufficient_evidence", malformedVerifierResult: "insufficient_evidence" } };
  const policy = sealEvaluationGatePolicyV1({ schemaVersion: 1, evaluationPolicyRevision: "evaluation.policy.v1",
    rubricDigest: "2".repeat(64), definitions: [definition] });
  assert.ok(policy);
  const request = { schemaVersion: 1, policy, runId: "00000000-0000-4000-8000-000000000001",
    laneId: "00000000-0000-4000-8000-000000000002", stageGeneration: 1,
    candidateManifestDigest: "3".repeat(64), subjectManifestDigest: "4".repeat(64), intakeDigest: "5".repeat(64),
    rubricDigest: policy.rubricDigest, scopeDigest,
    gates: [{ gateId: definition.gateId, gateRevision: definition.gateRevision, obligationIds: definition.obligationIds,
      targetArtifactDigest: digest(bytes), verifierRevision: "verifier.source_span.v1", independencePolicyRevision: null,
      mandatory: true, applicability: "applicable", applicabilityEvidenceDigest: null }],
    predicateConfigs: [{ gateId: definition.gateId, config }],
    verifierIds: [{ gateId: definition.gateId, verifierId: "verifier.source_span" }] };
  const result = await evaluateDeterministicGateBatchV1(request, {
    readAuthorizedTargetBytes: async () => bytes,
    readAuthorizedEvidenceFragments: async () => [source()],
  });
  assert.equal(result.status, "evaluated");
  assert.equal(result.assessment.overall, "all_pass");
  assert.equal(result.outcomes[0].verdict, "pass");
  const failed = await evaluateDeterministicGateBatchV1(request, {
    readAuthorizedTargetBytes: async () => bytes,
    readAuthorizedEvidenceFragments: async () => [source(Buffer.from("tampered"))],
  });
  assert.equal(failed.status, "evaluated");
  assert.equal(failed.assessment.overall, "failed");
  assert.equal(failed.outcomes[0].verdict, "fail");
});

test("binds linkage result digest to the exact reported findings", () => {
  const result = verifyExactSourceSpanLinkageV1({ candidateBytes: candidateBytes(), authorizedFragments: [source()] });
  assert.equal(result.status, "evaluated");
  const { digest: resultDigest, ...body } = result;
  assert.equal(resultDigest, digestJson(body));
});
