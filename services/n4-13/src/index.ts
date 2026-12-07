export { createLabHttpServer, type LabIdentityAuthenticator, type LabMachineIdentityAuthenticator } from "./http.js";
export { SupabaseLabIdentityAuthenticator, type LabAuthenticationResult } from "./supabase-auth.js";
export {
  authorizeEvaluationLabGradeV1,
  evaluationLabGradeSignatureMessageV1,
  verifyEvaluationLabGradeEnvelopeSignatureV1,
  type GradeAuthorizationResultV1,
  type GradeSignatureVerificationResultV1,
} from "./grade-signature.js";
