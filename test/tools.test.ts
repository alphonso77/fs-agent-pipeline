import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import { type AnthropicClientLike } from '../src/models/anthropic.js';
import { MonthlyBudget, memorySpendStore } from '../src/models/budget.js';
import { DEFAULT_MODELS_CONFIG, mergeModelsConfig, parseModelsConfig } from '../src/models/config.js';
import { ModelRegistry } from '../src/models/registry.js';
import type { ChatTool } from '../src/models/types.js';
import { runReviewer } from '../src/review/graph.js';
import { repoTools, type GitRunner } from '../src/review/repo-tools.js';

type Block = Record<string, unknown>;

/** A fake client that answers each request with the next scripted reply. */
function scriptedClient(replies: Array<{ stop: string; content: Block[] }>) {
  const requests: Array<Record<string, unknown>> = [];
  const client = {
    beta: {
      messages: {
        stream(params: Record<string, unknown>) {
          // The provider keeps appending to the same array; record a snapshot.
          requests.push(JSON.parse(JSON.stringify(params)) as Record<string, unknown>);
          const r = replies.shift() ?? { stop: 'end_turn', content: [{ type: 'text', text: 'no more replies' }] };
          return {
            finalMessage: async () => ({
              model: params.model,
              stop_reason: r.stop,
              content: r.content,
              usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 1000, cache_creation_input_tokens: 10 },
            }),
          };
        },
      },
    },
  } as unknown as AnthropicClientLike;
  return { client, requests };
}

function registryWith(client: AnthropicClientLike, roles: Record<string, unknown> = {}) {
  const cfg = parseModelsConfig(mergeModelsConfig(DEFAULT_MODELS_CONFIG, { roles }));
  const monthly = new MonthlyBudget(memorySpendStore({}), cfg.budget.monthlyUsd, () => new Date('2026-12-17T12:00:00Z'));
  return new ModelRegistry(cfg, {
    anthropicClient: () => client,
    monthly,
    fetch: (async () => {
      throw new Error('no fetch');
    }) as unknown as typeof fetch,
    ollamaUrl: 'http://127.0.0.1:11434',
    sleep: async () => {},
  });
}

const echoTool = (calls: unknown[]): ChatTool => ({
  name: 'read_file',
  description: 'read',
  inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
  run: async (input) => {
    calls.push(input);
    if ((input as { path: string }).path === 'missing') throw new Error('No file missing at this commit');
    return 'file text';
  },
});

