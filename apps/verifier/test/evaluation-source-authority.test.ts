import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { digestJson } from "@noitra/admission";
import { assessEvaluationGateReceiptsV1, sealEvaluationGatePolicyV1 } from "@noitra/evaluation";
import { readAuthorizedEvaluationSourceV1 } from "../src/evaluation-source-authority.js";
import { readSettledEvaluationCandidateBytesV1 } from "../src/evaluation-candidate-bytes.js";
import { readAuthorizedEvaluationCandidateV1 } from "../src/evaluation-candidate-read.js";
import { evaluateAuthorizedCandidateDeterministicallyV1 } from "../src/evaluation-deterministic-runner.js";

const validIds = {
  workspaceId: "00000000-0000-4000-8000-000000000010",
  attemptId: "00000000-0000-4000-8000-000000000011",
  evaluationId: "00000000-0000-4000-8000-000000000012",
};
const dig = (n: string) => n.repeat(64);
const intakeDigest = dig("1");
const scopeDigest = dig("2");
const rubricDigest = dig("3");
const config = { schemaVersion: 1 as const, kind: "bounded_count" as const,
  predicateRevision: "bounded_count.v1", unit: "unicode_scalars" as const, minimum: 1, maximum: 80 };
const definition = {
  gateId: "gate.output_length", gateRevision: "v1", obligationIds: ["obligation.output_length"],
  targetKind: "artifact" as const, classification: "mandatory" as const,
  conditionalActivationPredicateDigest: null,
  acceptancePredicate: { kind: "bounded_count" as const, revision: config.predicateRevision, configDigest: digestJson(config) },
  eligibleVerifierIds: ["verifier.baseline"], independencePolicyRevision: null,
  requiredSourceScopeDigest: scopeDigest,
  resourceLimits: { maxWallMs: 1000, maxInputBytes: 4096, maxOutputBytes: 4096, maxAttempts: 1, maxCostMicrosUsd: "0" },
  failureSemantics: { missingEvidence: "insufficient_evidence" as const, timeout: "insufficient_evidence" as const,
    malformedVerifierResult: "insufficient_evidence" as const },
};
const policy = sealEvaluationGatePolicyV1({ schemaVersion: 1, evaluationPolicyRevision: "evaluation.policy.v1",
  rubricDigest, definitions: [definition] })!;
