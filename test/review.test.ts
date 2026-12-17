import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import type { RuleMatch } from '../src/checklist/rules.js';
import { DEFAULT_MODELS_CONFIG, type ModelsConfig, mergeModelsConfig, parseModelsConfig } from '../src/models/config.js';
import type { ModelRegistry } from '../src/models/registry.js';
import type { ChatRequest, ChatResult, ChatRole } from '../src/models/types.js';
import { parseJsonAnswer, parseReviewAnswer, reviewResponseSchema, type Finding } from '../src/review/findings.js';
import { MAX_DIFF_CHARS, runReview, runReviewer } from '../src/review/graph.js';
import { reviewMarkdown } from '../src/review/command.js';
import { applyJudgements, verdictFor } from '../src/review/verdict.js';

const finding = (over: Partial<Finding> = {}): Finding => ({
  file: 'src/a.ts',
  line: 10,
  problem: 'off by one',
  failingCase: 'an empty list',
  severity: 'should_fix',
  ...over,
});

describe('the verdict rule', () => {
  it('requests changes for a confirmed must or should fix, approves on nits or nothing', () => {
    assert.equal(verdictFor([]), 'approve');
    assert.equal(verdictFor([{ severity: 'nit' }]), 'approve');
    assert.equal(verdictFor([{ severity: 'nit' }, { severity: 'should_fix' }]), 'changes_requested');
    assert.equal(verdictFor([{ severity: 'must_fix' }]), 'changes_requested');
  });
});

describe('applying the judge', () => {
  const findings = [
    { ...finding({ severity: 'must_fix' }), reviewer: 'correctness' as const },
    { ...finding({ problem: 'same bug, other words' }), reviewer: 'independent' as const },
    { ...finding({ file: 'src/b.ts', severity: 'must_fix' }), reviewer: 'rules' as const },
  ];

  it('keeps confirmed findings at the judge severity, merges duplicates, and drops the unconfirmed', () => {
    const v = applyJudgements(findings, [
      { index: 0, confirmed: true, severity: 'should_fix', duplicateOf: -1, reason: 'real' },
      { index: 1, confirmed: true, severity: 'should_fix', duplicateOf: 0, reason: 'same as 0' },
      { index: 2, confirmed: false, severity: 'nit', duplicateOf: -1, reason: 'guess about unseen code' },
    ]);
    assert.equal(v.confirmed.length, 1);
    assert.equal(v.confirmed[0]!.severity, 'should_fix');
    assert.deepEqual(v.confirmed[0]!.raisedBy, ['correctness', 'independent']);
    assert.equal(v.dropped.length, 1);
    assert.equal(v.dropped[0]!.file, 'src/b.ts');
    assert.deepEqual(v.agreement, { multiReviewer: 1, confirmed: 1 });
    assert.equal(v.verdict, 'changes_requested');
  });

  it('treats a finding the judge skipped as unconfirmed, and ignores out-of-range and forward duplicates', () => {
    const v = applyJudgements(findings, [
      { index: 0, confirmed: true, severity: 'nit', duplicateOf: 2, reason: 'points forward' },
      { index: 9, confirmed: true, severity: 'must_fix', duplicateOf: -1, reason: 'no such finding' },
    ]);
    assert.equal(v.confirmed.length, 1);
    assert.equal(v.dropped.length, 2);
    assert.match(v.dropped[0]!.judgeReason, /not ruled on/);
    assert.equal(v.verdict, 'approve');
  });
});

describe('parsing a model answer', () => {
  it('reads plain or fenced JSON, and rejects a wrong shape', () => {
    const body = JSON.stringify({ findings: [finding()] });
    assert.equal(parseJsonAnswer(body, reviewResponseSchema).findings.length, 1);
    assert.equal(parseJsonAnswer('Here:\n```json\n' + body + '\n```', reviewResponseSchema).findings.length, 1);
    assert.throws(() => parseJsonAnswer(JSON.stringify({ findings: [{ file: 'x' }] }), reviewResponseSchema));
  });

  it('does not mistake a code block quoted inside a cut-off JSON answer for the answer', () => {
    const cut = '{"findings":[{"file":"a.ts","line":1,"problem":"see ```typescript\nconst x = 1\n``` here';
    assert.throws(() => parseReviewAnswer(cut), /JSON/);
  });

  it('reads a JSON answer followed by a stray line of prose', () => {
    assert.equal(parseReviewAnswer(JSON.stringify({ findings: [finding()] }) + '\nHope this helps.').findings.length, 1);
  });

  it('keeps the findings that match the schema and counts the rest', () => {
    const body = JSON.stringify({ findings: [finding(), finding({ failingCase: '' }), finding({ line: -1 }), finding({ problem: 'second' })] });
    const r = parseReviewAnswer(body);
    assert.deepEqual(r.findings.map((f) => f.problem), ['off by one', 'second']);
    assert.equal(r.dropped, 2);
    assert.throws(() => parseReviewAnswer('{"notFindings":[]}'));
  });
});

