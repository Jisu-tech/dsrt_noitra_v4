import { OpenAiChatCompletionsSseAdapterV1 } from "./openai-chat-completions-sse.js";

/** Dedicated strict Mistral profile over its documented Chat Completions SSE framing. */
export class MistralChatCompletionsSseAdapterV1 extends OpenAiChatCompletionsSseAdapterV1 {
  constructor(attemptId: string, now?: () => string) {
    super(attemptId, now, "mistral");
  }
}
