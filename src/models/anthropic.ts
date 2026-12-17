import Anthropic from '@anthropic-ai/sdk';

import type { AnthropicRoleConfig } from './config.js';
import { type MonthlyBudget, type RunBudget, estimateTokens } from './budget.js';
import { type ModelPrice, costUsd, dearestPrice, effectivePrice } from './pricing.js';
import { type ChatModel, type ChatRequest, type ChatResult, type ChatTool, type TokenUsage, ZERO_USAGE } from './types.js';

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
    const messages: Anthropic.Beta.Messages.BetaMessageParam[] = req.messages.map((m) => ({ role: m.role, content: m.content }));
    const tools = req.tools ?? [];
    const maxTurns = req.maxToolTurns ?? DEFAULT_MAX_TOOL_TURNS;
    const usage: TokenUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    let cost = 0;
    let toolCalls = 0;

    // Without tools this is one call. With tools, each round's tool_use blocks run here and their
    // results go back; the conversation is re-sent each round, so it is cached. A round that fails
    // after earlier ones were billed throws a PartialChatError carrying what was spent.
    try {
      for (let turn = 0; ; turn++) {
        const lastTurn = tools.length > 0 && turn >= maxTurns;
        if (lastTurn) {
          messages.push({ role: 'user', content: 'You have used all your tool calls. Give your final answer now, without tools, in the format asked for.' });
        }
        const message = await this.send(req, messages, tools, lastTurn);
        const billed = billedUsage(message, this.model, this.deps.prices);
        usage.inputTokens += billed.usage.inputTokens;
        usage.outputTokens += billed.usage.outputTokens;
        usage.cacheReadTokens += billed.usage.cacheReadTokens;
        usage.cacheWriteTokens += billed.usage.cacheWriteTokens;
        cost += billed.cost;

        if (message.stop_reason === 'tool_use' && tools.length > 0 && !lastTurn) {
          // The reply goes back unchanged (thinking blocks included), then every result in one message.
          messages.push({ role: 'assistant', content: message.content as Anthropic.Beta.Messages.BetaContentBlockParam[] });
          const results: Anthropic.Beta.Messages.BetaToolResultBlockParam[] = [];
          for (const block of message.content) {
            if (block.type !== 'tool_use') continue;
            toolCalls += 1;
            results.push(await runTool(tools, block));
          }
          messages.push({ role: 'user', content: results });
          continue;
        }

        const text = message.content
          .filter((b): b is Anthropic.Beta.Messages.BetaTextBlock => b.type === 'text')
          .map((b) => b.text)
          .join('');
        const finish = message.stop_reason === 'refusal' ? 'refusal' : message.stop_reason === 'max_tokens' ? 'max_tokens' : 'complete';
        return { text, provider: this.provider, model: message.model || this.model, usage, costUsd: cost, finish, ...(tools.length ? { toolCalls } : {}) };
      }
    } catch (err) {
      if (cost > 0 || toolCalls > 0) throw new PartialChatError(err as Error, usage, cost, toolCalls);
      throw err;
    }
  }

  /** One API call: held against the run and monthly caps first, then settled at its real cost. */
  private async send(
    req: ChatRequest,
    messages: Anthropic.Beta.Messages.BetaMessageParam[],
    tools: ChatTool[],
    noMoreTools: boolean,
  ): Promise<Anthropic.Beta.Messages.BetaMessage> {
    const inputEstimate = estimateTokens((req.system ?? '') + JSON.stringify(messages) + JSON.stringify(tools.map((t) => t.inputSchema)));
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
          messages,
          output_config: {
            effort: this.cfg.effort,
            ...(req.jsonSchema ? { format: { type: 'json_schema' as const, schema: req.jsonSchema } } : {}),
          },
          ...(tools.length
            ? {
                // Caching: each round re-sends the conversation, so the prefix is read from cache.
                cache_control: { type: 'ephemeral' as const },
                tools: tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema as Anthropic.Beta.Messages.BetaTool.InputSchema })),
                tool_choice: noMoreTools ? { type: 'none' as const } : { type: 'auto' as const },
              }
            : {}),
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
    return message;
  }
}

const DEFAULT_MAX_TOOL_TURNS = 20;

/** A tool loop that failed after some rounds were billed: the error, plus what those rounds cost. */
export class PartialChatError extends Error {
  constructor(
    readonly cause: Error,
    readonly usage: TokenUsage,
    readonly costUsd: number,
    readonly toolCalls: number,
  ) {
    super(cause.message);
    this.name = 'PartialChatError';
  }
}
/** The most text one tool result returns; a longer one is cut, and says so. */
export const MAX_TOOL_RESULT_CHARS = 60_000;

/** Runs one tool call. An unknown tool or a thrown error goes back to the model as a tool error. */
async function runTool(tools: ChatTool[], block: Anthropic.Beta.Messages.BetaToolUseBlock): Promise<Anthropic.Beta.Messages.BetaToolResultBlockParam> {
  const tool = tools.find((t) => t.name === block.name);
  if (!tool) return { type: 'tool_result', tool_use_id: block.id, is_error: true, content: `Unknown tool ${block.name}` };
  try {
    let out = await tool.run(block.input);
    if (out.length > MAX_TOOL_RESULT_CHARS) out = `${out.slice(0, MAX_TOOL_RESULT_CHARS)}\n[cut at ${MAX_TOOL_RESULT_CHARS} characters; ask for a narrower range]`;
    return { type: 'tool_result', tool_use_id: block.id, content: out || '(empty)' };
  } catch (err) {
    return { type: 'tool_result', tool_use_id: block.id, is_error: true, content: (err as Error).message.slice(0, 2_000) };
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
