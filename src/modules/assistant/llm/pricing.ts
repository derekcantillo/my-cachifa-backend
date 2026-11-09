/**
 * Anthropic prices in US$ per million tokens, checked on 2026-11-08 against
 * https://platform.claude.com/docs/en/about-claude/pricing (standard global
 * routing, 5-minute cache writes, no batch or fast mode). Thinking tokens are
 * billed as output. A model missing here cannot be configured (Joi in
 * app.module.ts): without a price the spending caps could not be enforced.
 */
export interface ModelPrice {
  input: number;
  /** 5-minute cache write (1.25× input). */
  cacheWrite: number;
  cacheRead: number;
  output: number;
  /**
   * Claude Haiku 5.5 charges more when the prompt (input + cache reads and
   * writes) goes over 100k tokens.
   */
  longPrompt?: { overTokens: number; price: Omit<ModelPrice, 'longPrompt'> };
}

export const MODEL_PRICES: Readonly<Record<string, ModelPrice>> = {
  'claude-opus-5-5': { input: 4, cacheWrite: 5, cacheRead: 0.2, output: 20 },
  'claude-opus-5': { input: 5, cacheWrite: 6.25, cacheRead: 0.5, output: 25 },
  'claude-sonnet-5-5': {
    input: 2,
    cacheWrite: 2.5,
    cacheRead: 0.1,
    output: 10,
  },
  'claude-haiku-5-5': {
    input: 0.1,
    cacheWrite: 0.125,
    cacheRead: 0.01,
    output: 0.5,
    longPrompt: {
      overTokens: 100_000,
      price: { input: 0.5, cacheWrite: 0.625, cacheRead: 0.05, output: 2.5 },
    },
  },
};

/** `ASSISTANT_LLM=fake` answers locally: it costs nothing. */
export const FAKE_MODEL = 'fake';

export const PRICED_MODELS = Object.keys(MODEL_PRICES);

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

/** Cost of one call in millionths of a US$ (rounded up). */
export function costMicroUsd(model: string, usage: TokenUsage): number {
  if (model === FAKE_MODEL) return 0;
  const base = MODEL_PRICES[model];
  if (!base) throw new Error(`No price for model ${model}`);
  const promptTokens =
    usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
  const price =
    base.longPrompt && promptTokens > base.longPrompt.overTokens
      ? base.longPrompt.price
      : base;
  // $/MTok × tokens = µ$.
  const micro =
    usage.inputTokens * price.input +
    usage.cacheWriteTokens * price.cacheWrite +
    usage.cacheReadTokens * price.cacheRead +
    usage.outputTokens * price.output;
  return Math.ceil(micro);
}

/** Highest output cost a call with `maxTokens` can reach, in µ$. */
export function maxOutputCostMicroUsd(
  model: string,
  maxTokens: number,
): number {
  if (model === FAKE_MODEL) return 0;
  const base = MODEL_PRICES[model];
  if (!base) throw new Error(`No price for model ${model}`);
  const output = base.longPrompt?.price.output ?? base.output;
  return Math.ceil(maxTokens * output);
}
