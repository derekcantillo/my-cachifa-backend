import type Anthropic from '@anthropic-ai/sdk';

export type LlmEffort = 'low' | 'medium' | 'high';

export interface LlmRequest {
  model: string;
  /** Frozen and cacheable: it goes first, with the tool list (B.3). */
  system: string;
  tools: Anthropic.Tool[];
  messages: Anthropic.MessageParam[];
  maxTokens: number;
  effort: LlmEffort;
}

export interface LlmResponse {
  message: Anthropic.Message;
  /** Anthropic `request-id`, kept in the audit log. */
  requestId: string | null;
  durationMs: number;
}

/** The model could not answer (network, 5xx, timeout, rate limit, bad key). */
export class LlmUnavailableError extends Error {
  constructor(
    message: string,
    /** HTTP status from Anthropic, or `null` for network/timeouts. */
    readonly status: number | null,
    readonly code: string,
  ) {
    super(message);
  }
}

/**
 * The only way the assistant talks to a model. `AnthropicLlmClient` in
 * production; `FakeLlmClient` in every test (no network, no cost) and with
 * `ASSISTANT_LLM=fake`.
 */
export abstract class AssistantLlmClient {
  /** `false` when there is no API key: the chat answers 503. */
  abstract readonly available: boolean;
  abstract create(request: LlmRequest): Promise<LlmResponse>;
}
