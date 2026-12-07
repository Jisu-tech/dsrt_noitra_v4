import { createPublicKey, verify as verifySignature } from "node:crypto";
import { canonicalJson, digestJson } from "@noitra/admission";
import {
  ReleaseApprovalPublicKeyV1,
  ReleaseApprovalV1,
  ReleaseDecisionV1,
  ReleaseScopeV1,
  type ReleaseApproval,
  type ReleaseApprovalPublicKey,
  type ReleaseDecision,
  type ReleaseTier,
} from "@noitra/contracts/v1";
import { z } from "zod";

const Digest = z.string().regex(/^[0-9a-f]{64}$/);
const Role = z.enum(["demo_operations", "release", "engineering", "lab_stats", "security", "sre", "finops", "product"]);
const CanonicalUtc = z.iso.datetime().refine((value) => {
  const milliseconds = Date.parse(value);
  return Number.isFinite(milliseconds) && new Date(milliseconds).toISOString() === value;
}, "Timestamp must use canonical UTC milliseconds.");
const signatureDomain = "DSRT-NOITRA-RELEASE-APPROVAL-V1\n";
const DEMO_REQUIRED_APPROVAL_ROLES_V1 = ["demo_operations", "product"] as const;

const VerificationInputV1 = z.strictObject({
  decision: z.unknown(),
  approvals: z.array(z.unknown()).max(8),
  keys: z.array(z.unknown()).max(8),
  expectedScope: z.unknown(),
  requiredGateIds: z.array(z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/)).min(1).max(512),
  requiredRoles: z.array(Role).min(1).max(8),
  nowUtc: CanonicalUtc,
});

export type ReleaseApprovalSetResultV1 =
  | { ok: true; status: "verified_for_deployment_review"; interpretation: "approval_integrity_only"; releaseId: string; decisionDigest: string; scopeDigest: string; verifiedRoles: string[] }
  | { ok: false; reason: "INPUT_INVALID" | "DECISION_INVALID" | "DECISION_DIGEST_MISMATCH" | "SCOPE_MISMATCH"
      | "GATE_SET_MISMATCH" | "MANDATORY_GATE_NOT_SATISFIED" | "ROLE_POLICY_MISMATCH" | "DECISION_HELD" | "DECISION_EXPIRED"
      | "APPROVAL_SET_INCOMPLETE" | "APPROVAL_MISMATCH" | "APPROVER_NOT_INDEPENDENT" | "KEY_PROJECTION_INVALID"
      | "KEY_NOT_VALID" | "SIGNATURE_INVALID" };

/** Domain-separated bytes that an authorized approver signs outside this package. */
export function releaseApprovalMessageV1(value: unknown): Uint8Array | null {
  const approval = ReleaseApprovalV1.shape.body.safeParse(value);
  return approval.success ? Buffer.from(signatureDomain + canonicalJson(approval.data), "utf8") : null;
}

/**
 * Verify an exact N4-16 scoped decision and its distinct, current Ed25519 approvers.
 * `expectedScope`, `requiredGateIds`, `requiredRoles`, and key projections must come from
 * authenticated current authority readers. This returns evidence integrity only; it is
 * deliberately not a release grant, routing permit, or deployment command.
 */
