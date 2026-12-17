import { z } from 'zod';

import type { ClaudeCodeReport } from '../models/runner.js';

/**
 * A coding benchmark with known answers. Each case is a past change: the repository at the commit
 * before it, the task it implemented, and the tests it added. A coder setup makes the change from
 * the task alone; a grader then applies the coder's diff, adds the change's own tests (which the
 * coder never sees), and runs them with the type check and lint. A case passes when all three do.
 */
export const codingCaseSchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9._-]+$/),
  title: z.string().optional(),
  /** The commit the coder starts from. */
  base: z.string().regex(/^[0-9a-f]{7,40}$/),
  /** A commit holding the reference change and its tests; the grader takes the tests from it. */
  merge: z.string().regex(/^[0-9a-f]{7,40}$/),
  /** Where the reference change was made: given to the coder as a hint, as a planner would. */
  srcFiles: z.array(z.string().min(1)),
  /** The reference tests the grader runs. */
  testFiles: z.array(z.string().min(1)).min(1),
  task: z.string().min(1),
});
export type CodingCase = z.infer<typeof codingCaseSchema>;
export const codingCasesFileSchema = z.object({ cases: z.array(codingCaseSchema).min(1) });

/**
 * Only Claude Code against a local, Anthropic-compatible endpoint for now: a run on the Claude API
 * would bill outside the monthly budget until the coder role (M5) holds it against that budget.
 */
export const coderSetupSchema = z.strictObject({
  name: z.string().regex(/^[A-Za-z0-9._:-]+$/),
  runner: z.literal('claude-code'),
  model: z.string().min(1),
  baseUrl: z.string().url(),
  tools: z.array(z.string().min(1)).optional(),
  timeoutMinutes: z.number().positive().optional(),
});
export type CoderSetup = z.infer<typeof coderSetupSchema>;
export const coderSetupsFileSchema = z.strictObject({ setups: z.array(coderSetupSchema).min(1) });

/** What the grader reports for one candidate change (one JSON line from the grader command). */
export const gradeSchema = z.object({
  applied: z.boolean(),
  /** Exit status of the reference tests, the type check and lint: 0 is a pass. */
  tests: z.number().int(),
  passing: z.number().int().nonnegative(),
  failing: z.number().int().nonnegative(),
  typecheck: z.number().int(),
  tscErrors: z.number().int().nonnegative().optional(),
  lint: z.number().int(),
  testLog: z.string().optional(),
  tscLog: z.string().optional(),
});
export type Grade = z.infer<typeof gradeSchema>;

export interface CodingResult {
  setup: string;
  caseId: string;
  /** passed: tests, type check and lint all pass. failed: the change was graded and something failed. error: no grade. */
  status: 'passed' | 'failed' | 'error';
  note?: string;
  coder: Omit<ClaudeCodeReport, 'summary'>;
  /** Lines the coder added and removed, and the files it touched. */
  added: number;
  removed: number;
  files: string[];
  grade?: Grade;
  ms: number;
}

export interface CodingDeps {
  /** A fresh worktree at `base`; returns its path. */
  makeWorktree: (c: CodingCase, setup: CoderSetup) => Promise<string>;
  removeWorktree: (path: string) => Promise<void>;
  /** The worktree's change against its starting commit, new files included. */
  diffOf: (worktree: string) => Promise<string>;
  runCoder: (setup: CoderSetup, worktree: string, prompt: string) => Promise<ClaudeCodeReport>;
  /** Grades a diff: applies it at the case's base, adds the reference tests, runs the checks. */
  grade: (c: CodingCase, diff: string) => Promise<Grade>;
  now?: () => number;
}

export function codingPrompt(c: CodingCase): string {
  const where = c.srcFiles.length ? `\n\nWhere to work: the change belongs in these files (create any that don't exist yet):\n${c.srcFiles.map((f) => `- ${f}`).join('\n')}` : '';
  return `You are working in a TypeScript (Node.js) repository. Implement this task.

Task:
${c.task}${where}

Read the code you need first, then make the change. Follow the names and wording the task gives for anything new (functions, exports, messages), since tests will check the behavior. Add or update unit tests under test/unit/ in the project's style (Mocha and Chai, files named *.test.ts) if you can. You cannot run commands: make the edits, then stop with a short summary of what you changed.`;
}

/** Counts a unified diff's added and removed lines and the files it touches. */
export function diffStats(diff: string): { added: number; removed: number; files: string[] } {
  let added = 0;
  let removed = 0;
  const files: string[] = [];
  // File headers come between "diff --git" and the first "@@"; only lines inside hunks are counted,
  // so a removed line that begins "-- " (shown as "--- ...") still counts.
  let inHunk = false;
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) {
      inHunk = false;
      const m = / b\/(.+)$/.exec(line);
      if (m) files.push(m[1]!);
      continue;
    }
    if (line.startsWith('@@')) {
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith('+')) added += 1;
    else if (line.startsWith('-')) removed += 1;
  }
  return { added, removed, files };
}