describe('Claude tool loop', () => {
  it('runs tool calls, sends every result back in one message, then returns the answer with summed usage', async () => {
    const { client, requests } = scriptedClient([
      {
        stop: 'tool_use',
        content: [
          { type: 'thinking', thinking: '', signature: 'sig' },
          { type: 'tool_use', id: 't1', name: 'read_file', input: { path: 'a.ts' } },
          { type: 'tool_use', id: 't2', name: 'read_file', input: { path: 'missing' } },
        ],
      },
      { stop: 'end_turn', content: [{ type: 'text', text: '{"findings":[]}' }] },
    ]);
    const calls: unknown[] = [];
    const r = await registryWith(client).chat('judge').chat({ messages: [{ role: 'user', content: 'review' }], maxTokens: 1000, tools: [echoTool(calls)] });

    assert.equal(r.text, '{"findings":[]}');
    assert.equal(r.toolCalls, 2);
    assert.equal(calls.length, 2);
    assert.deepEqual(r.usage, { inputTokens: 200, outputTokens: 100, cacheReadTokens: 2000, cacheWriteTokens: 20 });
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[0]!.cache_control, { type: 'ephemeral' });
    assert.deepEqual(requests[0]!.tool_choice, { type: 'auto' });
    const second = requests[1]!.messages as Array<{ role: string; content: Block[] }>;
    assert.equal(second[1]!.role, 'assistant');
    assert.equal(second[1]!.content[0]!.type, 'thinking', 'the reply goes back unchanged, thinking included');
    const results = second[2]!.content;
    assert.equal(results.length, 2);
    assert.deepEqual(results[0], { type: 'tool_result', tool_use_id: 't1', content: 'file text' });
    assert.equal(results[1]!.is_error, true);
    assert.match(String(results[1]!.content), /No file missing/);
  });

  it('forces an answer without tools once the tool rounds are used up', async () => {
    const toolTurn = () => ({ stop: 'tool_use', content: [{ type: 'tool_use', id: `t${Math.random()}`, name: 'read_file', input: { path: 'a.ts' } }] });
    const { client, requests } = scriptedClient([toolTurn(), toolTurn(), { stop: 'end_turn', content: [{ type: 'text', text: 'answer' }] }]);
    const r = await registryWith(client).chat('judge').chat({ messages: [{ role: 'user', content: 'x' }], maxTokens: 1000, tools: [echoTool([])], maxToolTurns: 2 });
    assert.equal(r.text, 'answer');
    assert.equal(requests.length, 3);
    assert.deepEqual(requests[2]!.tool_choice, { type: 'none' });
    const last = (requests[2]!.messages as Array<{ content: unknown }>).at(-1)!;
    assert.match(String(last.content), /used all your tool calls/);
  });

  it('a round that fails after billed rounds reports what they cost, and the reviewer keeps it', async () => {
    let n = 0;
    const client = {
      beta: {
        messages: {
          stream: () => ({
            finalMessage: async () => {
              n += 1;
              if (n > 1) throw new Error('stream dropped');
              return { model: 'claude-opus-5-5', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 't1', name: 'read_file', input: { path: 'a.ts' } }], usage: { input_tokens: 1000, output_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } };
            },
          }),
        },
      },
    } as unknown as AnthropicClientLike;
    const DIFF = 'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-x\n+y\n';
    const out = await runReviewer(registryWith(client), 'correctness', { diff: DIFF, checklist: [], full: { files: [], tools: [echoTool([])] } });
    assert.equal(out.status, 'failed');
    assert.match(out.note!, /stream dropped/);
    assert.ok(out.call!.costUsd > 0, 'the billed round is reported');
    assert.equal(out.call!.toolCalls, 1);
    assert.equal(out.call!.finish, 'error');
  });

  it('sends no tools, tool_choice or cache_control without tools', async () => {
    const { client, requests } = scriptedClient([{ stop: 'end_turn', content: [{ type: 'text', text: 'ok' }] }]);
    const r = await registryWith(client).chat('judge').chat({ messages: [{ role: 'user', content: 'x' }], maxTokens: 1000 });
    assert.equal(r.toolCalls, undefined);
    assert.equal(requests[0]!.tools, undefined);
    assert.equal(requests[0]!.cache_control, undefined);
  });

  it('a call to a local model other than the resident one marks the run for a restore at its end', async () => {
    const { nonResidentUsed, resetNonResidentUse } = await import('../src/models/guard.js');
    resetNonResidentUse();
    const resident = registryWith(scriptedClient([]).client, { reviewer_rules: { provider: 'ollama', model: 'qwen3.6:35b-a3b' } });
    await resident.chat('reviewer_rules').chat({ messages: [{ role: 'user', content: 'x' }], maxTokens: 100 }).catch(() => undefined);
    assert.equal(nonResidentUsed(), false);
    const other = registryWith(scriptedClient([]).client, { reviewer_rules: { provider: 'ollama', model: 'glm-4.7-flash' } });
    await other.chat('reviewer_rules').chat({ messages: [{ role: 'user', content: 'x' }], maxTokens: 100 }).catch(() => undefined);
    assert.equal(nonResidentUsed(), true);
    resetNonResidentUse();
  });

  it('a local model refuses a request with tools', async () => {
    const reg = registryWith(scriptedClient([]).client, { reviewer_rules: { provider: 'ollama', model: 'qwen3.6:35b-a3b' } });
    await assert.rejects(reg.chat('reviewer_rules').chat({ messages: [{ role: 'user', content: 'x' }], maxTokens: 100, tools: [echoTool([])] }), /not given tools/);
  });
});

describe('repository tools', () => {
  const COMMIT = 'abc1234';
  function fakeGit(files: Record<string, string>): { git: GitRunner; calls: string[][] } {
    const calls: string[][] = [];
    const git: GitRunner = async (args) => {
      calls.push(args);
      if (args[0] === 'show') {
        const path = args[1]!.slice(COMMIT.length + 1);
        if (!(path in files)) throw new Error('fatal: path does not exist');
        return files[path]!;
      }
      if (args[0] === 'grep') {
        const re = new RegExp(args[5]!);
        const hits = Object.entries(files).flatMap(([p, t]) => t.split('\n').flatMap((l, i) => (re.test(l) ? [`${COMMIT}:${p}:${i + 1}:${l}`] : [])));
        if (!hits.length) throw Object.assign(new Error('exit 1'), { code: 1 });
        return hits.join('\n') + '\n';
      }
      if (args[0] === 'ls-tree') return `100644 blob 111\ta.ts\n040000 tree 222\tsub\n`;
      throw new Error(`unexpected ${args.join(' ')}`);
    };
    return { git, calls };
  }
  const tool = (git: GitRunner, name: string) => repoTools(git, COMMIT).find((t) => t.name === name)!;

  it('reads a file at the commit, with line numbers and an optional range', async () => {
    const { git, calls } = fakeGit({ 'src/a.ts': 'one\ntwo\nthree' });
    assert.equal(await tool(git, 'read_file').run({ path: 'src/a.ts', startLine: 2, endLine: 3 }), '2\ttwo\n3\tthree');
    assert.deepEqual(calls[0], ['show', `${COMMIT}:src/a.ts`]);
    await assert.rejects(tool(git, 'read_file').run({ path: 'src/none.ts' }), /No file src\/none.ts/);
  });

  it('refuses paths outside the repository or that look like options', async () => {
    const { git } = fakeGit({});
    for (const path of ['/etc/passwd', '../x', 'a/../../b', '--output=x', 'HEAD:x']) {
      await assert.rejects(tool(git, 'read_file').run({ path }), /./, path);
    }
  });

  it('searches at the commit, strips the commit prefix, and says when nothing matches', async () => {
    const { git, calls } = fakeGit({ 'src/a.ts': 'const x = 1\nfoo()', 'src/b.ts': 'foo(2)' });
    assert.equal(await tool(git, 'search_code').run({ pattern: 'foo\\(', pathGlob: 'src/**' }), 'src/a.ts:2:foo()\nsrc/b.ts:1:foo(2)');
    assert.deepEqual(calls[0]!.slice(-2), ['--', ':(glob)src/**']);
    assert.equal(await tool(git, 'search_code').run({ pattern: 'nothing' }), 'No matches.');
  });

  it('lists a directory with folders marked', async () => {
    const { git } = fakeGit({});
    assert.equal(await tool(git, 'list_files').run({}), 'a.ts\nsub/');
  });
});

