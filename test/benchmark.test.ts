import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import { runCase, summarize, summaryMarkdown, casesFileSchema, setupsFileSchema, type BenchCase, type BenchSetup } from '../src/benchmark/benchmark.js';
import { DEFAULT_MODELS_CONFIG, mergeModelsConfig, parseModelsConfig } from '../src/models/config.js';
import type { ModelRegistry } from '../src/models/registry.js';
import type { ChatRequest, ChatResult, ChatRole } from '../src/models/types.js';

const cfg = parseModelsConfig(mergeModelsConfig(DEFAULT_MODELS_CONFIG, { roles: { reviewer_independent: { provider: 'ollama', model: 'cand' } } }));

function fakeRegistry(answers: (role: ChatRole, req: ChatRequest) => string | Error) {
  const roles: ChatRole[] = [];
  const registry = {
    config: cfg,
    chat: (role: ChatRole) => ({
      provider: cfg.roles[role]!.provider,
      model: cfg.roles[role]!.model,
      chat: async (req: ChatRequest): Promise<ChatResult> => {
        roles.push(role);
        const a = answers(role, req);
        if (a instanceof Error) throw a;
        return { text: a, provider: 'x', model: cfg.roles[role]!.model, usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 }, costUsd: role === 'judge' ? 0.02 : 0, finish: 'complete' };
      },
    }),
    finish: async () => ({ reloaded: false }),
  } as unknown as ModelRegistry;
  return { registry, roles };
}

const SETUP: BenchSetup = { name: 'cand', reviewer: 'independent', model: { provider: 'ollama', model: 'cand', think: true } };
const BUG: BenchCase = {
  id: 'pr-1',
  reviewedCommit: 'aaaaaaa',
  base: 'bbbbbbb',
  expected: [
    { file: 'src/a.ts', summary: 'A ? in a SQL comment is counted as a binding', severity: 'must_fix' },
    { file: 'src/b.ts', summary: 'No org filter on the delete', severity: 'should_fix' },
  ],
};
const CLEAN: BenchCase = { id: 'pr-2', reviewedCommit: 'ccccccc', base: 'ddddddd', expected: [] };
const finding = (file: string, problem: string) => ({ file, line: 1, problem, failingCase: 'x', severity: 'must_fix' });

describe('benchmark: one case', () => {
  const deps = (reg: ModelRegistry) => ({ registryFor: () => reg, diffFor: async () => 'diff --git a/src/a.ts b/src/a.ts\n', checklistFor: () => [] });

  it('grades which known problems the findings cover, and counts the rest as other findings', async () => {
    const { registry, roles } = fakeRegistry((role) => (role === 'judge'
      ? JSON.stringify({ matches: [{ expected: 0, finding: 1, reason: 'same' }, { expected: 1, finding: -1, reason: 'missed' }] })
      : JSON.stringify({ findings: [finding('src/c.ts', 'unrelated'), finding('src/a.ts', 'question mark in a comment')] })));
    const r = await runCase(deps(registry), SETUP, BUG);
    assert.equal(r.caught, 1);
    assert.equal(r.expected, 2);
    assert.equal(r.findings, 2);
    assert.equal(r.unmatched, 1);
    assert.equal(r.costUsd, 0.02);
    assert.deepEqual(roles, ['reviewer_independent', 'judge']);
  });

  it('ignores grader indexes out of range, and never counts more catches than known problems', async () => {
    const { registry } = fakeRegistry((role) => (role === 'judge'
      ? JSON.stringify({ matches: [{ expected: 0, finding: 0, reason: 'a' }, { expected: 0, finding: 0, reason: 'again' }, { expected: 7, finding: 0, reason: 'no such' }, { expected: 1, finding: 9, reason: 'no such finding' }] })
      : JSON.stringify({ findings: [finding('src/a.ts', 'x')] })));
    const r = await runCase(deps(registry), SETUP, BUG);
    assert.equal(r.caught, 1, 'the same known problem listed twice counts once');
    assert.equal(r.unmatched, 0);
  });

  it('needs no grading on a clean case: every finding is a false alarm', async () => {
    const { registry, roles } = fakeRegistry(() => JSON.stringify({ findings: [finding('src/x.ts', 'invented')] }));
    const r = await runCase(deps(registry), SETUP, CLEAN);
    assert.equal(r.findings, 1);
    assert.equal(r.caught, 0);
    assert.deepEqual(roles, ['reviewer_independent']);
  });

  it('records a failed reviewer without grading', async () => {
    const { registry, roles } = fakeRegistry(() => new Error('timed out'));
    const r = await runCase(deps(registry), SETUP, BUG);
    assert.equal(r.status, 'failed');
    assert.match(r.note!, /timed out/);
    assert.deepEqual(roles, ['reviewer_independent']);
  });
});

describe('benchmark: summary', () => {
  it('adds up recall, false alarms on clean cases, other findings, time and cost per setup', () => {
    const rows = summarize(
      [
        { setup: 'a', caseId: 'pr-1', status: 'answered', expected: 2, caught: 1, findings: 3, unmatched: 2, ms: 10_000, costUsd: 0.1 },
        { setup: 'a', caseId: 'pr-2', status: 'answered', expected: 0, caught: 0, findings: 2, unmatched: 2, ms: 20_000, costUsd: 0 },
        { setup: 'b', caseId: 'pr-1', status: 'failed', expected: 2, caught: 0, findings: 0, unmatched: 0, ms: 5_000, costUsd: 0 },
      ],
      [BUG, CLEAN],
    );
    const a = rows.find((r) => r.setup === 'a')!;
    assert.equal(a.recall, 0.5);
    assert.equal(a.cleanFindings, 2);
    assert.equal(a.unmatchedFindings, 2);
    assert.equal(a.meanSeconds, 15);
    assert.equal(rows.find((r) => r.setup === 'b')!.failed, 1);
    assert.match(summaryMarkdown('x', rows), /\| a \| 2 \| 0 \| 1\/2 \| 50% \| 2 \| 2 \| 15 s \| \$0\.10 \|/);
  });
});

describe('benchmark: files', () => {
  it('validates cases and setups', () => {
    assert.equal(casesFileSchema.parse({ cases: [BUG, CLEAN] }).cases.length, 2);
    assert.throws(() => casesFileSchema.parse({ cases: [{ ...BUG, reviewedCommit: '--output=x' }] }));
    assert.equal(setupsFileSchema.parse({ setups: [SETUP] }).setups[0]!.reviewer, 'independent');
    assert.throws(() => setupsFileSchema.parse({ setups: [{ ...SETUP, reviewer: 'other' }] }));
  });
});