export function passed(g: Grade): boolean {
  return g.applied && g.tests === 0 && g.typecheck === 0 && g.lint === 0;
}

/** Runs one setup on one case: worktree, coder, diff, grade. Never throws: a failure is a row. */
export async function runCodingCase(deps: CodingDeps, setup: CoderSetup, c: CodingCase): Promise<CodingResult> {
  const now = deps.now ?? Date.now;
  const started = now();
  const empty: CodingResult['coder'] = { ok: false, subtype: 'not_run', turns: 0, durationMs: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: 0, timedOut: false };
  let worktree: string | undefined;
  try {
    worktree = await deps.makeWorktree(c, setup);
    const { summary: _summary, ...coder } = await deps.runCoder(setup, worktree, codingPrompt(c));
    const diff = await deps.diffOf(worktree);
    const stats = diffStats(diff);
    const base = { setup: setup.name, caseId: c.id, coder, ...stats };
    if (!diff.trim()) return { ...base, status: 'failed', note: coder.timedOut ? 'timed out with no change' : 'no change made', ms: now() - started };
    const grade = await deps.grade(c, diff);
    return { ...base, status: passed(grade) ? 'passed' : 'failed', grade, ...(coder.timedOut ? { note: 'timed out; graded what it had' } : {}), ms: now() - started };
  } catch (err) {
    return { setup: setup.name, caseId: c.id, status: 'error', note: (err as Error).message.split('\n')[0]!.slice(0, 300), coder: empty, added: 0, removed: 0, files: [], ms: now() - started };
  } finally {
    if (worktree) await deps.removeWorktree(worktree).catch(() => undefined);
  }
}

export interface CodingSummary {
  setup: string;
  cases: number;
  passed: number;
  testsPassed: number;
  typecheckFailed: number;
  lintFailed: number;
  noChange: number;
  errors: number;
  meanMinutes: number;
  meanTurns: number;
}

export function summarizeCoding(results: CodingResult[]): CodingSummary[] {
  const bySetup = new Map<string, CodingResult[]>();
  for (const r of results) bySetup.set(r.setup, [...(bySetup.get(r.setup) ?? []), r]);
  return [...bySetup.entries()].map(([setup, rs]) => ({
    setup,
    cases: rs.length,
    passed: rs.filter((r) => r.status === 'passed').length,
    testsPassed: rs.filter((r) => r.grade?.applied && r.grade.tests === 0).length,
    typecheckFailed: rs.filter((r) => r.grade && r.grade.typecheck !== 0).length,
    lintFailed: rs.filter((r) => r.grade && r.grade.lint !== 0).length,
    noChange: rs.filter((r) => r.status === 'failed' && !r.grade).length,
    errors: rs.filter((r) => r.status === 'error').length,
    meanMinutes: rs.length ? rs.reduce((s, r) => s + r.ms, 0) / rs.length / 60_000 : 0,
    meanTurns: rs.length ? rs.reduce((s, r) => s + r.coder.turns, 0) / rs.length : 0,
  }));
}

export function codingSummaryMarkdown(label: string, rows: CodingSummary[], results: CodingResult[]): string {
  const lines = [
    `# Coding benchmark: ${label}`,
    '',
    '| Setup | Cases | Passed | Tests pass | Type check failed | Lint failed | No change | Errors | Mean time | Mean turns |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    ...rows.map((r) => `| ${r.setup} | ${r.cases} | ${r.passed} | ${r.testsPassed} | ${r.typecheckFailed} | ${r.lintFailed} | ${r.noChange} | ${r.errors} | ${r.meanMinutes.toFixed(1)} min | ${r.meanTurns.toFixed(0)} |`),
    '',
    '"Passed" needs the reference tests, the type check and lint to pass. "Tests pass" counts the reference tests alone.',
    '',
    '| Setup | Case | Status | Tests (pass/fail) | Type check | Lint | +/- lines | Minutes | Note |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    ...results.map(
      (r) =>
        `| ${r.setup} | ${r.caseId} | ${r.status} | ${r.grade ? `${r.grade.passing}/${r.grade.failing}${r.grade.applied ? '' : ' (not applied)'}` : '-'} | ${r.grade ? (r.grade.typecheck === 0 ? 'ok' : `${r.grade.tscErrors ?? '?'} error(s)`) : '-'} | ${r.grade ? (r.grade.lint === 0 ? 'ok' : 'fail') : '-'} | +${r.added}/-${r.removed} | ${(r.ms / 60_000).toFixed(1)} | ${r.note ?? ''} |`,
    ),
  ];
  return lines.join('\n') + '\n';
}
