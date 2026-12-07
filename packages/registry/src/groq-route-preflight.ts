import { z } from "zod";
import { RegistryGroqModelFactsCandidateV1 } from "./source-model-inventory.js";
import { RegistryGroqEndpointFactsCandidateV1 } from "./groq-endpoint-facts.js";

const AccountModelV1 = z.strictObject({
  modelId: z.string().min(1).max(512),
  lifecycle: z.enum(["active", "unknown", "deprecated", "retired"]),
});

export type GroqRoutePreflightReasonV1 =
  | "ACCOUNT_MODEL_MISMATCH"
  | "ACCOUNT_MODEL_NOT_ACTIVE"
  | "MODEL_FACT_MODEL_MISMATCH"
  | "MODEL_FACTS_NOT_SOURCE_BOUND"
  | "MODEL_FACTS_STALE"
  | "ENDPOINT_FACTS_NOT_SOURCE_BOUND"
  | "ENDPOINT_FACTS_STALE"
  | "TOKEN_PRICE_INVALID";

export type GroqRoutePreflightV1 =
  | { status: "blocked"; reasons: GroqRoutePreflightReasonV1[] }
  | {
      status: "candidate_facts_ready";
      providerKey: "groq";
      modelId: string;
      endpointProfile: "groq_chat_completions_json_v1";
      endpointUrl: "https://api.groq.com/openai/v1/chat/completions";
      requestScope: "text_input_json_output";
      contextLimitTokens: number;
      outputLimitTokens: number;
      tokenPricesUsdPerToken: { input: string; output: string; cachedInput?: string };
      sourceEvidence: { observationId: string; responseDigest: string; verifiedUri: string; fetchedAtUtc: string };
      endpointSourceEvidence: { observationId: string; responseDigest: string; verifiedUri: string; fetchedAtUtc: string };
      routeAuthorityGranted: false;
    };

const DECIMAL = /^(?:0|[1-9][0-9]{0,11})(?:\.[0-9]{1,12})?$/u;

/**
 * Decide whether the exact owner-selected Groq model has fresh, source-bound
 * public facts and a matching current account listing for route preparation.
 * This is a candidate preflight only. It cannot approve a tariff, policy,
 * entitlement, route binding, release, or provider send.
 */
