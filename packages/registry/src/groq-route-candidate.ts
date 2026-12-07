import { createHash } from "node:crypto";
import { digestJson } from "@noitra/admission";
import {
  CapabilityRevisionBodyV1,
  DeploymentRevisionBodyV1,
  RegistryEndpointConfigBodyV1,
  RegistryObservationV1,
  TariffRevisionBodyV1,
} from "@noitra/contracts/v1";
import { z } from "zod";
import {
  sealCapabilityRevisionV1,
  sealDeploymentRevisionV1,
  sealRegistryEndpointConfigV1,
  sealTariffChargeRulesV1,
  sealTariffRevisionV1,
} from "./index.js";

const Uuid = z.uuid();
const Digest = z.string().regex(/^[0-9a-f]{64}$/u);
const EvidenceV1 = z.strictObject({
  observationId: Uuid,
  responseDigest: Digest,
  verifiedUri: z.url(),
  fetchedAtUtc: z.iso.datetime(),
});
const PreflightV1 = z.strictObject({
  status: z.literal("candidate_facts_ready"),
  providerKey: z.literal("groq"),
  modelId: z.literal("openai/gpt-oss-20b"),
  endpointProfile: z.literal("groq_chat_completions_json_v1"),
  endpointUrl: z.literal("https://api.groq.com/openai/v1/chat/completions"),
  requestScope: z.literal("text_input_json_output"),
  contextLimitTokens: z.number().int().positive(),
  outputLimitTokens: z.number().int().positive(),
  tokenPricesUsdPerToken: z.strictObject({
    input: z.string().regex(/^(?:0|[1-9][0-9]*)(?:\.[0-9]{1,18})?$/u),
    output: z.string().regex(/^(?:0|[1-9][0-9]*)(?:\.[0-9]{1,18})?$/u),
    cachedInput: z.string().regex(/^(?:0|[1-9][0-9]*)(?:\.[0-9]{1,18})?$/u),
  }),
  sourceEvidence: EvidenceV1,
  endpointSourceEvidence: EvidenceV1,
  routeAuthorityGranted: z.literal(false),
});
type GroqRoutePreflightV1 = z.infer<typeof PreflightV1>;
const InputV1 = z.strictObject({
  schemaVersion: z.literal(1),
  providerId: Uuid,
  modelIdentityId: Uuid,
  policyRevisionId: Uuid,
  routePolicyDigest: Digest,
  effectiveRegionScope: z.string().min(1).max(128).regex(/^[a-z0-9][a-z0-9._:-]*$/u),
  preflight: z.unknown(),
  observations: z.array(RegistryObservationV1).min(2).max(16),
  nowUtc: z.iso.datetime(),
  maxSourceAgeMs: z.number().int().min(1).max(24 * 60 * 60 * 1000),
});

export type GroqRouteCandidateV1 = {
  modelIdentityId: string;
  deployment: NonNullable<ReturnType<typeof sealDeploymentRevisionV1>>;
  endpointConfig: NonNullable<ReturnType<typeof sealRegistryEndpointConfigV1>>;
  capability: NonNullable<ReturnType<typeof sealCapabilityRevisionV1>>;
  tariff: NonNullable<ReturnType<typeof sealTariffRevisionV1>>;
  chargeRules: NonNullable<ReturnType<typeof sealTariffChargeRulesV1>>;
};

export type GroqRouteCandidateResultV1 =
  | { ok: false; reason: "INPUT_INVALID" | "PREFLIGHT_NOT_READY" | "OBSERVATION_SET_INVALID" | "SOURCE_BINDING_MISMATCH" | "SOURCE_STALE" | "CANDIDATE_INVALID" }
  | { ok: true; authority: "candidate_only_no_route_authority"; routeCandidate: GroqRouteCandidateV1 };

/**
 * Compile exact, fresh Groq source facts into a bounded registry route candidate.
 * This creates no registry rows and grants no endpoint, route, tariff, policy,
 * entitlement, binding, release, or provider-send authority. Policy and region
 * identifiers must be supplied from their separate current authority sources.
 */
