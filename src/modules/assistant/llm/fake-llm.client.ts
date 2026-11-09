import type Anthropic from '@anthropic-ai/sdk';
import { FAKE_MODEL } from './pricing';
import {
  AssistantLlmClient,
  type LlmRequest,
  type LlmResponse,
} from './llm-client';

/** What a scripted step returns: content and stop reason, the rest is filled in. */
export interface FakeTurn {
  content: Anthropic.ContentBlock[];
  stopReason: Anthropic.StopReason;
  usage?: Partial<Anthropic.Usage>;
  model?: string;
}

export type FakeStep = FakeTurn | ((request: LlmRequest) => FakeTurn);

export function textBlock(text: string): Anthropic.TextBlock {
  return { type: 'text', text, citations: null };
}

export function toolUseBlock(
  id: string,
  name: string,
  input: Record<string, unknown>,
): Anthropic.ToolUseBlock {
  return { type: 'tool_use', id, name, input, caller: { type: 'direct' } };
}

/** `ASSISTANT_LLM=fake`: reads the overview once, then answers a fixed text. */
export const DEFAULT_FAKE_SCRIPT: FakeStep = (request) => {
  const last = request.messages[request.messages.length - 1];
  const afterTool =
    Array.isArray(last?.content) &&
    last.content.some((block) => block.type === 'tool_result');
  return afterTool
    ? {
        content: [
          textBlock(
            'Respuesta de prueba (ASSISTANT_LLM=fake): consulté get_overview y no llamé a ningún modelo.',
          ),
        ],
        stopReason: 'end_turn',
      }
    : {
        content: [toolUseBlock(`fake_${Date.now()}`, 'get_overview', {})],
        stopReason: 'tool_use',
      };
};

/**
 * Scripted model: no network and no cost. Each call takes the next step of the
 * script (the last one repeats). Every request is kept in `requests` so tests
 * can check exactly what would have been sent to Anthropic.
 */
export class FakeLlmClient extends AssistantLlmClient {
  readonly available = true;
  readonly requests: LlmRequest[] = [];
  private index = 0;

  constructor(private readonly script: FakeStep[] = [DEFAULT_FAKE_SCRIPT]) {
    super();
  }

  create(request: LlmRequest): Promise<LlmResponse> {
    // Deep copy: the caller keeps appending to the same arrays.
    this.requests.push(JSON.parse(JSON.stringify(request)) as LlmRequest);
    const step =
      this.script[Math.min(this.index, this.script.length - 1)] ??
      DEFAULT_FAKE_SCRIPT;
    this.index += 1;
    const turn = typeof step === 'function' ? step(request) : step;
    const message: Anthropic.Message = {
      id: `msg_fake_${this.index}`,
      type: 'message',
      role: 'assistant',
      model: turn.model ?? FAKE_MODEL,
      content: turn.content,
      stop_reason: turn.stopReason,
      stop_sequence: null,
      stop_details: null,
      container: null,
      usage: {
        input_tokens: 0,
        output_tokens: 0,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
        cache_creation: null,
        inference_geo: null,
        output_tokens_details: null,
        server_tool_use: null,
        service_tier: null,
        ...turn.usage,
      },
    };
    return Promise.resolve({
      message,
      requestId: `req_fake_${this.index}`,
      durationMs: 0,
    });
  }
}
