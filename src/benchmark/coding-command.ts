import { execFile } from 'node:child_process';
import { appendFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs, promisify } from 'node:util';

import { assertSafeRef } from '../commands/checklist.js';
import type { GraphContext, GraphEntry } from '../commands/run.js';
import { loadModelsConfig } from '../models/config.js';
import { markNonResidentUse } from '../models/guard.js';
import { residentRestorer, stateDir } from '../models/index.js';
import { waitForQuiet } from '../models/quiet.js';
import { ClaudeCodeRunner, realSpawn } from '../models/runner.js';
import {
  codingCasesFileSchema,
  codingSummaryMarkdown,
  coderSetupsFileSchema,
  gradeSchema,
  runCodingCase,
  summarizeCoding,
  type CodingCase,
  type CodingDeps,
  type CodingResult,
  type Grade,
} from './coding.js';

const exec = promisify(execFile);

async function readResults(file: string): Promise<CodingResult[]> {
  try {
    return (await readFile(file, 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l) as CodingResult);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
}

/**
 * Runs the grader command for a candidate diff. It is called as
 * `<grader> <case id> <base> <merge> <patch file> <test file>...` and must print one JSON line
 * (see gradeSchema); a line with "error" means it could not grade. Where it runs (a CI machine,
 * a container) is up to it.
 */
async function runGrader(grader: string, dir: string, c: CodingCase, diff: string): Promise<Grade> {
  const patch = join(dir, `${c.id}.patch`);
  await writeFile(patch, diff, { mode: 0o600 });
  const { stdout } = await exec(grader, [c.id, c.base, c.merge, patch, ...c.testFiles], { maxBuffer: 16 * 1024 * 1024, timeout: 60 * 60_000 });
  const line = stdout.trim().split('\n').reverse().find((l) => l.startsWith('{'));
  if (!line) throw new Error('The grader printed no result');
  const raw = JSON.parse(line) as Record<string, unknown>;
  if (raw.error) throw new Error(`The grader could not grade: ${String(raw.error)}`);
  return gradeSchema.parse(raw);
}

async function runCodingBenchmark(args: string[], ctx: GraphContext): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      repo: { type: 'string' },
      cases: { type: 'string' },
      setups: { type: 'string' },
      label: { type: 'string' },
      grader: { type: 'string' },
      only: { type: 'string' },
    },
  });
  if (!values.cases || !values.setups || !values.label || !values.grader) {
    ctx.print('Usage: fsa run coding-benchmark --cases <file> --setups <file> --label <name> --grader <command> [--repo <dir>] [--only <setup>]');
    return 2;
  }
  const repo = values.repo ?? process.cwd();
  const grader = values.grader;
  const { cases } = codingCasesFileSchema.parse(JSON.parse(await readFile(values.cases, 'utf8')));
  let { setups } = coderSetupsFileSchema.parse(JSON.parse(await readFile(values.setups, 'utf8')));
  if (values.only) setups = setups.filter((s) => s.name === values.only);
  const label = values.label.replace(/[^A-Za-z0-9._-]+/g, '-');

  const dir = join(stateDir(ctx.settings), 'benchmarks');
  const work = join(stateDir(ctx.settings), 'coding-work', label);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await mkdir(work, { recursive: true, mode: 0o700 });
  const resultsFile = join(dir, `${label}.coding.jsonl`);
  const done = await readResults(resultsFile);
  const seen = new Set(done.map((r) => `${r.setup}\u0000${r.caseId}`));

  const residentModel = (await loadModelsConfig(ctx.configDir)).config.local.residentModel;
  const git = async (gitArgs: string[], cwd = repo) => (await exec('git', ['-C', cwd, ...gitArgs], { maxBuffer: 64 * 1024 * 1024 })).stdout;
  const deps: CodingDeps = {
    makeWorktree: async (c, setup) => {
      assertSafeRef(c.base);
      const path = join(work, `${setup.name.replace(/[^A-Za-z0-9._-]+/g, '-')}--${c.id}`);
      await git(['worktree', 'remove', '--force', path]).catch(() => undefined);
      await rm(path, { recursive: true, force: true });
      await git(['worktree', 'add', '--detach', path, c.base]);
      return path;
    },
    removeWorktree: async (path) => {
      await git(['worktree', 'remove', '--force', path]);
    },
    diffOf: async (worktree) => {
      // Stage everything (new files included) so the diff carries them; nothing is committed.
      await git(['add', '-A'], worktree);
      return git(['diff', '--cached', '--no-color', '--no-ext-diff', '--src-prefix=a/', '--dst-prefix=b/'], worktree);
    },
    runCoder: (setup, worktree, prompt) => {
      if (setup.model !== residentModel) markNonResidentUse();
      return new ClaudeCodeRunner(
        { model: setup.model, baseUrl: setup.baseUrl, ...(setup.tools ? { tools: setup.tools } : {}), timeoutMs: (setup.timeoutMinutes ?? 30) * 60_000 },
        realSpawn,
      ).runReport({ prompt, worktree });
    },
    grade: (c, diff) => runGrader(grader, work, c, diff),
  };

  // A Claude Code run can't be paused midway, so a case starts only when its whole time limit
  // fits before the next quiet window; otherwise the run waits the window out.
  const { config } = await loadModelsConfig(ctx.configDir);
  const restore = await residentRestorer(ctx.settings, ctx.configDir);
  const quiet = {
    windows: config.local.quietWindows,
    timeZone: config.local.timeZone,
    log: ctx.print,
    beforePause: async () => {
      await restore();
    },
  };

  for (const setup of setups) {
    for (const c of cases) {
      if (seen.has(`${setup.name}\u0000${c.id}`)) continue;
      await waitForQuiet(quiet, (setup.timeoutMinutes ?? 30) * 60_000, `the coding benchmark (${c.id})`);
      const r = await runCodingCase(deps, setup, c);
      await appendFile(resultsFile, JSON.stringify(r) + '\n', { mode: 0o600 });
      done.push(r);
      const g = r.grade;
      ctx.print(
        `${setup.name} ${c.id}: ${r.status}${g ? `, tests ${g.passing}/${g.failing}${g.applied ? '' : ' (not applied)'}, type check ${g.typecheck === 0 ? 'ok' : 'failed'}, lint ${g.lint === 0 ? 'ok' : 'failed'}` : ''}, +${r.added}/-${r.removed}, ${r.coder.turns} turns, ${(r.ms / 60_000).toFixed(1)} min${r.note ? ` (${r.note})` : ''}`,
      );
    }
  }

  const md = codingSummaryMarkdown(label, summarizeCoding(done), done);
  await writeFile(join(dir, `${label}.coding.md`), md, { mode: 0o600 });
  ctx.print(md);
  ctx.print(`Results: ${resultsFile} (one line per setup and case; rerun to resume).`);
  return 0;
}

export const CODING_BENCHMARK_GRAPH: GraphEntry = {
  description: 'Coding benchmark: a coder makes past changes from their tasks; a grader runs their own tests',
  run: runCodingBenchmark,
};
