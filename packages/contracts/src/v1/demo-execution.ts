import { z } from "zod";
const UuidV1 = z.uuid();

export const DemoModelOptionsV1 = z.strictObject({
  schemaVersion: z.literal(1),
  credentialHandleId: UuidV1,
  providerKey: z.literal("groq"),
  providerVerifiedAtUtc: z.iso.datetime({ offset: true }),
  models: z.array(z.strictObject({
    modelId: z.string().min(1).max(256),
    displayName: z.string().min(1).max(256),
    lifecycle: z.literal("active"),
    accountObservedAtUtc: z.iso.datetime({ offset: true }),
    modelFactsCandidateId: UuidV1,
    modelFactsObservationId: UuidV1,
    modelFactsObservedAtUtc: z.iso.datetime({ offset: true }),
    modelFactsUri: z.url(),
    contextWindowTokens: z.number().int().positive(),
    maxOutputTokens: z.number().int().positive(),
    inputUsdPerMillionTokens: z.string().regex(/^\d+(?:\.\d{1,12})?$/u),
    outputUsdPerMillionTokens: z.string().regex(/^\d+(?:\.\d{1,12})?$/u),
    endpointFactsCandidateId: UuidV1,
    endpointFactsObservationId: UuidV1,
    endpointFactsObservedAtUtc: z.iso.datetime({ offset: true }),
    endpointUrl: z.literal("https://api.groq.com/openai/v1/chat/completions"),
  })).max(2_000),
  interpretation: z.string().min(1).max(300),
});

export const DemoExecutionRequestV1 = z.strictObject({
  schemaVersion: z.literal(1),
  mode: z.enum(["work", "war"]),
  credentialHandleId: UuidV1,
  modelId: z.string().min(1).max(256).regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/u),
  prompt: z.string().trim().min(1).max(8_192),
});

export const DemoExecutionAttemptV1 = z.strictObject({
  modelId: z.string().min(1).max(256),
  output: z.string().max(65_536),
  inputTokens: z.number().int().min(0).max(131_072),
  outputTokens: z.number().int().min(0).max(768),
  latencyMs: z.number().int().min(0).max(120_000),
  estimatedCostUsd: z.string().regex(/^\d+(?:\.\d{1,12})?$/u),
});
export const DemoExecutionCompletionV1 = z.strictObject({
  schemaVersion: z.literal(1),
  runId: UuidV1,
  status: z.literal("succeeded"),
  mode: z.enum(["work", "war"]),
  providerKey: z.literal("groq"),
  requestedModelId: z.string().min(1).max(256),
  raw: DemoExecutionAttemptV1.nullable(),
  amplified: DemoExecutionAttemptV1,
  totalEstimatedCostUsd: z.string().regex(/^\d+(?:\.\d{1,12})?$/u),
  modelFactsObservationId: UuidV1,
  endpointFactsObservationId: UuidV1,
  costBasis: z.string().min(1).max(240),
});

export type DemoModelOptions = z.infer<typeof DemoModelOptionsV1>;
export type DemoExecutionRequest = z.infer<typeof DemoExecutionRequestV1>;
export type DemoExecutionCompletion = z.infer<typeof DemoExecutionCompletionV1>;
