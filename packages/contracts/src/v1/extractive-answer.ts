import { z } from "zod";

const Id = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
const Digest = z.string().regex(/^[0-9a-f]{64}$/);

export const NOITRA_EXTRACTIVE_ANSWER_SCHEMA_REF_V1 = "schema.answer.extractive.v1" as const;
export const NOITRA_EXTRACTIVE_ANSWER_SCHEMA_REVISION_V1 = "1.0.0" as const;
export const NOITRA_EXTRACTIVE_ANSWER_RENDERER_REVISION_V1 = "noitra-extractive-answer-renderer.v1" as const;

/** A model may select exact source excerpts; it cannot add generated paraphrases to this format. */
export const NoitraExtractiveAnswerCandidateV1 = z.strictObject({
  schemaVersion: z.literal(1),
  kind: z.literal("noitra.extractive-answer.v1"),
  excerpts: z.array(z.strictObject({
    excerptId: Id,
    fragmentId: Id,
    startByte: z.number().int().min(0).max(2_147_483_647),
    endByte: z.number().int().min(1).max(2_147_483_647),
    text: z.string().min(1).max(16_384),
  }).refine((excerpt) => excerpt.startByte < excerpt.endByte)).min(1).max(128),
}).superRefine((candidate, ctx) => {
  const ids = new Set<string>();
  const spans = new Set<string>();
  for (const [index, excerpt] of candidate.excerpts.entries()) {
    const span = `${excerpt.fragmentId}\0${excerpt.startByte}\0${excerpt.endByte}`;
    if (ids.has(excerpt.excerptId)) {
      ctx.addIssue({ code: "custom", path: ["excerpts", index, "excerptId"], message: "Excerpt IDs must be unique." });
    }
    if (spans.has(span)) {
      ctx.addIssue({ code: "custom", path: ["excerpts", index], message: "A source span may appear only once." });
    }
    if (new TextEncoder().encode(excerpt.text).byteLength !== excerpt.endByte - excerpt.startByte) {
      ctx.addIssue({ code: "custom", path: ["excerpts", index, "text"], message: "Excerpt text byte length must match its source span." });
    }
    ids.add(excerpt.excerptId);
    spans.add(span);
  }
});

export const NoitraExtractiveAnswerDeliveryV1 = z.strictObject({
  schemaVersion: z.literal(1),
  kind: z.literal("noitra.delivered-extractive-answer.v1"),
  sourceCandidateDigest: Digest,
  schemaRef: z.literal(NOITRA_EXTRACTIVE_ANSWER_SCHEMA_REF_V1),
  schemaRevision: z.literal(NOITRA_EXTRACTIVE_ANSWER_SCHEMA_REVISION_V1),
  rendererRevision: z.literal(NOITRA_EXTRACTIVE_ANSWER_RENDERER_REVISION_V1),
  excerpts: z.array(z.strictObject({
    excerptId: Id,
    text: z.string().min(1).max(16_384),
    source: z.strictObject({
      fragmentId: Id,
      startByte: z.number().int().min(0).max(2_147_483_647),
      endByte: z.number().int().min(1).max(2_147_483_647),
    }).refine((source) => source.startByte < source.endByte),
  })).min(1).max(128),
});

/** Static schema body used by the approved planning catalog and send-time output validator. */
export const NoitraExtractiveAnswerJsonSchemaV1 = {
  $schema: "http://json-schema.org/draft-07/schema#",
  "x-noitra-output-media-type": "application/json",
  type: "object",
  additionalProperties: false,
  required: ["schemaVersion", "kind", "excerpts"],
  properties: {
    schemaVersion: { const: 1 },
    kind: { const: "noitra.extractive-answer.v1" },
    excerpts: {
      type: "array", minItems: 1, maxItems: 128,
      items: {
        type: "object", additionalProperties: false,
        required: ["excerptId", "fragmentId", "startByte", "endByte", "text"],
        properties: {
          excerptId: { type: "string", minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9][A-Za-z0-9._:-]*$" },
          fragmentId: { type: "string", minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9][A-Za-z0-9._:-]*$" },
          startByte: { type: "integer", minimum: 0, maximum: 2147483647 },
          endByte: { type: "integer", minimum: 1, maximum: 2147483647 },
          text: { type: "string", minLength: 1, maxLength: 16384 },
        },
      },
    },
  },
} as const;

export type NoitraExtractiveAnswerCandidate = z.infer<typeof NoitraExtractiveAnswerCandidateV1>;
export type NoitraExtractiveAnswerDelivery = z.infer<typeof NoitraExtractiveAnswerDeliveryV1>;
export type NoitraExtractiveAnswerExcerpt = NoitraExtractiveAnswerCandidate["excerpts"][number];
export type NoitraExtractiveAnswerCandidateDigest = z.infer<typeof Digest>;
