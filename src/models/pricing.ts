import type { TokenUsage } from './types.js';

/** US dollars per million tokens. */
export interface ModelPrice {
  input: number;
  output: number;
  cacheRead: number;
  /** Five-minute cache writes cost 1.25x input. */
  cacheWrite: number;
  /**
   * A higher rate for long prompts: when a prompt (input plus cached tokens) is over
   * `overTokens`, the whole call is charged at these rates.
   */
  longPrompt?: { overTokens: number; input: number; output: number };
}

function price(input: number, output: number, cacheRead: number, longPrompt?: ModelPrice['longPrompt']): ModelPrice {
  return { input, output, cacheRead, cacheWrite: input * 1.25, ...(longPrompt ? { longPrompt } : {}) };
}

/**
 * Claude API list prices (first-party). Config can add or override entries; a model with no
 * price can't be budgeted, so config validation refuses it.
 */
export const DEFAULT_PRICES: Record<string, ModelPrice> = {
  'claude-opus-5-5': price(4, 20, 0.2),
  'claude-sonnet-5-5': price(2, 10, 0.1),
  // Haiku 5.5: $0.10/$0.50 for prompts up to 100K tokens, $0.50/$2.50 beyond. No published
  // cache-read rate in our source, so cache reads are charged at the input rate, which can only
  // overestimate spend.
  'claude-haiku-5-5': price(0.1, 0.5, 0.1, { overTokens: 100_000, input: 0.5, output: 2.5 }),
};

/** The rates that apply to a call of this size. */
export function effectivePrice(p: ModelPrice, u: Pick<TokenUsage, 'inputTokens' | 'cacheReadTokens' | 'cacheWriteTokens'>): ModelPrice {
  const prompt = u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens;
  if (!p.longPrompt || prompt <= p.longPrompt.overTokens) return p;
  const { input, output } = p.longPrompt;
  // Cache rates for the long tier aren't in our source: charge reads at the input rate, which can
  // only overestimate.
  return { input, output, cacheRead: Math.max(p.cacheRead, input), cacheWrite: Math.max(p.cacheWrite, input * 1.25) };
}

export function costUsd(p: ModelPrice, u: TokenUsage): number {
  const r = effectivePrice(p, u);
  return (u.inputTokens * r.input + u.outputTokens * r.output + u.cacheReadTokens * r.cacheRead + u.cacheWriteTokens * r.cacheWrite) / 1e6;
}

/** The highest rate of each kind across a price table, long-prompt tiers included. */
export function dearestPrice(prices: Record<string, ModelPrice>): ModelPrice {
  const all = Object.values(prices).flatMap((p) => [p, effectivePrice(p, { inputTokens: Infinity, cacheReadTokens: 0, cacheWriteTokens: 0 })]);
  const max = (k: 'input' | 'output' | 'cacheRead' | 'cacheWrite') => Math.max(...all.map((p) => p[k]));
  return { input: max('input'), output: max('output'), cacheRead: max('cacheRead'), cacheWrite: max('cacheWrite') };
}