const gate = {
  gateId: definition.gateId, gateRevision: definition.gateRevision, obligationIds: definition.obligationIds,
  targetArtifactDigest: dig("4"), verifierRevision: "verifier.bounded_count.v1",
  independencePolicyRevision: null, mandatory: true, applicability: "applicable" as const,
  applicabilityEvidenceDigest: null,
};
const assessmentInput = {
  schemaVersion: 1 as const, runId: "00000000-0000-4000-8000-000000000001",
  laneId: "00000000-0000-4000-8000-000000000002", stageGeneration: 1,
  candidateManifestDigest: dig("5"), subjectManifestDigest: dig("6"), intakeDigest, rubricDigest, scopeDigest,
  evaluationPolicyRevision: policy.evaluationPolicyRevision, gates: [gate], receipts: [],
};
const requestProofBody = {
  schemaVersion: 1 as const, workspaceId: validIds.workspaceId, runId: assessmentInput.runId,
  laneId: assessmentInput.laneId, attemptId: validIds.attemptId, nodeId: "generate.01", bindingGeneration: 1,
  attemptOrdinal: 1, adapterRevision: "openai.responses.v1", providerId: "00000000-0000-4000-8000-000000000021",
  modelIdentityId: "00000000-0000-4000-8000-000000000022", requestedModelId: "model.test",
  operation: "openai.responses", dataPolicyDigest: dig("1"), dataClassificationDigest: dig("2"),
  requiredDataClasses: ["workspace_private"], endpointConfigDigest: dig("3"), deploymentRevisionId: "00000000-0000-4000-8000-000000000023",
  routeBindingDigest: dig("9"), credentialSourceKind: "byok_entitlement" as const, credentialEpoch: null,
  requestPayloadDigest: dig("4"), requestPayloadBytes: 1, maxRequestPayloadBytes: 1,
  inputTokenUpperBound: 1, maxInputTokens: 1, reservedOutputTokens: 1, maxOutputTokens: 1, contextWindowTokens: 2,
  tokenCountMethod: "certified_upper_bound" as const, tokenCountMethodRevision: "token-count.v1",
  tokenizerRevision: null, tokenCountEvidenceDigest: dig("5"), outputSchemaDigest: null,
  outputSchemaValidatorRevision: null, allowedOutputBytes: 128, allowedOutputTokens: 1,
  deadlineUtc: "2026-12-03T13:00:00.000Z", createdAtUtc: "2026-12-03T12:00:00.000Z",
};
const requestProof = { ...requestProofBody, digest: digestJson(requestProofBody) };
const candidateManifestBody = {
  schemaVersion: 1 as const, artifactId: "00000000-0000-4000-8000-000000000024",
  objectRef: "00000000-0000-4000-8000-000000000025", workspaceId: validIds.workspaceId,
  runId: assessmentInput.runId, laneId: assessmentInput.laneId, attemptId: validIds.attemptId,
  nodeId: "generate.01", bindingGeneration: 1, requestProofDigest: requestProof.digest, finish: "complete" as const,
  observedModels: ["model.test"], contentSha256: createHash("sha256").update("candidate!!").digest("hex"), byteLength: 11,
  declaredMediaType: "text/plain" as const, schemaValidation: null,
};
const candidateManifest = { schemaVersion: 1 as const, body: candidateManifestBody, digest: digestJson(candidateManifestBody) };
assessmentInput.candidateManifestDigest = candidateManifest.digest;
const planBody = {
  schemaVersion: 1 as const, mode: "work" as const, lane: "noitra" as const, intakeDigest,
  assessmentDigest: dig("7"), contextPackDigest: dig("8"), scopeDigest, policyRevision: "policy.v1",
  recipeCatalogRevision: "recipes.v1", recipeRevision: "direct.v1", templateId: "direct", templateRevision: "1",
  strategy: "direct" as const,
  nodes: [
    { id: "generate.01", kind: "generate" as const, recipeStepRef: "direct.v1@generate",
      objectiveIds: ["objective.answer"], deliverableIds: ["deliverable.answer"], dependsOn: [],
      inputs: [{ kind: "task" as const, intakeDigest }], outputs: [{ port: "answer", schemaRef: "text.v1" }],
      capabilityRequirementIds: [], requiredGateIds: [],
      limits: { maxMaterializedBytes: 4096, maxOutputTokens: 1024, maxDispatches: 1, maxAttempts: 1, maxWallMs: 30000 }, required: true },
    { id: "verify.01", kind: "verify" as const, recipeStepRef: "direct.v1@verify",
      objectiveIds: ["objective.answer"], deliverableIds: ["deliverable.answer"], dependsOn: ["generate.01"],
      inputs: [{ kind: "edge" as const, producerId: "generate.01", port: "answer", schemaRef: "text.v1" }],
      outputs: [{ port: "receipt", schemaRef: "verification.receipt.v1" }],
      capabilityRequirementIds: [], requiredGateIds: [definition.gateId],
      limits: { maxMaterializedBytes: 4096, maxOutputTokens: 0, maxDispatches: 0, maxAttempts: 1, maxWallMs: 30000 }, required: true },
  ],
  finalPorts: [{ deliverableId: "deliverable.answer", nodeId: "generate.01", port: "answer" }],
  mandatoryChecks: [{ gateId: definition.gateId, nodeId: "verify.01", targetIds: ["generate.01"] }],
  evaluationProfile: { evaluationPolicyRevision: policy.evaluationPolicyRevision,
    rubricDigest: policy.rubricDigest, policyDigest: policy.digest,
    gates: [{ gateId: definition.gateId, verifierId: "verifier.baseline",
      verifierRevision: gate.verifierRevision, objectiveIds: ["objective.answer"] }] },
  continuedObjectiveIds: ["objective.answer"], omittedObjectiveIds: [],
};
const planCandidate = { schemaVersion: 1 as const, digest: digestJson(planBody), body: planBody,
  resourceUpperBound: { maxMaterializedBytes: 4096, maxOutputTokens: 1024, maxDispatchAttempts: 1, maxWallMs: 30000 } };