export function preflightOwnerSelectedGroqRouteV1(input: {
  selectedModelId: string;
  accountModel: unknown;
  modelFacts: unknown;
  endpointFacts?: unknown;
  nowUtc: string;
  maxSourceAgeMs: number;
}): GroqRoutePreflightV1 {
  const reasons = new Set<GroqRoutePreflightReasonV1>();
  const account = AccountModelV1.safeParse(input.accountModel);
  const candidate = RegistryGroqModelFactsCandidateV1.safeParse(input.modelFacts);
  const now = Date.parse(input.nowUtc);

  if (!account.success || account.data.modelId !== input.selectedModelId) reasons.add("ACCOUNT_MODEL_MISMATCH");
  else if (account.data.lifecycle !== "active") reasons.add("ACCOUNT_MODEL_NOT_ACTIVE");

  if (!candidate.success) {
    reasons.add("MODEL_FACTS_NOT_SOURCE_BOUND");
  } else {
    const facts = candidate.data;
    if (facts.modelId !== input.selectedModelId) reasons.add("MODEL_FACT_MODEL_MISMATCH");
    const expectedUri = `https://console.groq.com/docs/model/${input.selectedModelId}`;
    const evidence = facts.evidence[0];
    if (facts.disposition !== "candidate_only_no_route_authority"
      || facts.providerKey !== "groq"
      || facts.sourceKey !== "groq.public-model-facts"
      || facts.parserRevision !== "groq.public-model-facts.html.v1"
      || !evidence || evidence.verifiedUri !== expectedUri) {
      reasons.add("MODEL_FACTS_NOT_SOURCE_BOUND");
    }
    const observedAt = Date.parse(evidence?.fetchedAtUtc ?? "");
    if (!Number.isFinite(now) || !Number.isFinite(input.maxSourceAgeMs) || input.maxSourceAgeMs < 0
      || !Number.isFinite(observedAt) || observedAt > now || now - observedAt > input.maxSourceAgeMs) {
      reasons.add("MODEL_FACTS_STALE");
    }
    const claims = facts.publicDocumentationClaims;
    if (![claims.inputUsdPerMillionTokens, claims.outputUsdPerMillionTokens,
      ...(claims.cachedInputUsdPerMillionTokens === null ? [] : [claims.cachedInputUsdPerMillionTokens])]
      .every((value) => DECIMAL.test(value))) {
      reasons.add("TOKEN_PRICE_INVALID");
    }
  }

  const endpointFacts = RegistryGroqEndpointFactsCandidateV1.safeParse(input.endpointFacts);
  if (!endpointFacts.success) {
    reasons.add("ENDPOINT_FACTS_NOT_SOURCE_BOUND");
  } else {
    const endpoint = endpointFacts.data;
    if (endpoint.disposition !== "candidate_only_no_route_authority"
      || endpoint.providerKey !== "groq"
      || endpoint.sourceKey !== "groq.public-api-reference"
      || endpoint.parserRevision !== "groq.api-reference.html.v1"
      || endpoint.operation.method !== "POST"
      || endpoint.operation.endpointUrl !== "https://api.groq.com/openai/v1/chat/completions"
      || endpoint.operation.path !== "/openai/v1/chat/completions"
      || endpoint.operation.requiredModelField !== "model"
      || endpoint.operation.requestMessagesField !== "messages"
      || endpoint.operation.nonStreamingJsonResponse !== true
      || endpoint.operation.returnedModelIdentity !== true
      || endpoint.operation.returnedTokenUsage !== true
      || endpoint.evidence.verifiedUri !== "https://console.groq.com/docs/api-reference") {
      reasons.add("ENDPOINT_FACTS_NOT_SOURCE_BOUND");
    }
    const endpointObservedAt = Date.parse(endpoint.evidence.fetchedAtUtc);
    if (!Number.isFinite(now) || !Number.isFinite(input.maxSourceAgeMs) || input.maxSourceAgeMs < 0
      || !Number.isFinite(endpointObservedAt) || endpointObservedAt > now
      || now - endpointObservedAt > input.maxSourceAgeMs) {
      reasons.add("ENDPOINT_FACTS_STALE");
    }
  }

  if (reasons.size > 0) return { status: "blocked", reasons: [...reasons].sort() };

  const facts = RegistryGroqModelFactsCandidateV1.parse(input.modelFacts);
  const endpoint = RegistryGroqEndpointFactsCandidateV1.parse(input.endpointFacts);
  const claims = facts.publicDocumentationClaims;
  return {
    status: "candidate_facts_ready",
    providerKey: "groq",
    modelId: input.selectedModelId,
    endpointProfile: "groq_chat_completions_json_v1",
    endpointUrl: "https://api.groq.com/openai/v1/chat/completions",
    requestScope: "text_input_json_output",
    contextLimitTokens: claims.contextWindowTokens,
    outputLimitTokens: claims.maxOutputTokens,
    tokenPricesUsdPerToken: {
      input: usdPerMillionToUsdPerToken(claims.inputUsdPerMillionTokens),
      output: usdPerMillionToUsdPerToken(claims.outputUsdPerMillionTokens),
      ...(claims.cachedInputUsdPerMillionTokens === null ? {} : {
        cachedInput: usdPerMillionToUsdPerToken(claims.cachedInputUsdPerMillionTokens),
      }),
    },
      sourceEvidence: facts.evidence[0]!,
    endpointSourceEvidence: endpoint.evidence,
    routeAuthorityGranted: false,
  };
}

/** Preserve exact decimal meaning; never round published tariff facts via Number. */
function usdPerMillionToUsdPerToken(value: string): string {
  const [whole, fraction = ""] = value.split(".");
  const digits = BigInt(`${whole}${fraction}`);
  const scale = fraction.length + 6;
  const denominator = 10n ** BigInt(scale);
  const integer = digits / denominator;
  const remainder = (digits % denominator).toString().padStart(scale, "0").replace(/0+$/u, "");
  return remainder.length > 0 ? `${integer}.${remainder}` : integer.toString();
}
