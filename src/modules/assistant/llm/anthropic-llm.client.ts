import Anthropic from '@anthropic-ai/sdk';
import {
  AssistantLlmClient,
  LlmUnavailableError,
  type LlmRequest,
  type LlmResponse,
} from './llm-client';

/** Per-attempt timeout; the SDK retries twice (429, 5xx, network). */
export const LLM_TIMEOUT_MS = 90_000;
export const LLM_MAX_RETRIES = 2;

/**
 * Messages API through the official SDK, GA features only (no beta header):
 * adaptive thinking (always on in Claude Opus 5.5; depth set by `effort`),
 * `tool_choice: auto` (forced tool choice is a 400 on this model), strict
 * tools, and prompt caching: an explicit breakpoint at the end of the frozen
 * system prompt (tools render before it, so both are cached) plus automatic
 * caching of the growing conversation. Server-side refusal fallbacks are a
 * beta (`server-side-fallback-2026-07-01`) and are deliberately not used: a
 * `refusal` stop reason is handled by the chat service.
 */
export class AnthropicLlmClient extends AssistantLlmClient {
  readonly available: boolean;
  private readonly client: Anthropic | null;

  constructor(apiKey: string) {
    super();
    this.available = apiKey.length > 0;
    this.client = this.available
      ? new Anthropic({
          apiKey,
          timeout: LLM_TIMEOUT_MS,
          maxRetries: LLM_MAX_RETRIES,
        })
      : null;
  }

  async create(request: LlmRequest): Promise<LlmResponse> {
    if (!this.client) {
      throw new LlmUnavailableError('No ANTHROPIC_API_KEY', null, 'NO_KEY');
    }
    const started = Date.now();
    try {
      const { data, request_id } = await this.client.messages
        .create({
          model: request.model,
          max_tokens: request.maxTokens,
          thinking: { type: 'adaptive' },
          output_config: { effort: request.effort },
          system: [
            {
              type: 'text',
              text: request.system,
              cache_control: { type: 'ephemeral' },
            },
          ],
          tools: request.tools,
          tool_choice: { type: 'auto' },
          messages: request.messages,
          cache_control: { type: 'ephemeral' },
        })
        .withResponse();
      return {
        message: data,
        requestId: request_id ?? null,
        durationMs: Date.now() - started,
      };
    } catch (error) {
      // Typed SDK errors, most specific first; the message never carries the key.
      if (error instanceof Anthropic.APIConnectionTimeoutError) {
        throw new LlmUnavailableError('Timeout', null, 'TIMEOUT');
      }
      if (error instanceof Anthropic.APIConnectionError) {
        throw new LlmUnavailableError('Connection error', null, 'CONNECTION');
      }
      if (error instanceof Anthropic.AuthenticationError) {
        throw new LlmUnavailableError('Invalid API key', 401, 'AUTH');
      }
      if (error instanceof Anthropic.RateLimitError) {
        throw new LlmUnavailableError('Rate limited', 429, 'RATE_LIMIT');
      }
      if (error instanceof Anthropic.APIError) {
        const status: number | null =
          typeof error.status === 'number' ? error.status : null;
        throw new LlmUnavailableError(
          `Anthropic API error ${status ?? ''}`.trim(),
          status,
          `HTTP_${status ?? 'UNKNOWN'}`,
        );
      }
      throw error;
    }
  }
}
