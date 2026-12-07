import { z } from "zod";

const VerifierIdentityProjectionV1 = z.strictObject({
  login: z.literal("noitra_verifier_login"),
  effective_role: z.string(),
  verifier_membership: z.literal(true),
  worker_membership: z.literal(false),
  web_membership: z.literal(false),
  can_resolve_verifier_secret: z.literal(true),
  can_persist_signed_assessment: z.literal(false),
  can_claim_evaluation_verifier_job: z.literal(true),
  can_renew_evaluation_verifier_job: z.literal(true),
  can_authorize_evaluation_verifier_assessment: z.literal(true),
  can_persist_authorized_evaluation_verifier_assessment: z.literal(true),
  can_read_evaluation_gate_policy: z.literal(true),
  can_read_evaluation_predicate_configs: z.literal(true),
  can_read_evaluation_deliverable_sources: z.literal(true),
  can_read_evaluation_context_pack: z.literal(true),
  can_read_context_fragment: z.literal(true),
  direct_context_pack_read: z.literal(false),
  can_read_evaluation_verifier_revision_bindings: z.literal(true),
  vault_secret_relation_exists: z.literal(true),
  worker_can_request_evaluation_verifier_job: z.literal(true),
  direct_vault_read: z.literal(false),
  worker_can_persist_signed_assessment: z.literal(false),
});

/** Validate the live PostgreSQL identity and privilege projection without exposing connection data. */
export function validateEvaluationVerifierDatabaseIdentityV1(value: unknown, projectRef: string): {
  login: string;
  effectiveRole: string;
  verifierMembership: true;
  workerMembership: false;
  webMembership: false;
  directVaultRead: false;
  workerCanPersistSignedAssessment: false;
  canClaimEvaluationVerifierJob: true;
  canRenewEvaluationVerifierJob: true;
  canAuthorizeEvaluationVerifierAssessment: true;
  canPersistAuthorizedEvaluationVerifierAssessment: true;
  workerCanRequestEvaluationVerifierJob: true;
  canReadEvaluationGatePolicy: true;
  canReadEvaluationPredicateConfigs: true;
  canReadEvaluationDeliverableSources: true;
  canReadEvaluationContextPack: true;
  canReadContextFragment: true;
  directContextPackRead: false;
  canReadEvaluationVerifierRevisionBindings: true;
} | null {
  const parsedProjectRef = z.string().regex(/^[a-z0-9]{20}$/).safeParse(projectRef);
  if (!parsedProjectRef.success) return null;
  const parsed = VerifierIdentityProjectionV1.safeParse(value);
  const expectedLogin = "noitra_verifier_login";
  if (!parsed.success || parsed.data.login !== expectedLogin
    || parsed.data.effective_role !== parsed.data.login) return null;
  return {
    login: parsed.data.login,
    effectiveRole: parsed.data.effective_role,
    verifierMembership: parsed.data.verifier_membership,
    workerMembership: parsed.data.worker_membership,
    webMembership: parsed.data.web_membership,
    directVaultRead: parsed.data.direct_vault_read,
    workerCanPersistSignedAssessment: parsed.data.worker_can_persist_signed_assessment,
    canClaimEvaluationVerifierJob: parsed.data.can_claim_evaluation_verifier_job,
    canRenewEvaluationVerifierJob: parsed.data.can_renew_evaluation_verifier_job,
    canAuthorizeEvaluationVerifierAssessment: parsed.data.can_authorize_evaluation_verifier_assessment,
    canPersistAuthorizedEvaluationVerifierAssessment: parsed.data.can_persist_authorized_evaluation_verifier_assessment,
    workerCanRequestEvaluationVerifierJob: parsed.data.worker_can_request_evaluation_verifier_job,
    canReadEvaluationGatePolicy: parsed.data.can_read_evaluation_gate_policy,
    canReadEvaluationPredicateConfigs: parsed.data.can_read_evaluation_predicate_configs,
    canReadEvaluationDeliverableSources: parsed.data.can_read_evaluation_deliverable_sources,
    canReadEvaluationContextPack: parsed.data.can_read_evaluation_context_pack,
    canReadContextFragment: parsed.data.can_read_context_fragment,
    directContextPackRead: parsed.data.direct_context_pack_read,
    canReadEvaluationVerifierRevisionBindings: parsed.data.can_read_evaluation_verifier_revision_bindings,
  };
}
