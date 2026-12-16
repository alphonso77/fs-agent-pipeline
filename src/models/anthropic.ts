import Anthropic from '@anthropic-ai/sdk';

import type { AnthropicRoleConfig } from './config.js';
import { type MonthlyBudget, type RunBudget, estimateTokens } from './budget.js';
import { type ModelPrice, costUsd, dearestPrice, effectivePrice } from './pricing.js';
import { type ChatModel, type ChatRequest, type ChatResult, type TokenUsage, ZERO_USAGE } from './types.js';

/** The slice of the SDK client this provider uses, so tests can pass a fake. */
export interface AnthropicClientLike {
  beta: {
    messages: {
      stream(params: Parameters<Anthropic['beta']['messages']['stream']>[0]): { finalMessage(): Promise<Anthropic.Beta.Messages.BetaMessage> };
    };
  };
}

export interface AnthropicDeps {
  client: AnthropicClientLike;
  prices: Record<string, ModelPrice>;
  monthly: MonthlyBudget;
  run: RunBudget;
}

/**
 * Server-side fallback: if a model declines on policy grounds, the API re-runs the request on a
 * model chosen by the refusal's category, in the same call. A refusal of the whole chain still
 * comes back as `finish: 'refusal'`. Only these models take the parameter; Haiku 5.5 has no
 * server-side fallback, so a request to it is sent without one.
 */
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';
export const FALLBACK_MODELS = new Set(['claude-fable-5-2', 'claude-fable-5-1', 'claude-opus-5-5', 'claude-opus-5', 'claude-sonnet-5-5']);

export class AnthropicChatModel implements ChatModel {
  readonly provider = 'anthropic';
  readonly model: string;

  constructor(
    private readonly cfg: AnthropicRoleConfig,
    private readonly deps: AnthropicDeps,
  ) {
    this.model = cfg.model;
  }

  async chat(req: ChatRequest): Promise<ChatResult> {
    if (!this.deps.prices[this.model]) throw new Error(`No price for ${this.model}`);
    const inputEstimate = estimateTokens((req.system ?? '') + req.messages.map((m) => m.content).join('\n'));
    const withFallback = FALLBACK_MODELS.has(this.model);
    // With a fallback, a declined attempt and the rescue can both be billed in full: allow for
    // two attempts, each at the dearest known price, since the fallback model isn't known ahead.
    const attempts = withFallback ? 2 : 1;
    const hold = this.deps.run.reserve(attempts * inputEstimate, attempts * req.maxTokens);
    const rate = withFallback ? dearestPrice(this.deps.prices) : effectivePrice(this.deps.prices[this.model]!, { inputTokens: inputEstimate, cacheReadTokens: 0, cacheWriteTokens: 0 });
    const worstCase = (attempts * (inputEstimate * rate.input + req.maxTokens * rate.output)) / 1e6;
    let reservation;
    try {
      reservation = await this.deps.monthly.reserve(worstCase);
    } catch (err) {
      this.deps.run.settle(hold, ZERO_USAGE);
      throw err;
    }

    let message: Anthropic.Beta.Messages.BetaMessage;
    try {
      // Streaming keeps long outputs clear of HTTP timeouts; finalMessage() returns the whole reply.
      message = await this.deps.client.beta.messages
        .stream({
          model: this.model,
          max_tokens: req.maxTokens,
          ...(req.system ? { system: req.system } : {}),
          messages: req.messages,
          output_config: {
            effort: this.cfg.effort,
            ...(req.jsonSchema ? { format: { type: 'json_schema' as const, schema: req.jsonSchema } } : {}),
          },
          ...(withFallback ? { betas: [FALLBACK_BETA], fallbacks: 'default' as const } : {}),
        })
        .finalMessage();
    } catch (err) {
      // An error status means the API rejected the request, which isn't billed. Anything else
      // (a dropped stream) may have been billed, so the worst case is recorded.
      const rejected = err instanceof Anthropic.APIError && typeof err.status === 'number';
      this.deps.run.settle(hold, rejected ? ZERO_USAGE : { inputTokens: attempts * inputEstimate, outputTokens: attempts * req.maxTokens, cacheReadTokens: 0, cacheWriteTokens: 0 });
      await this.deps.monthly.settle(reservation, rejected ? 0 : worstCase);
      throw err;
    }

    const { usage, cost } = billedUsage(message, this.model, this.deps.prices);
    this.deps.run.settle(hold, usage);
    await this.deps.monthly.settle(reservation, cost);

    const text = message.content
      .filter((b): b is Anthropic.Beta.Messages.BetaTextBlock => b.type === 'text')
      .map((b) => b.text)
      .join('');
    const finish = message.stop_reason === 'refusal' ? 'refusal' : message.stop_reason === 'max_tokens' ? 'max_tokens' : 'complete';
    return { text, provider: this.provider, model: message.model || this.model, usage, costUsd: cost, finish };
  }
}

/**
 * Tokens and cost of a reply. With a server-side fallback the response lists each attempt in
 * `usage.iterations` (a declined attempt is billed too), so each is priced at its own model.
 * A model with no known price is charged at the dearest known price, never at zero.
 */
export function billedUsage(
  message: Anthropic.Beta.Messages.BetaMessage,
  requestedModel: string,
  prices: Record<string, ModelPrice>,
): { usage: TokenUsage; cost: number } {
  const priceOf = (model: string | null | undefined) => prices[model || requestedModel] ?? dearestPrice(prices);
  const toUsage = (u: { input_tokens: number; output_tokens: number; cache_read_input_tokens?: number | null; cache_creation_input_tokens?: number | null }): TokenUsage => ({
    inputTokens: u.input_tokens,
    outputTokens: u.output_tokens,
    cacheReadTokens: u.cache_read_input_tokens ?? 0,
    cacheWriteTokens: u.cache_creation_input_tokens ?? 0,
  });
  const attempts = (message.usage.iterations ?? []).filter(
    (i): i is Anthropic.Beta.Messages.BetaMessageIterationUsage | Anthropic.Beta.Messages.BetaFallbackMessageIterationUsage =>
      i.type === 'message' || i.type === 'fallback_message',
  );
  if (attempts.length === 0) {
    const usage = toUsage(message.usage);
    return { usage, cost: costUsd(priceOf(message.model), usage) };
  }
  const usage: TokenUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  let cost = 0;
  for (const a of attempts) {
    const u = toUsage(a);
    usage.inputTokens += u.inputTokens;
    usage.outputTokens += u.outputTokens;
    usage.cacheReadTokens += u.cacheReadTokens;
    usage.cacheWriteTokens += u.cacheWriteTokens;
    cost += costUsd(priceOf(a.model), u);
  }
  return { usage, cost };
}

/** The real client. Credentials come from ANTHROPIC_API_KEY (or a signed-in `ant` profile). */
export function realAnthropicClient(apiKey?: string): AnthropicClientLike {
  return new Anthropic(apiKey ? { apiKey } : {});
}
