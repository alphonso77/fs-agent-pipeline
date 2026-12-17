import { execFile } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs, promisify } from 'node:util';

import type { GraphContext, GraphEntry } from '../commands/run.js';
import { loadModelsConfig } from '../models/config.js';
import { createRegistry, stateDir } from '../models/index.js';
import { quietBlock } from '../models/quiet.js';
import { triageRun, type RunInfo, type TriageResult } from './triage.js';

const exec = promisify(execFile);

/** Runs `gh` in the repository, so it picks the repository from its git remote. */
export type GhRunner = (args: string[], cwd: string) => Promise<string>;
export const realGh: GhRunner = async (args, cwd) => (await exec('gh', args, { cwd, maxBuffer: 64 * 1024 * 1024 })).stdout;

export function assertRunId(id: string): void {
  if (!/^\d{1,20}$/.test(id)) throw new Error(`Not a CI run id: ${id}`);
}

interface GhRun {
  status: string;
  conclusion: string | null;
  jobs?: Array<{ name: string; conclusion: string | null; steps?: Array<{ name: string; conclusion: string | null }> }>;
}

/** The run's status, conclusion and failing steps (named "<job> / <step>" when it has several jobs). */
export async function runInfo(gh: GhRunner, repo: string, runId: string): Promise<RunInfo> {
  assertRunId(runId);
  const run = JSON.parse(await gh(['run', 'view', runId, '--json', 'status,conclusion,jobs'], repo)) as GhRun;
  const jobs = run.jobs ?? [];
  const failingSteps = jobs.flatMap((j) =>
    (j.steps ?? []).filter((s) => s.conclusion === 'failure' || s.conclusion === 'timed_out').map((s) => (jobs.length > 1 ? `${j.name} / ${s.name}` : s.name)),
  );
  return { status: run.status, conclusion: run.conclusion, failingSteps };
}

/**
 * Triage of a CI run (from GitHub) or a log file, with the summarizer role. Used by
 * `fsa run triage-ci` and by `fsa run review --ci-run`.
 */
export async function triageCi(
  ctx: GraphContext,
  source: { repo: string; runId?: string; logFile?: string },
  gh: GhRunner = realGh,
): Promise<TriageResult> {
  let info: RunInfo | undefined;
  let log: string | undefined;
  if (source.runId) {
    info = await runInfo(gh, source.repo, source.runId);
    if (info.status === 'completed' && (info.conclusion === 'failure' || info.conclusion === 'timed_out')) {
      log = await gh(['run', 'view', source.runId, '--log-failed'], source.repo);
    }
  } else if (source.logFile) {
    log = await readFile(source.logFile, 'utf8');
  } else {
    throw new Error('Give a CI run id or a log file');
  }

  const needsModel = log !== undefined;
  const { config } = await loadModelsConfig(ctx.configDir);
  const registry = needsModel && config.roles.summarizer ? await createRegistry(ctx.settings, ctx.configDir, ctx.print) : undefined;
  try {
    return await triageRun(
      {
        ...(registry ? { model: registry.chat('summarizer') } : {}),
        // Triage never waits out a quiet window: it falls back to the extract instead.
        holdReason: () => {
          const b = quietBlock(Date.now(), config.local.quietWindows, config.local.timeZone, config.local.callTimeoutMs);
          return b ? `the ${b.window.start}-${b.window.end} quiet window is under way or close` : undefined;
        },
      },
      info,
      log,
    );
  } finally {
    await registry?.finish().catch(() => undefined);
  }
}

async function runTriageCommand(args: string[], ctx: GraphContext): Promise<number> {
  const { values } = parseArgs({ args, options: { repo: { type: 'string' }, run: { type: 'string' }, log: { type: 'string' } } });
  if (!values.run === !values.log) {
    ctx.print('Usage: fsa run triage-ci (--run <CI run id> [--repo <dir>] | --log <file>)');
    return 2;
  }
  const r = await triageCi(ctx, { repo: values.repo ?? process.cwd(), runId: values.run, logFile: values.log });
  const dir = join(stateDir(ctx.settings), 'triage');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const name = values.run ? `run-${values.run}` : `log-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  const file = join(dir, `${name}.md`);
  await writeFile(file, r.text + '\n', { mode: 0o600 });
  ctx.print(r.text);
  ctx.print(`\n(${r.usedModel ? 'triaged by the local model' : r.note ? `no local-model triage: ${r.note}` : 'no model needed'}; written to ${file})`);
  return 0;
}

export const TRIAGE_CI_GRAPH: GraphEntry = {
  description: 'Triage a CI run or log: the failing steps, tests and key errors, by the local model',
  run: runTriageCommand,
};
