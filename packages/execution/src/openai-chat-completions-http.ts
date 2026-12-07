import { createHash, randomUUID } from "node:crypto";
import {
  AnthropicMessagesEndpointConfigV1,
  ExecutionCredentialLeaseMetadataV1,
  ExecutionCredentialResolutionRequestV1,
  ExecutionProviderObservationV1,
  ExecutionStreamLimitsV1,
  FireworksChatCompletionsEndpointConfigV1,
  RegistryEndpointConfigV1,
} from "@noitra/contracts/v1";
import type { ExecutionAttemptStatus, ExecutionCandidateArtifact, ExecutionCredentialLeaseMetadata, ExecutionCredentialResolutionRequest, ExecutionProviderObservation, ExecutionStreamLimits } from "@noitra/contracts/v1";
import {
  createExecutionStreamStateV1,
  observedModelDriftV1,
  reduceProviderObservationV1,
  validateExecutionSendPermitV1,
  type ExecutionStreamStateV1,
} from "./index.js";
import { OpenAiChatCompletionsSseAdapterV1 } from "./openai-chat-completions-sse.js";
import { MistralChatCompletionsSseAdapterV1 } from "./mistral-chat-completions-sse.js";
import { AnthropicMessagesSseAdapterV1 } from "./anthropic-messages-sse.js";
import { XaiResponsesSseAdapterV1 } from "./xai-responses-sse.js";
import { CohereChatV2SseAdapterV1 } from "./cohere-chat-v2-sse.js";
import { sealExecutionCandidateArtifactV1 } from "./candidate-artifact.js";
import { BoundedSseDecoderV1, type SseRecordV1 } from "./sse.js";
import { validateProviderRequestBodyV1 } from "./request-payload.js";
import { buildVerifiedProviderEndpointConfigV1 } from "./registry-endpoint-config.js";
import { providerAdapterRevisionForSurfaceV1 } from "./provider-surface-adapter.js";
import { parseGroqChatCompletionsJsonV1 } from "./groq-chat-completions-json.js";
import { z } from "zod";

const OutputSchemaValidationV1 = z.strictObject({
  schemaDigest: z.string().regex(/^[0-9a-f]{64}$/),
  validatorRevision: z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/),
  status: z.enum(["valid", "invalid", "unavailable"]),
  declaredMediaType: z.enum(["text/plain", "application/json"]),
});

export type OpenAiChatCompletionsHttpPortsV1 = {
  /** Must atomically recheck current controls and consume once; aborting may leave the commit acknowledgment ambiguous. */
  consumePermit(input: { permitId: string; workerId: string; leaseFence: string; requestProofDigest: string; signal: AbortSignal }): Promise<
    | { outcome: "consumed"; consumedAtUtc: string }
    | { outcome: "denied" }
  >;
  /** Resolve a short-lived secret only after permit consumption; abort must release any lease created in flight. */
  resolveCredential(input: { request: ExecutionCredentialResolutionRequest; signal: AbortSignal }): Promise<{
    metadata: ExecutionCredentialLeaseMetadata; bearerToken: string; release(signal: AbortSignal): Promise<void>;
  }>;
  /** Append the sanitized, sequenced observation under the current attempt fence. */
  appendObservation(observation: ExecutionProviderObservation): Promise<void>;
  /** Write candidate bytes to a private, non-overwritable staging object; this is not user publication. */
  stageCandidate(input: {
    workspaceId: string; runId: string; laneId: string; nodeId: string; attemptId: string;
    workerId: string; leaseFence: string; requestProofDigest: string; objectRef: string;
    manifest: ExecutionCandidateArtifact; sha256: string; byteLength: number; bytes: Uint8Array;
  }): Promise<{ objectRef: string; sha256: string; byteLength: number }>;
  /** Validate against the immutable schema resolved by the exact pinned digest. */
  validateOutputSchema(input: { schemaDigest: string; validatorRevision: string; bytes: Uint8Array; signal: AbortSignal }): Promise<{
    schemaDigest: string;
    validatorRevision: string;
    status: "valid" | "invalid" | "unavailable";
  }>;
  /** Idempotently persist status and the staged private reference under the current fence, separately from settlement. */
  finishAttempt(input: {
    status: ExecutionAttemptStatus;
    outcome: "finished" | "known_not_sent" | "unknown";
    candidate: ExecutionCandidateArtifact | null;
    reasonCode?: string;
    identityDrift?: boolean | null;
  }): Promise<void>;
};

export type OpenAiChatCompletionsHttpResultV1 =
  | { status: "authorization_denied"; reason: string }
  | { status: "authorization_unknown" }
  | { status: "known_not_sent"; state: ExecutionStreamStateV1; reasonCode: string }
  | { status: "unknown"; state: ExecutionStreamStateV1; reasonCode: string }
  | { status: "output_withheld"; state: ExecutionStreamStateV1; reasonCode: string }
  | { status: "finished"; state: ExecutionStreamStateV1; identityDrift: boolean | null };

export type AnthropicMessagesHttpPortsV1 = OpenAiChatCompletionsHttpPortsV1;
export type AnthropicMessagesHttpResultV1 = OpenAiChatCompletionsHttpResultV1;

/**
 * Execute one registered OpenAI-compatible Chat Completions request. No SDK, retry,
 * redirect, endpoint discovery, user-facing text stream, or credential persistence is used.
 * The caller must obtain each input from authenticated registry/database boundaries.
 */
export async function executeOpenAiChatCompletionsOnceV1(input: {
  permit: unknown;
  requestProof: unknown;
  tokenCountEvidence: unknown;
  routeBinding: unknown;
  authorization: unknown;
  registryConfig: unknown;
  requestPayload: Uint8Array;
  streamLimits: unknown;
  signal?: AbortSignal;
  ports: OpenAiChatCompletionsHttpPortsV1;
}): Promise<OpenAiChatCompletionsHttpResultV1> {
  return executeProviderHttpOnceV1(input, "openai_chat_completions_sse_v1");
}

