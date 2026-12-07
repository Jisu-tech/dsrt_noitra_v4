import { createHash } from "node:crypto";
import { digestJson } from "@noitra/admission";
import { EXECUTION_MAX_OUTPUT_BYTES_V1, ExecutionCandidateArtifactV1, ExecutionRequestProofV1 } from "@noitra/contracts/v1";
import { z } from "zod";

const MAX_CANDIDATE_BYTES = EXECUTION_MAX_OUTPUT_BYTES_V1;
const MIN_BROKER_TOKEN_BYTES = 32;
const CandidateMaterialV1 = z.object({
  workspaceId: z.uuid(), attemptId: z.uuid(), evaluationId: z.uuid(),
  requestProof: ExecutionRequestProofV1, candidateManifest: ExecutionCandidateArtifactV1,
}).strict();

export type EvaluationCandidateMaterialV1 = {
  workspaceId: string;
  attemptId: string;
  evaluationId: string;
  requestProof: z.infer<typeof ExecutionRequestProofV1>;
  candidateManifest: z.infer<typeof ExecutionCandidateArtifactV1>;
};

export type EvaluationCandidateBytesResultV1 =
  | { ok: false; reason: "MATERIAL_INVALID" | "CONFIGURATION_INVALID" | "BROKER_UNAVAILABLE" | "BROKER_REJECTED"
      | "CONTENT_TYPE_INVALID" | "CONTENT_LENGTH_INVALID" | "CONTENT_TOO_LARGE" | "CONTENT_DIGEST_INVALID" }
  | { ok: true; bytes: Buffer; sha256: string; byteLength: number;
      interpretation: "settled_candidate_bytes_digest_checked" };

/** Read candidate bytes only through the verifier-token broker route, which independently reloads the settled DB source. */
export async function readSettledEvaluationCandidateBytesV1(input: {
  material: EvaluationCandidateMaterialV1;
  brokerUrl?: string;
  brokerToken?: string;
  fetcher?: typeof fetch;
}): Promise<EvaluationCandidateBytesResultV1> {
  const materialRead = CandidateMaterialV1.safeParse(input.material);
  if (!materialRead.success) return { ok: false, reason: "MATERIAL_INVALID" };
  const material = materialRead.data;
  const { digest: proofDigest, ...proofBody } = material.requestProof;
  if (digestJson(proofBody) !== proofDigest
    || material.requestProof.workspaceId !== material.workspaceId
    || material.requestProof.attemptId !== material.attemptId
    || material.candidateManifest.digest !== digestJson(material.candidateManifest.body)
    || material.candidateManifest.body.workspaceId !== material.workspaceId
    || material.candidateManifest.body.attemptId !== material.attemptId
    || material.candidateManifest.body.runId !== material.requestProof.runId
    || material.candidateManifest.body.laneId !== material.requestProof.laneId
    || material.candidateManifest.body.bindingGeneration !== material.requestProof.bindingGeneration
    || material.candidateManifest.body.nodeId !== material.requestProof.nodeId
    || material.candidateManifest.body.requestProofDigest !== proofDigest) {
    return { ok: false, reason: "MATERIAL_INVALID" };
  }
  const brokerUrlText = input.brokerUrl ?? process.env.NOITRA_STORAGE_BROKER_URL;
  const token = input.brokerToken ?? process.env.NOITRA_VERIFIER_STORAGE_BROKER_TOKEN;
  let brokerUrl: URL;
  try {
    brokerUrl = new URL(brokerUrlText ?? "");
    const local = ["localhost", "127.0.0.1", "::1", "[::1]"].includes(brokerUrl.hostname);
    if ((brokerUrl.protocol !== "https:" && !(brokerUrl.protocol === "http:" && local))
      || brokerUrl.username || brokerUrl.password || brokerUrl.search || brokerUrl.hash
      || !token || Buffer.byteLength(token, "utf8") < MIN_BROKER_TOKEN_BYTES) {
      return { ok: false, reason: "CONFIGURATION_INVALID" };
    }
  } catch {
    return { ok: false, reason: "CONFIGURATION_INVALID" };
  }

  const endpoint = new URL(`/internal/v1/verifier/workspaces/${encodeURIComponent(material.workspaceId)}`
    + `/attempts/${encodeURIComponent(material.attemptId)}/evaluations/${encodeURIComponent(material.evaluationId)}`
    + "/candidate-content", brokerUrl);
  let response: Response;
  try {
    response = await (input.fetcher ?? fetch)(endpoint, {
      method: "POST",
      redirect: "error",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/octet-stream" },
      body: JSON.stringify({ schemaVersion: 1, requestProof: material.requestProof,
        candidateManifest: material.candidateManifest }),
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    return { ok: false, reason: "BROKER_UNAVAILABLE" };
  }
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => undefined);
    return { ok: false, reason: "BROKER_REJECTED" };
  }
  if (response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/octet-stream") {
    await response.body?.cancel().catch(() => undefined);
    return { ok: false, reason: "CONTENT_TYPE_INVALID" };
  }
  const expectedLength = material.candidateManifest.body.byteLength;
  const declaredLength = response.headers.get("content-length");
  if (!declaredLength || !/^\d{1,7}$/.test(declaredLength) || Number(declaredLength) !== expectedLength
    || expectedLength < 1 || expectedLength > MAX_CANDIDATE_BYTES || !response.body) {
    await response.body?.cancel().catch(() => undefined);
    return { ok: false, reason: "CONTENT_LENGTH_INVALID" };
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      total += part.value.byteLength;
      if (total > expectedLength || total > MAX_CANDIDATE_BYTES) {
        await reader.cancel().catch(() => undefined);
        return { ok: false, reason: "CONTENT_TOO_LARGE" };
      }
      chunks.push(part.value);
    }
  } catch {
    return { ok: false, reason: "BROKER_UNAVAILABLE" };
  } finally {
    reader.releaseLock();
  }
  if (total !== expectedLength) return { ok: false, reason: "CONTENT_LENGTH_INVALID" };
  const bytes = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)), total);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (sha256 !== material.candidateManifest.body.contentSha256) {
    return { ok: false, reason: "CONTENT_DIGEST_INVALID" };
  }
  return { ok: true, bytes, sha256, byteLength: bytes.byteLength,
    interpretation: "settled_candidate_bytes_digest_checked" };
}
