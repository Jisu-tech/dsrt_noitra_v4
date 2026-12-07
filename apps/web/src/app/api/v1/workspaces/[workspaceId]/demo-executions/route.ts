import { createHash, randomUUID } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { queryRows } from "@noitra/persistence";
import { webRuntimeConfig } from "@noitra/runtime-config";
import { apiError, apiFailure, authenticatedActor, checkSameOrigin, readBoundedJson } from "@/lib/http/api";
import { DemoExecutionRequestV1, DemoModelOptionsV1, UuidV1 } from "@noitra/contracts/v1";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
type RouteContext = { params: Promise<{ workspaceId: string }> };

const BeginReceiptV1 = z.strictObject({
  schemaVersion: z.literal(1), runId: UuidV1, runToken: z.string().regex(/^[0-9a-f]{64}$/u),
  providerKey: z.literal("groq"), modelId: z.string().min(1).max(256),
  endpointUrl: z.literal("https://api.groq.com/openai/v1/chat/completions"),
  inputUsdPerMillionTokens: z.string().regex(/^\d+(?:\.\d{1,12})?$/u),
  outputUsdPerMillionTokens: z.string().regex(/^\d+(?:\.\d{1,12})?$/u),
  modelFactsObservationId: UuidV1, endpointFactsObservationId: UuidV1,
  maxInputBytes: z.literal(8192), maxOutputTokens: z.literal(768), maximumProviderCalls: z.literal(2),
  bearerToken: z.string().min(16).max(16_384).regex(/^[\x21-\x7e]+$/u),
});
const AttemptV1 = z.strictObject({
  modelId: z.string().min(1).max(256), output: z.string().max(65_536),
  inputTokens: z.number().int().min(0).max(131_072), outputTokens: z.number().int().min(0).max(768),
  latencyMs: z.number().int().min(0).max(120_000),
});
const CompletionV1 = z.strictObject({
  schemaVersion: z.literal(1), runId: UuidV1, status: z.literal("succeeded"), mode: z.enum(["work", "war"]),
  providerKey: z.literal("groq"), requestedModelId: z.string(),
  raw: AttemptV1.extend({ estimatedCostUsd: z.string() }).nullable(),
  amplified: AttemptV1.extend({ estimatedCostUsd: z.string() }),
  totalEstimatedCostUsd: z.string(), modelFactsObservationId: UuidV1, endpointFactsObservationId: UuidV1,
  costBasis: z.string(),
});

const AMPLIFICATION_RECIPE = [
  "You are the Noitra N4 amplification layer. Follow this bounded output-quality recipe:",
  "1. Silently identify the user's actual objective and requested deliverables.",
  "2. Identify explicit constraints, assumptions, and what evidence is available.",
  "3. Produce a direct, well-structured answer that satisfies the request without adding unsupported facts.",
  "4. Check the draft against every requested deliverable and constraint; correct omissions before responding.",
  "Return only the final answer. Do not reveal private chain-of-thought. State uncertainty where evidence is missing.",
].join("\n");

type ProviderAttempt = z.infer<typeof AttemptV1>;
class DemoProviderFailure extends Error {
  constructor(readonly code: "PROVIDER_RATE_LIMITED" | "PROVIDER_KEY_REJECTED" | "PROVIDER_REQUEST_FAILED" | "PROVIDER_MODEL_IDENTITY_MISMATCH", readonly partial?: ProviderAttempt) {
    super(code);
  }
}