/** Execute one pinned OpenRouter Chat Completions request through the same one-use permit lifecycle. */
export async function executeOpenRouterChatCompletionsOnceV1(input: {
  permit: unknown;
  requestProof: unknown;
  tokenCountEvidence: unknown;
  routeBinding: unknown;
  authorization: unknown;
  registryConfig: unknown;
  requestPayload: Uint8Array;
  streamLimits: unknown;
  signal?: AbortSignal;
  ports: OpenAiChatCompletionsHttpPortsV1;
}): Promise<OpenAiChatCompletionsHttpResultV1> {
  return executeProviderHttpOnceV1(input, "openrouter_chat_completions_sse_v1");
}

/** Execute one approved Fireworks Chat Completions request with its strict token and context profile. */
export async function executeFireworksChatCompletionsOnceV1(input: {
  permit: unknown;
  requestProof: unknown;
  tokenCountEvidence: unknown;
  routeBinding: unknown;
  authorization: unknown;
  registryConfig: unknown;
  requestPayload: Uint8Array;
  streamLimits: unknown;
  signal?: AbortSignal;
  ports: OpenAiChatCompletionsHttpPortsV1;
}): Promise<OpenAiChatCompletionsHttpResultV1> {
  return executeProviderHttpOnceV1(input, "fireworks_chat_completions_sse_v1");
}

/** Execute one native Anthropic Messages stream through the same one-use authorization lifecycle. */
export async function executeAnthropicMessagesOnceV1(input: {
  permit: unknown;
  requestProof: unknown;
  tokenCountEvidence: unknown;
  routeBinding: unknown;
  authorization: unknown;
  registryConfig: unknown;
  requestPayload: Uint8Array;
  streamLimits: unknown;
  signal?: AbortSignal;
  ports: AnthropicMessagesHttpPortsV1;
}): Promise<AnthropicMessagesHttpResultV1> {
  return executeProviderHttpOnceV1(input, "anthropic_messages_sse_v1");
}

/** Execute one xAI Responses stream through the same one-use permit and credential lifecycle. */
export async function executeXaiResponsesOnceV1(input: {
  permit: unknown;
  requestProof: unknown;
  tokenCountEvidence: unknown;
  routeBinding: unknown;
  authorization: unknown;
  registryConfig: unknown;
  requestPayload: Uint8Array;
  streamLimits: unknown;
  signal?: AbortSignal;
  ports: OpenAiChatCompletionsHttpPortsV1;
}): Promise<OpenAiChatCompletionsHttpResultV1> {
  return executeProviderHttpOnceV1(input, "xai_responses_sse_v1");
}

/** Execute one native Cohere Chat v2 stream through the one-use authorization lifecycle. */
export async function executeCohereChatV2OnceV1(input: {
  permit: unknown;
  requestProof: unknown;
  tokenCountEvidence: unknown;
  routeBinding: unknown;
  authorization: unknown;
  registryConfig: unknown;
  requestPayload: Uint8Array;
  streamLimits: unknown;
  signal?: AbortSignal;
  ports: OpenAiChatCompletionsHttpPortsV1;
}): Promise<OpenAiChatCompletionsHttpResultV1> {
  return executeProviderHttpOnceV1(input, "cohere_chat_v2_sse_v1");
}

/** Execute one native Mistral Chat Completions stream through one-use authority. */
export async function executeMistralChatCompletionsOnceV1(input: {
  permit: unknown;
  requestProof: unknown;
  tokenCountEvidence: unknown;
  routeBinding: unknown;
  authorization: unknown;
  registryConfig: unknown;
  requestPayload: Uint8Array;
  streamLimits: unknown;
  signal?: AbortSignal;
  ports: OpenAiChatCompletionsHttpPortsV1;
}): Promise<OpenAiChatCompletionsHttpResultV1> {
  return executeProviderHttpOnceV1(input, "mistral_chat_completions_sse_v1");
}

/** Execute one bounded Groq JSON response under the same permit, lease, staging, and settlement lifecycle. */
export async function executeGroqChatCompletionsOnceV1(input: {
  permit: unknown;
  requestProof: unknown;
  tokenCountEvidence: unknown;
  routeBinding: unknown;
  authorization: unknown;
  registryConfig: unknown;
  requestPayload: Uint8Array;
  streamLimits: unknown;
  signal?: AbortSignal;
  ports: OpenAiChatCompletionsHttpPortsV1;
}): Promise<OpenAiChatCompletionsHttpResultV1> {
  return executeProviderHttpOnceV1(input, "groq_chat_completions_json_v1");
}

