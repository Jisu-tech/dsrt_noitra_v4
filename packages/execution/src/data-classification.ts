import { canonicalJson, digestJson } from "@noitra/admission";
import { createHash } from "node:crypto";
import { z } from "zod";
import { ProviderTextPromptV1, validateProviderRequestBodyV1 } from "./request-payload.js";
import {
  DataClassificationDispatchProofV1,
  DataClassificationDispatchProofV1Body,
  FutureInputClassificationEnvelopeV1,
  FutureInputClassificationEnvelopeV1Body,
  FutureInputPromptByteBoundV1,
} from "@noitra/contracts/v2";

export const NOITRA_DATA_TAXONOMY_REVISION_V1 = "noitra-data-taxonomy-v1" as const;
export const NOITRA_DATA_CLASSIFIER_REVISION_V1 = "noitra-provider-text-rules-v1" as const;
type DataClassIdV1 = "credential_material" | "financial_data" | "health_data" | "personal_data" | "security_sensitive" | "workspace_private";

const TaxonomyBodyV1 = {
  schemaVersion: 1,
  revision: NOITRA_DATA_TAXONOMY_REVISION_V1,
  classes: [
    { id: "credential_material", meaning: "Recognized authentication secrets, tokens, or private keys." },
    { id: "financial_data", meaning: "Recognized payment-card data or explicit financial records." },
    { id: "health_data", meaning: "Text with explicit health-care or medical context." },
    { id: "personal_data", meaning: "Recognized direct personal identifiers." },
    { id: "security_sensitive", meaning: "Text with explicit vulnerability or incident-response context." },
    { id: "workspace_private", meaning: "All task and workspace-derived text; never considered public by default." },
  ],
  defaultClass: "workspace_private",
  unsupportedHandling: "fail_closed",
  detectionScope: "exact_provider_text_payload",
} as const;

export const NOITRA_DATA_TAXONOMY_V1 = Object.freeze({
  ...TaxonomyBodyV1,
  digest: digestJson(TaxonomyBodyV1),
});

/** Seal a conservative class-permission upper set to the future-input byte/schema bound. */
export function buildFutureInputClassificationEnvelopeV1(boundValue: unknown) {
  const bound = FutureInputPromptByteBoundV1.safeParse(boundValue);
  if (!bound.success || NOITRA_DATA_TAXONOMY_V1.digest !== bound.data.taxonomyDigest
    || NOITRA_DATA_TAXONOMY_V1.revision !== bound.data.taxonomyRevision) return null;
  const { digest: boundDigest, ...boundBody } = bound.data;
  if (digestJson(boundBody) !== boundDigest) return null;
  const body = FutureInputClassificationEnvelopeV1Body.safeParse({
    schemaVersion: 1,
    assurance: "all_taxonomy_classes_possible",
    futureInputBoundDigest: bound.data.digest,
    taxonomyRevision: NOITRA_DATA_TAXONOMY_V1.revision,
    taxonomyDigest: NOITRA_DATA_TAXONOMY_V1.digest,
    requiredDataClasses: NOITRA_DATA_TAXONOMY_V1.classes.map((item) => item.id).sort(),
  });
  return body.success ? FutureInputClassificationEnvelopeV1.safeParse({
    ...body.data, digest: digestJson(body.data),
  }).data ?? null : null;
}

/** Check dispatch's exact prompt classification against the admitted upper set. */
export function verifyFutureInputClassificationAtDispatchV1(inputValue: {
  envelope: unknown;
  futureInputBound: unknown;
  exactClassification: unknown;
}): boolean {
  const envelope = FutureInputClassificationEnvelopeV1.safeParse(inputValue.envelope);
  const bound = FutureInputPromptByteBoundV1.safeParse(inputValue.futureInputBound);
  const exact = DataClassificationReceiptV1.safeParse(inputValue.exactClassification);
  if (!envelope.success || !bound.success || !exact.success
    || NOITRA_DATA_TAXONOMY_V1.digest !== envelope.data.taxonomyDigest
    || envelope.data.futureInputBoundDigest !== bound.data.digest
    || envelope.data.taxonomyDigest !== bound.data.taxonomyDigest
    || envelope.data.taxonomyRevision !== bound.data.taxonomyRevision) return false;
  const { digest, ...body } = envelope.data;
  if (digestJson(body) !== digest) return false;
  return exact.data.taxonomyDigest === envelope.data.taxonomyDigest
    && exact.data.taxonomyRevision === envelope.data.taxonomyRevision
    && exact.data.requiredDataClasses.every((classId) => envelope.data.requiredDataClasses.includes(classId));
}

