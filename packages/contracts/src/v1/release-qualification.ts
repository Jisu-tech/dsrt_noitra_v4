import { z } from "zod";

const Digest = z.string().regex(/^[0-9a-f]{64}$/);
const Id = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
const ProviderModelId = z.string().min(1).max(512).refine((value) => !/[\u0000-\u001f\u007f]/u.test(value));
const UtcMillis = z.iso.datetime().refine((value) => {
  const milliseconds = Date.parse(value);
  return Number.isFinite(milliseconds) && new Date(milliseconds).toISOString() === value;
}, "Timestamp must use canonical UTC milliseconds.");

export const ReleaseTierV1 = z.enum(["RESEARCH", "DEMO", "PRODUCTION", "ENTERPRISE"]);
export const ReleaseApprovalRoleV1 = z.enum(["demo_operations", "release", "engineering", "lab_stats", "security", "sre", "finops", "product"]);

/** N4-16 signed scope tuple; every field participates in the canonical scope digest. */
export const ReleaseScopeV1 = z.strictObject({
  buildDigest: Digest,
  migrationDigest: Digest,
  policyDigest: Digest,
  riskTier: z.enum(["low", "standard", "high", "critical"]),
  mode: z.enum(["work", "war_soul", "war_noitra"]),
  tenantId: z.uuid(),
  cohortId: Id,
  region: z.string().min(2).max(64).regex(/^[A-Za-z0-9][A-Za-z0-9-]*$/),
  provider: ProviderModelId,
  model: ProviderModelId,
  dataClass: z.array(z.enum(["credential_material", "financial_data", "health_data", "personal_data", "security_sensitive", "workspace_private"]))
    .min(1).max(6).refine((values) => new Set(values).size === values.length && [...values].sort().every((value, index) => values[index] === value),
      "Data classes must be unique and sorted."),
  payer: Id,
  caps: z.strictObject({
    spendMicros: z.string().regex(/^(0|[1-9][0-9]{0,39})$/),
    actions: z.number().int().min(1).max(1_000_000),
    deadlineMs: z.number().int().min(1).max(86_400_000),
  }),
});

export const ReleaseGateFindingV1 = z.strictObject({
  gateId: Id,
  mandatory: z.boolean(),
  applicability: z.enum(["applicable", "proven_not_applicable", "unresolved"]),
  verdict: z.enum(["PASS", "FAIL", "INCONCLUSIVE", "NOT_APPLICABLE"]),
  evidenceDigests: z.array(Digest).max(128).refine((values) => new Set(values).size === values.length
    && [...values].sort().every((value, index) => values[index] === value), "Evidence digests must be unique and sorted."),
}).superRefine((finding, ctx) => {
  if (finding.applicability === "applicable" && finding.verdict === "NOT_APPLICABLE") {
    ctx.addIssue({ code: "custom", path: ["verdict"], message: "Applicable gates cannot be marked not applicable." });
  }
  if (finding.verdict === "PASS" && finding.evidenceDigests.length === 0) {
    ctx.addIssue({ code: "custom", path: ["evidenceDigests"], message: "A passing gate requires linked evidence." });
  }
  if (finding.applicability === "proven_not_applicable" && (finding.verdict !== "NOT_APPLICABLE" || finding.evidenceDigests.length === 0)) {
    ctx.addIssue({ code: "custom", path: ["verdict"], message: "A not-applicable gate requires proof and the matching verdict." });
  }
  if (finding.applicability === "unresolved" && finding.verdict === "NOT_APPLICABLE") {
    ctx.addIssue({ code: "custom", path: ["applicability"], message: "Unresolved applicability cannot be waived." });
  }
});

export const ReleaseDecisionBodyV1 = z.strictObject({
  schemaVersion: z.literal(1),
  releaseId: z.uuid(),
  tier: ReleaseTierV1,
  scope: ReleaseScopeV1,
  scopeDigest: Digest,
  authorPrincipalId: z.uuid(),
  issuedAtUtc: UtcMillis,
  validUntilUtc: UtcMillis,
  gateFindings: z.array(ReleaseGateFindingV1).min(1).max(512),
  requiredApprovalRoles: z.array(ReleaseApprovalRoleV1).min(1).max(8).refine((values) => new Set(values).size === values.length
    && [...values].sort().every((value, index) => values[index] === value), "Required roles must be unique and sorted."),
  outcome: z.enum(["GO", "HOLD"]),
  lastGoodReleaseDigest: Digest.nullable(),
}).superRefine((decision, ctx) => {
  if (decision.validUntilUtc <= decision.issuedAtUtc) {
    ctx.addIssue({ code: "custom", path: ["validUntilUtc"], message: "Decision validity must be a positive interval." });
  }
  const gateIds = decision.gateFindings.map((finding) => finding.gateId);
  if (new Set(gateIds).size !== gateIds.length || [...gateIds].sort().some((value, index) => gateIds[index] !== value)) {
    ctx.addIssue({ code: "custom", path: ["gateFindings"], message: "Gate findings must be unique and sorted by gate ID." });
  }
  const allMandatoryPass = decision.gateFindings.every((finding) => !finding.mandatory
    || (finding.verdict === "PASS" && finding.applicability === "applicable")
    || (finding.verdict === "NOT_APPLICABLE" && finding.applicability === "proven_not_applicable"));
  if (decision.outcome === "GO" && !allMandatoryPass) {
    ctx.addIssue({ code: "custom", path: ["outcome"], message: "GO requires every mandatory gate to pass or have proven non-applicability." });
  }
});

