import type { ModelsConfig, OllamaRoleConfig } from './config.js';
import { type RunBudget, estimateTokens } from './budget.js';
import { markNonResidentUse } from './guard.js';
import { waitForQuiet } from './quiet.js';
import { type ChatMessage, type ChatModel, type ChatRequest, type ChatResult, type TokenUsage, ZERO_USAGE } from './types.js';

export interface OllamaDeps {
  fetch: typeof fetch;
  /** Loopback URL of the local Ollama server. */
  baseUrl: string;
  local: ModelsConfig['local'];
  run: RunBudget;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Called before each retry, for logging. */
  onRetry?: (attempt: number, reason: string) => void;
  /** Logs a pause for a quiet window. */
  onPause?: (line: string) => void;
}

interface OllamaChatResponse {
  model?: string;
  message?: { content?: string; thinking?: string };
  done_reason?: string;
  prompt_eval_count?: number;
  eval_count?: number;
}

/** The input would not fit the local model's context window; Ollama would cut it silently. */
export class ContextTooLargeError extends Error {
  constructor(need: number, window: number) {
    super(`Input of about ${need} tokens (with room for the answer) doesn't fit the local context window of ${window}`);
    this.name = 'ContextTooLargeError';
  }
}

export class OllamaHttpError extends Error {
  constructor(
    readonly status: number,
    body: string,
  ) {
    super(`Ollama answered HTTP ${status}: ${body.slice(0, 200)}`);
    this.name = 'OllamaHttpError';
  }
}

