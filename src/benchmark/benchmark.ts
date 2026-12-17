import { z } from 'zod';

import type { RuleMatch } from '../checklist/rules.js';
import type { ModelRegistry } from '../models/registry.js';
import { REVIEWERS, parseJsonAnswer, type Finding, type ReviewerId } from '../review/findings.js';
import { runReviewer, type FullContext } from '../review/graph.js';

/**
 * FS-525: a replay benchmark. Each case is a past change at the commit a reviewer saw, with the
 * problems that reviewer found (the ground truth). Each setup is one reviewer with one model.
 * The benchmark runs every setup on every case and grades whether its findings cover the known
 * problems, so a model is chosen on what it catches, what it invents, its time and its cost.
 */
export const caseSchema = z.strictObject({
  id: z.string().min(1),
  pr: z.number().int().optional(),
  title: z.string().optional(),
  reviewedCommit: z.string().regex(/^[0-9a-f]{7,40}$/),
  base: z.string().regex(/^[0-9a-f]{7,40}$/),
  /** The known problems; empty for a clean change, where every finding counts as a false alarm. */
  expected: z.array(z.strictObject({ file: z.string().min(1), summary: z.string().min(1), severity: z.enum(['must_fix', 'should_fix']) })),
  notes: z.string().optional(),
  /** What CI reported on the reviewed commit, for setups with full context. */
  ci: z.string().optional(),
});
export type BenchCase = z.infer<typeof caseSchema>;
export const casesFileSchema = z.strictObject({ cases: z.array(caseSchema).min(1) });

const roleOverride = z.union([
  z.strictObject({ provider: z.literal('anthropic'), model: z.string().min(1), effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).optional() }),
  z.strictObject({ provider: z.literal('ollama'), model: z.string().min(1), think: z.boolean().optional() }),
]);
export const setupSchema = z.strictObject({
  name: z.string().regex(/^[A-Za-z0-9._:-]+$/),
  reviewer: z.enum(REVIEWERS),
  model: roleOverride,
  /** 'diff' (default): the diff and the story. 'full': also the changed files, CI result, checklist matches and repository tools (Claude only). */
  context: z.enum(['diff', 'full']).optional(),
});
export type BenchSetup = z.infer<typeof setupSchema>;
export const setupsFileSchema = z.strictObject({ setups: z.array(setupSchema).min(1) });

/** The grader's ruling: which finding, if any, covers each known problem. */
const gradeSchema = z.strictObject({
  matches: z.array(z.strictObject({ expected: z.number().int().nonnegative(), finding: z.number().int(), reason: z.string() })),
});
const GRADE_JSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['matches'],
  properties: {
    matches: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['expected', 'finding', 'reason'],
        properties: {
          expected: { type: 'integer' },
          finding: { type: 'integer', description: 'Index of the finding that describes this problem, or -1.' },
          reason: { type: 'string' },
        },
      },
    },
  },
} as const;

const GRADE_SYSTEM = `You grade a code reviewer against known problems. For each known problem, decide whether one of the reviewer's findings describes the same underlying problem: the same defect, even in other words or with a different failing case. A finding that is only about the same file, or names a different defect, does not count. Give the index of the matching finding, or -1. Answer with JSON only, in the requested format, one entry per known problem.`;

export interface CaseResult {
  setup: string;
  caseId: string;
  status: 'answered' | 'failed' | 'skipped';
  note?: string;
  expected: number;
  /** Known problems a finding covered. */
  caught: number;
  findings: number;
  /** Findings that cover no known problem (on a clean case, all of them). Not proof they're wrong. */
  unmatched: number;
  ms: number;
  costUsd: number;
  model?: string;
  /** Tool calls and tokens of the reviewer's call (grading not included). */
  toolCalls?: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  matches?: Array<{ expected: number; finding: number; reason: string }>;
  findingsText?: Array<Pick<Finding, 'file' | 'line' | 'severity' | 'problem'>>;
}

export interface BenchDeps {
  /** A registry whose config has this setup's model on its reviewer role (the judge role grades). */
  registryFor: (setup: BenchSetup) => ModelRegistry;
  diffFor: (c: BenchCase) => Promise<string>;
  checklistFor: (diff: string) => RuleMatch[];
  /** Full context for a case: needed only by setups with context 'full'. */
  fullFor?: (c: BenchCase, diff: string) => Promise<FullContext>;
}

const ROLE_OF: Record<ReviewerId, 'reviewer_correctness' | 'reviewer_rules' | 'reviewer_independent'> = {
  correctness: 'reviewer_correctness',
  rules: 'reviewer_rules',
  independent: 'reviewer_independent',
};
export { ROLE_OF };

