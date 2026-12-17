import { strict as assert } from 'node:assert';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import Anthropic from '@anthropic-ai/sdk';

import { type AnthropicClientLike, billedUsage } from '../src/models/anthropic.js';
import { BudgetExceededError, MonthlyBudget, RunBudget, estimateTokens, fileSpendStore, memorySpendStore } from '../src/models/budget.js';
import { DEFAULT_MODELS_CONFIG, type ModelsConfig, describeConfigError, loadModelsConfig, mergeModelsConfig, parseModelsConfig } from '../src/models/config.js';
import { LocalCallTimeoutError } from '../src/models/ollama.js';
import { DEFAULT_PRICES } from '../src/models/pricing.js';
import { ModelRegistry } from '../src/models/registry.js';
import { NotBuiltYetError } from '../src/models/runner.js';

function config(override: Record<string, unknown> = {}): ModelsConfig {
  return parseModelsConfig(mergeModelsConfig(DEFAULT_MODELS_CONFIG, override));
}

/** A fake SDK client that records requests and answers with a fixed message. */
function fakeClient(answer: { text?: string; model?: string; stop?: string; input?: number; output?: number; delayMs?: number } = {}) {
  const requests: Array<Record<string, unknown>> = [];
  const client = {
    beta: {
      messages: {
        stream(params: Record<string, unknown>) {
          requests.push(params);
          return {
            finalMessage: async () => {
              if (answer.delayMs) await new Promise((r) => setTimeout(r, answer.delayMs));
              return {
                model: answer.model ?? (params.model as string),
                stop_reason: answer.stop ?? 'end_turn',
                content: [{ type: 'text', text: answer.text ?? 'ok' }],
                usage: { input_tokens: answer.input ?? 1000, output_tokens: answer.output ?? 500, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
              };
            },
          };
        },
      },
    },
  } as unknown as AnthropicClientLike;
  return { client, requests };
}

/** A fake Ollama: each handler answers one request in order; requests are recorded. */
function fakeOllama(handlers: Array<(body: Record<string, unknown>, path: string) => Response | Promise<Response>>) {
  const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
  const fetchFn = (async (url: URL, init?: RequestInit) => {
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    const path = new URL(url).pathname;
    calls.push({ path, body });
    const h = handlers[calls.length - 1];
    if (!h) throw new Error(`unexpected request ${calls.length} to ${path}`);
    const res = await h(body, path);
    // Chat answers are streamed: a handler's single JSON object becomes the stream's final line.
    if (path !== '/api/chat' || !res.ok) return res;
    const text = await res.text();
    try {
      const obj = JSON.parse(text) as Record<string, unknown>;
      return new Response(JSON.stringify({ done: true, ...obj }) + '\n', { status: res.status });
    } catch {
      return new Response(text, { status: res.status });
    }
  }) as unknown as typeof fetch;
  return { fetchFn, calls };
}

const json = (obj: unknown, status = 200) => new Response(JSON.stringify(obj), { status });

function registry(cfg: ModelsConfig, opts: { client?: AnthropicClientLike; fetchFn?: typeof fetch; spent?: number; now?: () => number } = {}) {
  const monthly = new MonthlyBudget(memorySpendStore({ '2026-12': opts.spent ?? 0 }), cfg.budget.monthlyUsd, () => new Date('2026-12-16T12:00:00Z'));
  const reg = new ModelRegistry(cfg, {
    anthropicClient: () => opts.client ?? fakeClient().client,
    monthly,
    fetch: opts.fetchFn ?? ((async () => { throw new Error('no fetch'); }) as unknown as typeof fetch),
    ollamaUrl: 'http://127.0.0.1:11434',
    sleep: async () => {},
    now: opts.now,
  });
  return { reg, monthly };
}

/** A client whose stream fails with `err`. */
function failingClient(err: Error): AnthropicClientLike {
  return { beta: { messages: { stream: () => ({ finalMessage: async () => { throw err; } }) } } } as unknown as AnthropicClientLike;
}

describe('review fixes: budgets under pressure', () => {
  const ask = { messages: [{ role: 'user' as const, content: 'x' }], maxTokens: 16000 };

  it('lets only one of two parallel calls through when only one fits under the cap', async () => {
    // Each call's worst case is about $0.64 (two attempts of 16K output tokens at the dearest
    // $20/M, since a fallback can bill both), so at $99.30 spent one fits and two don't.
    // The fake API takes a moment, like a real call, so both calls are in flight at once.
    const { reg } = registry(config(), { spent: 99.3, client: fakeClient({ delayMs: 20 }).client });
    const results = await Promise.allSettled([reg.chat('judge').chat(ask), reg.chat('judge').chat(ask)]);
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
    const rejected = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    assert.ok(rejected.reason instanceof BudgetExceededError);
  });

  it('prices each fallback attempt at its own model, and an unknown model at the dearest price', () => {
    const message = {
      model: 'claude-opus-5-5',
      usage: {
        input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0,
        iterations: [
          { type: 'message', model: 'claude-haiku-5-5', input_tokens: 1_000_000, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
          { type: 'fallback_message', model: 'claude-opus-5-5', input_tokens: 1_000_000, output_tokens: 1_000_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        ],
      },
    } as unknown as Anthropic.Beta.Messages.BetaMessage;
    const { usage, cost } = billedUsage(message, 'claude-haiku-5-5', DEFAULT_PRICES);
    assert.equal(usage.inputTokens, 2_000_000);
    // Haiku's 1M-token prompt is over its 100K threshold, so it costs $0.50 per million; Opus costs $4 + $20.
    assert.ok(Math.abs(cost - (0.5 + 4 + 20)) < 1e-9);

    const unknown = { model: 'claude-future', usage: { input_tokens: 1_000_000, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } as unknown as Anthropic.Beta.Messages.BetaMessage;
    assert.equal(billedUsage(unknown, 'claude-haiku-5-5', DEFAULT_PRICES).cost, 4); // dearest input price, not Haiku's
  });

  it('records nothing for a rejected request, and the worst case for a dropped stream', async () => {
    const rejected = new Anthropic.BadRequestError(400, { type: 'error', error: { type: 'invalid_request_error', message: 'bad' } }, 'bad', new Headers());
    const r1 = registry(config(), { client: failingClient(rejected) });
    await assert.rejects(r1.reg.chat('judge').chat(ask));
    assert.equal(await r1.monthly.spent(), 0);

    const r2 = registry(config(), { client: failingClient(new Error('stream dropped')) });
    await assert.rejects(r2.reg.chat('judge').chat(ask), /stream dropped/);
    assert.ok((await r2.monthly.spent()) > 0.3);
    assert.ok(r2.reg.run.used.tokens >= 16000);
  });

  it('checks the forced-answer call against the run cap before sending it', async () => {
    const cfg = config({
      roles: { summarizer: { provider: 'ollama', model: 'qwen3.6:35b-a3b', think: true } },
      budget: { perRunTokens: 9000 },
    });
    const { fetchFn, calls } = fakeOllama([
      () => json({ message: { content: '', thinking: 'x'.repeat(30_000) }, done_reason: 'length', prompt_eval_count: 10, eval_count: 6144 }),
    ]);
    const { reg } = registry(cfg, { fetchFn });
    await assert.rejects(reg.chat('summarizer').chat({ messages: [{ role: 'user', content: 'diff' }], maxTokens: 100_000 }), BudgetExceededError);
    assert.equal(calls.length, 1);
  });
});

describe('review fixes: one deadline per local call', () => {
  it('turns an attempt that runs out of time into a timeout error, without retrying', async () => {
    const { fetchFn, calls } = fakeOllama([() => { throw new DOMException('timed out', 'TimeoutError'); }]);
    const { reg } = registry(config(), { fetchFn });
    await assert.rejects(reg.chat('summarizer').chat({ messages: [{ role: 'user', content: 'x' }], maxTokens: 100 }), LocalCallTimeoutError);
    assert.equal(calls.length, 1);
  });

  it('stops retrying once the deadline has passed', async () => {
    let t = 0;
    const { fetchFn, calls } = fakeOllama(Array.from({ length: 4 }, () => () => { t += 400_000; throw new TypeError('fetch failed'); }));
    const { reg } = registry(config(), { fetchFn, now: () => t });
    await assert.rejects(reg.chat('summarizer').chat({ messages: [{ role: 'user', content: 'x' }], maxTokens: 100 }), /fetch failed|did not finish/);
    assert.equal(calls.length, 2); // 400 s, then 800 s: past the 600 s deadline, so no third try
  });

  it('does not retry a reply that is not JSON', async () => {
    const { fetchFn, calls } = fakeOllama([() => new Response('not json', { status: 200 })]);
    const { reg } = registry(config(), { fetchFn });
    await assert.rejects(reg.chat('summarizer').chat({ messages: [{ role: 'user', content: 'x' }], maxTokens: 100 }), SyntaxError);
    assert.equal(calls.length, 1);
  });
});

describe('review fixes: other gaps', () => {
  it('reloads the resident model when it was evicted, even if the run only used it', async () => {
    const { fetchFn, calls } = fakeOllama([
      () => json({ model: 'qwen3.6:35b-a3b', message: { content: 'x' }, done_reason: 'stop' }),
      () => json({ models: [{ name: 'someone-elses-model' }] }),
      () => new Response('{}'),
    ]);
    const { reg } = registry(config(), { fetchFn });
    await reg.chat('summarizer').chat({ messages: [{ role: 'user', content: 'x' }], maxTokens: 100 });
    assert.deepEqual(await reg.finish(), { reloaded: true });
    assert.equal(calls[2]!.path, '/api/generate');
  });

  it('refuses a spend file it cannot read as a total, rather than reading $0', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fsa-state-'));
    await writeFile(join(dir, 'spend-2026-12.json'), JSON.stringify({ usd: '55' }));
    await assert.rejects(fileSpendStore(dir).read('2026-12'), /valid spend total/);
  });

  it('describes a schema error by field, and rejects a models.json that is not an object', async () => {
    try {
      config({ budget: { monthlyUsd: -5 } });
      assert.fail('expected an error');
    } catch (err) {
      assert.match(describeConfigError(err), /^budget\.monthlyUsd: /);
    }
    const dir = await mkdtemp(join(tmpdir(), 'fsa-'));
    await writeFile(join(dir, 'models.json'), 'null');
    await assert.rejects(loadModelsConfig(dir), /must hold a JSON object/);
  });
});

describe('model config', () => {
  it('builds from the defaults with a $100 monthly cap and no local reviewer', () => {
    const cfg = config();
    assert.equal(cfg.budget.monthlyUsd, 100);
    assert.equal(cfg.roles.judge?.provider, 'anthropic');
    // ADR-0012: one Claude correctness reviewer; the local model does text work only.
    assert.equal(cfg.roles.reviewer_correctness?.provider, 'anthropic');
    assert.equal(cfg.roles.reviewer_rules, undefined);
    assert.equal(cfg.roles.reviewer_independent, undefined);
    assert.equal(cfg.roles.summarizer?.provider, 'ollama');
  });

  it('lets an override replace one role and keep the rest', () => {
    const cfg = config({ roles: { judge: { provider: 'ollama', model: 'other-local' } } });
    assert.equal(cfg.roles.judge?.provider, 'ollama');
    assert.equal(cfg.roles.planner?.provider, 'anthropic');
  });

  it('refuses a Claude model with no price, and accepts it once priced', () => {
    const role = { roles: { judge: { provider: 'anthropic', model: 'claude-new-model' } } };
    assert.throws(() => config(role), /No price for claude-new-model/);
    const priced = config({ ...role, prices: { 'claude-new-model': { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1.25 } } });
    assert.equal(priced.roles.judge?.model, 'claude-new-model');
  });

  it('rejects unknown keys and roles', () => {
    assert.throws(() => config({ budget: { monthlyUsd: 100, perRunTokens: 1, extra: 1 } }));
    assert.throws(() => config({ roles: { intern: { provider: 'ollama', model: 'x' } } }));
  });

  it('reads models.json from the settings directory', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fsa-'));
    assert.equal((await loadModelsConfig(dir)).overrideFound, false);
    await writeFile(join(dir, 'models.json'), JSON.stringify({ budget: { monthlyUsd: 50 } }));
    const { config: cfg, overrideFound } = await loadModelsConfig(dir);
    assert.equal(overrideFound, true);
    assert.equal(cfg.budget.monthlyUsd, 50);
    assert.equal(cfg.budget.perRunTokens, 2_000_000);
  });
});

describe('switching a role between providers by config', () => {
  it('uses the backend the config names', () => {
    const { reg } = registry(config());
    assert.equal(reg.chat('judge').provider, 'anthropic');
    assert.equal(reg.chat('summarizer').provider, 'ollama');
    const { reg: swapped } = registry(config({ roles: { judge: { provider: 'ollama', model: 'qwen3.6:35b-a3b' } } }));
    assert.equal(swapped.chat('judge').provider, 'ollama');
  });

  it('names the role when it has no model', () => {
    const { reg } = registry(config());
    assert.throws(() => reg.chat('reviewer_independent'), /reviewer_independent/);
  });

  it('picks the coder runner from config; both are stubs for now', async () => {
    const { reg } = registry(config());
    assert.equal(reg.coder().kind, 'claude-code');
    const { reg: api } = registry(config({ coder: { runner: 'api-agent', model: 'claude-opus-5-5' } }));
    assert.equal(api.coder().kind, 'api-agent');
    await assert.rejects(reg.coder().run({ prompt: 'x', worktree: '/tmp' }), NotBuiltYetError);
  });
});

describe('Claude provider', () => {
  it('sends effort and server-side fallbacks, and charges the answering model', async () => {
    const { client, requests } = fakeClient({ input: 1_000_000, output: 100_000 });
    const { reg, monthly } = registry(config(), { client });
    const r = await reg.chat('judge').chat({ messages: [{ role: 'user', content: 'review this' }], maxTokens: 16000 });
    const sent = requests[0]!;
    assert.deepEqual(sent.output_config, { effort: 'high' });
    assert.equal(sent.fallbacks, 'default');
    assert.deepEqual(sent.betas, ['server-side-fallback-2026-07-01']);
    assert.equal(r.costUsd, 4 + 2); // 1M input at $4, 100K output at $20 per million
    assert.equal(await monthly.spent(), 6);
    assert.equal(r.finish, 'complete');
  });

  it('sends no fallback to a model without server-side fallback (Haiku 5.5)', async () => {
    const { client, requests } = fakeClient();
    const { reg } = registry(config({ roles: { summarizer: { provider: 'anthropic', model: 'claude-haiku-5-5', effort: 'low' } } }), { client });
    await reg.chat('summarizer').chat({ messages: [{ role: 'user', content: 'x' }], maxTokens: 100 });
    assert.equal(requests[0]!.fallbacks, undefined);
    assert.equal(requests[0]!.betas, undefined);
  });

  it('charges Haiku 5.5 its long-prompt rate over 100K prompt tokens', () => {
    const at = (input: number) =>
      billedUsage({ model: 'claude-haiku-5-5', usage: { input_tokens: input, output_tokens: 1_000_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } as unknown as Anthropic.Beta.Messages.BetaMessage, 'claude-haiku-5-5', DEFAULT_PRICES).cost;
    assert.ok(Math.abs(at(100_000) - (0.01 + 0.5)) < 1e-9);
    assert.ok(Math.abs(at(200_000) - (0.1 + 2.5)) < 1e-9);
  });

  it('reports a refusal of the whole fallback chain', async () => {
    const { client } = fakeClient({ stop: 'refusal', text: '' });
    const { reg } = registry(config(), { client });
    assert.equal((await reg.chat('judge').chat({ messages: [{ role: 'user', content: 'x' }], maxTokens: 100 })).finish, 'refusal');
  });

  it('refuses a call that could pass the monthly cap, before sending it', async () => {
    const { client, requests } = fakeClient();
    const { reg } = registry(config(), { client, spent: 99.9 });
    await assert.rejects(reg.chat('judge').chat({ messages: [{ role: 'user', content: 'x' }], maxTokens: 16000 }), BudgetExceededError);
    assert.equal(requests.length, 0);
  });
});

describe('Ollama provider', () => {
  const answer = (content: string, extra: Record<string, unknown> = {}) =>
    json({ model: 'qwen3.6:35b-a3b', message: { content }, done_reason: 'stop', prompt_eval_count: 100, eval_count: 20, ...extra });

  it('answers with thinking off when the role says so', async () => {
    const { fetchFn, calls } = fakeOllama([() => answer('looks fine')]);
    const { reg } = registry(config(), { fetchFn });
    const r = await reg.chat('summarizer').chat({ system: 'rules', messages: [{ role: 'user', content: 'diff' }], maxTokens: 1000 });
    assert.equal(r.text, 'looks fine');
    assert.equal(r.costUsd, 0);
    assert.equal(calls[0]!.body.think, false);
    assert.deepEqual(calls[0]!.body.options, { num_predict: 1000, num_ctx: 32_768 });
  });

  it('forces an answer when thinking hits its cap', async () => {
    const cfg = config({ roles: { summarizer: { provider: 'ollama', model: 'qwen3.6:35b-a3b', think: true } } });
    const { fetchFn, calls } = fakeOllama([
      () => json({ message: { content: '', thinking: 'step 1, step 2' }, done_reason: 'length', prompt_eval_count: 100, eval_count: 6144 }),
      () => answer('final finding'),
    ]);
    const { reg } = registry(cfg, { fetchFn });
    const r = await reg.chat('summarizer').chat({ messages: [{ role: 'user', content: 'diff' }], maxTokens: 100_000 });
    assert.equal(r.finish, 'forced_answer');
    assert.equal(r.text, 'final finding');
    assert.deepEqual(calls[0]!.body.options, { num_predict: 4096 + 4096, num_ctx: 32_768 }, 'thinking cap plus the answer cap');
    assert.deepEqual(calls[1]!.body.options, { num_predict: 4096, num_ctx: 32_768 });
    assert.equal(calls[1]!.body.think, false);
    const last = (calls[1]!.body.messages as Array<{ content: string }>).at(-1)!;
    assert.match(last.content, /step 1, step 2/);
    assert.equal(r.usage.outputTokens, 6144 + 20);
  });

  it('forces an answer when the cap cuts off an answer already started', async () => {
    const cfg = config({ roles: { summarizer: { provider: 'ollama', model: 'qwen3.6:35b-a3b', think: true } } });
    const { fetchFn, calls } = fakeOllama([
      () => json({ message: { content: '{"findings":[{"file":"a', thinking: 'long reasoning' }, done_reason: 'length', prompt_eval_count: 100, eval_count: 8192 }),
      () => answer('{"findings":[]}'),
    ]);
    const { reg } = registry(cfg, { fetchFn });
    const r = await reg.chat('summarizer').chat({ messages: [{ role: 'user', content: 'diff' }], maxTokens: 4096 });
    assert.equal(calls.length, 2);
    assert.equal(r.finish, 'forced_answer');
    assert.equal(r.text, '{"findings":[]}');
    assert.deepEqual(calls[0]!.body.options, { num_predict: 4096 + 4096, num_ctx: 32_768 }, 'maxTokens caps the answer, not the thinking');
  });

  it('reports a forced answer that is itself cut off as max_tokens', async () => {
    const cfg = config({ roles: { summarizer: { provider: 'ollama', model: 'qwen3.6:35b-a3b', think: true } } });
    const { fetchFn } = fakeOllama([
      () => json({ message: { content: '', thinking: 'x' }, done_reason: 'length', prompt_eval_count: 100, eval_count: 8192 }),
      () => answer('{"findings":[{"file":"a', { done_reason: 'length' }),
    ]);
    const { reg } = registry(cfg, { fetchFn });
    const r = await reg.chat('summarizer').chat({ messages: [{ role: 'user', content: 'diff' }], maxTokens: 4096 });
    assert.equal(r.finish, 'max_tokens');
  });

  it('answers in one call when thinking finishes within the cap', async () => {
    const cfg = config({ roles: { summarizer: { provider: 'ollama', model: 'qwen3.6:35b-a3b', think: true } } });
    const { fetchFn, calls } = fakeOllama([() => answer('{"findings":[]}', { message: { content: '{"findings":[]}', thinking: 'short' } })]);
    const { reg } = registry(cfg, { fetchFn });
    const r = await reg.chat('summarizer').chat({ messages: [{ role: 'user', content: 'diff' }], maxTokens: 4096 });
    assert.equal(calls.length, 1);
    assert.equal(r.finish, 'complete');
  });

  it('retries across a model swap (5xx, then a dropped connection) and then succeeds', async () => {
    const { fetchFn, calls } = fakeOllama([
      () => json({ error: 'loading' }, 503),
      () => { throw new TypeError('fetch failed'); },
      () => answer('ok after swap'),
    ]);
    const { reg } = registry(config(), { fetchFn });
    const r = await reg.chat('summarizer').chat({ messages: [{ role: 'user', content: 'x' }], maxTokens: 100 });
    assert.equal(r.text, 'ok after swap');
    assert.equal(calls.length, 3);
  });

  it('does not retry a 4xx such as an unknown model, and gives up after the retry limit', async () => {
    const notFound = fakeOllama([() => json({ error: 'model not found' }, 404)]);
    const r1 = registry(config(), { fetchFn: notFound.fetchFn }).reg;
    await assert.rejects(r1.chat('summarizer').chat({ messages: [{ role: 'user', content: 'x' }], maxTokens: 100 }), /HTTP 404/);
    assert.equal(notFound.calls.length, 1);

    const down = fakeOllama(Array.from({ length: 4 }, () => () => json({}, 500)));
    const r2 = registry(config(), { fetchFn: down.fetchFn }).reg;
    await assert.rejects(r2.chat('summarizer').chat({ messages: [{ role: 'user', content: 'x' }], maxTokens: 100 }), /HTTP 500/);
    assert.equal(down.calls.length, 4); // the first try plus 3 retries
  });

  it('stops at the run limit on local calls', async () => {
    const cfg = config({ local: { maxCallsPerRun: 1 } });
    const { fetchFn } = fakeOllama([() => answer('one')]);
    const { reg } = registry(cfg, { fetchFn });
    const m = reg.chat('summarizer');
    await m.chat({ messages: [{ role: 'user', content: 'x' }], maxTokens: 100 });
    await assert.rejects(m.chat({ messages: [{ role: 'user', content: 'x' }], maxTokens: 100 }), BudgetExceededError);
  });
});

describe('end of a run', () => {
  it('reloads the resident model after another local model ran', async () => {
    const cfg = config({ roles: { reviewer_independent: { provider: 'ollama', model: 'other-coder' } } });
    const { fetchFn, calls } = fakeOllama([
      () => json({ model: 'other-coder', message: { content: 'x' }, done_reason: 'stop' }),
      () => json({ models: [{ name: 'other-coder' }] }),
      () => new Response('{}'),
    ]);
    const { reg } = registry(cfg, { fetchFn });
    await reg.chat('reviewer_independent').chat({ messages: [{ role: 'user', content: 'x' }], maxTokens: 100 });
    assert.deepEqual(await reg.finish(), { reloaded: true });
    assert.equal(calls[2]!.path, '/api/generate');
    assert.deepEqual(calls[2]!.body, { model: 'qwen3.6:35b-a3b', keep_alive: -1 });
  });

  it('leaves Ollama alone when the run used no local model', async () => {
    const { reg } = registry(config());
    assert.deepEqual(await reg.finish(), { reloaded: false });
  });
});

describe('budgets', () => {
  it('caps a run by tokens across providers', () => {
    const run = new RunBudget(1000, 10);
    run.settle(run.reserve(0, 900), { inputTokens: 600, outputTokens: 300, cacheReadTokens: 0, cacheWriteTokens: 0 });
    assert.throws(() => run.reserve(0, 200), BudgetExceededError);
    run.reserve(0, 100);
  });

  it('holds a call’s room until it settles, so parallel calls can’t share it', () => {
    const run = new RunBudget(1000, 10);
    const first = run.reserve(0, 600);
    assert.throws(() => run.reserve(0, 600), BudgetExceededError);
    run.settle(first, { inputTokens: 0, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0 });
    run.reserve(0, 600);
  });

  it('keeps a reservation until the real cost is written (no gap while writing)', async () => {
    // A store whose writes take a moment, like a file on disk.
    let spent = 0;
    const slow = {
      read: async () => spent,
      add: async (_m: string, usd: number) => {
        await new Promise((r) => setTimeout(r, 20));
        return (spent += usd);
      },
    };
    const monthly = new MonthlyBudget(slow, 100, () => new Date('2026-12-16T00:00:00Z'));
    const first = await monthly.reserve(60);
    const settling = monthly.settle(first, 60);
    await assert.rejects(monthly.reserve(60), BudgetExceededError);
    await settling;
    assert.equal(spent, 60);
  });

  it('estimates non-ASCII text at a token a character', () => {
    assert.equal(estimateTokens('abcdef'), 2);
    assert.equal(estimateTokens('漢字かな'), 4);
  });

  it('keeps monthly spend in a private file, per calendar month', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fsa-state-'));
    const store = fileSpendStore(dir);
    await store.add('2026-12', 1.5);
    await store.add('2026-12', 2);
    assert.equal(await store.read('2026-12'), 3.5);
    assert.equal(await store.read('2027-01'), 0);
  });
});

describe('structured output (FS-524)', () => {
  const schema = { type: 'object', additionalProperties: false, required: ['x'], properties: { x: { type: 'string' } } };

  it('sends the schema to Claude as output_config.format, next to effort', async () => {
    const { client, requests } = fakeClient({ text: '{"x":"y"}' });
    const { reg } = registry(config(), { client });
    await reg.chat('judge').chat({ messages: [{ role: 'user', content: 'x' }], maxTokens: 100, jsonSchema: schema });
    assert.deepEqual(requests[0]!.output_config, { effort: 'high', format: { type: 'json_schema', schema } });
  });

  it('sends the schema to Ollama as format, and leaves it out when there is none', async () => {
    const { fetchFn, calls } = fakeOllama([
      () => json({ message: { content: '{"x":"y"}' }, done_reason: 'stop' }),
      () => json({ message: { content: 'plain' }, done_reason: 'stop' }),
    ]);
    const { reg } = registry(config(), { fetchFn });
    await reg.chat('summarizer').chat({ messages: [{ role: 'user', content: 'x' }], maxTokens: 100, jsonSchema: schema });
    await reg.chat('summarizer').chat({ messages: [{ role: 'user', content: 'x' }], maxTokens: 100 });
    assert.deepEqual(calls[0]!.body.format, schema);
    assert.equal(calls[1]!.body.format, undefined);
  });
});

describe('a misspelled models.json key (found by the review graph on its first live run)', () => {
  it('is rejected instead of silently ignored', () => {
    assert.throws(() => config({ budjet: { monthlyUsd: 10 } }), /budjet|Unrecognized/);
  });
});

describe('the local context window (FS-524 pre-review)', () => {
  it('asks Ollama for the configured window, and refuses input that would not fit instead of letting it be cut', async () => {
    const { fetchFn, calls } = fakeOllama([() => json({ message: { content: 'ok' }, done_reason: 'stop' })]);
    const { reg } = registry(config({ local: { contextTokens: 1000 } }), { fetchFn });
    await reg.chat('summarizer').chat({ messages: [{ role: 'user', content: 'short' }], maxTokens: 100 });
    assert.equal((calls[0]!.body.options as { num_ctx: number }).num_ctx, 1000);
    await assert.rejects(reg.chat('summarizer').chat({ messages: [{ role: 'user', content: 'x'.repeat(3000) }], maxTokens: 100 }), /doesn't fit the local context window/);
    assert.equal(calls.length, 1);
  });
});

describe('streamed Ollama answers (FS-525 benchmark fix)', () => {
  it('asks for a stream and joins its pieces', async () => {
    const lines = [
      { model: 'qwen3.6:35b-a3b', message: { content: '', thinking: 'thinking ' }, done: false },
      { message: { content: '{"findings":', thinking: 'more' }, done: false },
      { message: { content: '[]}' }, done: true, done_reason: 'stop', prompt_eval_count: 900, eval_count: 40 },
    ];
    const body = lines.map((l) => JSON.stringify(l)).join('\n') + '\n';
    const { fetchFn, calls } = fakeOllama([() => new Response(body)]);
    const { reg } = registry(config(), { fetchFn });
    const r = await reg.chat('summarizer').chat({ messages: [{ role: 'user', content: 'x' }], maxTokens: 100 });
    assert.equal(calls[0]!.body.stream, true);
    assert.equal(r.text, '{"findings":[]}');
    assert.deepEqual(r.usage, { inputTokens: 900, outputTokens: 40, cacheReadTokens: 0, cacheWriteTokens: 0 });
  });

  it('treats a stream cut off before its last line as a dropped connection, and retries', async () => {
    const cut = JSON.stringify({ message: { content: 'partial' }, done: false }) + '\n';
    const { fetchFn, calls } = fakeOllama([() => new Response(cut), () => json({ message: { content: 'ok' }, done_reason: 'stop' })]);
    const { reg } = registry(config(), { fetchFn });
    const r = await reg.chat('summarizer').chat({ messages: [{ role: 'user', content: 'x' }], maxTokens: 100 });
    assert.equal(r.text, 'ok');
    assert.equal(calls.length, 2);
  });

  it('turns an error line in the stream into a server error', async () => {
    const { fetchFn } = fakeOllama(Array.from({ length: 4 }, () => () => new Response(JSON.stringify({ error: 'model failed to load' }) + '\n')));
    const { reg } = registry(config(), { fetchFn });
    await assert.rejects(reg.chat('summarizer').chat({ messages: [{ role: 'user', content: 'x' }], maxTokens: 100 }), /model failed to load/);
  });
});