export function compileOwnerSelectedGroqRouteCandidateV1(value: unknown): GroqRouteCandidateResultV1 {
  const input = InputV1.safeParse(value);
  if (!input.success) return { ok: false, reason: "INPUT_INVALID" };
  const parsedPreflight = PreflightV1.safeParse(input.data.preflight);
  if (!parsedPreflight.success) return { ok: false, reason: "PREFLIGHT_NOT_READY" };
  const preflight: GroqRoutePreflightV1 = parsedPreflight.data;

  const observations = new Map<string, z.infer<typeof RegistryObservationV1>>();
  for (const observation of input.data.observations) {
    const { digest, ...body } = observation;
    if (digestJson(body) !== digest || observations.has(observation.id)) return { ok: false, reason: "OBSERVATION_SET_INVALID" };
    observations.set(observation.id, observation);
  }
  const modelObservation = observations.get(preflight.sourceEvidence.observationId);
  const endpointObservation = observations.get(preflight.endpointSourceEvidence.observationId);
  if (!matchesObservation(modelObservation, preflight.sourceEvidence, "groq.public-model-facts")
    || !matchesObservation(endpointObservation, preflight.endpointSourceEvidence, "groq.public-api-reference")
    || modelObservation.providerId !== input.data.providerId
    || endpointObservation.providerId !== input.data.providerId) {
    return { ok: false, reason: "SOURCE_BINDING_MISMATCH" };
  }
  const now = Date.parse(input.data.nowUtc);
  const expiresAt = Math.min(
    Date.parse(modelObservation.fetchedAtUtc) + input.data.maxSourceAgeMs,
    Date.parse(endpointObservation.fetchedAtUtc) + input.data.maxSourceAgeMs,
  );
  if (!Number.isFinite(now) || !Number.isFinite(expiresAt) || now >= expiresAt
    || Date.parse(modelObservation.fetchedAtUtc) > now || Date.parse(endpointObservation.fetchedAtUtc) > now) {
    return { ok: false, reason: "SOURCE_STALE" };
  }

  const modelObservationIds = [modelObservation.id];
  const allObservationIds = [modelObservation.id, endpointObservation.id].sort();
  const observedAtUtc = new Date(Math.max(Date.parse(modelObservation.fetchedAtUtc),
    Date.parse(endpointObservation.fetchedAtUtc))).toISOString();
  const validUntilUtc = new Date(expiresAt).toISOString();
  const effectiveTime = { precision: "instant" as const, fromUtc: modelObservation.fetchedAtUtc, toUtc: null };
  const endpointOrigin = "https://api.groq.com";
  const endpointConfigBody = {
    schemaVersion: 1 as const,
    configKey: "groq.chat-completions-json.v1",
    providerId: input.data.providerId,
    surfaceId: "groq_chat_completions_json_v1",
    endpointOrigin,
    endpointPath: "/openai/v1/chat/completions",
    host: "api.groq.com",
    allowedPathPrefixes: ["/openai/v1/chat/completions"],
    routePolicyDigest: input.data.routePolicyDigest,
    approvalState: "proposed" as const,
  };
  const endpointConfig = sealRegistryEndpointConfigV1(endpointConfigBody);
  if (!endpointConfig) return { ok: false, reason: "CANDIDATE_INVALID" };

  const deploymentId = stableUuid({ kind: "groq.deployment.v1", providerId: input.data.providerId,
    modelIdentityId: input.data.modelIdentityId, modelId: preflight.modelId,
    endpoint: endpointConfig.configDigest, policy: input.data.policyRevisionId,
    region: input.data.effectiveRegionScope, observations: allObservationIds });
  const capabilityId = stableUuid({ kind: "groq.capability.v1", deploymentId, modelObservation: modelObservation.id });
  const tariffId = stableUuid({ kind: "groq.tariff.v1", deploymentId, modelObservation: modelObservation.id });
  const chargeRules = sealTariffChargeRulesV1({
    schemaVersion: 1,
    tariffId,
    rules: [
      { canonicalCategory: "cached_input_tokens", unit: "token", scope: "request_input",
        treatment: { kind: "independently_charged", usageUnit: "cached_input_token", sku: "groq_cached_input_token", roundingBoundary: "per_dispatch_line" },
        evidenceObservationIds: modelObservationIds },
      { canonicalCategory: "input_tokens", unit: "token", scope: "request_input",
        treatment: { kind: "independently_charged", usageUnit: "input_token", sku: "groq_input_token", roundingBoundary: "per_dispatch_line" },
        evidenceObservationIds: modelObservationIds },
      { canonicalCategory: "output_tokens", unit: "token", scope: "request_output",
        treatment: { kind: "independently_charged", usageUnit: "output_token", sku: "groq_output_token", roundingBoundary: "per_dispatch_line" },
        evidenceObservationIds: modelObservationIds },
    ],
  });
  if (!chargeRules) return { ok: false, reason: "CANDIDATE_INVALID" };

  const capability = sealCapabilityRevisionV1({
    schemaVersion: 1,
    id: capabilityId,
    deploymentRevisionId: deploymentId,
    state: "candidate",
    assertions: [
      { capabilityId: "context_window_tokens", status: "supported", value: { kind: "integer", value: String(preflight.contextLimitTokens) },
        evidenceObservationIds: modelObservationIds, testedAtUtc: modelObservation.fetchedAtUtc, validUntilUtc },
      { capabilityId: "max_output_tokens", status: "supported", value: { kind: "integer", value: String(preflight.outputLimitTokens) },
        evidenceObservationIds: modelObservationIds, testedAtUtc: modelObservation.fetchedAtUtc, validUntilUtc },
    ],
    policyRevisionId: input.data.policyRevisionId,
    sourceObservationIds: allObservationIds,
    observedAtUtc,
    validUntilUtc,
  });
  if (!capability) return { ok: false, reason: "CANDIDATE_INVALID" };

  const deployment = sealDeploymentRevisionV1({
    schemaVersion: 1,
    id: deploymentId,
    providerId: input.data.providerId,
    modelIdentityId: input.data.modelIdentityId,
    modelRequestId: preflight.modelId,
    surfaceId: endpointConfig.surfaceId,
    endpointConfigId: endpointConfig.configKey,
    upstreamRouteId: null,
    effectiveRegionScope: input.data.effectiveRegionScope,
    revisionProof: { kind: "versioned_identity", value: preflight.modelId, evidenceObservationIds: modelObservationIds },
    capabilityRevisionId: capability.id,
    policyRevisionId: input.data.policyRevisionId,
    sourceObservationIds: allObservationIds,
    naturalKeyDigest: digestJson({ providerId: input.data.providerId, modelIdentityId: input.data.modelIdentityId,
      modelRequestId: preflight.modelId, surfaceId: endpointConfig.surfaceId, endpointConfigId: endpointConfig.configKey,
      region: input.data.effectiveRegionScope }),
    lifecycleState: "candidate",
    observedAtUtc,
    validUntilUtc,
    effectiveTime,
  });
  if (!deployment) return { ok: false, reason: "CANDIDATE_INVALID" };

  const tariff = sealTariffRevisionV1({
    schemaVersion: 1,
    id: tariffId,
    deploymentRevisionId: deployment.id,
    billingRouteDigest: digestJson({ endpointConfigDigest: endpointConfig.configDigest, modelId: preflight.modelId,
      region: input.data.effectiveRegionScope }),
    regionScope: input.data.effectiveRegionScope,
    sku: "groq.public.standard.tokens.v1",
    accountCohort: null,
    state: "candidate",
    certainty: "bounded",
    rates: [
      rate("groq_cached_input_token", "cached_input_token", preflight.tokenPricesUsdPerToken.cachedInput, modelObservation.id),
      rate("groq_input_token", "input_token", preflight.tokenPricesUsdPerToken.input, modelObservation.id),
      rate("groq_output_token", "output_token", preflight.tokenPricesUsdPerToken.output, modelObservation.id),
    ],
    effectiveTime,
    observedAtUtc: modelObservation.fetchedAtUtc,
    validUntilUtc,
    sourceObservationIds: modelObservationIds,
    chargeRulesDigest: chargeRules.digest,
  });
  if (!tariff) return { ok: false, reason: "CANDIDATE_INVALID" };

  const candidate = {
    modelIdentityId: input.data.modelIdentityId,
    deployment,
    endpointConfig,
    capability,
    tariff,
    chargeRules,
  } satisfies GroqRouteCandidateV1;
  // Re-parse the exact objects consumed by the partition importer.
  if (!RegistryEndpointConfigBodyV1.safeParse(stripDigest(endpointConfig, "configDigest")).success
    || !DeploymentRevisionBodyV1.safeParse(stripDigest(deployment, "digest")).success
    || !CapabilityRevisionBodyV1.safeParse(stripDigest(capability, "digest")).success
    || !TariffRevisionBodyV1.safeParse(stripDigest(tariff, "digest")).success) {
    return { ok: false, reason: "CANDIDATE_INVALID" };
  }
  return { ok: true, authority: "candidate_only_no_route_authority", routeCandidate: candidate };
}

