import {
  FAKE_MODEL,
  MODEL_PRICES,
  costMicroUsd,
  maxOutputCostMicroUsd,
} from './pricing';

const usage = (
  inputTokens: number,
  outputTokens: number,
  cacheReadTokens = 0,
  cacheWriteTokens = 0,
) => ({ inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens });

describe('pricing', () => {
  it('Claude Opus 5.5: 4 / 20 US$ por millón, caché 0,20 y escritura 5', () => {
    expect(MODEL_PRICES['claude-opus-5-5']).toEqual({
      input: 4,
      cacheWrite: 5,
      cacheRead: 0.2,
      output: 20,
    });
  });

  it.each([
    // [model, usage, µ$]
    ['claude-opus-5-5', usage(1_000_000, 0), 4_000_000],
    ['claude-opus-5-5', usage(0, 1_000_000), 20_000_000],
    ['claude-opus-5-5', usage(0, 0, 1_000_000), 200_000],
    ['claude-opus-5-5', usage(0, 0, 0, 1_000_000), 5_000_000],
    // A chat question of B.3: 6k input, 8k cached, 2k output ≈ 0,066 US$.
    ['claude-opus-5-5', usage(6_000, 2_000, 8_000), 65_600],
    ['claude-sonnet-5-5', usage(1_000_000, 1_000_000, 1_000_000), 12_100_000],
    // Haiku 5.5 over 100k prompt tokens pays the long-prompt prices.
    ['claude-haiku-5-5', usage(50_000, 1_000), 5_500],
    ['claude-haiku-5-5', usage(150_000, 1_000), 77_500],
    [FAKE_MODEL, usage(1_000_000, 1_000_000), 0],
  ] as const)('%s %o → %d µ$', (model, tokens, expected) => {
    expect(costMicroUsd(model, tokens)).toBe(expected);
  });

  it('un modelo sin precio no se puede costear', () => {
    expect(() => costMicroUsd('claude-unknown', usage(1, 1))).toThrow(
      'No price for model claude-unknown',
    );
  });

  it('la reserva de una llamada es su max_tokens a precio de salida', () => {
    expect(maxOutputCostMicroUsd('claude-opus-5-5', 8_000)).toBe(160_000);
  });
});
