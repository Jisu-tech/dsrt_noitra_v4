import assert from "node:assert/strict";
import test from "node:test";
import { guardReleaseLifecycleTransitionV1 } from "../dist/index.js";

const allFacts = {
  exactScope: true,
  mandatoryGatesSatisfied: true,
  approvalsCurrent: true,
  deploymentEnvironmentGuardPassed: true,
  canaryStageEvidencePassed: true,
  rollbackBundleVerified: true,
  recoveryEvidencePassed: true,
  evidenceInvalidated: false,
};
const input = (state, action, facts = {}) => ({ schemaVersion: 1, state, action, facts: { ...allFacts, ...facts } });

test("release lifecycle requires scoped gates and current approvals before approval", () => {
  assert.equal(guardReleaseLifecycleTransitionV1(input("PROPOSED", "approve", { exactScope: false }))?.reason, "SCOPE_MISMATCH");
  assert.equal(guardReleaseLifecycleTransitionV1(input("PROPOSED", "approve", { mandatoryGatesSatisfied: false }))?.reason, "GATES_UNSATISFIED");
  assert.equal(guardReleaseLifecycleTransitionV1(input("PROPOSED", "approve", { approvalsCurrent: false }))?.reason, "APPROVALS_INVALID");
  assert.deepEqual(guardReleaseLifecycleTransitionV1(input("PROPOSED", "approve")), {
    schemaVersion: 1, accepted: true, state: "APPROVED", reason: "TRANSITION_ALLOWED", interpretation: "transition_guard_only",
  });
});

test("canary and enable transitions require environment and stage evidence", () => {
  assert.equal(guardReleaseLifecycleTransitionV1(input("APPROVED", "start_canary", { deploymentEnvironmentGuardPassed: false }))?.reason, "ENVIRONMENT_GUARD_FAILED");
  assert.equal(guardReleaseLifecycleTransitionV1(input("APPROVED", "start_canary"))?.state, "CANARY");
  assert.equal(guardReleaseLifecycleTransitionV1(input("CANARY", "enable", { canaryStageEvidencePassed: false }))?.reason, "CANARY_EVIDENCE_MISSING");
  assert.equal(guardReleaseLifecycleTransitionV1(input("CANARY", "enable"))?.state, "ENABLED");
});

test("holds block direct promotion; rollback and recovery require evidence", () => {
  assert.equal(guardReleaseLifecycleTransitionV1(input("HELD", "enable"))?.reason, "TRANSITION_NOT_ALLOWED");
  assert.equal(guardReleaseLifecycleTransitionV1(input("ENABLED", "start_rollback", { rollbackBundleVerified: false }))?.reason, "ROLLBACK_BUNDLE_INVALID");
  assert.equal(guardReleaseLifecycleTransitionV1(input("ENABLED", "start_rollback"))?.state, "ROLLING_BACK");
  assert.equal(guardReleaseLifecycleTransitionV1(input("ROLLING_BACK", "verify_recovery", { recoveryEvidencePassed: false }))?.reason, "RECOVERY_EVIDENCE_MISSING");
  assert.equal(guardReleaseLifecycleTransitionV1(input("ROLLING_BACK", "verify_recovery"))?.state, "RECOVERY_VERIFIED");
});

test("invalidated evidence cannot be promoted and malformed inputs are rejected", () => {
  assert.equal(guardReleaseLifecycleTransitionV1(input("APPROVED", "start_canary", { evidenceInvalidated: true }))?.reason, "EVIDENCE_INVALIDATED");
  assert.equal(guardReleaseLifecycleTransitionV1(input("APPROVED", "revoke", { evidenceInvalidated: true }))?.state, "REVOKED");
  assert.equal(guardReleaseLifecycleTransitionV1({ schemaVersion: 1, state: "UNKNOWN", action: "enable", facts: allFacts }), null);
});