const assessmentResult = assessEvaluationGateReceiptsV1(assessmentInput)!;
const source = {
  schemaVersion: 1, ...validIds, requestProof, candidateManifest,
  routeBindingId: "00000000-0000-4000-8000-000000000013",
  routeBindingDigest: dig("9"), routeDecisionId: "00000000-0000-4000-8000-000000000014",
  routeDecisionDigest: dig("a"), planCandidate, evaluationInput: assessmentInput, evaluationResult: assessmentResult,
  evaluationInputDigest: digestJson(assessmentInput), evaluationResultDigest: digestJson(assessmentResult),
};

test("rejects malformed source identifiers before issuing a database query", async () => {
  let queried = false;
  const result = await readAuthorizedEvaluationSourceV1({
    ...validIds,
    workspaceId: "not-a-workspace",
    query: async () => { queried = true; return { rows: [] }; },
  });
  assert.deepEqual(result, { ok: false, reason: "INPUT_INVALID" });
  assert.equal(queried, false);
});

test("fails closed when the database cannot return the settled source projection", async () => {
  const calls: Array<{ sql: string; values: readonly unknown[] }> = [];
  const result = await readAuthorizedEvaluationSourceV1({
    ...validIds,
    query: async (sql, values) => {
      calls.push({ sql, values });
      throw new Error("database detail must not escape");
    },
  });
  assert.deepEqual(result, { ok: false, reason: "SOURCE_UNAVAILABLE" });
  assert.deepEqual(calls, [{
    sql: "select private.read_evaluation_deliverable_sources_v1($1::uuid,$2::uuid,$3::uuid) as source",
    values: [validIds.workspaceId, validIds.attemptId, validIds.evaluationId],
  }]);
});

test("rejects an unbound source projection before reading policy or predicate authority", async () => {
  let calls = 0;
  const result = await readAuthorizedEvaluationSourceV1({
    ...validIds,
    query: async () => {
      calls += 1;
      return { rows: [{ source: { schemaVersion: 1, workspaceId: "00000000-0000-4000-8000-000000000099" } }] };
    },
  });
  assert.deepEqual(result, { ok: false, reason: "SOURCE_INVALID" });
  assert.equal(calls, 1);
});

