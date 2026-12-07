import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  buildProviderRequestPayloadV1,
  validateProviderRequestBodyV1,
} from "../dist/request-payload.js";

const prompt = {
  schemaVersion: 1,
  systemText: "Be concise.",
  messages: [
    { role: "user", content: "Question?" },
    { role: "assistant", content: "Prior answer." },
    { role: "user", content: "Follow up." },
  ],
};
const sharedInput = {
  schemaVersion: 1,
  requestedModelId: "registered-model",
  reservedOutputTokens: 256,
  maxOutputTokens: 512,
  maxRequestPayloadBytes: 16_384,
  prompt,
};
const surfaces = [
  "openai_chat_completions_sse_v1",
  "anthropic_messages_sse_v1",
  "fireworks_chat_completions_sse_v1",
  "xai_responses_sse_v1",
  "cohere_chat_v2_sse_v1",
  "mistral_chat_completions_sse_v1",
  "openrouter_chat_completions_sse_v1",
  "groq_chat_completions_json_v1",
];

function build(apiSurface, overrides = {}) {
  return buildProviderRequestPayloadV1({
    ...sharedInput,
    apiSurface,
    ...overrides,
  });
}

test("builds Mistral's strict Chat Completions body with usage streaming enabled", () => {
  const result = build("mistral_chat_completions_sse_v1");
  assert.equal(result.ok, true);
  if (!result.ok) return;
  const body = JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(result.bytes),
  );
  assert.deepEqual(body, {
    model: "registered-model",
    messages: [
      { role: "system", content: "Be concise." },
      { role: "user", content: "Question?" },
      { role: "assistant", content: "Prior answer." },
      { role: "user", content: "Follow up." },
    ],
    max_tokens: 256,
    stream: true,
    stream_options: { include_usage: true },
  });
  assert.equal(
    validateProviderRequestBodyV1(
      "mistral_chat_completions_sse_v1",
      body,
      "registered-model",
      256,
    ),
    true,
  );
  assert.equal(
    validateProviderRequestBodyV1(
      "mistral_chat_completions_sse_v1",
      { ...body, prompt_mode: "reasoning" },
      "registered-model",
      256,
    ),
    false,
  );
  assert.equal(
    validateProviderRequestBodyV1(
      "mistral_chat_completions_sse_v1",
      {
        ...body,
        stream_options: { include_usage: false },
      },
      "registered-model",
      256,
    ),
    false,
  );
  assert.equal(
    validateProviderRequestBodyV1(
      "mistral_chat_completions_sse_v1",
      {
        ...body,
        max_tokens: 255,
      },
      "registered-model",
      256,
    ),
    false,
  );
});

