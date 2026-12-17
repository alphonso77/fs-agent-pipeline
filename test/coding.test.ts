import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import {
  type CodingCase,
  type CodingDeps,
  type CoderSetup,
  type Grade,
  codingPrompt,
  coderSetupSchema,
  diffStats,
  runCodingCase,
  summarizeCoding,
} from '../src/benchmark/coding.js';
import { ClaudeCodeRunner, type ClaudeCodeReport, type Spawner, parseClaudeCodeReport } from '../src/models/runner.js';

const CASE: CodingCase = {
  id: 'pr-1',
  base: 'aaaaaaa',
  merge: 'bbbbbbb',
  srcFiles: ['src/a.ts'],
  testFiles: ['test/unit/a.test.ts'],
  task: 'Make avg return 0 for an empty list.',
};
const SETUP: CoderSetup = { name: 'qwen', runner: 'claude-code', model: 'qwen3.6:35b-a3b', baseUrl: 'http://localhost:11434' };
const REPORT: ClaudeCodeReport = { ok: true, subtype: 'success', turns: 4, durationMs: 1000, inputTokens: 10, outputTokens: 20, cacheReadTokens: 0, costUsd: 0.5, summary: 'done', timedOut: false };
const DIFF = 'diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1,2 @@\n+if (!a.length) return 0;\n-x\n+y\n';
const GOOD: Grade = { applied: true, tests: 0, passing: 5, failing: 0, typecheck: 0, lint: 0 };

function deps(over: Partial<CodingDeps> = {}): CodingDeps & { removed: string[]; graded: string[] } {
  const removed: string[] = [];
  const graded: string[] = [];
  return {
    removed,
    graded,
    makeWorktree: async () => '/tmp/wt',
    removeWorktree: async (p) => {
      removed.push(p);
    },
    diffOf: async () => DIFF,
    runCoder: async () => REPORT,
    grade: async (_c, diff) => {
      graded.push(diff);
      return GOOD;
    },
    ...over,
  };
}

describe('coding benchmark', () => {
  it('passes a case when tests, type check and lint pass, and always removes the worktree', async () => {
    const d = deps();
    const r = await runCodingCase(d, SETUP, CASE);
    assert.equal(r.status, 'passed');
    assert.deepEqual([r.added, r.removed, r.files], [2, 1, ['src/a.ts']]);
    assert.equal(r.coder.turns, 4);
    assert.deepEqual(d.graded, [DIFF]);
    assert.deepEqual(d.removed, ['/tmp/wt']);
  });

  it('fails a case on a failing check, or a patch that does not apply', async () => {
    for (const g of [{ ...GOOD, tests: 1, failing: 2 }, { ...GOOD, typecheck: 2 }, { ...GOOD, lint: 1 }, { ...GOOD, applied: false }]) {
      const r = await runCodingCase(deps({ grade: async () => g }), SETUP, CASE);
      assert.equal(r.status, 'failed', JSON.stringify(g));
    }
  });

  it('fails without grading when the coder changed nothing', async () => {
    const d = deps({ diffOf: async () => '' });
    const r = await runCodingCase(d, SETUP, CASE);
    assert.equal(r.status, 'failed');
    assert.equal(r.note, 'no change made');
    assert.equal(d.graded.length, 0);
  });

  it('turns an exception into an error row and still removes the worktree', async () => {
    const d = deps({ grade: async () => { throw new Error('The grader could not grade: npm ci'); } });
    const r = await runCodingCase(d, SETUP, CASE);
    assert.equal(r.status, 'error');
    assert.match(r.note!, /npm ci/);
    assert.deepEqual(d.removed, ['/tmp/wt']);
  });

  it('gives the coder the task and where to work, never the tests', () => {
    const p = codingPrompt(CASE);
    assert.match(p, /empty list/);
    assert.match(p, /- src\/a\.ts/);
    assert.doesNotMatch(p, /a\.test\.ts/);
  });

  it('counts diff lines without the file headers', () => {
    assert.deepEqual(diffStats(DIFF), { added: 2, removed: 1, files: ['src/a.ts'] });
    // A removed SQL comment line ("-- x") shows as "--- x" inside a hunk and still counts.
    const sql = 'diff --git a/q.sql b/q.sql\n--- a/q.sql\n+++ b/q.sql\n@@ -1,2 +1 @@\n--- old comment\n select 1\n';
    assert.deepEqual(diffStats(sql), { added: 0, removed: 1, files: ['q.sql'] });
    const deleted = 'diff --git a/gone.ts b/gone.ts\ndeleted file mode 100644\n--- a/gone.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-x\n';
    assert.deepEqual(diffStats(deleted), { added: 0, removed: 1, files: ['gone.ts'] });
  });

  it('accepts only setups with a local endpoint for now', () => {
    assert.equal(coderSetupSchema.safeParse({ ...SETUP }).success, true);
    const { baseUrl: _b, ...noUrl } = SETUP;
    assert.equal(coderSetupSchema.safeParse(noUrl).success, false);
  });

  it('summarizes per setup', () => {
    const rows = summarizeCoding([
      { setup: 'q', caseId: 'a', status: 'passed', coder: { ...REPORT }, added: 1, removed: 0, files: [], grade: GOOD, ms: 60_000 },
      { setup: 'q', caseId: 'b', status: 'failed', coder: { ...REPORT, turns: 2 }, added: 1, removed: 0, files: [], grade: { ...GOOD, typecheck: 1 }, ms: 180_000 },
    ]);
    assert.equal(rows[0]!.passed, 1);
    assert.equal(rows[0]!.testsPassed, 2);
    assert.equal(rows[0]!.typecheckFailed, 1);
    assert.equal(rows[0]!.meanMinutes, 2);
  });
});