export function verifyReleaseApprovalSetV1(value: unknown): ReleaseApprovalSetResultV1 {
  const parsed = VerificationInputV1.safeParse(value);
  if (!parsed.success) return { ok: false, reason: "INPUT_INVALID" };
  const input = parsed.data;
  const decision = ReleaseDecisionV1.safeParse(input.decision);
  if (!decision.success) return { ok: false, reason: "DECISION_INVALID" };
  const expectedScope = ReleaseScopeV1.safeParse(input.expectedScope);
  if (!expectedScope.success) return { ok: false, reason: "INPUT_INVALID" };
  const approvals = input.approvals.map((item) => ReleaseApprovalV1.safeParse(item));
  const keys = input.keys.map((item) => ReleaseApprovalPublicKeyV1.safeParse(item));
  if (approvals.some((item) => !item.success) || keys.some((item) => !item.success)) {
    return { ok: false, reason: approvals.some((item) => !item.success) ? "APPROVAL_MISMATCH" : "KEY_PROJECTION_INVALID" };
  }
  const releaseDecision = decision.data as ReleaseDecision;
  const sealedBody = { ...releaseDecision } as Record<string, unknown>;
  delete sealedBody.digest;
  if (digestJson(sealedBody) !== releaseDecision.digest) return { ok: false, reason: "DECISION_DIGEST_MISMATCH" };
  const scopeDigest = digestJson(releaseDecision.scope);
  if (scopeDigest !== releaseDecision.scopeDigest || digestJson(expectedScope.data) !== scopeDigest) {
    return { ok: false, reason: "SCOPE_MISMATCH" };
  }
  if (!sameSortedStrings(input.requiredGateIds, releaseDecision.gateFindings.map((item) => item.gateId))) {
    return { ok: false, reason: "GATE_SET_MISMATCH" };
  }
  if (releaseDecision.gateFindings.some((finding) => input.requiredGateIds.includes(finding.gateId) && !finding.mandatory)) {
    return { ok: false, reason: "MANDATORY_GATE_NOT_SATISFIED" };
  }
  if (!sameSortedStrings(input.requiredRoles, releaseDecision.requiredApprovalRoles)) {
    return { ok: false, reason: "ROLE_POLICY_MISMATCH" };
  }
  if (releaseDecision.tier === "DEMO"
      && DEMO_REQUIRED_APPROVAL_ROLES_V1.some((role) => !input.requiredRoles.includes(role))) {
    return { ok: false, reason: "ROLE_POLICY_MISMATCH" };
  }
  if (releaseDecision.outcome !== "GO") return { ok: false, reason: "DECISION_HELD" };
  const nowMs = Date.parse(input.nowUtc);
  if (nowMs < Date.parse(releaseDecision.issuedAtUtc) || nowMs >= Date.parse(releaseDecision.validUntilUtc)) {
    return { ok: false, reason: "DECISION_EXPIRED" };
  }
  if (approvals.length !== input.requiredRoles.length || keys.length !== approvals.length) {
    return { ok: false, reason: "APPROVAL_SET_INCOMPLETE" };
  }

  const approvalValues = approvals.map((item) => item.data as ReleaseApproval);
  const keyValues = keys.map((item) => item.data as ReleaseApprovalPublicKey);
  const roles = approvalValues.map((item) => item.body.role);
  const principals = approvalValues.map((item) => item.body.principalId);
  if (!sameSortedStrings(roles, input.requiredRoles)
      || new Set(principals).size !== principals.length
      || principals.includes(releaseDecision.authorPrincipalId)) {
    return { ok: false, reason: "APPROVER_NOT_INDEPENDENT" };
  }
  const keyByIdentity = new Map(keyValues.map((key) => [`${key.role}\n${key.principalId}\n${key.keyId}`, key]));
  if (keyByIdentity.size !== keyValues.length) return { ok: false, reason: "KEY_PROJECTION_INVALID" };
  for (const approval of approvalValues) {
    const body = approval.body;
    if (body.releaseId !== releaseDecision.releaseId || body.decisionDigest !== releaseDecision.digest
        || body.scopeDigest !== scopeDigest || body.tier !== releaseDecision.tier
        || body.approvedAtUtc < releaseDecision.issuedAtUtc || body.validUntilUtc > releaseDecision.validUntilUtc) {
      return { ok: false, reason: "APPROVAL_MISMATCH" };
    }
    const key = keyByIdentity.get(`${body.role}\n${body.principalId}\n${body.keyId}`);
    if (!key) return { ok: false, reason: "KEY_PROJECTION_INVALID" };
    if (Date.parse(body.validUntilUtc) > Date.parse(key.validUntilUtc)) return { ok: false, reason: "KEY_NOT_VALID" };
    const approvedMs = Date.parse(body.approvedAtUtc);
    const validFromMs = Date.parse(key.validFromUtc);
    const validUntilMs = Date.parse(key.validUntilUtc);
    const revokedMs = key.revokedAtUtc === null ? Number.POSITIVE_INFINITY : Date.parse(key.revokedAtUtc);
    if (nowMs < approvedMs || nowMs >= Date.parse(body.validUntilUtc) || approvedMs < validFromMs
        || approvedMs >= validUntilMs || approvedMs >= revokedMs || nowMs < validFromMs
        || nowMs >= validUntilMs || nowMs >= revokedMs) return { ok: false, reason: "KEY_NOT_VALID" };
    const message = releaseApprovalMessageV1(body);
    if (!message) return { ok: false, reason: "APPROVAL_MISMATCH" };
    try {
      const publicKey = createPublicKey({
        key: Buffer.from(key.publicKeySpkiBase64Url, "base64url"), format: "der", type: "spki",
      });
      if (publicKey.asymmetricKeyType !== "ed25519"
          || !verifySignature(null, message, publicKey, Buffer.from(approval.signatureBase64Url, "base64url"))) {
        return { ok: false, reason: "SIGNATURE_INVALID" };
      }
    } catch {
      return { ok: false, reason: "KEY_PROJECTION_INVALID" };
    }
  }
  return {
    ok: true,
    status: "verified_for_deployment_review",
    interpretation: "approval_integrity_only",
    releaseId: releaseDecision.releaseId,
    decisionDigest: releaseDecision.digest,
    scopeDigest,
    verifiedRoles: [...roles].sort(),
  };
}

function sameSortedStrings(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  const a = [...left].sort();
  const b = [...right].sort();
  return a.every((item, index) => item === b[index]);
}

export type { ReleaseDecision, ReleaseTier };