const sleepReal = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Failures worth retrying: a 5xx, or a refused or dropped connection (fetch's TypeError). These
 * are what a model swap looks like from outside. A 4xx (such as an unknown model), a reply that
 * isn't JSON, and running out of time are not retried.
 */
function retryable(err: unknown): boolean {
  if (err instanceof OllamaHttpError) return err.status >= 500;
  return err instanceof TypeError;
}

/**
 * A local model through Ollama's native chat API. Thinking, when on, is capped: if the model
 * hits the call's cap before finishing its answer, a second call without thinking forces an
 * answer from what it reasoned so far. Local calls cost nothing, but count against the run's
 * token cap and its local call limit.
 */
export class OllamaChatModel implements ChatModel {
  readonly provider = 'ollama';
  readonly model: string;

  constructor(
    private readonly cfg: OllamaRoleConfig,
    private readonly deps: OllamaDeps,
  ) {
    this.model = cfg.model;
  }

  async chat(req: ChatRequest): Promise<ChatResult> {
    if (req.tools?.length) throw new Error('Local models are not given tools');
    const { local, run } = this.deps;
    const inputEstimate = estimateTokens((req.system ?? '') + req.messages.map((m) => m.content).join('\n'));
    const messages = [...(req.system ? [{ role: 'system' as const, content: req.system }] : []), ...req.messages];

    if (!this.cfg.think) {
      const r = await this.call(messages, false, req.maxTokens, inputEstimate, req.jsonSchema);
      return this.result(r.message?.content ?? '', r, r.done_reason === 'length' ? 'max_tokens' : 'complete');
    }

    // Thinking and the answer share num_predict, so the first call allows the thinking cap plus
    // room for the answer. req.maxTokens caps the answer, never the thinking: a reviewer that may
    // think 4,096 tokens and answer 4,096 needs 8,192 here.
    const answerLimit = Math.min(local.maxAnswerTokens, req.maxTokens);
    const first = await this.call(messages, true, local.maxThinkingTokens + answerLimit, inputEstimate, req.jsonSchema);
    const answer = first.message?.content ?? '';
    if (first.done_reason !== 'length') return this.result(answer, first, 'complete');

    // The cap was hit, while still thinking or partway through the answer (which is then cut off
    // and unusable): ask for the answer, handing back the reasoning so far. That call re-sends the
    // input plus the reasoning, and is held against the run cap like any other.
    const thinking = first.message?.thinking ?? '';
    const forced: ChatMessage[] = [
      ...req.messages,
      {
        role: 'user',
        content: `You ran out of time to think. Your reasoning so far:\n\n${thinking}\n\nGive your final answer now, in the format asked for, based on that reasoning.`,
      },
    ];
    const second = await this.call(
      [...(req.system ? [{ role: 'system' as const, content: req.system }] : []), ...forced],
      false,
      answerLimit,
      inputEstimate + estimateTokens(thinking),
      req.jsonSchema,
    );
    // A forced answer that also hits the cap is cut off: say so, rather than pass it on as whole.
    return this.result(second.message?.content ?? '', second, second.done_reason === 'length' ? 'max_tokens' : 'forced_answer', first);
  }

  private result(text: string, r: OllamaChatResponse, finish: ChatResult['finish'], earlier?: OllamaChatResponse): ChatResult {
    const usage: TokenUsage = {
      inputTokens: (r.prompt_eval_count ?? 0) + (earlier?.prompt_eval_count ?? 0),
      outputTokens: (r.eval_count ?? 0) + (earlier?.eval_count ?? 0),
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    };
    return { text, provider: this.provider, model: r.model || this.model, usage, costUsd: 0, finish };
  }

  /**
   * One chat call: it holds its largest possible use against the run's token cap, counts as one
   * local call, is retried across a model swap, and then records its real use.
   */
  private async call(
    messages: Array<{ role: string; content: string }>,
    think: boolean,
    numPredict: number,
    inputEstimate: number,
    format?: Record<string, unknown>,
  ): Promise<OllamaChatResponse> {
    const { run, local } = this.deps;
    // Ollama drops whatever doesn't fit num_ctx without saying so; refuse instead.
    if (inputEstimate + numPredict > local.contextTokens) throw new ContextTooLargeError(inputEstimate + numPredict, local.contextTokens);
    // Leave the local model to other jobs in their quiet windows: a call that could run into one
    // waits it out, with the resident model loaded for them.
    await waitForQuiet(
      {
        windows: local.quietWindows,
        timeZone: local.timeZone,
        now: this.deps.now,
        sleep: this.deps.sleep,
        log: this.deps.onPause,
        beforePause: async () => {
          await restoreResident(this.deps, local.residentModel);
        },
      },
      local.callTimeoutMs,
    );
    if (this.model !== local.residentModel) markNonResidentUse();
    const hold = run.reserve(inputEstimate, numPredict);
    try {
      run.startLocalCall();
    } catch (err) {
      run.settle(hold, ZERO_USAGE);
      throw err;
    }
    // `format` constrains the answer to a JSON Schema (Ollama's structured outputs).
    // Streamed: Ollama starts the response at once and sends the answer in pieces. Not streamed, it
    // sends nothing until it's done, and fetch gives up on headers that take over 5 minutes.
    const body = JSON.stringify({ model: this.model, messages, stream: true, think, options: { num_predict: numPredict, num_ctx: local.contextTokens }, ...(format ? { format } : {}) });
    let r: OllamaChatResponse;
    try {
      r = await withSwapRetry(this.deps, async (signal) => {
        const res = await this.deps.fetch(new URL('/api/chat', this.deps.baseUrl), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body,
          signal,
        });
        if (!res.ok) throw new OllamaHttpError(res.status, await res.text());
        return readChatStream(res);
      });
    } catch (err) {
      // Local calls cost nothing; a failed one releases its hold without counting tokens.
      run.settle(hold, ZERO_USAGE);
      throw err;
    }
    run.settle(hold, { inputTokens: r.prompt_eval_count ?? 0, outputTokens: r.eval_count ?? 0, cacheReadTokens: 0, cacheWriteTokens: 0 });
    return r;
  }
}

export class LocalCallTimeoutError extends Error {
  constructor(ms: number) {
    super(`Local model call did not finish within ${Math.round(ms / 1000)} s, retries included`);
    this.name = 'LocalCallTimeoutError';
  }
}

/**
 * Runs `fn`, retrying across a model swap. One deadline (callTimeoutMs) covers every attempt and
 * the pauses between them: each attempt is aborted at the deadline, and no retry starts after it.
 */

/**
 * Reads Ollama's streamed chat answer (one JSON object per line) into the same shape as a
 * non-streamed one: content and thinking concatenated, counts and done_reason from the last line.
 */
