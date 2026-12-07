import { createHash } from "node:crypto";
import { canonicalJson, digestJson } from "@noitra/admission";
import {
  EvaluationGateAssessmentInputV1,
  EvaluationGateAssessmentResultV1,
  EvaluationGatePolicyBodyV1,
  NoitraExtractiveAnswerCandidateV1,
  NoitraExtractiveAnswerJsonSchemaV1,
  PlanCandidateV1,
} from "@noitra/contracts/v1";
import { verifyEvaluationGateAssessmentV1 } from "@noitra/evaluation";
import { parseJsonWithoutDuplicateKeysV1 } from "@noitra/execution";
import type { Pool } from "pg";
import { z } from "zod";
import { EXECUTION_OUTPUT_SCHEMA_VALIDATOR_REVISION_V2 } from "./execution-output-schema.js";

const PredicateConfigReadV1 = z.strictObject({
  schemaVersion: z.literal(1),
  checkedAtUtc: z.iso.datetime(),
  configs: z.array(z.strictObject({
    configDigest: z.string().regex(/^[0-9a-f]{64}$/),
    predicateKind: z.string().min(1),
    predicateRevision: z.string().min(1),
    configBody: z.record(z.string(), z.unknown()),
  })).max(256),
});

/** Accept only a replayable all-pass receipt assessment for an extractive publication. */
export function readVerifiedExtractiveAnswerAssessmentV1(input: {
  evaluationInput: unknown;
  evaluationResult: unknown;
}) {
  const assessmentInput = EvaluationGateAssessmentInputV1.safeParse(input.evaluationInput);
  const assessmentResult = EvaluationGateAssessmentResultV1.safeParse(input.evaluationResult);
  if (!assessmentInput.success || !assessmentResult.success
    || assessmentResult.data.overall !== "all_pass"
    || !verifyEvaluationGateAssessmentV1(assessmentInput.data, assessmentResult.data)) return null;
  return { input: assessmentInput.data, result: assessmentResult.data };
}