test("binds a settled source to the complete registered gate set and verifier plan node", async () => {
  const statements: string[] = [];
  const result = await readAuthorizedEvaluationSourceV1({
    ...validIds,
    query: async (sql) => {
      statements.push(sql);
      return { rows: [sql.includes("read_evaluation_verifier_revision_bindings_v1")
        ? { bindings: { schemaVersion: 1, bindings: [{ verifierId: "verifier.baseline",
          verifierRevision: "verifier.bounded_count.v1" }] } } : { source }] };
    },
    readers: {
      readRegisteredEvaluationGatePolicyV1: async () => ({ ok: true, policy,
        checkedAtUtc: "2026-12-03T12:00:00.000Z" }),
      readRegisteredEvaluationPredicateConfigsV1: async ({ configDigests }) => ({ ok: true,
        configs: new Map(configDigests.map((item) => [item, config])), checkedAtUtc: "2026-12-03T12:00:00.000Z" }),
    } as never,
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.interpretation, "source_policy_candidate_manifest_and_verifier_revision_binding_only");
  assert.equal(result.source.candidateManifest.digest, candidateManifest.digest);
  assert.equal(result.source.requestProof.digest, requestProof.digest);
  assert.equal(result.policyDigest, policy.digest);
  assert.deepEqual(result.configDigests, [digestJson(config)]);
  assert.equal(statements.length, 2);
});

test("rejects a policy gate whose verifier revision is not registered to any eligible verifier", async () => {
  const result = await readAuthorizedEvaluationSourceV1({
    ...validIds,
    query: async (sql) => ({ rows: [sql.includes("read_evaluation_verifier_revision_bindings_v1")
      ? { bindings: { schemaVersion: 1, bindings: [] } } : { source }] }),
    readers: {
      readRegisteredEvaluationGatePolicyV1: async () => ({ ok: true, policy,
        checkedAtUtc: "2026-12-03T12:00:00.000Z" }),
      readRegisteredEvaluationPredicateConfigsV1: async ({ configDigests }) => ({ ok: true,
        configs: new Map(configDigests.map((item) => [item, config])), checkedAtUtc: "2026-12-03T12:00:00.000Z" }),
    } as never,
  });
  assert.deepEqual(result, { ok: false, reason: "POLICY_INVALID" });
});

test("rejects candidate material that is not bound to the settled attempt and evaluation", async () => {
  const mismatched = { ...source, candidateManifest: { ...candidateManifest,
    body: { ...candidateManifest.body, attemptId: "00000000-0000-4000-8000-000000000099" } } };
  const result = await readAuthorizedEvaluationSourceV1({
    ...validIds,
    query: async () => ({ rows: [{ source: mismatched }] }),
    readers: {
      readRegisteredEvaluationGatePolicyV1: async () => ({ ok: true, policy,
        checkedAtUtc: "2026-12-03T12:00:00.000Z" }),
      readRegisteredEvaluationPredicateConfigsV1: async ({ configDigests }) => ({ ok: true,
        configs: new Map(configDigests.map((item) => [item, config])), checkedAtUtc: "2026-12-03T12:00:00.000Z" }),
    } as never,
  });
  assert.deepEqual(result, { ok: false, reason: "SOURCE_INVALID" });
});

test("fetches only through the dedicated verifier endpoint and checks returned bytes", async () => {
  const bytes = Buffer.from("candidate!!");
  let requestedUrl = "";
  const result = await readSettledEvaluationCandidateBytesV1({
    material: { workspaceId: validIds.workspaceId, attemptId: validIds.attemptId,
      evaluationId: validIds.evaluationId, requestProof, candidateManifest },
    brokerUrl: "http://127.0.0.1:44000", brokerToken: "v".repeat(48),
    fetcher: async (input) => {
      requestedUrl = String(input);
      return new Response(bytes, { status: 200, headers: { "content-type": "application/octet-stream",
        "content-length": String(bytes.byteLength) } });
    },
  });
  assert.equal(requestedUrl, `http://127.0.0.1:44000/internal/v1/verifier/workspaces/${validIds.workspaceId}`
    + `/attempts/${validIds.attemptId}/evaluations/${validIds.evaluationId}/candidate-content`);
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.sha256, candidateManifest.body.contentSha256);
    assert.equal(result.byteLength, candidateManifest.body.byteLength);
    assert.deepEqual(result.bytes, bytes);
  }
});

test("rejects candidate-byte transport over non-local plaintext HTTP before contacting it", async () => {
  let contacted = false;
  const result = await readSettledEvaluationCandidateBytesV1({
    material: { workspaceId: validIds.workspaceId, attemptId: validIds.attemptId,
      evaluationId: validIds.evaluationId, requestProof, candidateManifest },
    brokerUrl: "http://broker.internal:44000", brokerToken: "v".repeat(48),
    fetcher: async () => { contacted = true; return new Response(); },
  });
  assert.deepEqual(result, { ok: false, reason: "CONFIGURATION_INVALID" });
  assert.equal(contacted, false);
});