async function executeProviderHttpOnceV1(input: {
  permit: unknown;
  requestProof: unknown;
  tokenCountEvidence: unknown;
  routeBinding: unknown;
  authorization: unknown;
  registryConfig: unknown;
  requestPayload: Uint8Array;
  streamLimits: unknown;
  signal?: AbortSignal;
  ports: OpenAiChatCompletionsHttpPortsV1;
}, apiSurface: "openai_chat_completions_sse_v1" | "fireworks_chat_completions_sse_v1" | "anthropic_messages_sse_v1" | "xai_responses_sse_v1" | "cohere_chat_v2_sse_v1" | "mistral_chat_completions_sse_v1" | "openrouter_chat_completions_sse_v1" | "groq_chat_completions_json_v1"): Promise<OpenAiChatCompletionsHttpResultV1> {
  const exactPayload = new Uint8Array(input.requestPayload.byteLength);
  exactPayload.set(input.requestPayload);
  const registryConfig = RegistryEndpointConfigV1.safeParse(input.registryConfig);
  const limits = ExecutionStreamLimitsV1.safeParse(input.streamLimits);
  const request = validateExecutionSendPermitV1({
    permit: input.permit,
    requestProof: input.requestProof,
    tokenCountEvidence: input.tokenCountEvidence,
    routeBinding: input.routeBinding,
    authorization: input.authorization,
  }, exactPayload);
  if (!limits.success) return { status: "authorization_denied", reason: "STREAM_LIMITS_INVALID" };
  if (!request.ok) return { status: "authorization_denied", reason: request.reason };
  if (!registryConfig.success) return { status: "authorization_denied", reason: "ENDPOINT_CONFIG_INVALID" };

  const endpoint = buildVerifiedProviderEndpointConfigV1({
    registryConfig: registryConfig.data,
    expectedProviderId: request.proof.providerId,
    expectedConfigKey: registryConfig.data.configKey,
    expectedConfigDigest: request.proof.endpointConfigDigest,
  });
  if (!endpoint.ok) return { status: "authorization_denied", reason: "ENDPOINT_PIN_MISMATCH" };
  const endpointBody = endpoint.endpointConfig;
  const expectedAdapterRevision = providerAdapterRevisionForSurfaceV1(apiSurface);
  if (!expectedAdapterRevision) return { status: "authorization_denied", reason: "ENDPOINT_CONFIG_INVALID" };
  const parsedUrl = new URL(endpointBody.endpointUrl);
  const parsedOrigin = new URL(endpointBody.allowedOrigin);
  if (endpointBody.apiSurface !== apiSurface
    || registryConfig.data.surfaceId !== apiSurface
    || endpointBody.adapterRevision !== expectedAdapterRevision
    || endpointBody.adapterRevision !== request.proof.adapterRevision
    || endpoint.endpointConfigDigest !== request.proof.endpointConfigDigest
    || parsedUrl.protocol !== "https:" || parsedOrigin.protocol !== "https:"
    || endpointBody.allowedOrigin !== parsedOrigin.origin || parsedUrl.origin !== parsedOrigin.origin || parsedUrl.username || parsedUrl.password
    || parsedUrl.search || parsedUrl.hash || (apiSurface === "openrouter_chat_completions_sse_v1"
      ? endpointBody.endpointUrl !== "https://openrouter.ai/api/v1/chat/completions"
      : apiSurface === "openai_chat_completions_sse_v1" || apiSurface === "fireworks_chat_completions_sse_v1"
      ? !parsedUrl.pathname.endsWith("/chat/completions")
      : apiSurface === "anthropic_messages_sse_v1" ? !parsedUrl.pathname.endsWith("/v1/messages")
        : apiSurface === "xai_responses_sse_v1" ? !parsedUrl.pathname.endsWith("/v1/responses")
          : apiSurface === "cohere_chat_v2_sse_v1" ? !parsedUrl.pathname.endsWith("/v2/chat")
            : apiSurface === "groq_chat_completions_json_v1"
              ? endpointBody.endpointUrl !== "https://api.groq.com/openai/v1/chat/completions"
              : !parsedUrl.pathname.endsWith("/v1/chat/completions"))) {
    return { status: "authorization_denied", reason: "ENDPOINT_PIN_MISMATCH" };
  }
  let requestBody: unknown;
  try { requestBody = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(exactPayload)); }
  catch { return { status: "authorization_denied", reason: "PROVIDER_REQUEST_INVALID" }; }
  if (!requestBody || typeof requestBody !== "object" || Array.isArray(requestBody)) {
    return { status: "authorization_denied", reason: "PROVIDER_REQUEST_INVALID" };
  }
  if (!validateProviderRequestBodyV1(apiSurface, requestBody, request.proof.requestedModelId, request.proof.reservedOutputTokens)) {
    return { status: "authorization_denied", reason: "PROVIDER_REQUEST_INVALID" };
  }

  const permit = request.permit;
  const consumptionBudgetMs = Math.min(
    Date.parse(permit.expiresAtUtc) - Date.now(),
    Date.parse(request.proof.deadlineUtc) - Date.now(),
  );
  if (consumptionBudgetMs <= 0) return { status: "authorization_denied", reason: "PERMIT_OR_REQUEST_EXPIRED" };
  const consumptionController = new AbortController();
  const consumptionStartedMonotonicMs = performance.now();
  let consumption: Awaited<ReturnType<OpenAiChatCompletionsHttpPortsV1["consumePermit"]>>;
  try {
    consumption = await withTimeout(input.ports.consumePermit({
      permitId: permit.permitId,
      workerId: permit.workerId,
      leaseFence: permit.leaseFence,
      requestProofDigest: permit.requestProofDigest,
      signal: input.signal ? AbortSignal.any([consumptionController.signal, input.signal]) : consumptionController.signal,
    }), consumptionBudgetMs, consumptionController, "PERMIT_CONSUMPTION_TIMEOUT");
  } catch {
    // A lost DB acknowledgment is ambiguous. It never authorizes this process to send.
    return { status: "authorization_unknown" };
  }
  if (consumption.outcome !== "consumed") return { status: "authorization_denied", reason: "PERMIT_NOT_CONSUMED" };

  let credential: Awaited<ReturnType<OpenAiChatCompletionsHttpPortsV1["resolveCredential"]>> | undefined;
  let credentialReleasePromise: Promise<void> | undefined;
  const releaseCredentialOnce = () => {
    credentialReleasePromise ??= releaseCredential(credential);
    return credentialReleasePromise;
  };
  const state = createExecutionStreamStateV1(request.proof.attemptId);
  if (!state) return { status: "authorization_unknown" };
  // The DB timestamp anchors the post-consumption window; local wall-clock skew
  // must never extend the one-use permit or request deadline.
  const consumedAt = ceilIsoEpochMilliseconds(consumption.consumedAtUtc);
  const authorizationDeadlineUtc = Math.min(Date.parse(permit.expiresAtUtc), Date.parse(request.proof.deadlineUtc));
  if (!Number.isFinite(consumedAt) || !Number.isFinite(authorizationDeadlineUtc)) {
    return await appendFault(state, "AUTHORIZATION_TIME_INVALID", "known_not_sent", input.ports);
  }
  const authorizationRemainingAtConsumeMs = authorizationDeadlineUtc - consumedAt;
  if (authorizationRemainingAtConsumeMs <= 0) {
    return await appendFault(state, "AUTHORIZATION_EXPIRED_AFTER_CONSUME", "known_not_sent", input.ports);
  }
  // Start counting from before the DB call. This includes the consume RPC and
  // acknowledgment latency, so delayed replies cannot extend the authorization.
  const authorizationDeadlineMonotonicMs = consumptionStartedMonotonicMs + authorizationRemainingAtConsumeMs;
  const credentialBudgetMs = authorizationDeadlineMonotonicMs - performance.now();
  if (credentialBudgetMs <= 0) {
    const reasonCode = Date.parse(request.proof.deadlineUtc) <= Date.now()
      ? "DEADLINE_EXPIRED_BEFORE_SEND" : "SEND_PERMIT_EXPIRED_BEFORE_SEND";
    return await appendFault(state, reasonCode, "known_not_sent", input.ports);
  }
  const credentialController = new AbortController();
  const credentialResolutionStartedMonotonicMs = performance.now();
  let credentialDeadlineMonotonicMs = Number.POSITIVE_INFINITY;
  try {
    if (request.proof.credentialEpoch === null) throw new Error("CREDENTIAL_EPOCH_MISSING");
    const credentialRequest = ExecutionCredentialResolutionRequestV1.safeParse({
      schemaVersion: 1,
      permit,
      requestProof: request.proof,
      authorizationRef: request.authorizationRef,
      consumedAtUtc: consumption.consumedAtUtc,
    });
    if (!credentialRequest.success) throw new Error("CREDENTIAL_BROKER_SCOPE_INVALID");
    credential = await withTimeout(input.ports.resolveCredential({
      request: credentialRequest.data,
      signal: input.signal ? AbortSignal.any([credentialController.signal, input.signal]) : credentialController.signal,
    }), credentialBudgetMs, credentialController, "CREDENTIAL_LEASE_TIMEOUT");
    const lease = ExecutionCredentialLeaseMetadataV1.safeParse(credential?.metadata);
    if (!credential || typeof credential.bearerToken !== "string" || credential.bearerToken.length < 1
      || credential.bearerToken.length > 16_384 || /[\r\n\u0000]/u.test(credential.bearerToken)
      || typeof credential.release !== "function" || !lease.success
      || lease.data.permitId !== permit.permitId
      || lease.data.authorizationRef !== request.authorizationRef
      || lease.data.credentialSourceKind !== request.credentialSourceKind
      || lease.data.providerId !== request.proof.providerId
      || lease.data.operation !== request.proof.operation
      || lease.data.credentialEpoch !== request.proof.credentialEpoch
      || lease.data.routeBindingDigest !== request.proof.routeBindingDigest
      || ceilIsoEpochMilliseconds(lease.data.acquiredAtUtc) < consumedAt) throw new Error("CREDENTIAL_LEASE_INVALID");
    const acquiredAt = ceilIsoEpochMilliseconds(lease.data.acquiredAtUtc);
    const expiresAt = floorIsoEpochMilliseconds(lease.data.expiresAtUtc);
    const leaseLifetimeMs = expiresAt - acquiredAt;
    if (!Number.isFinite(acquiredAt) || !Number.isFinite(expiresAt) || leaseLifetimeMs <= 0) throw new Error("CREDENTIAL_LEASE_INVALID");
    // Anchor lease expiry before the broker call. Slow resolution/acknowledgment
    // therefore consumes lease time instead of extending the secret's authority.
    credentialDeadlineMonotonicMs = credentialResolutionStartedMonotonicMs + leaseLifetimeMs;
  } catch (error) {
    let releaseFailed = false;
    try { await releaseCredentialOnce(); } catch { releaseFailed = true; }
    const knownCode = error instanceof Error && ["CREDENTIAL_EPOCH_MISSING", "CREDENTIAL_BROKER_SCOPE_INVALID", "CREDENTIAL_LEASE_INVALID", "CREDENTIAL_LEASE_TIMEOUT"].includes(error.message)
      ? error.message : "CREDENTIAL_UNAVAILABLE";
    return await appendFault(state, releaseFailed ? "CREDENTIAL_LEASE_RELEASE_FAILED" : knownCode, "known_not_sent", input.ports);
  }

  const sendDeadlineMonotonicMs = Math.min(authorizationDeadlineMonotonicMs, credentialDeadlineMonotonicMs);
  const deadlineRemaining = sendDeadlineMonotonicMs - performance.now();
  if (deadlineRemaining <= 0) {
    const reasonCode = credentialDeadlineMonotonicMs <= authorizationDeadlineMonotonicMs
      ? "CREDENTIAL_LEASE_EXPIRED_BEFORE_SEND"
      : authorizationDeadlineUtc === Date.parse(request.proof.deadlineUtc)
        ? "DEADLINE_EXPIRED_BEFORE_SEND" : "SEND_PERMIT_EXPIRED_BEFORE_SEND";
    const notSent = await appendFault(state, reasonCode, "known_not_sent", input.ports);
    await releaseCredentialOnce();
    return notSent;
  }
  const deadlineAtMonotonicMs = sendDeadlineMonotonicMs;
  const controller = new AbortController();
  const deadlineTimer = setTimeout(() => controller.abort(new Error("DEADLINE_EXCEEDED")), deadlineRemaining);
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let observationPersistenceUncertain = false;
  let outputLimitReached = false;
  let stagedCandidate: ExecutionCandidateArtifact | null = null;
  try {
    // Credential brokerage can take time after atomic permit consumption. Expiry at
    // this final pre-send boundary is proven not-sent; it must never reach the provider.
    if (input.signal?.aborted) {
      const notSent = await appendFault(state, "EXECUTION_CANCELLED_BEFORE_SEND", "known_not_sent", input.ports);
      await releaseCredentialOnce();
      return notSent;
    }
    if (performance.now() >= sendDeadlineMonotonicMs) {
      const reasonCode = credentialDeadlineMonotonicMs <= authorizationDeadlineMonotonicMs
        ? "CREDENTIAL_LEASE_EXPIRED_BEFORE_SEND"
        : authorizationDeadlineUtc === Date.parse(request.proof.deadlineUtc)
          ? "DEADLINE_EXPIRED_BEFORE_SEND" : "SEND_PERMIT_EXPIRED_BEFORE_SEND";
      const notSent = await appendFault(state, reasonCode, "known_not_sent", input.ports);
      return notSent;
    }
    const anthropicEndpoint = apiSurface === "anthropic_messages_sse_v1"
      ? endpointBody as z.infer<typeof AnthropicMessagesEndpointConfigV1>
      : undefined;
    const groqJson = apiSurface === "groq_chat_completions_json_v1";
    const fetchPromise = fetch(endpointBody.endpointUrl, {
      method: "POST",
      redirect: "error",
      cache: "no-store",
      headers: {
        Authorization: `Bearer ${credential.bearerToken}`,
        ...(anthropicEndpoint === undefined ? {} : {
          "anthropic-version": anthropicEndpoint.apiVersion,
          ...(anthropicEndpoint.workspaceId === undefined
            ? {}
            : { "anthropic-workspace-id": anthropicEndpoint.workspaceId }),
        }),
        Accept: groqJson ? "application/json" : "text/event-stream",
        "Content-Type": "application/json",
      },
      body: exactPayload,
      signal: input.signal ? AbortSignal.any([controller.signal, input.signal]) : controller.signal,
    });
    const response = await withTimeout(fetchPromise, limits.data.maxConnectionMs, controller, "CONNECTION_TIMEOUT");
    const responseTypeValid = groqJson
      ? isJsonMediaType(response.headers.get("content-type"))
      : isSseMediaType(response.headers.get("content-type"));
    if (!response.ok || !responseTypeValid || !response.body) {
      let contextLimit = false;
      if (!response.ok) {
        try {
          contextLimit = await withTimeout(isContextLimitErrorResponse(response),
            Math.min(limits.data.maxConnectionMs, Math.max(1, deadlineAtMonotonicMs - performance.now())),
            controller, "PROVIDER_ERROR_BODY_TIMEOUT");
        } catch { /* The bounded error-body probe is optional; retain the generic ambiguous outcome. */ }
      }
      await response.body?.cancel().catch(() => undefined);
      if (contextLimit) return await appendFault(state, "PROVIDER_CONTEXT_LIMIT", "ambiguous", input.ports);
      return await appendFault(state, "PROVIDER_RESPONSE_INVALID", "ambiguous", input.ports);
    }

    reader = response.body.getReader();
    let terminal = false;
    let contextLimitDetected = false;
    if (groqJson) {
      const responseBytes = await readBoundedResponseBodyV1(reader, limits.data.maxResponseBytes,
        limits.data.maxTimeToFirstFrameMs, limits.data.maxIdleGapMs, deadlineAtMonotonicMs, controller);
      let responseValue: unknown;
      try { responseValue = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(responseBytes)); }
      catch { throw new Error("PROVIDER_RESPONSE_INVALID"); }
      const parsed = parseGroqChatCompletionsJsonV1({
        attemptId: request.proof.attemptId,
        requestedModelId: request.proof.requestedModelId,
        value: responseValue,
      });
      if (!parsed.ok) throw new Error(parsed.error === "OUTPUT_TOO_LARGE" ? "PROVIDER_OUTPUT_TOO_LARGE" : "PROVIDER_RESPONSE_INVALID");
      if (parsed.observations.length > limits.data.maxFrames) throw new Error("PROVIDER_RESPONSE_INVALID");
      for (const observation of parsed.observations) {
        const reduced = reduceProviderObservationV1(state, observation, limits.data);
        if (!reduced.ok) throw new Error("PROVIDER_OBSERVATION_INVALID");
        Object.assign(state, reduced.state);
        try { await input.ports.appendObservation(observation); }
        catch { observationPersistenceUncertain = true; throw new Error("OBSERVATION_PERSISTENCE_UNAVAILABLE"); }
        if (reduced.action === "abort") {
          terminal = true;
          outputLimitReached = state.content === "truncated";
          break;
        }
      }
      if (!terminal) terminal = state.dispatch === "finished";
    } else {
    const decoder = new BoundedSseDecoderV1(
      limits.data.maxFrameBytes,
      limits.data.maxFrames,
      limits.data.maxResponseBytes,
    );
    const adapter = apiSurface === "openai_chat_completions_sse_v1" || apiSurface === "fireworks_chat_completions_sse_v1"
      ? new OpenAiChatCompletionsSseAdapterV1(request.proof.attemptId)
      : apiSurface === "openrouter_chat_completions_sse_v1"
        ? new OpenAiChatCompletionsSseAdapterV1(request.proof.attemptId, undefined, "openrouter")
      : apiSurface === "anthropic_messages_sse_v1"
        ? new AnthropicMessagesSseAdapterV1(request.proof.attemptId)
        : apiSurface === "xai_responses_sse_v1"
          ? new XaiResponsesSseAdapterV1(request.proof.attemptId)
          : apiSurface === "cohere_chat_v2_sse_v1" ? new CohereChatV2SseAdapterV1(request.proof.attemptId)
          : new MistralChatCompletionsSseAdapterV1(request.proof.attemptId);
    let firstRecord = true;
    const consumeRecords = async (records: SseRecordV1[], decoderFinished = false) => {
      for (let recordIndex = 0; recordIndex < records.length; recordIndex += 1) {
        const adapted = adapter.consume(records[recordIndex]!);
        if (!adapted.ok) throw new Error("PROVIDER_STREAM_INVALID");
        for (const observation of adapted.observations) {
          if (observation.frame.kind === "fault" && observation.frame.code === "PROVIDER_CONTEXT_LIMIT") {
            contextLimitDetected = true;
          }
          const reduced = reduceProviderObservationV1(state, observation, limits.data);
          if (!reduced.ok) throw new Error("PROVIDER_OBSERVATION_INVALID");
          Object.assign(state, reduced.state);
          try { await input.ports.appendObservation(observation); }
          catch { observationPersistenceUncertain = true; throw new Error("OBSERVATION_PERSISTENCE_UNAVAILABLE"); }
          if (reduced.action === "abort") {
            await reader?.cancel().catch(() => undefined);
            terminal = true;
            outputLimitReached = state.content === "truncated";
            return;
          }
        }
        if (adapted.terminal) {
          if (recordIndex !== records.length - 1) throw new Error("PROVIDER_STREAM_INVALID");
          if (!decoderFinished) {
            const tail = decoder.finish();
            if (!tail.ok || tail.records.length > 0) throw new Error("PROVIDER_STREAM_INVALID");
          }
          await reader?.cancel().catch(() => undefined);
          terminal = true;
          return;
        }
      }
    };
    while (!terminal) {
      const remaining = deadlineAtMonotonicMs - performance.now();
      if (remaining <= 0) throw new Error("DEADLINE_EXCEEDED");
      const idleLimit = firstRecord ? limits.data.maxTimeToFirstFrameMs : limits.data.maxIdleGapMs;
      const next = await withTimeout(reader.read(), Math.min(idleLimit, remaining), controller,
        firstRecord ? "FIRST_FRAME_TIMEOUT" : "IDLE_TIMEOUT");
      if (next.done) {
        const final = decoder.finish();
        if (!final.ok) throw new Error("PROVIDER_STREAM_INCOMPLETE");
        if (final.records.length > 0) await consumeRecords(final.records, true);
        if (!adapter.finishStream().ok) throw new Error("PROVIDER_STREAM_INCOMPLETE");
        break;
      }
      const decoded = decoder.push(next.value);
      if (!decoded.ok) throw new Error("PROVIDER_STREAM_INVALID");
      if (decoded.records.length > 0) firstRecord = false;
      await consumeRecords(decoded.records);
    }
    }
    if (!terminal) throw new Error("PROVIDER_STREAM_INCOMPLETE");
    if (outputLimitReached) {
      const truncated = await appendFault(state, "OUTPUT_LIMIT_REACHED", "ambiguous", input.ports);
      return truncated.status === "unknown" ? truncated : { status: "unknown", state, reasonCode: "OUTPUT_LIMIT_REACHED" };
    }
    if (state.dispatch !== "finished") {
      const reasonCode = contextLimitDetected ? "PROVIDER_CONTEXT_LIMIT" : "PROVIDER_OUTCOME_AMBIGUOUS";
      await input.ports.finishAttempt({ status: attemptStatus(state), outcome: "unknown", candidate: null, reasonCode });
      return { status: "unknown", state, reasonCode };
    }
    const identityDrift = observedModelDriftV1(state, request.proof.requestedModelId);
    if (state.content === "candidate_ready") {
      if (identityDrift !== false) {
        state.content = "withheld";
        const reasonCode = identityDrift
          ? "PROVIDER_MODEL_IDENTITY_DRIFT"
          : "PROVIDER_MODEL_IDENTITY_UNCONFIRMED";
        await input.ports.finishAttempt({
          status: attemptStatus(state), outcome: "finished", candidate: null, reasonCode, identityDrift,
        });
        return { status: "output_withheld", state, reasonCode };
      }
      const bytes = new TextEncoder().encode(state.outputParts.map((part) => part.text).join(""));
      let declaredMediaType: "text/plain" | "application/json" = "text/plain";
      if (request.proof.outputSchemaDigest !== null) {
        let validation: Awaited<ReturnType<OpenAiChatCompletionsHttpPortsV1["validateOutputSchema"]>> | null = null;
        try {
          const remaining = deadlineAtMonotonicMs - performance.now();
          if (remaining > 0) {
            validation = await withTimeout(
              input.ports.validateOutputSchema({
                schemaDigest: request.proof.outputSchemaDigest,
                validatorRevision: request.proof.outputSchemaValidatorRevision!,
                bytes,
                signal: input.signal ? AbortSignal.any([controller.signal, input.signal]) : controller.signal,
              }),
              remaining,
              controller,
              "OUTPUT_SCHEMA_VALIDATION_TIMEOUT",
            );
          }
        } catch {
          validation = null;
        }
        let checkedValidation: ReturnType<typeof OutputSchemaValidationV1.safeParse> | null = null;
        try { if (validation) checkedValidation = OutputSchemaValidationV1.safeParse(validation); }
        catch { checkedValidation = null; }
        if (!checkedValidation?.success || checkedValidation.data.schemaDigest !== request.proof.outputSchemaDigest
          || checkedValidation.data.validatorRevision !== request.proof.outputSchemaValidatorRevision
          || checkedValidation.data.status === "unavailable") {
          state.content = "withheld";
          const reasonCode = "OUTPUT_SCHEMA_VALIDATION_UNAVAILABLE";
          await input.ports.finishAttempt({ status: attemptStatus(state), outcome: "finished", candidate: null, reasonCode, identityDrift });
          return { status: "output_withheld", state, reasonCode };
        }
        if (checkedValidation.data.status === "invalid") {
          state.content = "invalid";
          const reasonCode = "OUTPUT_SCHEMA_INVALID";
          await input.ports.finishAttempt({ status: attemptStatus(state), outcome: "finished", candidate: null, reasonCode, identityDrift });
          return { status: "output_withheld", state, reasonCode };
        }
        declaredMediaType = checkedValidation.data.declaredMediaType;
      }
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      if (state.finish !== "complete") throw new Error("CANDIDATE_TERMINAL_STATE_INVALID");
      const manifest = sealExecutionCandidateArtifactV1({
        artifactId: randomUUID(), objectRef: randomUUID(), workspaceId: request.proof.workspaceId,
        runId: request.proof.runId, laneId: request.proof.laneId, attemptId: request.proof.attemptId,
        nodeId: request.proof.nodeId, bindingGeneration: request.proof.bindingGeneration,
        requestProofDigest: request.proof.digest, finish: state.finish, observedModels: state.observedModels,
        declaredMediaType,
        schemaValidation: request.proof.outputSchemaDigest === null ? null : {
          schemaDigest: request.proof.outputSchemaDigest,
          validatorRevision: request.proof.outputSchemaValidatorRevision!,
          validatedContentSha256: sha256,
          verdict: "pass" as const,
        },
      }, request.proof, bytes);
      if (!manifest || manifest.body.contentSha256 !== sha256) throw new Error("CANDIDATE_MANIFEST_INVALID");
      const stored = await input.ports.stageCandidate({
        workspaceId: request.proof.workspaceId, runId: request.proof.runId, laneId: request.proof.laneId,
        nodeId: request.proof.nodeId, attemptId: request.proof.attemptId, workerId: permit.workerId,
        leaseFence: permit.leaseFence, requestProofDigest: request.proof.digest, objectRef: manifest.body.objectRef,
        manifest, sha256, byteLength: bytes.byteLength, bytes,
      });
      if (!stored || stored.objectRef !== manifest.body.objectRef
        || stored.sha256 !== sha256 || stored.byteLength !== bytes.byteLength) throw new Error("CANDIDATE_STAGE_INTEGRITY_INVALID");
      stagedCandidate = manifest;
      await input.ports.finishAttempt({ status: attemptStatus(state), outcome: "finished", candidate: stagedCandidate, identityDrift });
      return { status: "finished", state, identityDrift };
    }
    const reasonCode = state.content === "refused" ? "PROVIDER_REFUSED_OUTPUT"
      : state.content === "truncated" ? "PROVIDER_OUTPUT_TRUNCATED"
        : "PROVIDER_OUTPUT_INVALID";
    await input.ports.finishAttempt({ status: attemptStatus(state), outcome: "finished", candidate: null, reasonCode, identityDrift });
    return { status: "output_withheld", state, reasonCode };
  } catch (error) {
    controller.abort();
    await reader?.cancel().catch(() => undefined);
    const code = error instanceof Error && /^[A-Z][A-Z0-9_]{0,63}$/.test(error.message) ? error.message : "PROVIDER_TRANSPORT_AMBIGUOUS";
    if (observationPersistenceUncertain) {
      const terminalStream = state.dispatch === "finished";
      const finalState = terminalStream && state.content === "candidate_ready" && stagedCandidate === null
        ? { ...state, content: "withheld" as const } : state;
      try {
        await input.ports.finishAttempt({ status: attemptStatus(finalState), outcome: terminalStream ? "finished" : "unknown",
          candidate: stagedCandidate, reasonCode: "OBSERVATION_PERSISTENCE_UNAVAILABLE" });
      }
      catch { /* a consumed permit still requires operator reconciliation; it is never replayed */ }
      if (terminalStream) return { status: "output_withheld", state: finalState, reasonCode: "OBSERVATION_PERSISTENCE_UNAVAILABLE" };
      return { status: "unknown", state, reasonCode: "OBSERVATION_PERSISTENCE_UNAVAILABLE" };
    }
    if (state.dispatch === "finished") {
      const outputWithheld = stagedCandidate === null;
      const finalState = outputWithheld && state.content === "candidate_ready" ? { ...state, content: "withheld" as const } : state;
      const identityDrift = observedModelDriftV1(state, request.proof.requestedModelId);
      try {
        await input.ports.finishAttempt({ status: attemptStatus(finalState), outcome: "finished", candidate: stagedCandidate,
          ...(outputWithheld ? { reasonCode: code } : {}), identityDrift });
      } catch { return { status: "unknown", state: finalState, reasonCode: "ATTEMPT_FINALIZATION_UNCERTAIN" }; }
      return outputWithheld ? { status: "output_withheld", state: finalState, reasonCode: code }
        : { status: "finished", state: finalState, identityDrift };
    }
    if (state.dispatch === "unknown" || state.dispatch === "known_not_sent" || state.dispatch === "definitive_rejected") {
      const outcome = state.dispatch === "known_not_sent" ? "known_not_sent" : "unknown";
      try {
        await input.ports.finishAttempt({ status: attemptStatus(state), outcome, candidate: null, reasonCode: code });
      } catch { return { status: "unknown", state, reasonCode: "ATTEMPT_FINALIZATION_UNCERTAIN" }; }
      return outcome === "known_not_sent" ? { status: "known_not_sent", state, reasonCode: code }
        : { status: "unknown", state, reasonCode: code };
    }
    const outcome = await appendFault(state, code, "ambiguous", input.ports);
    return outcome.status === "known_not_sent" ? { status: "unknown", state: outcome.state, reasonCode: code }
      : outcome.status === "unknown" ? { ...outcome, reasonCode: code }
        : { status: "unknown", state, reasonCode: code };
  } finally {
    clearTimeout(deadlineTimer);
    await releaseCredentialOnce();
  }
}