describe('a reviewer with full context', () => {
  const DIFF = 'diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,1 +1,2 @@\n x\n+y\n';
  const MATCH = { id: 'gotcha-11', title: 'A ? in a SQL comment counts as a binding', ref: 'docs #11', reasons: ['src/a.ts:2 adds a line'] };

  it('gets the files, the checklist matches, the CI result and the tools; the guide joins its system prompt', async () => {
    const { client, requests } = scriptedClient([{ stop: 'end_turn', content: [{ type: 'text', text: '{"findings":[]}' }] }]);
    const out = await runReviewer(registryWith(client), 'correctness', {
      diff: DIFF,
      story: 'Story',
      checklist: [MATCH],
      full: { files: [{ path: 'src/a.ts', content: 'FULL FILE' }], ci: 'ci: failure (unit tests)', tools: [echoTool([])] },
    });
    assert.equal(out.status, 'answered');
    assert.equal(out.call!.toolCalls, 0);
    const req = requests[0]!;
    assert.match(String(req.system), /read-only tools/);
    const user = String((req.messages as Array<{ content: string }>)[0]!.content);
    assert.match(user, /FULL FILE/);
    assert.match(user, /A \? in a SQL comment counts as a binding/);
    assert.match(user, /ci: failure/);
    assert.equal((req.tools as unknown[]).length, 1);
  });

  it('a local reviewer gets only the diff, even when full context is offered', async () => {
    const reg = registryWith(scriptedClient([]).client, { reviewer_independent: { provider: 'ollama', model: 'qwen3.6:35b-a3b' } });
    const out = await runReviewer(reg, 'independent', { diff: DIFF, checklist: [], full: { files: [], tools: [echoTool([])] } });
    // No fetch in this registry: the call fails, but not because it was sent tools.
    assert.equal(out.status, 'failed');
    assert.doesNotMatch(out.note!, /not given tools/);
  });
});

describe('building full context', () => {
  it('includes changed files at the commit, skips deleted and binary ones, and pins the tools', async () => {
    const { buildFullContext } = await import('../src/review/context.js');
    const files: Record<string, string> = { 'src/a.ts': 'A', 'img.png': 'x\0y' };
    const calls: string[][] = [];
    const git = async (args: string[]) => {
      calls.push(args);
      const path = args[1]!.split(':')[1]!;
      if (!(path in files)) throw new Error('missing');
      return files[path]!;
    };
    const diff = [
      'diff --git a/src/a.ts b/src/a.ts', '--- a/src/a.ts', '+++ b/src/a.ts', '@@ -1 +1 @@', '-x', '+A',
      'diff --git a/gone.ts b/gone.ts', 'deleted file mode 100644', '--- a/gone.ts', '+++ /dev/null', '@@ -1 +0,0 @@', '-x',
      'diff --git a/img.png b/img.png', 'Binary files a/img.png and b/img.png differ',
    ].join('\n');
    const full = await buildFullContext(git, 'abc1234', diff, 'CI passed');
    assert.deepEqual(full.files, [{ path: 'src/a.ts', content: 'A' }]);
    assert.equal(full.ci, 'CI passed');
    assert.deepEqual(full.tools.map((t) => t.name), ['read_file', 'search_code', 'list_files']);
    assert.ok(calls.every((c) => c[1]!.startsWith('abc1234:')));
  });
});