test("rejects malformed candidate proof and manifest before contacting the broker", async () => {
  let contacted = false;
  const result = await readSettledEvaluationCandidateBytesV1({
    material: { workspaceId: validIds.workspaceId, attemptId: validIds.attemptId,
      evaluationId: validIds.evaluationId, requestProof: { ...requestProof, digest: dig("f") }, candidateManifest },
    brokerUrl: "http://localhost:44000", brokerToken: "v".repeat(48),
    fetcher: async () => { contacted = true; return new Response(); },
  });
  assert.deepEqual(result, { ok: false, reason: "MATERIAL_INVALID" });
  assert.equal(contacted, false);
});

test("rejects candidate bytes whose digest differs from the settled manifest", async () => {
  const result = await readSettledEvaluationCandidateBytesV1({
    material: { workspaceId: validIds.workspaceId, attemptId: validIds.attemptId,
      evaluationId: validIds.evaluationId, requestProof, candidateManifest },
    brokerUrl: "https://broker.example.test", brokerToken: "v".repeat(48),
    fetcher: async () => new Response("bad bytes!!", { status: 200, headers: {
      "content-type": "application/octet-stream", "content-length": "11" } }),
  });
  assert.deepEqual(result, { ok: false, reason: "CONTENT_DIGEST_INVALID" });
});

test("composes settled source, registered policy, and verifier-broker byte validation", async () => {
  const bytes = Buffer.from("candidate!!");
  let contacted = false;
  const result = await readAuthorizedEvaluationCandidateV1({
    ...validIds,
    query: async (sql) => ({ rows: [sql.includes("read_evaluation_verifier_revision_bindings_v1")
      ? { bindings: { schemaVersion: 1, bindings: [{ verifierId: "verifier.baseline",
        verifierRevision: "verifier.bounded_count.v1" }] } } : { source }] }),
    readers: {
      readRegisteredEvaluationGatePolicyV1: async () => ({ ok: true, policy,
        checkedAtUtc: "2026-12-03T12:00:00.000Z" }),
      readRegisteredEvaluationPredicateConfigsV1: async ({ configDigests }) => ({ ok: true,
        configs: new Map(configDigests.map((item) => [item, config])), checkedAtUtc: "2026-12-03T12:00:00.000Z" }),
    } as never,
    brokerUrl: "http://localhost:44000", brokerToken: "v".repeat(48),
    fetcher: async () => {
      contacted = true;
      return new Response(bytes, { status: 200, headers: { "content-type": "application/octet-stream",
        "content-length": String(bytes.byteLength) } });
    },
  });
  assert.equal(contacted, true);
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.interpretation, "authorized_source_policy_and_candidate_bytes_digest_checked");
    assert.equal(result.candidateBytesDigest, candidateManifest.body.contentSha256);
    assert.deepEqual(result.candidateBytes, bytes);
  }
});

test("does not contact the byte broker when the settled source is unavailable", async () => {
  let contacted = false;
  const result = await readAuthorizedEvaluationCandidateV1({
    ...validIds,
    query: async () => { throw new Error("private database detail"); },
    brokerUrl: "http://localhost:44000", brokerToken: "v".repeat(48),
    fetcher: async () => { contacted = true; return new Response(); },
  });
  assert.deepEqual(result, { ok: false, reason: "SOURCE_UNAVAILABLE" });
  assert.equal(contacted, false);
});