async function appendFault(
  state: ExecutionStreamStateV1,
  code: string,
  retryClass: "known_not_sent" | "ambiguous",
  ports: OpenAiChatCompletionsHttpPortsV1,
): Promise<Extract<OpenAiChatCompletionsHttpResultV1, { state: ExecutionStreamStateV1 }>> {
  const observation = ExecutionProviderObservationV1.safeParse({
    schemaVersion: 1, attemptId: state.attemptId, sequence: state.lastSequence + 1,
    observedAtUtc: new Date().toISOString(), frame: { kind: "fault", code, retryClass },
  });
  if (!observation.success) return { status: "unknown", state, reasonCode: "OBSERVATION_INVALID" };
  const limits: ExecutionStreamLimits = { maxConnectionMs: 3_000, maxTimeToFirstFrameMs: 15_000, maxIdleGapMs: 10_000,
    maxFrameBytes: 65_536, maxResponseBytes: 2_097_152, maxFrames: 20_000, maxUsageObservations: 256 };
  const reduced = reduceProviderObservationV1(state, observation.data, limits);
  if (!reduced.ok) return { status: "unknown", state, reasonCode: "OBSERVATION_REDUCER_FAILED" };
  Object.assign(state, reduced.state);
  try {
    await ports.appendObservation(observation.data);
    const outcome = retryClass === "known_not_sent" ? "known_not_sent" : "unknown";
    await ports.finishAttempt({ status: attemptStatus(state), outcome, candidate: null, reasonCode: code });
    return outcome === "known_not_sent" ? { status: "known_not_sent", state, reasonCode: code }
      : { status: "unknown", state, reasonCode: code };
  } catch {
    return { status: "unknown", state, reasonCode: "OUTCOME_PERSISTENCE_UNAVAILABLE" };
  }
}