function sse(controller: ReadableStreamDefaultController<Uint8Array>, value: Record<string, unknown>) {
  controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(value)}\n\n`));
}

async function providerAttempt(input: {
  endpoint: string; bearerToken: string; modelId: string; prompt: string; amplified: boolean;
  maxOutputTokens: number; signal: AbortSignal;
}): Promise<ProviderAttempt> {
  const started = performance.now();
  let response: Response;
  try {
    response = await fetch(input.endpoint, {
      method: "POST",
      headers: { Authorization: `Bearer ${input.bearerToken}`, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        model: input.modelId,
        messages: input.amplified
          ? [{ role: "system", content: AMPLIFICATION_RECIPE }, { role: "user", content: input.prompt }]
          : [{ role: "user", content: input.prompt }],
        max_tokens: input.maxOutputTokens,
        stream: false,
      }),
      signal: input.signal,
      cache: "no-store",
    });
  } catch {
    throw new DemoProviderFailure(input.signal.aborted ? "PROVIDER_REQUEST_FAILED" : "PROVIDER_REQUEST_FAILED");
  }
  if (response.status === 401) throw new DemoProviderFailure("PROVIDER_KEY_REJECTED");
  if (response.status === 429) throw new DemoProviderFailure("PROVIDER_RATE_LIMITED");
  if (!response.ok) throw new DemoProviderFailure("PROVIDER_REQUEST_FAILED");
  if (Number(response.headers.get("content-length") ?? "0") > 262_144) throw new DemoProviderFailure("PROVIDER_REQUEST_FAILED");
  if (!response.body) throw new DemoProviderFailure("PROVIDER_REQUEST_FAILED");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      total += part.value.byteLength;
      if (total > 262_144) { await reader.cancel(); throw new DemoProviderFailure("PROVIDER_REQUEST_FAILED"); }
      chunks.push(part.value);
    }
  } catch (error) {
    if (error instanceof DemoProviderFailure) throw error;
    throw new DemoProviderFailure("PROVIDER_REQUEST_FAILED");
  }
  let body: unknown;
  try {
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch { throw new DemoProviderFailure("PROVIDER_REQUEST_FAILED"); }
  const parsed = z.object({
    model: z.string().min(1).max(256),
    choices: z.array(z.object({ message: z.object({ content: z.string().max(65_536) }) })).min(1),
    usage: z.object({ prompt_tokens: z.number().int().min(0).max(131_072), completion_tokens: z.number().int().min(0).max(768) }),
  }).passthrough().safeParse(body);
  if (!parsed.success) throw new DemoProviderFailure("PROVIDER_REQUEST_FAILED");
  const result = AttemptV1.parse({
    modelId: parsed.data.model,
    output: parsed.data.choices[0]!.message.content,
    inputTokens: parsed.data.usage.prompt_tokens,
    outputTokens: parsed.data.usage.completion_tokens,
    latencyMs: Math.min(120_000, Math.max(0, Math.round(performance.now() - started))),
  });
  if (result.modelId !== input.modelId) throw new DemoProviderFailure("PROVIDER_MODEL_IDENTITY_MISMATCH", result);
  return result;
}

function errorResponse(code: string) {
  if (code === "DEMO_EXECUTION_RATE_LIMITED") return apiError("RATE_LIMITED", 429);
  if (code === "DEMO_EXECUTION_CREDENTIAL_UNAVAILABLE") return apiError("CREDENTIALS_UNAVAILABLE", 422);
  if (["DEMO_EXECUTION_MODEL_NOT_ACCOUNT_LISTED", "DEMO_EXECUTION_MODEL_NOT_OWNER_SELECTED",
    "DEMO_EXECUTION_MODEL_EVIDENCE_STALE", "DEMO_EXECUTION_ENDPOINT_EVIDENCE_STALE",
    "DEMO_EXECUTION_TARIFF_EVIDENCE_INVALID"].includes(code)) return apiError("ROUTE_UNAVAILABLE", 422);
  if (code === "DEMO_EXECUTION_OWNER_REQUIRED") return apiError("MODE_FORBIDDEN", 403);
  return apiError("ADMISSION_UNAVAILABLE", 503);
}

export async function POST(request: NextRequest, context: RouteContext) {
  if (!checkSameOrigin(request)) return apiError("ORIGIN_FORBIDDEN", 403);
  if (request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") return apiError("UNSUPPORTED_MEDIA_TYPE", 415);
  const raw = await readBoundedJson(request);
  if (raw === "TOO_LARGE") return apiError("BODY_TOO_LARGE", 413);
  const parsed = DemoExecutionRequestV1.safeParse(raw);
  if (!parsed.success || new TextEncoder().encode(parsed.data?.prompt ?? "").byteLength > 8192) return apiError("INVALID_REQUEST", 400);
  let actor: string | null;
  try { actor = await authenticatedActor(); }
  catch (error) { return apiFailure(error, "demo_execution.auth", "AUTH_UNAVAILABLE"); }
  if (!actor) return apiError("AUTH_REQUIRED", 401);
  const { workspaceId } = await context.params;
  if (!UuidV1.safeParse(workspaceId).success) return apiError("NOT_FOUND", 404);
  let config: ReturnType<typeof webRuntimeConfig>;
  try { config = webRuntimeConfig(process.env); }
  catch (error) { return apiFailure(error, "demo_execution.config", "ADMISSION_UNAVAILABLE"); }
  if (config.NOITRA_DEMO_EXECUTION_PROFILE !== "enabled"
    || config.NOITRA_DEMO_OWNER_ID !== actor || config.NOITRA_DEMO_WORKSPACE_ID !== workspaceId) {
    return apiError("MODEL_EXECUTION_NOT_RELEASED", 503);
  }

  const requestDigest = createHash("sha256").update(JSON.stringify({
    schemaVersion: 1, mode: parsed.data.mode, credentialHandleId: parsed.data.credentialHandleId,
    modelId: parsed.data.modelId, prompt: parsed.data.prompt,
  }), "utf8").digest("hex");
  const idempotencyKey = randomUUID();
  let begin: z.infer<typeof BeginReceiptV1>;
  try {
    const rows = await queryRows<{ receipt: unknown }>("web",
      "select private.begin_demo_model_execution_v1($1::uuid,$2::uuid,$3::uuid,$4::text,$5::text,$6::uuid) as receipt",
      [actor, workspaceId, parsed.data.credentialHandleId, parsed.data.modelId, requestDigest, idempotencyKey]);
    const result = BeginReceiptV1.safeParse(rows[0]?.receipt);
    if (!result.success) throw new Error("DEMO_EXECUTION_BEGIN_RECEIPT_INVALID");
    begin = result.data;
  } catch (error) {
    const message = error instanceof Error && /^DEMO_EXECUTION_[A-Z0-9_]+$/u.test(error.message) ? error.message : "DEMO_EXECUTION_BEGIN_FAILED";
    return message === "DEMO_EXECUTION_BEGIN_FAILED"
      ? apiFailure(error, "demo_execution.begin", "ADMISSION_UNAVAILABLE")
      : errorResponse(message);
  }

  const run = async (controller: ReadableStreamDefaultController<Uint8Array>) => {
    let rawAttempt: ProviderAttempt | null = null;
    let amplifiedAttempt: ProviderAttempt | null = null;
    try {
      sse(controller, { type: "progress", stage: "accepted", runId: begin.runId, providerKey: begin.providerKey, modelId: begin.modelId });
      const signal = AbortSignal.timeout(75_000);
      if (parsed.data.mode === "war") {
        sse(controller, { type: "progress", stage: "raw_started", label: "Sending Raw request to Groq" });
        rawAttempt = await providerAttempt({ endpoint: begin.endpointUrl, bearerToken: begin.bearerToken,
          modelId: begin.modelId, prompt: parsed.data.prompt, amplified: false,
          maxOutputTokens: begin.maxOutputTokens, signal });
        sse(controller, { type: "progress", stage: "raw_completed", label: "Raw response received",
          usage: { inputTokens: rawAttempt.inputTokens, outputTokens: rawAttempt.outputTokens, latencyMs: rawAttempt.latencyMs } });
      }
      sse(controller, { type: "progress", stage: "amplified_started", label: "Applying Noitra N4 Amplification recipe and sending the request" });
      amplifiedAttempt = await providerAttempt({ endpoint: begin.endpointUrl, bearerToken: begin.bearerToken,
        modelId: begin.modelId, prompt: parsed.data.prompt, amplified: true,
        maxOutputTokens: begin.maxOutputTokens, signal });
      const rows = await queryRows<{ receipt: unknown }>("web",
        "select private.finish_demo_model_execution_v1($1::uuid,$2::uuid,$3::uuid,$4::text,$5::text,$6::jsonb,$7::jsonb) as receipt",
        [actor, workspaceId, begin.runId, begin.runToken, parsed.data.mode,
          rawAttempt ? JSON.stringify(rawAttempt) : null, JSON.stringify(amplifiedAttempt)]);
      const completion = CompletionV1.safeParse(rows[0]?.receipt);
      if (!completion.success) throw new Error("DEMO_EXECUTION_COMPLETION_RECEIPT_INVALID");
      sse(controller, { type: "result", result: completion.data });
    } catch (error) {
      const failureCode = error instanceof DemoProviderFailure ? error.code
        : error instanceof Error && /^DEMO_EXECUTION_[A-Z0-9_]+$/u.test(error.message) ? error.message
          : "PROVIDER_REQUEST_FAILED";
      if (error instanceof DemoProviderFailure && error.partial) {
        if (parsed.data.mode === "war" && rawAttempt === null) rawAttempt = error.partial;
        else amplifiedAttempt = error.partial;
      }
      await queryRows("web",
        "select private.fail_demo_model_execution_v2($1::uuid,$2::uuid,$3::uuid,$4::text,$5::text,$6::jsonb,$7::jsonb)",
        [actor, workspaceId, begin.runId, begin.runToken, failureCode,
          rawAttempt ? JSON.stringify(rawAttempt) : null, amplifiedAttempt ? JSON.stringify(amplifiedAttempt) : null]).catch(() => undefined);
      sse(controller, { type: "error", code: failureCode, message: failureCode === "PROVIDER_KEY_REJECTED"
        ? "Groq rejected this saved key. Verify or replace it in Provider keys."
        : failureCode === "PROVIDER_RATE_LIMITED" ? "Groq rate limited this request. Wait briefly and retry."
          : failureCode === "PROVIDER_MODEL_IDENTITY_MISMATCH" ? "Groq returned a different model identity; this output was withheld."
            : "The provider request did not complete. Any completed attempt's usage was saved when available." });
    } finally {
      controller.close();
    }
  };
  const stream = new ReadableStream<Uint8Array>({ start: (controller) => { void run(controller); } });
  return new Response(stream, { status: 200, headers: {
    "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "private, no-store, no-transform",
    Connection: "keep-alive", "X-Accel-Buffering": "no", "X-Content-Type-Options": "nosniff",
  } });
}

export async function GET(request: NextRequest, context: RouteContext) {
  let actor: string | null;
  try { actor = await authenticatedActor(); }
  catch (error) { return apiFailure(error, "demo_execution.options.auth", "AUTH_UNAVAILABLE"); }
  if (!actor) return apiError("AUTH_REQUIRED", 401);
  const { workspaceId } = await context.params;
  const handleId = request.nextUrl.searchParams.get("credentialHandleId");
  if (!UuidV1.safeParse(workspaceId).success || !UuidV1.safeParse(handleId).success) return apiError("INVALID_REQUEST", 400);
  let config: ReturnType<typeof webRuntimeConfig>;
  try { config = webRuntimeConfig(process.env); }
  catch (error) { return apiFailure(error, "demo_execution.options.config", "ADMISSION_UNAVAILABLE"); }
  if (config.NOITRA_DEMO_EXECUTION_PROFILE !== "enabled"
    || config.NOITRA_DEMO_OWNER_ID !== actor || config.NOITRA_DEMO_WORKSPACE_ID !== workspaceId) return apiError("MODEL_EXECUTION_NOT_RELEASED", 503);
  try {
    const rows = await queryRows<{ options: unknown }>("web",
      "select private.list_demo_model_options_v1($1::uuid,$2::uuid,$3::uuid) as options", [actor, workspaceId, handleId]);
    const parsed = DemoModelOptionsV1.safeParse(rows[0]?.options);
    if (!parsed.success) return apiFailure(new Error("DEMO_MODEL_OPTIONS_INVALID"), "demo_execution.options.projection", "CREDENTIALS_UNAVAILABLE");
    return NextResponse.json(parsed.data, { headers: { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" } });
  } catch (error) {
    const code = error instanceof Error && /^DEMO_EXECUTION_[A-Z0-9_]+$/u.test(error.message) ? error.message : "";
    return code ? errorResponse(code) : apiFailure(error, "demo_execution.options", "ADMISSION_UNAVAILABLE");
  }
}