test("evaluates exact settled bytes using the registered predicate and deterministic verifier identity", async () => {
  const bytes = Buffer.from("candidate!!");
  const candidateDigest = createHash("sha256").update(bytes).digest("hex");
  const evaluationInput = { ...assessmentInput, gates: [{ ...gate, targetArtifactDigest: candidateDigest }] };
  const evaluationResult = assessEvaluationGateReceiptsV1(evaluationInput)!;
  const candidate = {
    ok: true,
    source: { ...source, evaluationInput, evaluationResult,
      evaluationInputDigest: digestJson(evaluationInput), evaluationResultDigest: digestJson(evaluationResult) },
    policyDigest: policy.digest, policy, predicateConfigs: [{ gateId: definition.gateId, config }],
    verifierBindings: [{ verifierId: "verifier.baseline", verifierRevision: gate.verifierRevision }],
    candidateBytes: bytes, candidateBytesDigest: candidateDigest,
  } as never;
  const result = await evaluateAuthorizedCandidateDeterministicallyV1({
    candidate,
    job: { schemaVersion: 1, jobId: "00000000-0000-4000-8000-000000000099", ...validIds,
      candidateManifestDigest: candidateManifest.digest,
      leaseOwner: "noitra_verifier_login.moikmkmowvizespxikas", leaseFence: "1",
      leaseUntilUtc: "2026-12-03T12:00:00.000Z" },
  });
  assert.equal(result.status, "evaluated");
  if (result.status === "evaluated") {
    assert.equal(result.assessment.overall, "all_pass");
    assert.equal(result.candidateBytesDigest, candidateDigest);
    assert.equal(result.interpretation, "registered_policy_deterministic_candidate_byte_check");
    assert.deepEqual(result.outcomes.map((item) => item.status), ["recorded"]);
  }
});

test("refuses deterministic evaluation when the locally loaded predicate config differs from registered policy", async () => {
  const bytes = Buffer.from("candidate!!");
  const candidate = { ok: true, source, policyDigest: policy.digest, policy,
    predicateConfigs: [{ gateId: definition.gateId, config: { ...config, maximum: 81 } }],
    verifierBindings: [{ verifierId: "verifier.baseline", verifierRevision: gate.verifierRevision }],
    candidateBytes: bytes, candidateBytesDigest: candidateManifest.body.contentSha256 } as never;
  const result = await evaluateAuthorizedCandidateDeterministicallyV1({
    candidate,
    job: { schemaVersion: 1, jobId: "00000000-0000-4000-8000-000000000099", ...validIds,
      candidateManifestDigest: candidateManifest.digest,
      leaseOwner: "noitra_verifier_login.moikmkmowvizespxikas", leaseFence: "1",
      leaseUntilUtc: "2026-12-03T12:00:00.000Z" },
  });
  assert.deepEqual(result, { status: "unavailable", reason: "POLICY_BINDING_INVALID" });
});

test("refuses to guess a deterministic verifier when policy allows multiple implementations", async () => {
  const bytes = Buffer.from("candidate!!");
  const ambiguousPolicy = sealEvaluationGatePolicyV1({ schemaVersion: 1,
    evaluationPolicyRevision: policy.evaluationPolicyRevision, rubricDigest,
    definitions: [{ ...definition, eligibleVerifierIds: ["verifier.baseline", "verifier.other"] }] })!;
  const candidate = { ok: true, source, policyDigest: ambiguousPolicy.digest, policy: ambiguousPolicy,
    predicateConfigs: [{ gateId: definition.gateId, config }],
    verifierBindings: ["verifier.baseline", "verifier.other"].map((verifierId) => ({
      verifierId, verifierRevision: gate.verifierRevision })), candidateBytes: bytes,
    candidateBytesDigest: candidateManifest.body.contentSha256 } as never;
  const result = await evaluateAuthorizedCandidateDeterministicallyV1({
    candidate,
    job: { schemaVersion: 1, jobId: "00000000-0000-4000-8000-000000000099", ...validIds,
      candidateManifestDigest: candidateManifest.digest,
      leaseOwner: "noitra_verifier_login.moikmkmowvizespxikas", leaseFence: "1",
      leaseUntilUtc: "2026-12-03T12:00:00.000Z" },
  });
  assert.deepEqual(result, { status: "unavailable", reason: "POLICY_BINDING_INVALID" });
});