function attemptStatus(state: ExecutionStreamStateV1): ExecutionAttemptStatus {
  return { schemaVersion: 1, attemptId: state.attemptId, dispatch: state.dispatch, content: state.content, settlement: state.settlement };
}

function isSseMediaType(value: string | null): boolean {
  return value?.split(";", 1)[0]?.trim().toLowerCase() === "text/event-stream";
}

function isJsonMediaType(value: string | null): boolean {
  return value?.split(";", 1)[0]?.trim().toLowerCase() === "application/json";
}

async function readBoundedResponseBodyV1(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  maximumBytes: number,
  firstByteTimeoutMs: number,
  idleTimeoutMs: number,
  deadlineAtMonotonicMs: number,
  controller: AbortController,
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let receivedBytes = false;
  try {
    while (true) {
      const remainingMs = deadlineAtMonotonicMs - performance.now();
      if (remainingMs <= 0) throw new Error("DEADLINE_EXCEEDED");
      const timeoutMs = Math.min(receivedBytes ? idleTimeoutMs : firstByteTimeoutMs, remainingMs);
      const next = await withTimeout(reader.read(), timeoutMs, controller,
        receivedBytes ? "IDLE_TIMEOUT" : "FIRST_FRAME_TIMEOUT");
      if (next.done) break;
      totalBytes += next.value.byteLength;
      if (totalBytes > maximumBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error("PROVIDER_RESPONSE_TOO_LARGE");
      }
      if (next.value.byteLength > 0) receivedBytes = true;
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  const output = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

/** Inspect only a bounded, structured error code; provider messages and request data are discarded. */
async function isContextLimitErrorResponse(response: Response): Promise<boolean> {
  const mediaType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (mediaType !== "application/json" || !response.body) return false;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total <= 16_384) {
      const next = await reader.read();
      if (next.done) break;
      total += next.value.byteLength;
      if (total > 16_384) {
        await reader.cancel().catch(() => undefined);
        return false;
      }
      chunks.push(next.value);
    }
  } catch {
    return false;
  } finally {
    reader.releaseLock();
  }
  if (total === 0) return false;
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  try {
    const payload: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
    const error = (payload as Record<string, unknown>).error;
    return !!error && typeof error === "object" && !Array.isArray(error)
      && (error as Record<string, unknown>).code === "context_length_exceeded";
  } catch {
    return false;
  }
}

/** Round a database timestamp up to JS milliseconds so precision loss cannot add send time. */
function ceilIsoEpochMilliseconds(value: string): number {
  const milliseconds = Date.parse(value);
  if (!Number.isFinite(milliseconds)) return Number.NaN;
  const fraction = value.match(/\.(\d+)(?:Z|[+-]\d{2}:\d{2})$/u)?.[1];
  return fraction && /[1-9]/u.test(fraction.slice(3)) ? milliseconds + 1 : milliseconds;
}

/** Round a database expiration down to JS milliseconds so it cannot add send time. */
function floorIsoEpochMilliseconds(value: string): number {
  const milliseconds = Date.parse(value);
  if (!Number.isFinite(milliseconds)) return Number.NaN;
  const fraction = value.match(/\.(\d+)(?:Z|[+-]\d{2}:\d{2})$/u)?.[1];
  return fraction && /[1-9]/u.test(fraction.slice(3)) ? milliseconds - 1 : milliseconds;
}

async function releaseCredential(credential: { release(signal: AbortSignal): Promise<void> } | undefined): Promise<void> {
  if (!credential) return;
  const controller = new AbortController();
  try { await withTimeout(credential.release(controller.signal), 1_000, controller, "CREDENTIAL_LEASE_RELEASE_TIMEOUT"); }
  catch { throw new Error("CREDENTIAL_LEASE_RELEASE_FAILED"); }
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, controller: AbortController, code: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => { controller.abort(new Error(code)); reject(new Error(code)); }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
