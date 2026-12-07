import assert from "node:assert/strict";
import test from "node:test";
import { guardQualificationStudyTransitionV1 } from "../dist/index.js";

const facts = {
  dualApprovalsValid: true,
  registrationFrozen: true,
  designAndContaminationValid: true,
  exposureCapsReserved: true,
  fullScheduleMaterialized: true,
  controlsQualified: true,
  safePauseAuthorized: true,
  resumeWithinScheduleAndCaps: true,
  allAssignedCellsAccounted: true,
  cutoffFrozen: true,
  invoicesReconciled: true,
  suspenseJustified: true,
  blindedEvidenceLocked: true,
  unblindApproved: true,
  attritionReportComplete: true,
  independentReplayComplete: true,
};
const transition = (state, action, overrides = {}) => guardQualificationStudyTransitionV1({
  schemaVersion: 1, state, action, facts: { ...facts, ...overrides },
});

test("study sealing and execution require frozen, qualified inputs and reserved caps", () => {
  assert.equal(transition("DRAFT", "seal", { dualApprovalsValid: false })?.reason, "APPROVALS_INVALID");
  assert.equal(transition("DRAFT", "seal", { designAndContaminationValid: false })?.reason, "DESIGN_OR_CONTAMINATION_INVALID");
  assert.equal(transition("DRAFT", "seal")?.state, "SEALED");
  assert.equal(transition("SEALED", "start", { fullScheduleMaterialized: false })?.reason, "SCHEDULE_INCOMPLETE");
  assert.equal(transition("SEALED", "start", { exposureCapsReserved: false })?.reason, "CAPS_NOT_RESERVED");
  assert.equal(transition("SEALED", "start")?.state, "RUNNING");
});

test("pause, resume, and close stay within approved schedule and accounting bounds", () => {
  assert.equal(transition("RUNNING", "pause", { safePauseAuthorized: false })?.reason, "PAUSE_NOT_AUTHORIZED");
  assert.equal(transition("RUNNING", "pause")?.state, "PAUSED");
  assert.equal(transition("PAUSED", "resume", { resumeWithinScheduleAndCaps: false })?.reason, "RESUME_OUT_OF_BOUNDS");
  assert.equal(transition("PAUSED", "close", { allAssignedCellsAccounted: false })?.reason, "ASSIGNMENTS_INCOMPLETE");
  assert.equal(transition("RUNNING", "close")?.state, "CLOSED");
});

test("settlement, blinded scoring, and independent replay gate analyzed state", () => {
  assert.equal(transition("CLOSED", "settle", { invoicesReconciled: false })?.reason, "INVOICES_UNRECONCILED");
  assert.equal(transition("CLOSED", "settle")?.state, "SETTLED");
  assert.equal(transition("SETTLED", "score", { blindedEvidenceLocked: false })?.reason, "BLINDED_EVIDENCE_NOT_LOCKED");
  assert.equal(transition("SETTLED", "score", { unblindApproved: false })?.reason, "UNBLIND_NOT_APPROVED");
  assert.equal(transition("SETTLED", "score")?.state, "SCORED");
  assert.equal(transition("SCORED", "analyze", { independentReplayComplete: false })?.reason, "INDEPENDENT_REPLAY_INCOMPLETE");
  assert.equal(transition("SCORED", "analyze")?.state, "ANALYZED");
});

test("illegal transitions and malformed inputs fail closed; revocation preserves history boundary", () => {
  assert.equal(transition("DRAFT", "start")?.reason, "TRANSITION_NOT_ALLOWED");
  assert.equal(transition("ANALYZED", "revoke")?.state, "REVOKED");
  assert.equal(transition("REVOKED", "start")?.reason, "TRANSITION_NOT_ALLOWED");
  assert.equal(guardQualificationStudyTransitionV1({ schemaVersion: 1, state: "DRAFT", action: "seal", facts: {} }), null);
});