test("builds canonical provider payloads pinned to model, output budget and exact bytes", async (t) => {
  for (const apiSurface of surfaces) {
    await t.test(apiSurface, () => {
      const result = build(apiSurface);
      assert.equal(result.ok, true);
      if (!result.ok) return;
      assert.equal(result.byteLength, result.bytes.byteLength);
      assert.equal(
        result.sha256,
        createHash("sha256").update(result.bytes).digest("hex"),
      );

      const body = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(result.bytes),
      );
      assert.equal(body.model, "registered-model");
      assert.equal(body.stream, apiSurface === "groq_chat_completions_json_v1" ? false : true);
      assert.equal(
        validateProviderRequestBodyV1(
          apiSurface,
          body,
          "registered-model",
          256,
        ),
        true,
      );
      assert.equal(
        validateProviderRequestBodyV1(apiSurface, body, "other-model", 256),
        false,
      );
      assert.equal(
        validateProviderRequestBodyV1(
          apiSurface,
          body,
          "registered-model",
          255,
        ),
        false,
      );
      assert.equal(
        validateProviderRequestBodyV1(
          apiSurface,
          { ...body, unexpected: true },
          "registered-model",
          256,
        ),
        false,
      );

      if (
        apiSurface === "openai_chat_completions_sse_v1" ||
        apiSurface === "openrouter_chat_completions_sse_v1"
      ) {
        assert.equal(body.max_completion_tokens, 256);
        assert.deepEqual(body.stream_options, { include_usage: true });
        assert.equal(body.messages[0].role, "system");
      } else if (apiSurface === "groq_chat_completions_json_v1") {
        assert.equal(body.max_completion_tokens, 256);
        assert.equal(Object.hasOwn(body, "stream_options"), false);
        assert.equal(body.messages[0].role, "system");
      } else if (apiSurface === "anthropic_messages_sse_v1") {
        assert.equal(body.max_tokens, 256);
        assert.equal(body.system, "Be concise.");
      } else if (apiSurface === "fireworks_chat_completions_sse_v1") {
        assert.equal(body.max_tokens, 256);
        assert.equal(body.context_length_exceeded_behavior, "error");
        assert.deepEqual(body.stream_options, { include_usage: true });
        assert.equal(body.messages[0].role, "system");
      } else if (apiSurface === "xai_responses_sse_v1") {
        assert.equal(body.max_output_tokens, 256);
        assert.equal(body.store, false);
        assert.equal(body.truncation, "disabled");
        assert.equal(body.input[0].role, "system");
      } else {
        assert.equal(body.max_tokens, 256);
        assert.equal(body.messages[0].role, "system");
        if (apiSurface === "mistral_chat_completions_sse_v1") {
          assert.deepEqual(body.stream_options, { include_usage: true });
        } else {
          assert.equal(Object.hasOwn(body, "stream_options"), false);
        }
      }
    });
  }
});

test("rejects malformed turn order, output reservations, and oversized payloads", () => {
  assert.deepEqual(
    build("anthropic_messages_sse_v1", {
      prompt: {
        ...prompt,
        messages: [{ role: "assistant", content: "not a first turn" }],
      },
    }),
    { ok: false, reason: "MESSAGE_TURN_ORDER_INVALID" },
  );
  assert.deepEqual(
    build("openai_chat_completions_sse_v1", { reservedOutputTokens: 513 }),
    {
      ok: false,
      reason: "OUTPUT_LIMIT_INVALID",
    },
  );
  assert.deepEqual(
    build("anthropic_messages_sse_v1", { maxRequestPayloadBytes: 8 }),
    {
      ok: false,
      reason: "REQUEST_PAYLOAD_TOO_LARGE",
    },
  );
});

test("rejects lone surrogates in prompt text, model IDs, and both provider bodies", () => {
  const loneSurrogate = String.fromCharCode(0xd800);
  for (const apiSurface of surfaces) {
    assert.deepEqual(
      build(apiSurface, {
        prompt: { ...prompt, systemText: loneSurrogate },
      }),
      { ok: false, reason: "REQUEST_INPUT_INVALID" },
    );
    assert.deepEqual(
      build(apiSurface, {
        requestedModelId: `model-${loneSurrogate}`,
      }),
      { ok: false, reason: "REQUEST_INPUT_INVALID" },
    );

    const valid = build(apiSurface);
    assert.equal(valid.ok, true);
    if (!valid.ok) continue;
    const body = JSON.parse(new TextDecoder().decode(valid.bytes));
    const conversationField =
      apiSurface === "xai_responses_sse_v1" ? "input" : "messages";
    assert.equal(
      validateProviderRequestBodyV1(
        apiSurface,
        {
          ...body,
          [conversationField]: [{ role: "user", content: loneSurrogate }],
        },
        "registered-model",
        256,
      ),
      false,
    );
    if (apiSurface === "anthropic_messages_sse_v1") {
      assert.equal(
        validateProviderRequestBodyV1(
          apiSurface,
          { ...body, system: loneSurrogate },
          "registered-model",
          256,
        ),
        false,
      );
    } else {
      const [system, ...messages] = body[conversationField];
      assert.equal(
        validateProviderRequestBodyV1(
          apiSurface,
          {
            ...body,
            [conversationField]: [
              { ...system, content: loneSurrogate },
              ...messages,
            ],
          },
          "registered-model",
          256,
        ),
        false,
      );
    }
  }
});
