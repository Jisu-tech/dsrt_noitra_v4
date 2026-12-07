import { verifierDatabaseQueryV1 } from "./database.js";
import { readSettledEvaluationCandidateBytesV1 } from "./evaluation-candidate-bytes.js";
import type { EvaluationCandidateBytesResultV1 } from "./evaluation-candidate-bytes.js";
import { loadAuthorizedEvaluationSourceV1, readAuthorizedEvaluationSourceV1 } from "./evaluation-source-authority.js";
import type { EvaluationVerifierSourceQueryV1, EvaluationVerifierSourceResultV1 } from "./evaluation-source-authority.js";

type Source = Extract<EvaluationVerifierSourceResultV1, { ok: true }>;
type SourceProjection = Source["source"];
type Readers = NonNullable<Parameters<typeof readAuthorizedEvaluationSourceV1>[0]["readers"]>;
type SourceFailure = Extract<EvaluationVerifierSourceResultV1, { ok: false }>;
type BytesFailure = Extract<EvaluationCandidateBytesResultV1, { ok: false }>;

export type EvaluationCandidateReadResultV1 =
  | { ok: false; reason: SourceFailure["reason"] | BytesFailure["reason"] }
  | { ok: true; source: SourceProjection; policyDigest: string; configDigests: string[];
      policy: Source["policy"]; predicateConfigs: Source["predicateConfigs"];
      verifierBindings: Source["verifierBindings"];
      policyCheckedAtUtc: string; configsCheckedAtUtc: string; candidateBytes: Buffer;
      candidateBytesDigest: string; interpretation: "authorized_source_policy_and_candidate_bytes_digest_checked" };

/** Compose the verifier-only settled-source reader with the separate-token byte broker. */
export async function readAuthorizedEvaluationCandidateV1(input: {
  workspaceId: string;
  attemptId: string;
  evaluationId: string;
  query?: EvaluationVerifierSourceQueryV1;
  readers?: Readers;
  brokerUrl?: string;
  brokerToken?: string;
  fetcher?: typeof fetch;
}): Promise<EvaluationCandidateReadResultV1> {
  const sourceResult = input.query
    ? await readAuthorizedEvaluationSourceV1({ query: input.query, ...(input.readers ? { readers: input.readers } : {}),
      workspaceId: input.workspaceId, attemptId: input.attemptId, evaluationId: input.evaluationId })
    : await loadAuthorizedEvaluationSourceV1({ workspaceId: input.workspaceId,
      attemptId: input.attemptId, evaluationId: input.evaluationId });
  if (!sourceResult.ok) return sourceResult;

  const bytes = await readSettledEvaluationCandidateBytesV1({
    material: { workspaceId: sourceResult.source.workspaceId, attemptId: sourceResult.source.attemptId,
      evaluationId: sourceResult.source.evaluationId,
      requestProof: sourceResult.source.requestProof,
      candidateManifest: sourceResult.source.candidateManifest },
    ...(input.brokerUrl ? { brokerUrl: input.brokerUrl } : {}),
    ...(input.brokerToken ? { brokerToken: input.brokerToken } : {}),
    ...(input.fetcher ? { fetcher: input.fetcher } : {}),
  });
  if (!bytes.ok) return bytes;
  return { ok: true, source: sourceResult.source, policyDigest: sourceResult.policyDigest,
    policy: sourceResult.policy, predicateConfigs: sourceResult.predicateConfigs,
    verifierBindings: sourceResult.verifierBindings,
    configDigests: sourceResult.configDigests, policyCheckedAtUtc: sourceResult.policyCheckedAtUtc,
    configsCheckedAtUtc: sourceResult.configsCheckedAtUtc, candidateBytes: bytes.bytes,
    candidateBytesDigest: bytes.sha256, interpretation: "authorized_source_policy_and_candidate_bytes_digest_checked" };
}

/** Production entry uses only the dedicated verifier pool and verifier-only broker credential. */
export async function loadAuthorizedEvaluationCandidateV1(input: {
  workspaceId: string;
  attemptId: string;
  evaluationId: string;
}): Promise<EvaluationCandidateReadResultV1> {
  return readAuthorizedEvaluationCandidateV1({ ...input, query: verifierDatabaseQueryV1 });
}
