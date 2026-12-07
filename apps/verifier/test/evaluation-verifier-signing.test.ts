import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import test from "node:test";
import { digestJson } from "@noitra/admission";
import { assessEvaluationGateReceiptsV1, sealEvaluationGateReceiptV1 } from "@noitra/evaluation";
import { signAndPersistEvaluationAssessmentV1 } from "../src/evaluation-verifier-signing.js";
import { createSupabaseVaultEvaluationVerifierSecretResolverV1, evaluationVerifierVaultSecretNameV1 }
  from "../src/evaluation-verifier-vault.js";

const ids = {
  workspace: "00000000-0000-4000-8000-000000000010",
  run: "00000000-0000-4000-8000-000000000001",
  lane: "00000000-0000-4000-8000-000000000002",
};
const digest = (digit: string) => digit.repeat(64);

function assessmentInput() {
  const subject = {
    runId: ids.run,
    laneId: ids.lane,
    stageGeneration: 1,
    subjectManifestDigest: digest("4"),
    intakeDigest: digest("5"),
    rubricDigest: digest("2"),
    scopeDigest: digest("1"),
  };
  const gate = {
    gateId: "gate.output",
    gateRevision: "v1",
    obligationIds: ["obligation.output"],
    targetArtifactDigest: digest("3"),
    verifierRevision: "verifier.revision.v1",
    independencePolicyRevision: null,
    mandatory: true,
    applicability: "applicable" as const,
    applicabilityEvidenceDigest: null,
  };
  const receipt = sealEvaluationGateReceiptV1({
    schemaVersion: 1,
    ...subject,
    gateId: gate.gateId,
    gateRevision: gate.gateRevision,
    obligationIds: gate.obligationIds,
    targetArtifactDigest: gate.targetArtifactDigest,
    verifierRevision: gate.verifierRevision,
    independencePolicyRevision: gate.independencePolicyRevision,
    evidenceRefs: ["evidence.output"],
    verdict: "pass",
    reasonCodes: [],
  });
  assert.ok(receipt);
  return {
    schemaVersion: 1,
    ...subject,
    candidateManifestDigest: digest("6"),
    evaluationPolicyRevision: "evaluation.policy.v1",
    gates: [gate],
    receipts: [receipt],
  };
}

function verifierJobAuthorization() {
  return {
    jobId: "00000000-0000-4000-8000-000000000099",
    leaseFence: "4",
    candidateBytesDigest: digest("7"),
    policyDigest: digest("8"),
  };
}

test("refuses to sign or persist when the isolated verifier secret is unavailable", async () => {
  let queryCalls = 0;
  let secretCalls = 0;
  const result = await signAndPersistEvaluationAssessmentV1({
    query: async () => {
      queryCalls += 1;
      return { rows: [{ authorization: {
        schemaVersion: 1, authorizationId: "00000000-0000-4000-8000-000000000098", workspaceId: ids.workspace,
        assessmentInputDigest: digestJson(assessmentInput()), candidateBytesDigest: digest("7"), policyDigest: digest("8"),
        verifierProcessIdentity: "noitra_verifier", authorizedAtUtc: "2026-12-03T00:00:00.000Z",
      } }] };
    },
    workspaceId: ids.workspace,
    assessmentInput: assessmentInput(),
    job: verifierJobAuthorization(),
    resolveVerifierSecret: async () => {
      secretCalls += 1;
      return null;
    },
  });

  assert.deepEqual(result, { ok: false, reason: "VERIFIER_SECRET_UNAVAILABLE" });
  assert.equal(secretCalls, 1);
  assert.equal(queryCalls, 1);
});

test("rejects an invalid assessment before consulting any authority", async () => {
  let authorityCalls = 0;
  const result = await signAndPersistEvaluationAssessmentV1({
    query: async () => {
      authorityCalls += 1;
      return { rows: [] };
    },
    workspaceId: ids.workspace,
    assessmentInput: { schemaVersion: 1 },
    job: {},
    resolveVerifierSecret: async () => ({ keyId: "unused", privateKeyPkcs8Base64Url: "unused" }),
  });

  assert.deepEqual(result, { ok: false, reason: "INPUT_INVALID" });
  assert.equal(authorityCalls, 0);
});

test("does not request a verifier secret when receipt-set authorization is missing", async () => {
  let secretCalls = 0;
  let authorityCalls = 0;
  const result = await signAndPersistEvaluationAssessmentV1({
    query: async () => {
      authorityCalls += 1;
      return { rows: [] };
    },
    workspaceId: ids.workspace,
    assessmentInput: assessmentInput(),
    job: {},
    resolveVerifierSecret: async () => {
      secretCalls += 1;
      return { keyId: "unused", privateKeyPkcs8Base64Url: "unused" };
    },
  });

  assert.deepEqual(result, { ok: false, reason: "RECEIPT_SET_UNAUTHORIZED" });
  assert.equal(secretCalls, 0);
  assert.equal(authorityCalls, 0);
});

test("rejects authorization bound to a different assessment before reading secrets", async () => {
  const input = assessmentInput();
  let secretCalls = 0;
  const result = await signAndPersistEvaluationAssessmentV1({
    query: async () => { throw new Error("must not query authority"); },
    workspaceId: ids.workspace,
    assessmentInput: input,
    job: { ...verifierJobAuthorization(), leaseFence: "not-a-fence" },
    resolveVerifierSecret: async () => { secretCalls += 1; return null; },
  });
  assert.deepEqual(result, { ok: false, reason: "RECEIPT_SET_UNAUTHORIZED" });
  assert.equal(secretCalls, 0);
});

