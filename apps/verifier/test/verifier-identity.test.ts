import assert from "node:assert/strict";
import test from "node:test";
import { validateEvaluationVerifierDatabaseIdentityV1 } from "../src/verifier-identity.js";

const validProjection = {
  login: "noitra_verifier_login",
  effective_role: "noitra_verifier_login",
  verifier_membership: true,
  worker_membership: false,
  web_membership: false,
  can_resolve_verifier_secret: true,
  can_persist_signed_assessment: false,
  can_claim_evaluation_verifier_job: true,
  can_renew_evaluation_verifier_job: true,
  can_authorize_evaluation_verifier_assessment: true,
  can_persist_authorized_evaluation_verifier_assessment: true,
  can_read_evaluation_gate_policy: true,
  can_read_evaluation_predicate_configs: true,
  can_read_evaluation_deliverable_sources: true,
  can_read_evaluation_context_pack: true,
  can_read_context_fragment: true,
  direct_context_pack_read: false,
  can_read_evaluation_verifier_revision_bindings: true,
  vault_secret_relation_exists: true,
  worker_can_request_evaluation_verifier_job: true,
  direct_vault_read: false,
  worker_can_persist_signed_assessment: false,
};
const projectRef = "moikmkmowvizespxikas";

test("accepts only the live dedicated verifier identity and expected grants", () => {
  assert.deepEqual(validateEvaluationVerifierDatabaseIdentityV1(validProjection, projectRef), {
    login: validProjection.login,
    effectiveRole: validProjection.effective_role,
    verifierMembership: true,
    workerMembership: false,
    webMembership: false,
    directVaultRead: false,
    workerCanPersistSignedAssessment: false,
    canClaimEvaluationVerifierJob: true,
    canRenewEvaluationVerifierJob: true,
    canAuthorizeEvaluationVerifierAssessment: true,
    canPersistAuthorizedEvaluationVerifierAssessment: true,
    workerCanRequestEvaluationVerifierJob: true,
    canReadEvaluationGatePolicy: true,
    canReadEvaluationPredicateConfigs: true,
    canReadEvaluationDeliverableSources: true,
    canReadEvaluationContextPack: true,
    canReadContextFragment: true,
    directContextPackRead: false,
    canReadEvaluationVerifierRevisionBindings: true,
  });
});

test("rejects elevated, inherited, mismatched, or direct Vault identities", () => {
  for (const patch of [
    { login: "postgres", effective_role: "postgres" },
    { effective_role: "noitra_rpc_owner" },
    { worker_membership: true },
    { web_membership: true },
    { direct_vault_read: true },
    { can_persist_signed_assessment: true },
    { can_claim_evaluation_verifier_job: false },
    { can_renew_evaluation_verifier_job: false },
    { can_authorize_evaluation_verifier_assessment: false },
    { can_persist_authorized_evaluation_verifier_assessment: false },
    { can_read_evaluation_gate_policy: false },
    { can_read_evaluation_predicate_configs: false },
    { can_read_evaluation_deliverable_sources: false },
    { can_read_evaluation_context_pack: false },
    { can_read_context_fragment: false },
    { direct_context_pack_read: true },
    { can_read_evaluation_verifier_revision_bindings: false },
    { worker_can_persist_signed_assessment: true },
    { worker_can_request_evaluation_verifier_job: false },
    { login: "noitra_verifier_login.moikmkmowvizespxikas", effective_role: "noitra_verifier_login.moikmkmowvizespxikas" },
  ]) {
    assert.equal(validateEvaluationVerifierDatabaseIdentityV1({ ...validProjection, ...patch }, projectRef), null);
  }
});

test("rejects incomplete or extra privilege projections", () => {
  const { direct_vault_read: _directVaultRead, ...missing } = validProjection;
  assert.equal(validateEvaluationVerifierDatabaseIdentityV1(missing, projectRef), null);
  assert.equal(validateEvaluationVerifierDatabaseIdentityV1({ ...validProjection, unexpected: true }, projectRef), null);
  assert.equal(validateEvaluationVerifierDatabaseIdentityV1(validProjection, "invalid-ref"), null);
});