export async function readChatStream(res: Response): Promise<OllamaChatResponse> {
  const out: OllamaChatResponse = { message: { content: '', thinking: '' } };
  const decoder = new TextDecoder();
  let buf = '';
  let done = false;
  const take = (line: string) => {
    if (!line.trim()) return;
    const part = JSON.parse(line) as OllamaChatResponse & { done?: boolean; error?: string };
    if (part.error) throw new OllamaHttpError(500, part.error);
    out.model = part.model ?? out.model;
    out.message!.content! += part.message?.content ?? '';
    out.message!.thinking! += part.message?.thinking ?? '';
    if (part.done) {
      done = true;
      out.done_reason = part.done_reason;
      out.prompt_eval_count = part.prompt_eval_count;
      out.eval_count = part.eval_count;
    }
  };
  const reader = res.body?.getReader();
  if (!reader) throw new OllamaHttpError(502, 'empty response body');
  for (;;) {
    const { value, done: end } = await reader.read();
    if (end) break;
    buf += decoder.decode(value, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf('\n')) !== -1) {
      take(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
    }
  }
  take(buf + decoder.decode());
  // A stream that ends without its final line was cut off: treat it like a dropped connection.
  if (!done) throw new TypeError('Ollama stream ended before the answer was complete');
  return out;
}

async function withSwapRetry<T>(deps: OllamaDeps, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const sleep = deps.sleep ?? sleepReal;
  const now = deps.now ?? Date.now;
  const limit = deps.local.callTimeoutMs;
  const deadline = now() + limit;
  for (let attempt = 0; ; attempt++) {
    const remaining = deadline - now();
    if (remaining <= 0) throw new LocalCallTimeoutError(limit);
    try {
      return await fn(AbortSignal.timeout(remaining));
    } catch (err) {
      if ((err as Error).name === 'TimeoutError') throw new LocalCallTimeoutError(limit);
      if (attempt >= deps.local.swapRetries || !retryable(err)) throw err;
      if (deadline - now() <= deps.local.swapRetryDelayMs) throw err;
      deps.onRetry?.(attempt + 1, (err as Error).message);
      await sleep(deps.local.swapRetryDelayMs);
    }
  }
}

/**
 * Loads `model` and keeps it loaded (keep_alive -1). Called after a run that swapped the resident
 * model out, because the machine's warm-up job only loads it at login.
 */
export async function keepResident(deps: Pick<OllamaDeps, 'fetch' | 'baseUrl' | 'local' | 'sleep' | 'onRetry'>, model: string): Promise<void> {
  await withSwapRetry(deps as OllamaDeps, async (signal) => {
    const res = await deps.fetch(new URL('/api/generate', deps.baseUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model, keep_alive: -1 }),
      signal,
    });
    if (!res.ok) throw new OllamaHttpError(res.status, await res.text());
    await res.arrayBuffer();
  });
}

/**
 * Puts the resident model back: unloads any other model and loads the resident one to stay.
 * Used when a run ends, when it is stopped, before a quiet window, and when a run finds a model
 * left loaded by a run that was killed.
 */
export async function restoreResident(deps: Pick<OllamaDeps, 'fetch' | 'baseUrl' | 'local' | 'sleep' | 'onRetry'>, model: string): Promise<{ unloaded: string[]; loaded: boolean }> {
  const loaded = await loadedModels(deps);
  const others = loaded.filter((m) => m !== model);
  for (const other of others) {
    const res = await deps.fetch(new URL('/api/generate', deps.baseUrl), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: other, keep_alive: 0 }),
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok) throw new OllamaHttpError(res.status, await res.text());
    await res.arrayBuffer();
  }
  const needLoad = !loaded.includes(model);
  if (needLoad) await keepResident(deps, model);
  return { unloaded: others, loaded: needLoad };
}

/** Names of the models Ollama has loaded right now. */
export async function loadedModels(deps: Pick<OllamaDeps, 'fetch' | 'baseUrl'>): Promise<string[]> {
  const res = await deps.fetch(new URL('/api/ps', deps.baseUrl), { signal: AbortSignal.timeout(5000) });
  if (!res.ok) throw new OllamaHttpError(res.status, await res.text());
  const body = (await res.json()) as { models?: Array<{ name?: string }> };
  return (body.models ?? []).map((m) => m.name ?? '').filter(Boolean);
}