test("signs, rechecks, and persists an authorized receipt set through the verifier authority", async () => {
  const input = assessmentInput();
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const key = {
    verifierRevision: "verifier.revision.v1",
    keyId: "key-01",
    algorithm: "ed25519" as const,
    publicKeySpkiBase64Url: publicKey.export({ format: "der", type: "spki" }).toString("base64url"),
    validFromUtc: "2020-01-01T00:00:00.000Z",
    validUntilUtc: "2100-01-01T00:00:00.000Z",
    revokedAtUtc: null,
  };
  const calls: Array<{ sql: string; values: readonly unknown[] }> = [];
  const query = async (sql: string, values: readonly unknown[]) => {
    calls.push({ sql, values });
    if (sql.includes("read_evaluation_verifier_key")) {
      return { rows: [{ key: { key, checkedAtUtc: new Date().toISOString() } }] };
    }
    if (sql.includes("authorize_evaluation_verifier_assessment_v1")) {
      return { rows: [{ authorization: {
        schemaVersion: 1, authorizationId: "00000000-0000-4000-8000-000000000098", workspaceId: ids.workspace,
        assessmentInputDigest: values[2], candidateBytesDigest: values[3], policyDigest: values[4],
        verifierProcessIdentity: "noitra_verifier", authorizedAtUtc: "2026-12-03T00:00:00.000Z",
      } }] };
    }
    if (sql.includes("persist_authorized_evaluation_verifier_assessment_v1")) {
      const result = assessEvaluationGateReceiptsV1(input);
      assert.ok(result);
      assert.equal(values[3], ids.workspace);
      assert.deepEqual(values[4], input);
      assert.equal(values[6], digestJson(input));
      assert.deepEqual(values[12] && (values[12] as Array<{ body: { keyId: string } }>).map((item) => item.body.keyId), ["key-01"]);
      assert.equal((values[13] as Buffer[]).length, 1);
      return { rows: [{ assessment: {
        schemaVersion: 1,
        evaluationId: "00000000-0000-4000-8000-000000000099",
        inputDigest: digestJson(input),
        resultDigest: digestJson(result),
        overall: result.overall,
        interpretation: "receipt_binding_only",
        replayed: false,
      } }] };
    }
    throw new Error("UNEXPECTED_VERIFIER_QUERY");
  };

  const result = await signAndPersistEvaluationAssessmentV1({
    query,
    workspaceId: ids.workspace,
    assessmentInput: input,
    job: verifierJobAuthorization(),
    resolveVerifierSecret: async ({ verifierRevision }) => verifierRevision === key.verifierRevision
      ? { keyId: key.keyId, privateKeyPkcs8Base64Url: privateKey.export({ format: "der", type: "pkcs8" }).toString("base64url") }
      : null,
  });

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(calls.filter((call) => call.sql.includes("read_evaluation_verifier_key")).length, 2);
  assert.equal(calls.filter((call) => call.sql.includes("persist_authorized_evaluation_verifier_assessment_v1")).length, 1);
});

test("derives a stable Vault name from the exact verifier revision and key ID", () => {
  const name = evaluationVerifierVaultSecretNameV1("verifier.revision.v1", "key-01");
  assert.match(name ?? "", /^noitra_eval_verifier_[0-9a-f]{64}$/);
  assert.equal(name, evaluationVerifierVaultSecretNameV1("verifier.revision.v1", "key-01"));
  assert.notEqual(name, evaluationVerifierVaultSecretNameV1("verifier.revision.v1", "key-02"));
  assert.equal(evaluationVerifierVaultSecretNameV1("bad key", "key-01"), null);
});

test("Vault resolver requests the exact revision and returns only a valid key projection", async () => {
  let call: { sql: string; values: readonly unknown[] } | undefined;
  const resolver = createSupabaseVaultEvaluationVerifierSecretResolverV1(async (sql, values) => {
    call = { sql, values };
    return { rows: [{ secret: { keyId: "key-01", privateKeyPkcs8Base64Url: "A".repeat(64) } }] };
  });
  assert.deepEqual(await resolver({ verifierRevision: "verifier.revision.v1" }), {
    keyId: "key-01",
    privateKeyPkcs8Base64Url: "A".repeat(64),
  });
  assert.equal(call?.sql, "select private.resolve_evaluation_verifier_secret($1::text) as secret");
  assert.deepEqual(call?.values, ["verifier.revision.v1"]);
});

test("Vault resolver fails closed on malformed data and authority errors", async () => {
  const malformed = createSupabaseVaultEvaluationVerifierSecretResolverV1(async () => ({ rows: [{ secret: {
    keyId: "key-01", privateKeyPkcs8Base64Url: "not-a-key",
  } }] }));
  const unavailable = createSupabaseVaultEvaluationVerifierSecretResolverV1(async () => {
    throw new Error("database error details are not returned");
  });
  assert.equal(await malformed({ verifierRevision: "verifier.revision.v1" }), null);
  assert.equal(await unavailable({ verifierRevision: "verifier.revision.v1" }), null);
});