/** A fake registry: each role answers with what `answers` returns for its request. */
function fakeRegistry(cfg: ModelsConfig, answers: (role: ChatRole, req: ChatRequest) => string | Error | { text: string; finish: ChatResult['finish'] }) {
  const requests: Array<{ role: ChatRole; req: ChatRequest }> = [];
  let finished = 0;
  const registry = {
    config: cfg,
    chat: (role: ChatRole) => ({
      provider: cfg.roles[role]!.provider,
      model: cfg.roles[role]!.model,
      chat: async (req: ChatRequest): Promise<ChatResult> => {
        requests.push({ role, req });
        const a = answers(role, req);
        if (a instanceof Error) throw a;
        const { text, finish } = typeof a === 'string' ? { text: a, finish: 'complete' as const } : a;
        return { text, provider: cfg.roles[role]!.provider, model: cfg.roles[role]!.model, usage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0 }, costUsd: 0.01, finish };
      },
    }),
    finish: async () => {
      finished += 1;
      return { reloaded: false };
    },
  } as unknown as ModelRegistry;
  return { registry, requests, finished: () => finished };
}

const cfg = (override: Record<string, unknown> = {}) => parseModelsConfig(mergeModelsConfig(DEFAULT_MODELS_CONFIG, override));
// The local reviewers are off by default (ADR-0012); these tests turn both on to exercise the graph.
const withR3 = cfg({ roles: { reviewer_rules: { provider: 'ollama', model: 'qwen3.6:35b-a3b', think: false }, reviewer_independent: { provider: 'ollama', model: 'local-coder' } } });
const MATCH: RuleMatch = { id: 'gotcha-45', title: 'Filter by org', ref: 'docs #45', reasons: ['src/a.ts:10 adds a line'] };
const DIFF = 'diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -9,1 +9,2 @@\n x\n+y\n';

describe('one reviewer', () => {
  it('fails with a clear note when the answer was cut off at the token limit', async () => {
    const { registry } = fakeRegistry(withR3, () => ({ text: '{"findings":[{"file":"a.ts"', finish: 'max_tokens' }));
    const r = await runReviewer(registry, 'independent', { diff: DIFF, story: 's', checklist: [] });
    assert.equal(r.status, 'failed');
    assert.match(r.note!, /cut off at the token limit/);
  });

  it('answers with the valid findings and notes the dropped ones', async () => {
    const { registry } = fakeRegistry(withR3, () => JSON.stringify({ findings: [finding(), finding({ file: '' })] }));
    const r = await runReviewer(registry, 'independent', { diff: DIFF, story: 's', checklist: [] });
    assert.equal(r.status, 'answered');
    assert.equal(r.findings.length, 1);
    assert.match(r.note!, /1 finding\(s\) dropped/);
  });
});

describe('the default review lineup (ADR-0012)', () => {
  it('runs one correctness reviewer and the judge, with no local reviewer', async () => {
    const { registry, requests } = fakeRegistry(cfg(), (role) =>
      role === 'judge'
        ? JSON.stringify({ judgements: [{ index: 0, confirmed: true, severity: 'must_fix', duplicateOf: -1, reason: 'seen' }] })
        : JSON.stringify({ findings: [finding({ severity: 'must_fix' })] }),
    );
    const r = await runReview({ registry, readFile: async () => null }, { diff: DIFF, story: 's', checklist: [MATCH] });
    assert.deepEqual(
      requests.map((x) => x.role),
      ['reviewer_correctness', 'judge'],
    );
    assert.equal(r.verdict, 'changes_requested');
  });
});