/** Runs one setup on one case and grades it. */
export async function runCase(deps: BenchDeps, setup: BenchSetup, c: BenchCase): Promise<CaseResult> {
  const registry = deps.registryFor(setup);
  const diff = await deps.diffFor(c);
  const full = setup.context === 'full' ? await deps.fullFor!(c, diff) : undefined;
  const out = await runReviewer(registry, setup.reviewer, { diff, story: c.title, checklist: deps.checklistFor(diff), ...(full ? { full } : {}) });
  const base: CaseResult = {
    setup: setup.name,
    caseId: c.id,
    status: out.status,
    note: out.note,
    expected: c.expected.length,
    caught: 0,
    findings: out.findings.length,
    unmatched: out.findings.length,
    ms: out.ms,
    costUsd: out.call?.costUsd ?? 0,
    model: out.call?.model,
    ...(out.call?.toolCalls !== undefined ? { toolCalls: out.call.toolCalls } : {}),
    ...(out.call
      ? { inputTokens: out.call.inputTokens, outputTokens: out.call.outputTokens, cacheReadTokens: out.call.cacheReadTokens ?? 0, cacheWriteTokens: out.call.cacheWriteTokens ?? 0 }
      : {}),
    findingsText: out.findings.map((f) => ({ file: f.file, line: f.line, severity: f.severity, problem: f.problem })),
  };
  if (out.status !== 'answered' || c.expected.length === 0 || out.findings.length === 0) return base;

  const grade = await registry.chat('judge').chat({
    system: GRADE_SYSTEM,
    messages: [{ role: 'user', content: gradeMessage(c, out.findings) }],
    maxTokens: 4_000,
    jsonSchema: GRADE_JSON_SCHEMA,
  });
  const parsed = parseJsonAnswer(grade.text, gradeSchema);
  // Each known problem counts once, however many findings or grader lines cover it.
  const matched = new Set<number>();
  const caught = new Set<number>();
  for (const m of parsed.matches) {
    if (m.expected >= c.expected.length || m.finding < 0 || m.finding >= out.findings.length) continue;
    caught.add(m.expected);
    matched.add(m.finding);
  }
  return { ...base, caught: caught.size, unmatched: out.findings.length - matched.size, costUsd: base.costUsd + grade.costUsd, matches: parsed.matches };
}

function gradeMessage(c: BenchCase, findings: Finding[]): string {
  const known = c.expected.map((e, i) => `[${i}] ${e.file}: ${e.summary}`).join('\n');
  const found = findings.map((f, i) => `[${i}] ${f.file}:${f.line} (${f.severity}) ${f.problem} Failing case: ${f.failingCase}`).join('\n');
  return `Known problems:\n${known}\n\nThe reviewer's findings:\n${found}`;
}

export interface SetupSummary {
  setup: string;
  cases: number;
  failed: number;
  expected: number;
  caught: number;
  recall: number;
  /** Findings on clean cases: false alarms. */
  cleanFindings: number;
  /** Findings on cases with known problems that matched none of them. */
  unmatchedFindings: number;
  meanSeconds: number;
  costUsd: number;
}

export function summarize(results: CaseResult[], cases: BenchCase[]): SetupSummary[] {
  const clean = new Set(cases.filter((c) => c.expected.length === 0).map((c) => c.id));
  const bySetup = new Map<string, CaseResult[]>();
  for (const r of results) bySetup.set(r.setup, [...(bySetup.get(r.setup) ?? []), r]);
  return [...bySetup.entries()].map(([setup, rs]) => {
    const expected = rs.reduce((s, r) => s + r.expected, 0);
    const caught = rs.reduce((s, r) => s + r.caught, 0);
    const ran = rs.filter((r) => r.status !== 'skipped');
    return {
      setup,
      cases: rs.length,
      failed: rs.filter((r) => r.status === 'failed').length,
      expected,
      caught,
      recall: expected ? caught / expected : 0,
      cleanFindings: rs.filter((r) => clean.has(r.caseId)).reduce((s, r) => s + r.findings, 0),
      unmatchedFindings: rs.filter((r) => !clean.has(r.caseId)).reduce((s, r) => s + r.unmatched, 0),
      meanSeconds: ran.length ? ran.reduce((s, r) => s + r.ms, 0) / ran.length / 1000 : 0,
      costUsd: rs.reduce((s, r) => s + r.costUsd, 0),
    };
  });
}

export function summaryMarkdown(label: string, rows: SetupSummary[]): string {
  const lines = [
    `# Benchmark: ${label}`,
    '',
    '| Setup | Cases | Failed | Caught | Recall | Findings on clean cases | Other findings | Mean time | Cost |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    ...rows.map((r) => `| ${r.setup} | ${r.cases} | ${r.failed} | ${r.caught}/${r.expected} | ${(r.recall * 100).toFixed(0)}% | ${r.cleanFindings} | ${r.unmatchedFindings} | ${r.meanSeconds.toFixed(0)} s | $${r.costUsd.toFixed(2)} |`),
    '',
    '"Other findings" matched no known problem. Some may be real problems the original review missed, so read them before counting them as false alarms.',
  ];
  return lines.join('\n') + '\n';
}

