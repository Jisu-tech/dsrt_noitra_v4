import {
  NOITRA_EXTRACTIVE_ANSWER_RENDERER_REVISION_V1,
  NOITRA_EXTRACTIVE_ANSWER_SCHEMA_REF_V1,
  NOITRA_EXTRACTIVE_ANSWER_SCHEMA_REVISION_V1,
  NoitraExtractiveAnswerCandidateV1,
  NoitraExtractiveAnswerDeliveryV1,
} from "@noitra/contracts/v1";

export function projectExtractiveAnswerV1(content: string, candidateDigest: string) {
  let value: unknown;
  try { value = JSON.parse(content) as unknown; } catch { return null; }
  const candidate = NoitraExtractiveAnswerCandidateV1.safeParse(value);
  if (!candidate.success || !/^[0-9a-f]{64}$/u.test(candidateDigest)) return null;
  const delivery = NoitraExtractiveAnswerDeliveryV1.safeParse({
    schemaVersion: 1,
    kind: "noitra.delivered-extractive-answer.v1",
    sourceCandidateDigest: candidateDigest,
    schemaRef: NOITRA_EXTRACTIVE_ANSWER_SCHEMA_REF_V1,
    schemaRevision: NOITRA_EXTRACTIVE_ANSWER_SCHEMA_REVISION_V1,
    rendererRevision: NOITRA_EXTRACTIVE_ANSWER_RENDERER_REVISION_V1,
    excerpts: candidate.data.excerpts.map((excerpt) => ({
      excerptId: excerpt.excerptId,
      text: excerpt.text,
      source: { fragmentId: excerpt.fragmentId, startByte: excerpt.startByte, endByte: excerpt.endByte },
    })),
  });
  if (!delivery.success) return null;
  return {
    delivery: delivery.data,
    copyText: delivery.data.excerpts.map((excerpt) =>
      `${excerpt.text}\n\n[Source ${excerpt.source.fragmentId}, bytes ${excerpt.source.startByte}–${excerpt.source.endByte}]`).join("\n\n"),
  };
}