describe('the Claude Code runner', () => {
  it('runs bare, with file tools only, against the local endpoint and never with a real key', async () => {
    const calls: Array<{ cmd: string; args: string[]; env: NodeJS.ProcessEnv; cwd: string }> = [];
    const spawn: Spawner = async (cmd, args, opts) => {
      calls.push({ cmd, args, env: opts.env, cwd: opts.cwd });
      return { code: 0, stdout: JSON.stringify({ type: 'result', subtype: 'success', is_error: false, num_turns: 3, duration_ms: 900, result: 'ok', usage: { input_tokens: 5, output_tokens: 7, cache_read_input_tokens: 1 } }), stderr: '', timedOut: false };
    };
    const runner = new ClaudeCodeRunner({ model: 'qwen3.6:35b-a3b', baseUrl: 'http://localhost:11434' }, spawn, { ANTHROPIC_API_KEY: 'sk-real', ANTHROPIC_AUTH_TOKEN: 'tok', PATH: '/bin' });
    const r = await runner.runReport({ prompt: 'do it', worktree: '/tmp/wt' });
    assert.equal(r.ok, true);
    assert.equal(r.turns, 3);
    const c = calls[0]!;
    assert.equal(c.cwd, '/tmp/wt');
    assert.ok(c.args.includes('--bare'));
    assert.equal(c.args[c.args.indexOf('--tools') + 1], 'Read,Edit,Write,Glob,Grep');
    assert.equal(c.env.ANTHROPIC_BASE_URL, 'http://localhost:11434');
    assert.equal(c.env.ANTHROPIC_API_KEY, 'local');
    assert.equal(c.env.ANTHROPIC_AUTH_TOKEN, undefined);
  });

  it('on the Claude API, drops an endpoint inherited from the shell', async () => {
    let env: NodeJS.ProcessEnv = {};
    const spawn: Spawner = async (_c, _a, opts) => {
      env = opts.env;
      return { code: 0, stdout: '{}', stderr: '', timedOut: false };
    };
    await new ClaudeCodeRunner({ model: 'claude-opus-5-5' }, spawn, { ANTHROPIC_API_KEY: 'sk-real', ANTHROPIC_BASE_URL: 'http://tunnel.example' }).runReport({ prompt: 'x', worktree: '/tmp' });
    assert.equal(env.ANTHROPIC_BASE_URL, undefined);
    assert.equal(env.ANTHROPIC_API_KEY, 'sk-real');
  });

  it('reads a timeout or a crash as a failed report', () => {
    assert.equal(parseClaudeCodeReport('', true).subtype, 'timeout');
    assert.equal(parseClaudeCodeReport('not json', false, 'boom').ok, false);
    assert.equal(parseClaudeCodeReport(JSON.stringify({ subtype: 'error_max_turns', is_error: true }), false).ok, false);
  });
});