describe('the review graph', () => {
  it('runs every reviewer, sends the judge all findings with the files they name, and returns the verdict', async () => {
    const { registry, requests, finished } = fakeRegistry(withR3, (role) => {
      if (role === 'judge') {
        return JSON.stringify({ judgements: [
          { index: 0, confirmed: true, severity: 'must_fix', duplicateOf: -1, reason: 'seen' },
          { index: 1, confirmed: false, severity: 'nit', duplicateOf: -1, reason: 'not shown' },
          { index: 2, confirmed: true, severity: 'must_fix', duplicateOf: 0, reason: 'same' },
        ] });
      }
      const sev = role === 'reviewer_rules' ? 'should_fix' : 'must_fix';
      return JSON.stringify({ findings: [finding({ severity: sev, problem: `${role} problem` })] });
    });
    const r = await runReview({ registry, readFile: async (p) => (p === 'src/a.ts' ? 'FULL FILE TEXT' : null) }, { diff: DIFF, story: 'Story: filter widgets', checklist: [MATCH] });

    assert.equal(r.verdict, 'changes_requested');
    assert.equal(r.confirmed.length, 1);
    assert.equal(r.confirmed[0]!.raisedBy.length, 2);
    assert.deepEqual(r.findingsByReviewer, { correctness: 1, rules: 1, independent: 1 });
    assert.equal(r.calls.length, 4);
    assert.equal(finished(), 1, 'the resident model is restored after the run');

    const roles = requests.map((x) => x.role);
    assert.ok(roles.indexOf('reviewer_rules') < roles.indexOf('reviewer_independent'), 'local reviewers run one after the other');
    const judgeReq = requests.find((x) => x.role === 'judge')!.req;
    assert.match(judgeReq.messages[0]!.content, /FULL FILE TEXT/);
    assert.match(judgeReq.messages[0]!.content, /\[2\] \(/);
    for (const x of requests) assert.ok(x.req.jsonSchema, `${x.role} asks for structured output`);
    const rulesReq = requests.find((x) => x.role === 'reviewer_rules')!.req;
    assert.match(rulesReq.system!, /\[gotcha-45\] Filter by org/);
    const correctnessReq = requests.find((x) => x.role === 'reviewer_correctness')!.req;
    assert.match(correctnessReq.messages[0]!.content, /Story: filter widgets/);
  });

  it('skips the independent reviewer with no model, and the rules reviewer with no checklist match', async () => {
    const rulesOn = cfg({ roles: { reviewer_rules: { provider: 'ollama', model: 'qwen3.6:35b-a3b', think: false } } });
    const { registry, requests } = fakeRegistry(rulesOn, () => JSON.stringify({ findings: [] }));
    const r = await runReview({ registry, readFile: async () => null }, { diff: DIFF, checklist: [] });
    assert.deepEqual(requests.map((x) => x.role), ['reviewer_correctness']);
    assert.ok(r.notes.some((n) => /independent reviewer: no model configured/.test(n)));
    assert.ok(r.notes.some((n) => /rules reviewer: no checklist rule applies/.test(n)));
    assert.equal(r.verdict, 'approve');
  });

  it('approves without calling the judge when no reviewer finds anything', async () => {
    const { registry, requests } = fakeRegistry(withR3, () => JSON.stringify({ findings: [] }));
    const r = await runReview({ registry, readFile: async () => null }, { diff: DIFF, checklist: [MATCH] });
    assert.equal(r.verdict, 'approve');
    assert.ok(!requests.some((x) => x.role === 'judge'));
  });

  it('keeps going when another reviewer fails or answers badly, and says so', async () => {
    const { registry } = fakeRegistry(withR3, (role) => {
      if (role === 'reviewer_rules') return 'not json';
      if (role === 'reviewer_independent') return new Error('model swap timed out');
      if (role === 'judge') return JSON.stringify({ judgements: [{ index: 0, confirmed: true, severity: 'nit', duplicateOf: -1, reason: 'ok' }] });
      return JSON.stringify({ findings: [finding({ severity: 'nit' })] });
    });
    const r = await runReview({ registry, readFile: async () => null }, { diff: DIFF, checklist: [MATCH] });
    assert.ok(r.notes.some((n) => /rules reviewer failed/.test(n)));
    assert.ok(r.notes.includes('independent reviewer failed: model swap timed out'));
    assert.equal(r.confirmed.length, 1);
    assert.equal(r.verdict, 'approve');
  });

  it('gives no verdict, never "approve", when the correctness reviewer gives no usable answer', async () => {
    for (const bad of [new Error('API unavailable\nstack'), 'not json']) {
      const { registry, requests } = fakeRegistry(withR3, (role) => (role === 'reviewer_correctness' ? bad : JSON.stringify({ findings: [finding()] })));
      const r = await runReview({ registry, readFile: async () => null }, { diff: DIFF, checklist: [MATCH] });
      assert.equal(r.verdict, 'no_verdict');
      assert.ok(r.notes.includes('no verdict: the correctness reviewer gave no usable answer'));
      assert.equal(r.dropped.length, 2, 'the other reviewers\' findings are kept, unjudged');
      assert.ok(!requests.some((x) => x.role === 'judge'), 'no judge call for an incomplete review');
    }
  });

  it('gives no verdict when every reviewer fails, even with nothing found', async () => {
    const { registry } = fakeRegistry(withR3, () => new Error('down'));
    const r = await runReview({ registry, readFile: async () => null }, { diff: DIFF, checklist: [MATCH] });
    assert.equal(r.verdict, 'no_verdict');
    assert.equal(r.confirmed.length + r.dropped.length, 0);
  });

  it('does not count skipped reviewers as failures', async () => {
    const { registry } = fakeRegistry(cfg(), () => JSON.stringify({ findings: [] }));
    const r = await runReview({ registry, readFile: async () => null }, { diff: DIFF, checklist: [] });
    assert.equal(r.verdict, 'approve');
  });

  it('refuses a diff over the limit instead of cutting it short, before any model call', async () => {
    const { registry, requests } = fakeRegistry(cfg(), () => '{}');
    await assert.rejects(runReview({ registry, readFile: async () => null }, { diff: 'x'.repeat(MAX_DIFF_CHARS + 1), checklist: [] }), /at most/);
    assert.equal(requests.length, 0);
  });

  it('writes a readable summary', async () => {
    const { registry } = fakeRegistry(cfg(), (role) => (role === 'judge'
      ? JSON.stringify({ judgements: [{ index: 0, confirmed: true, severity: 'must_fix', duplicateOf: -1, reason: 'seen in code' }] })
      : JSON.stringify({ findings: [finding({ severity: 'must_fix' })] })));
    const r = await runReview({ registry, readFile: async () => null }, { diff: DIFF, checklist: [] });
    const md = reviewMarkdown('PR 12', r);
    assert.match(md, /\*\*Verdict:\*\* changes requested/);
    assert.match(md, /\*\*must_fix\*\* `src\/a\.ts:10` \(correctness\)/);
    assert.match(md, /Total cost: \$0\.0200/);
  });
});

describe('pre-review fixes (FS-524)', () => {
  it('reads JSON that quotes code in backticks, before trying a fence', () => {
    const body = JSON.stringify({ findings: [finding({ failingCase: 'call ```ts f([])``` with an empty list' })] });
    assert.equal(parseJsonAnswer(body, reviewResponseSchema).findings[0]!.failingCase, 'call ```ts f([])``` with an empty list');
  });

  it('keeps the most severe ruling of a merged group, and follows chains of duplicates', () => {
    const fs3 = [0, 1, 2].map((i) => ({ ...finding({ line: i }), reviewer: (['correctness', 'rules', 'independent'] as const)[i]! }));
    const v = applyJudgements(fs3, [
      { index: 0, confirmed: true, severity: 'nit', duplicateOf: -1, reason: 'a' },
      { index: 1, confirmed: true, severity: 'nit', duplicateOf: 0, reason: 'b' },
      { index: 2, confirmed: true, severity: 'must_fix', duplicateOf: 1, reason: 'c' },
    ]);
    assert.equal(v.confirmed.length, 1);
    assert.equal(v.confirmed[0]!.severity, 'must_fix');
    assert.deepEqual(v.confirmed[0]!.raisedBy, ['correctness', 'rules', 'independent']);
    assert.equal(v.verdict, 'changes_requested');
  });

  it('keeps the findings and reports no verdict when the judge fails, instead of losing the run', async () => {
    const { registry } = fakeRegistry(cfg(), (role) => (role === 'judge' ? new Error('overloaded') : JSON.stringify({ findings: [finding()] })));
    const r = await runReview({ registry, readFile: async () => null }, { diff: DIFF, checklist: [] });
    assert.equal(r.verdict, 'no_verdict');
    assert.equal(r.dropped.length, 1);
    assert.match(r.dropped[0]!.judgeReason, /unjudged: overloaded/);
    assert.ok(r.notes.includes('judge failed: overloaded'));
    assert.match(reviewMarkdown('x', r), /no verdict/);
  });

  it('gives the judge only files the change touches, whatever path a finding names', async () => {
    const asked: string[] = [];
    const { registry } = fakeRegistry(cfg(), (role) => (role === 'judge'
      ? JSON.stringify({ judgements: [] })
      : JSON.stringify({ findings: [finding({ file: 'src/a.ts' }), finding({ file: '.env' })] })));
    await runReview({ registry, readFile: async (p) => (asked.push(p), 'x') }, { diff: DIFF, checklist: [] });
    assert.deepEqual(asked, ['src/a.ts']);
  });
});
