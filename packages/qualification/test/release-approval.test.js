import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import test from "node:test";
import { digestJson } from "@noitra/admission";
import { releaseApprovalMessageV1, verifyReleaseApprovalSetV1 } from "../dist/index.js";

const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const digest = (n) => String(n).repeat(64);
const now = "2026-12-06T10:00:00.000Z";
const roles = ["demo_operations", "product"];
const gateIds = ["gate.g0", "gate.g1"];

function fixture({ samePrincipal = false, approvalExpiry = "2026-12-06T10:45:00.000Z", approvalRoles = roles } = {}) {
  const scope = {
    buildDigest: digest(1), migrationDigest: digest(2), policyDigest: digest(3), riskTier: "standard",
    mode: "work", tenantId: uuid(10), cohortId: "demo.cohort", region: "ap-southeast-2",
    provider: "groq", model: "openai/gpt-oss-20b", dataClass: ["workspace_private"], payer: "workspace.byok",
    caps: { spendMicros: "5000000", actions: 12, deadlineMs: 120000 },
  };
  const body = {
    schemaVersion: 1, releaseId: uuid(20), tier: "DEMO", scope, scopeDigest: digestJson(scope),
    authorPrincipalId: uuid(30), issuedAtUtc: "2026-12-06T09:00:00.000Z",
    validUntilUtc: "2026-12-06T11:00:00.000Z",
    gateFindings: gateIds.map((gateId) => ({ gateId, mandatory: true, applicability: "applicable", verdict: "PASS", evidenceDigests: [digest(gateId.endsWith("0") ? 4 : 5)] })),
    requiredApprovalRoles: approvalRoles, outcome: "GO", lastGoodReleaseDigest: null,
  };
  const decision = { ...body, digest: digestJson(body) };
  const approvals = [];
  const keys = [];
  for (const [index, role] of approvalRoles.entries()) {
    const principalId = samePrincipal ? uuid(40) : uuid(40 + index);
    const pair = generateKeyPairSync("ed25519");
    const keyId = `key.${role}.v1`;
    const approvalBody = {
      schemaVersion: 1, releaseId: decision.releaseId, decisionDigest: decision.digest, scopeDigest: decision.scopeDigest,
      tier: decision.tier, role, principalId, keyId, approvedAtUtc: "2026-12-06T09:30:00.000Z", validUntilUtc: approvalExpiry,
    };
    const message = releaseApprovalMessageV1(approvalBody);
    assert.ok(message);
    approvals.push({ body: approvalBody, signatureBase64Url: sign(null, message, pair.privateKey).toString("base64url") });
    keys.push({
      role, principalId, keyId, algorithm: "ed25519",
      publicKeySpkiBase64Url: pair.publicKey.export({ format: "der", type: "spki" }).toString("base64url"),
      validFromUtc: "2026-12-06T08:00:00.000Z", validUntilUtc: "2026-12-06T12:00:00.000Z", revokedAtUtc: null,
    });
  }
  return { decision, scope, approvals, keys, requiredApprovalRoles: approvalRoles };
}

function input(value, overrides = {}) {
  return {
    decision: value.decision, approvals: value.approvals, keys: value.keys, expectedScope: value.scope,
    requiredGateIds: gateIds, requiredRoles: value.requiredApprovalRoles, nowUtc: now, ...overrides,
  };
}

test("validates exact-scope Ed25519 approvals while explicitly withholding release authority", () => {
  const value = fixture();
  const result = verifyReleaseApprovalSetV1(input(value));
  assert.equal(result.ok, true);
  assert.equal(result.status, "verified_for_deployment_review");
  assert.equal(result.interpretation, "approval_integrity_only");
  assert.deepEqual(result.verifiedRoles, roles);
});

test("accepts the distinct DEMO authority roles required by the N4-16 policy", () => {
  const demo = fixture({ approvalRoles: ["demo_operations", "product"] });
  const result = verifyReleaseApprovalSetV1(input(demo));
  assert.equal(result.ok, true);
  assert.deepEqual(result.verifiedRoles, ["demo_operations", "product"]);
});

test("rejects a DEMO decision whose current role policy omits either mandatory DEMO authority", () => {
  const demo = fixture({ approvalRoles: ["engineering", "release"] });
  assert.deepEqual(verifyReleaseApprovalSetV1(input(demo)), { ok: false, reason: "ROLE_POLICY_MISMATCH" });
});

test("rejects a decision whose digest or scope differs from the trusted release scope", () => {
  const value = fixture();
  assert.deepEqual(verifyReleaseApprovalSetV1(input({ ...value, decision: { ...value.decision, scopeDigest: digest(9) } })), {
    ok: false, reason: "DECISION_DIGEST_MISMATCH",
  });
  const alteredScope = { ...value.scope, region: "us-east-1" };
  assert.deepEqual(verifyReleaseApprovalSetV1(input(value, { expectedScope: alteredScope })), { ok: false, reason: "SCOPE_MISMATCH" });
});

test("rejects missing gates, policy-role changes, and a held decision", () => {
  const value = fixture();
  assert.deepEqual(verifyReleaseApprovalSetV1(input(value, { requiredGateIds: ["gate.g0"] })), { ok: false, reason: "GATE_SET_MISMATCH" });
  assert.deepEqual(verifyReleaseApprovalSetV1(input(value, { requiredRoles: ["release"] })), { ok: false, reason: "ROLE_POLICY_MISMATCH" });
  const heldBody = { ...value.decision, outcome: "HOLD" };
  delete heldBody.digest;
  const held = { ...heldBody, digest: digestJson(heldBody) };
  assert.deepEqual(verifyReleaseApprovalSetV1(input({ ...value, decision: held })), { ok: false, reason: "DECISION_HELD" });
});

test("a policy-required gate cannot be relabeled optional to manufacture GO", () => {
  const value = fixture();
  const alteredBody = {
    ...value.decision,
    gateFindings: value.decision.gateFindings.map((finding, index) => index === 0 ? { ...finding, mandatory: false } : finding),
  };
  delete alteredBody.digest;
  const alteredDecision = { ...alteredBody, digest: digestJson(alteredBody) };
  assert.deepEqual(verifyReleaseApprovalSetV1(input({ ...value, decision: alteredDecision })), {
    ok: false, reason: "MANDATORY_GATE_NOT_SATISFIED",
  });
});

test("rejects one principal attempting to fill multiple approval roles", () => {
  const value = fixture({ samePrincipal: true });
  assert.deepEqual(verifyReleaseApprovalSetV1(input(value)), { ok: false, reason: "APPROVER_NOT_INDEPENDENT" });
});

test("rejects approvals that expire before the deployment check time", () => {
  const value = fixture({ approvalExpiry: "2026-12-06T09:59:59.999Z" });
  assert.deepEqual(verifyReleaseApprovalSetV1(input(value)), { ok: false, reason: "KEY_NOT_VALID" });
});

test("rejects tampered signatures and missing approval roles", () => {
  const value = fixture();
  const changed = { ...value.approvals[0], signatureBase64Url: `${value.approvals[0].signatureBase64Url[0] === "A" ? "B" : "A"}${value.approvals[0].signatureBase64Url.slice(1)}` };
  assert.deepEqual(verifyReleaseApprovalSetV1(input({ ...value, approvals: [changed, value.approvals[1]] })), { ok: false, reason: "SIGNATURE_INVALID" });
  assert.deepEqual(verifyReleaseApprovalSetV1(input({ ...value, approvals: [value.approvals[0]], keys: [value.keys[0]] })), { ok: false, reason: "APPROVAL_SET_INCOMPLETE" });
});
