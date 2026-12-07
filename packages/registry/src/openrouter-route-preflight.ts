import { z } from "zod";
import { RegistryOpenRouterRouteFactCandidateV1 } from "./source-model-inventory.js";

const AccountModelV1 = z.strictObject({ modelId: z.string().min(1).max(512), lifecycle: z.enum(["active", "unknown", "deprecated", "retired"]) });

export type OpenRouterRoutePreflightReasonV1 =
  | "ACCOUNT_MODEL_MISMATCH"
  | "ACCOUNT_MODEL_NOT_ACTIVE"
  | "ROUTE_FACT_MODEL_MISMATCH"
  | "ROUTE_FACT_NOT_SOURCE_BOUND"
  | "ROUTE_FACT_STALE"
  | "CHAT_COMPLETIONS_SURFACE_UNCONFIRMED"
  | "TEXT_ONLY_CAPABILITY_UNCONFIRMED"
  | "CONTEXT_LIMIT_UNCONFIRMED"
  | "OUTPUT_LIMIT_UNCONFIRMED"
  | "TOKEN_PRICE_MISSING"
  | "TOKEN_PRICE_FIELDS_UNSUPPORTED";

export type OpenRouterRoutePreflightV1 =
  | { status: "blocked"; reasons: OpenRouterRoutePreflightReasonV1[] }
  | {
    status: "candidate_facts_ready";
    modelId: string;
    endpointPath: "/api/v1/chat/completions";
    contextLimitTokens: number;
    outputLimitTokens: number;
    tokenPricesUsdPerToken: { input: string; output: string; cachedInput?: string };
    sourceEvidence: { observationId: string; responseDigest: string; verifiedUri: string; fetchedAtUtc: string };
    routeAuthorityGranted: false;
  };

const TOKEN_PRICE_FIELDS = new Set(["prompt", "completion", "input_cache_read"]);
const DECIMAL = /^(?:0|[1-9][0-9]{0,11})(?:\.[0-9]{1,18})?$/u;

/**
 * Check whether current public OpenRouter facts are sufficient to begin exact
 * route compilation for an owner-selected text model. This is deliberately a
 * preflight only: it does not approve an endpoint, tariff, policy, route,
 * entitlement, execution permit, or provider send.
 */
export function preflightOwnerSelectedOpenRouterRouteV1(input: {
  selectedModelId: string;
  accountModel: unknown;
  routeFacts: unknown;
  nowUtc: string;
  maxSourceAgeMs: number;
}): OpenRouterRoutePreflightV1 {
  const reasons = new Set<OpenRouterRoutePreflightReasonV1>();
  const account = AccountModelV1.safeParse(input.accountModel);
  const routeResult = RegistryOpenRouterRouteFactCandidateV1.safeParse(input.routeFacts);
  const now = Date.parse(input.nowUtc);

  if (!account.success || account.data.modelId !== input.selectedModelId) reasons.add("ACCOUNT_MODEL_MISMATCH");
  else if (account.data.lifecycle !== "active") reasons.add("ACCOUNT_MODEL_NOT_ACTIVE");

  if (!routeResult.success) {
    reasons.add("ROUTE_FACT_NOT_SOURCE_BOUND");
  } else {
    const facts = routeResult.data.facts;
    if (routeResult.data.modelId !== input.selectedModelId) reasons.add("ROUTE_FACT_MODEL_MISMATCH");
    if (routeResult.data.disposition !== "candidate_only_no_route_authority"
      || routeResult.data.sourceKey !== "openrouter.public-route-facts"
      || routeResult.data.evidence.length !== 1
      || routeResult.data.evidence[0]?.verifiedUri !== "https://openrouter.ai/api/v1/models") {
      reasons.add("ROUTE_FACT_NOT_SOURCE_BOUND");
    }
    const observedAt = Date.parse(routeResult.data.evidence[0]?.fetchedAtUtc ?? "");
    if (!Number.isFinite(now) || !Number.isFinite(input.maxSourceAgeMs) || input.maxSourceAgeMs < 0
      || !Number.isFinite(observedAt) || observedAt > now || now - observedAt > input.maxSourceAgeMs) {
      reasons.add("ROUTE_FACT_STALE");
    }
    if (!facts.endpointPaths?.includes("/api/v1/chat/completions")) reasons.add("CHAT_COMPLETIONS_SURFACE_UNCONFIRMED");
    if (!facts.inputModalities?.includes("text") || facts.inputModalities.some((item) => item !== "text")
      || !facts.outputModalities?.includes("text") || facts.outputModalities.some((item) => item !== "text")) {
      reasons.add("TEXT_ONLY_CAPABILITY_UNCONFIRMED");
    }
    if (!(facts.topProviderContextLengthTokens ?? facts.providerContextLengthTokens)) reasons.add("CONTEXT_LIMIT_UNCONFIRMED");
    if (!facts.topProviderMaxCompletionTokens) reasons.add("OUTPUT_LIMIT_UNCONFIRMED");
    const pricing = facts.rawPricingValues;
    if (!pricing || typeof pricing.prompt !== "string" || typeof pricing.completion !== "string"
      || !DECIMAL.test(pricing.prompt) || !DECIMAL.test(pricing.completion)
      || (pricing.input_cache_read !== undefined
        && (typeof pricing.input_cache_read !== "string" || !DECIMAL.test(pricing.input_cache_read)))) {
      reasons.add("TOKEN_PRICE_MISSING");
    }
    if (pricing && Object.keys(pricing).some((key) => !TOKEN_PRICE_FIELDS.has(key))) {
      reasons.add("TOKEN_PRICE_FIELDS_UNSUPPORTED");
    }
  }

  if (reasons.size > 0) return { status: "blocked", reasons: [...reasons].sort() };

  const route = RegistryOpenRouterRouteFactCandidateV1.parse(input.routeFacts);
  const pricing = route.facts.rawPricingValues!;
  return {
    status: "candidate_facts_ready",
    modelId: input.selectedModelId,
    endpointPath: "/api/v1/chat/completions",
    contextLimitTokens: Math.min(route.facts.topProviderContextLengthTokens ?? route.facts.providerContextLengthTokens!, 10_000_000),
    outputLimitTokens: route.facts.topProviderMaxCompletionTokens!,
    tokenPricesUsdPerToken: {
      input: pricing.prompt as string,
      output: pricing.completion as string,
      ...(typeof pricing.input_cache_read === "string" ? { cachedInput: pricing.input_cache_read } : {}),
    },
    sourceEvidence: route.evidence[0]!,
    routeAuthorityGranted: false,
  };
}