/** Seal exact request classification together with the route authority it satisfies. */
export function sealDataClassificationDispatchProofV1(input: {
  requestPayloadDigest: string;
  routeBindingDigest: string;
  exactClassification: unknown;
  routeAuthority: unknown;
}) {
  const body = DataClassificationDispatchProofV1Body.safeParse({
    schemaVersion: 1,
    assurance: "exact_request_classified_within_route_authority",
    requestPayloadDigest: input.requestPayloadDigest,
    routeBindingDigest: input.routeBindingDigest,
    exactClassification: input.exactClassification,
    routeAuthority: input.routeAuthority,
  });
  if (!body.success) return null;
  return DataClassificationDispatchProofV1.safeParse({
    ...body.data,
    digest: digestJson(body.data),
  }).data ?? null;
}

/** Verify the sealed exact receipt against the current payload and pinned route envelope. */
export function verifyDataClassificationDispatchProofV1(input: {
  proof: unknown;
  requestPayloadDigest: string;
  routeBindingDigest: string;
  exactClassification: unknown;
  expectedFutureInputBoundDigest?: string;
  expectedEnvelopeDigest?: string;
}): boolean {
  const proof = DataClassificationDispatchProofV1.safeParse(input.proof);
  const exact = DataClassificationReceiptV1.safeParse(input.exactClassification);
  if (!proof.success || !exact.success
    || proof.data.requestPayloadDigest !== input.requestPayloadDigest
    || proof.data.routeBindingDigest !== input.routeBindingDigest
    || digestJson(proof.data.exactClassification) !== digestJson(exact.data)) return false;
  if (proof.data.routeAuthority.kind === "exact") {
    return input.expectedFutureInputBoundDigest === undefined
      && input.expectedEnvelopeDigest === undefined
      && proof.data.routeAuthority.classificationDigest === exact.data.dataClassificationDigest;
  }
  if (proof.data.routeAuthority.kind !== "future_upper_set") return false;
  const envelope = proof.data.routeAuthority.envelope;
  return input.expectedFutureInputBoundDigest !== undefined && input.expectedEnvelopeDigest !== undefined
    && proof.data.routeAuthority.futureInputBoundDigest === input.expectedFutureInputBoundDigest
    && envelope.futureInputBoundDigest === input.expectedFutureInputBoundDigest
    && envelope.digest === input.expectedEnvelopeDigest
    && proof.data.exactClassification.requiredDataClasses.every((item) => envelope.requiredDataClasses.includes(item));
}

const ClassificationReceiptBodyV1 = z.strictObject({
  schemaVersion: z.literal(1),
  taxonomyRevision: z.literal(NOITRA_DATA_TAXONOMY_REVISION_V1),
  taxonomyDigest: z.string().regex(/^[0-9a-f]{64}$/),
  classifierRevision: z.literal(NOITRA_DATA_CLASSIFIER_REVISION_V1),
  contentDigest: z.string().regex(/^[0-9a-f]{64}$/),
  requiredDataClasses: z.array(z.enum([
    "credential_material", "financial_data", "health_data", "personal_data",
    "security_sensitive", "workspace_private",
  ])).min(1).max(64)
    .refine((values) => new Set(values).size === values.length
      && values.every((value, index) => index === 0 || values[index - 1]! < value)),
  matchedRuleIds: z.array(z.string().regex(/^[a-z][a-z0-9_]{0,63}$/)).max(16)
    .refine((values) => new Set(values).size === values.length
      && values.every((value, index) => index === 0 || values[index - 1]! < value)),
});

export const DataClassificationReceiptV1 = z.strictObject({
  ...ClassificationReceiptBodyV1.shape,
  dataClassificationDigest: z.string().regex(/^[0-9a-f]{64}$/),
}).superRefine((receipt, ctx) => {
  const { dataClassificationDigest, ...body } = receipt;
  if (digestJson(body) !== dataClassificationDigest) {
    ctx.addIssue({ code: "custom", path: ["dataClassificationDigest"], message: "Classification digest does not match its versioned evidence." });
  }
});

export type DataClassificationReceipt = z.infer<typeof DataClassificationReceiptV1>;
export type ProviderApiSurfaceV1 = "openai_chat_completions_sse_v1" | "fireworks_chat_completions_sse_v1" | "anthropic_messages_sse_v1" | "xai_responses_sse_v1" | "cohere_chat_v2_sse_v1" | "mistral_chat_completions_sse_v1" | "openrouter_chat_completions_sse_v1" | "groq_chat_completions_json_v1";
export type DataClassificationResultV1 =
  | { ok: true; apiSurface: ProviderApiSurfaceV1 | null; receipt: DataClassificationReceipt }
  | { ok: false; reason: "CLASSIFICATION_INPUT_INVALID" | "PROVIDER_PAYLOAD_INVALID" | "TAXONOMY_DIGEST_INVALID" };

