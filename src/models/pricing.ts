import type { TokenUsage } from './types.js';

/** US dollars per million tokens. */
export interface ModelPrice {
  input: number;
  output: number;
  cacheRead: number;
  /** Five-minute cache writes cost 1.25x input. */
  cacheWrite: number;
}

function price(input: number, output: number, cacheRead: number): ModelPrice {
  return { input, output, cacheRead, cacheWrite: input * 1.25 };
}

/**
 * Claude API list prices (first-party). Config can add or override entries; a model with no
 * price can't be budgeted, so config validation refuses it. Haiku 5.5's rate is for prompts up
 * to 100K tokens; longer prompts cost more, so it is not a safe default for large inputs.
 */
export const DEFAULT_PRICES: Record<string, ModelPrice> = {
  'claude-opus-5-5': price(4, 20, 0.2),
  'claude-sonnet-5-5': price(2, 10, 0.1),
  // No published cache-read rate in our source for Haiku 5.5: charge cache reads at the input
  // rate, which can only overestimate spend.
  'claude-haiku-5-5': price(0.1, 0.5, 0.1),
};

export function costUsd(p: ModelPrice, u: TokenUsage): number {
  return (u.inputTokens * p.input + u.outputTokens * p.output + u.cacheReadTokens * p.cacheRead + u.cacheWriteTokens * p.cacheWrite) / 1e6;
}