function matchesObservation(
  observation: z.infer<typeof RegistryObservationV1> | undefined,
  evidence: { observationId: string; responseDigest: string; verifiedUri: string; fetchedAtUtc: string },
  expectedSourceId: string,
): observation is z.infer<typeof RegistryObservationV1> {
  if (!observation) return false;
  const { digest, ...body } = observation;
  return digestJson(body) === digest && observation.id === evidence.observationId
    && observation.sourceId === expectedSourceId && observation.capturedPayloadDigest === evidence.responseDigest
    && observation.verifiedUri === evidence.verifiedUri && observation.fetchedAtUtc === evidence.fetchedAtUtc
    && observation.sourceType === "documentation" && observation.authority === "official_structured";
}

function rate(sku: string, usageUnit: "input_token" | "output_token" | "cached_input_token", usdPerToken: string | undefined, evidenceObservationId: string) {
  if (!usdPerToken) throw new Error("GROQ_ROUTE_PRICE_REQUIRED");
  const [whole, fraction = ""] = usdPerToken.split(".");
  const scaled = BigInt(`${whole}${fraction}`) * 1_000_000n ** 2n;
  const divisor = 10n ** BigInt(fraction.length);
  // This value is an upper bound. Round up so decimal conversion can never
  // understate provider exposure by even one fractional micro-dollar.
  const numerator = (scaled + divisor - 1n) / divisor;
  return { sku, usageUnit, currency: "USD", lowerMicrosNumerator: "0", upperMicrosNumerator: numerator.toString(),
    unitDenominator: "1000000", evidenceObservationId };
}

function stableUuid(value: unknown): string {
  const bytes = createHash("sha256").update(JSON.stringify(value)).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function stripDigest<T extends Record<string, unknown>>(value: T, key: string): Record<string, unknown> {
  const { [key]: _digest, ...body } = value;
  return body;
}