/** Validate the only structured answer format allowed to cross the publication boundary. */
export async function validateExtractiveAnswerPublicationV1(input: {
  pool: Pool;
  candidateBytes: Uint8Array;
  contentSha256: string;
  schemaValidation: { schemaDigest: string; validatorRevision: string; validatedContentSha256: string; verdict: "pass" } | null;
  planCandidate: unknown;
  evaluationInput: unknown;
  evaluationResult: unknown;
}): Promise<boolean> {
  const plan = PlanCandidateV1.safeParse(input.planCandidate);
  if (!plan.success || digestJson(plan.data.body) !== plan.data.digest) return false;
  const planBody = plan.data.body;
  const verifiedAssessment = readVerifiedExtractiveAnswerAssessmentV1({
    evaluationInput: input.evaluationInput,
    evaluationResult: input.evaluationResult,
  });
  if (!verifiedAssessment) return false;
  const assessmentInput = verifiedAssessment.input;
  const assessmentResult = verifiedAssessment.result;

  const answerNodes = planBody.nodes.filter((node) => node.kind === "generate"
    && node.outputs.some((output) => output.schemaRef === "schema.answer.extractive.v1"));
  if (answerNodes.length !== 1 || answerNodes[0]!.outputs.length !== 1
    || answerNodes[0]!.outputs[0]!.port !== "answer") return false;

  const parsedJson = parseJsonWithoutDuplicateKeysV1(input.candidateBytes);
  if (!parsedJson.ok) return false;
  let canonicalBytes: Buffer;
  try { canonicalBytes = Buffer.from(canonicalJson(parsedJson.value), "utf8"); }
  catch { return false; }
  if (!canonicalBytes.equals(Buffer.from(input.candidateBytes))) return false;
  const contentDigest = createHash("sha256").update(input.candidateBytes).digest("hex");
  if (contentDigest !== input.contentSha256) return false;
  const candidate = NoitraExtractiveAnswerCandidateV1.safeParse(parsedJson.value);
  const schemaDigest = digestJson(NoitraExtractiveAnswerJsonSchemaV1);
  if (!candidate.success || input.schemaValidation?.schemaDigest !== schemaDigest
    || input.schemaValidation.validatorRevision !== EXECUTION_OUTPUT_SCHEMA_VALIDATOR_REVISION_V2
    || input.schemaValidation.validatedContentSha256 !== input.contentSha256
    || input.schemaValidation.verdict !== "pass") return false;

  const policyRead = await input.pool.query<{ policy: unknown }>(
    "select private.read_evaluation_gate_policy($1::text,$2::text) as policy",
    [assessmentInput.evaluationPolicyRevision, assessmentInput.rubricDigest],
  );
  const policyValue = policyRead.rows[0]?.policy as Record<string, unknown> | null | undefined;
  const policyBody = EvaluationGatePolicyBodyV1.safeParse(policyValue?.policyBody);
  if (!policyBody.success || !planBody.evaluationProfile
    || policyValue?.policyDigest !== planBody.evaluationProfile.policyDigest
    || policyBody.data.evaluationPolicyRevision !== assessmentInput.evaluationPolicyRevision
    || policyBody.data.rubricDigest !== assessmentInput.rubricDigest) return false;

  if (digestJson(policyBody.data) !== policyValue?.policyDigest
    || policyBody.data.evaluationPolicyRevision !== planBody.evaluationProfile.evaluationPolicyRevision
    || policyBody.data.rubricDigest !== planBody.evaluationProfile.rubricDigest) return false;
  const definitions = policyBody.data.definitions;
  const mandatorySourceGates = definitions.filter((definition) => definition.classification === "mandatory"
    && definition.acceptancePredicate.kind === "source_span_linkage");
  if (mandatorySourceGates.length === 0) return false;
  const gateById = new Map(assessmentInput.gates.map((gate) => [gate.gateId, gate]));
  const resultsById = new Map(assessmentResult.gateResults.map((result) => [result.gateId, result]));
  const receiptById = new Map(assessmentInput.receipts.map((receipt) => [receipt.body.gateId, receipt]));
  const sourceGate = mandatorySourceGates.some((definition) => {
    const gate = gateById.get(definition.gateId);
    const result = resultsById.get(definition.gateId);
    const receipt = receiptById.get(definition.gateId);
    return gate?.mandatory === true && gate.applicability === "applicable"
      && gate.targetArtifactDigest === input.contentSha256
      && result?.verdict === "pass" && result.receiptDigest !== null
      && receipt?.body.verdict === "pass" && receipt.body.targetArtifactDigest === input.contentSha256;
  });
  if (!sourceGate) return false;

  const configDigests = [...new Set(mandatorySourceGates.flatMap((definition) =>
    definition.acceptancePredicate.kind === "source_span_linkage"
      ? [definition.acceptancePredicate.configDigest] : []))];
  const configRead = await input.pool.query<{ configs: unknown }>(
    "select private.read_evaluation_predicate_configs_v1($1::text[]) as configs", [configDigests],
  );
  const configsValue = PredicateConfigReadV1.safeParse(configRead.rows[0]?.configs);
  if (!configsValue.success) return false;
  const configs = new Map(configsValue.data.configs.map((item) => [item.configDigest, item]));
  return mandatorySourceGates.every((definition) => {
    if (definition.acceptancePredicate.kind !== "source_span_linkage") return false;
    const config = configs.get(definition.acceptancePredicate.configDigest);
    return config?.predicateKind === "source_span_linkage"
      && config.predicateRevision === definition.acceptancePredicate.revision
      && digestJson(config.configBody) === definition.acceptancePredicate.configDigest
      && config.configBody.candidateFormat === "noitra.extractive-answer.v1"
      && config.configBody.requireEveryClaimLinked === true;
  });
}