export const ReleaseDecisionV1 = z.strictObject({ ...ReleaseDecisionBodyV1.shape, digest: Digest });

/** An approver signs the exact immutable decision, tier, scope and role. */
export const ReleaseApprovalBodyV1 = z.strictObject({
  schemaVersion: z.literal(1),
  releaseId: z.uuid(),
  decisionDigest: Digest,
  scopeDigest: Digest,
  tier: ReleaseTierV1,
  role: ReleaseApprovalRoleV1,
  principalId: z.uuid(),
  keyId: Id,
  approvedAtUtc: UtcMillis,
  validUntilUtc: UtcMillis,
}).refine((approval) => approval.validUntilUtc > approval.approvedAtUtc, {
  path: ["validUntilUtc"], message: "Approval validity must be a positive interval.",
});

export const ReleaseApprovalV1 = z.strictObject({
  body: ReleaseApprovalBodyV1,
  signatureBase64Url: z.string().regex(/^[A-Za-z0-9_-]{86}$/).refine((value) => {
    try { return Buffer.from(value, "base64url").toString("base64url") === value; }
    catch { return false; }
  }, "Signature must be canonical base64url."),
});

/** Secret-free current authority projection, supplied by the authenticated release-authority reader. */
export const ReleaseApprovalPublicKeyV1 = z.strictObject({
  role: ReleaseApprovalRoleV1,
  principalId: z.uuid(),
  keyId: Id,
  algorithm: z.literal("ed25519"),
  publicKeySpkiBase64Url: z.string().min(1).max(1024).regex(/^[A-Za-z0-9_-]+$/).refine((value) => {
    try { return Buffer.from(value, "base64url").toString("base64url") === value; }
    catch { return false; }
  }, "Public key must be canonical base64url."),
  validFromUtc: UtcMillis,
  validUntilUtc: UtcMillis,
  revokedAtUtc: UtcMillis.nullable(),
}).refine((key) => key.validUntilUtc > key.validFromUtc, {
  path: ["validUntilUtc"], message: "Key validity must be a positive interval.",
});

/** Inputs to the deterministic release lifecycle guard. These are evidence projections, not credentials. */
export const ReleaseLifecycleTransitionInputV1 = z.strictObject({
  schemaVersion: z.literal(1),
  state: z.enum(["PROPOSED", "APPROVED", "CANARY", "ENABLED", "HELD", "ROLLING_BACK", "RECOVERY_VERIFIED", "REVOKED"]),
  action: z.enum(["approve", "start_canary", "enable", "hold", "start_rollback", "verify_recovery", "revoke"]),
  facts: z.strictObject({
    exactScope: z.boolean(),
    mandatoryGatesSatisfied: z.boolean(),
    approvalsCurrent: z.boolean(),
    deploymentEnvironmentGuardPassed: z.boolean(),
    canaryStageEvidencePassed: z.boolean(),
    rollbackBundleVerified: z.boolean(),
    recoveryEvidencePassed: z.boolean(),
    evidenceInvalidated: z.boolean(),
  }),
});

export const ReleaseLifecycleTransitionResultV1 = z.strictObject({
  schemaVersion: z.literal(1),
  accepted: z.boolean(),
  state: z.enum(["PROPOSED", "APPROVED", "CANARY", "ENABLED", "HELD", "ROLLING_BACK", "RECOVERY_VERIFIED", "REVOKED"]),
  reason: z.enum(["TRANSITION_ALLOWED", "TRANSITION_NOT_ALLOWED", "SCOPE_MISMATCH", "GATES_UNSATISFIED", "APPROVALS_INVALID", "ENVIRONMENT_GUARD_FAILED", "CANARY_EVIDENCE_MISSING", "ROLLBACK_BUNDLE_INVALID", "RECOVERY_EVIDENCE_MISSING", "EVIDENCE_INVALIDATED"]),
  interpretation: z.literal("transition_guard_only"),
});

export type ReleaseTier = z.infer<typeof ReleaseTierV1>;
export type ReleaseApprovalRole = z.infer<typeof ReleaseApprovalRoleV1>;
export type ReleaseScope = z.infer<typeof ReleaseScopeV1>;
export type ReleaseDecision = z.infer<typeof ReleaseDecisionV1>;
export type ReleaseApproval = z.infer<typeof ReleaseApprovalV1>;
export type ReleaseApprovalPublicKey = z.infer<typeof ReleaseApprovalPublicKeyV1>;
export type ReleaseLifecycleTransitionInput = z.infer<typeof ReleaseLifecycleTransitionInputV1>;
export type ReleaseLifecycleTransitionResult = z.infer<typeof ReleaseLifecycleTransitionResultV1>;