const PromptInputV1 = ProviderTextPromptV1;
const Email = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/iu;
const Phone = /(?:\+|00)\d[\d ().-]{7,}\d|\b\d{3}[-. ]?\d{3}[-. ]?\d{4}\b/u;
const UsSsn = /\b(?!000|666|9\d\d)\d{3}[- ]?(?!00)\d{2}[- ]?(?!0000)\d{4}\b/u;
const PrivateKey = /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/iu;
const BearerSecret = /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/u;
const KnownApiSecret = /\b(?:sk-[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{16,})\b/u;
const NamedSecret = /\b(?:password|passwd|api[_ -]?key|access[_ -]?token|client[_ -]?secret)\s*[:=]\s*["']?[^\s"']{12,}/iu;
const FinancialContext = /\b(?:bank account|routing number|IBAN|credit report|tax return|investment account|salary details|payment card)\b/iu;
const HealthContext = /\b(?:diagnos(?:is|ed)|prescription|medication|patient|medical record|therapy|symptom|treatment plan|health condition|hospital admission)\b/iu;
const SecurityContext = /\b(?:CVE-\d{4}-\d+|vulnerability report|exploit chain|penetration test|incident response|breach investigation)\b/iu;

/**
 * Classify the exact text-only prompt produced by the trusted server renderer.
 * The receipt contains hashes and stable rule IDs only, never prompt snippets.
 * This deterministic detector is a routing safeguard, not a compliance attestation.
 */
export function classifyProviderTextPromptV1(value: unknown): DataClassificationResultV1 {
  const prompt = PromptInputV1.safeParse(value);
  if (!prompt.success) return { ok: false, reason: "CLASSIFICATION_INPUT_INVALID" };
  if (NOITRA_DATA_TAXONOMY_V1.digest !== digestJson(TaxonomyBodyV1)) {
    return { ok: false, reason: "TAXONOMY_DIGEST_INVALID" };
  }
  const parts = [
    ...(prompt.data.systemText === null ? [] : [{ role: "system", content: prompt.data.systemText }]),
    ...prompt.data.messages.map((message) => ({ role: message.role, content: message.content })),
  ];
  return classifyTextParts(parts, null);
}

/** Reclassify the exact serialized provider request at the final pre-send preparation boundary. */
export function classifyProviderRequestPayloadV1(input: {
  payload: Uint8Array;
  requestedModelId: string;
  reservedOutputTokens: number;
}): DataClassificationResultV1 {
  if (!(input.payload instanceof Uint8Array) || input.payload.byteLength < 1 || input.payload.byteLength > 5_242_880
    || !z.string().min(1).max(512).safeParse(input.requestedModelId).success
    || !Number.isInteger(input.reservedOutputTokens) || input.reservedOutputTokens < 1) {
    return { ok: false, reason: "CLASSIFICATION_INPUT_INVALID" };
  }
  let body: unknown;
  try { body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(input.payload)) as unknown; }
  catch { return { ok: false, reason: "PROVIDER_PAYLOAD_INVALID" }; }

  const openAi = validateProviderRequestBodyV1(
    "openai_chat_completions_sse_v1", body, input.requestedModelId, input.reservedOutputTokens,
  );
  const openRouter = validateProviderRequestBodyV1(
    "openrouter_chat_completions_sse_v1", body, input.requestedModelId, input.reservedOutputTokens,
  );
  const fireworks = validateProviderRequestBodyV1(
    "fireworks_chat_completions_sse_v1", body, input.requestedModelId, input.reservedOutputTokens,
  );
  const anthropic = validateProviderRequestBodyV1(
    "anthropic_messages_sse_v1", body, input.requestedModelId, input.reservedOutputTokens,
  );
  const xai = validateProviderRequestBodyV1(
    "xai_responses_sse_v1", body, input.requestedModelId, input.reservedOutputTokens,
  );
  const cohere = validateProviderRequestBodyV1(
    "cohere_chat_v2_sse_v1", body, input.requestedModelId, input.reservedOutputTokens,
  );
  const mistral = validateProviderRequestBodyV1(
    "mistral_chat_completions_sse_v1", body, input.requestedModelId, input.reservedOutputTokens,
  );
  const groq = validateProviderRequestBodyV1(
    "groq_chat_completions_json_v1", body, input.requestedModelId, input.reservedOutputTokens,
  );
  if (Number(openAi) + Number(openRouter) + Number(fireworks) + Number(anthropic) + Number(xai) + Number(cohere) + Number(mistral) + Number(groq) !== 1) return { ok: false, reason: "PROVIDER_PAYLOAD_INVALID" };

  if (openAi || openRouter || fireworks || groq) {
    const messages = (body as { messages: Array<{ role: "system" | "user" | "assistant"; content: string }> }).messages;
    return classifyTextParts(messages.map((message) => ({ role: message.role, content: message.content })),
      openAi ? "openai_chat_completions_sse_v1" : openRouter ? "openrouter_chat_completions_sse_v1"
        : fireworks ? "fireworks_chat_completions_sse_v1" : "groq_chat_completions_json_v1");
  }
  if (xai) {
    const request = body as { input: Array<{ role: "system" | "user" | "assistant"; content: string }> };
    return classifyTextParts(request.input.map((message) => ({ role: message.role, content: message.content })),
      "xai_responses_sse_v1");
  }
  if (cohere || mistral) {
    const request = body as { messages: Array<{ role: "system" | "user" | "assistant"; content: string }> };
    return classifyTextParts(request.messages.map((message) => ({ role: message.role, content: message.content })),
      cohere ? "cohere_chat_v2_sse_v1" : "mistral_chat_completions_sse_v1");
  }
  const request = body as { system?: string; messages: Array<{ role: "user" | "assistant"; content: string }> };
  return classifyTextParts([
    ...(request.system === undefined ? [] : [{ role: "system", content: request.system }]),
    ...request.messages.map((message) => ({ role: message.role, content: message.content })),
  ], "anthropic_messages_sse_v1");
}

function classifyTextParts(
  parts: Array<{ role: string; content: string }>,
  apiSurface: ProviderApiSurfaceV1 | null,
): DataClassificationResultV1 {
  if (parts.length < 1 || parts.length > 129 || parts.some((part) => typeof part.content !== "string")) {
    return { ok: false, reason: "CLASSIFICATION_INPUT_INVALID" };
  }
  const text = parts.map((part) => part.content).join("\n");
  const matchedRuleIds: string[] = [];
  const classes = new Set<DataClassIdV1>(["workspace_private"]);
  if (PrivateKey.test(text) || BearerSecret.test(text) || KnownApiSecret.test(text) || NamedSecret.test(text)) {
    classes.add("credential_material");
    matchedRuleIds.push("credential_pattern");
  }
  if (Email.test(text) || Phone.test(text) || UsSsn.test(text)) {
    classes.add("personal_data");
    matchedRuleIds.push("direct_identifier_pattern");
  }
  if (hasPaymentCard(text) || FinancialContext.test(text)) {
    classes.add("financial_data");
    matchedRuleIds.push("financial_context_pattern");
  }
  if (HealthContext.test(text)) {
    classes.add("health_data");
    matchedRuleIds.push("health_context_pattern");
  }
  if (PrivateKey.test(text) || SecurityContext.test(text)) {
    classes.add("security_sensitive");
    matchedRuleIds.push("security_context_pattern");
  }
  const requiredDataClasses = [...classes].sort() as DataClassIdV1[];
  matchedRuleIds.sort();
  const promptText = parts.map((part) => ({ role: part.role, content: part.content }));
  const body = {
    schemaVersion: 1 as const,
    taxonomyRevision: NOITRA_DATA_TAXONOMY_REVISION_V1,
    taxonomyDigest: NOITRA_DATA_TAXONOMY_V1.digest,
    classifierRevision: NOITRA_DATA_CLASSIFIER_REVISION_V1,
    contentDigest: createHash("sha256").update(canonicalJson(promptText), "utf8").digest("hex"),
    requiredDataClasses,
    matchedRuleIds,
  };
  const receipt: DataClassificationReceipt = {
    ...body,
    dataClassificationDigest: digestJson(body),
  };
  const parsed = DataClassificationReceiptV1.safeParse(receipt);
  if (!parsed.success) return { ok: false, reason: "TAXONOMY_DIGEST_INVALID" };
  return { ok: true, apiSurface, receipt: parsed.data };
}

function hasPaymentCard(text: string): boolean {
  const candidates = text.match(/\b(?:\d[ -]?){13,19}\b/gu) ?? [];
  return candidates.some((candidate) => luhn(candidate.replace(/[ -]/gu, "")));
}

function luhn(value: string): boolean {
  if (!/^\d{13,19}$/u.test(value) || /^0+$/u.test(value)) return false;
  let sum = 0;
  let double = false;
  for (let index = value.length - 1; index >= 0; index -= 1) {
    let digit = Number(value[index]);
    if (double) { digit *= 2; if (digit > 9) digit -= 9; }
    sum += digit;
    double = !double;
  }
  return sum % 10 === 0;
}
