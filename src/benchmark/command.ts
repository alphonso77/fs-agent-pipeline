import { execFile } from 'node:child_process';
import { access, appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs, promisify } from 'node:util';

import { parseUnifiedDiff } from '../checklist/diff.js';
import { CHECKLIST_FILE, loadChecklist, matchRules } from '../checklist/rules.js';
import { assertSafeRef } from '../commands/checklist.js';
import type { GraphContext, GraphEntry } from '../commands/run.js';
import { loadModelsConfig, mergeModelsConfig, parseModelsConfig, DEFAULT_MODELS_CONFIG } from '../models/config.js';
import { registryFromConfig, stateDir } from '../models/index.js';
import type { ModelRegistry } from '../models/registry.js';
import type { FullContext } from '../review/graph.js';
import { realGit, repoTools } from '../review/repo-tools.js';
import {
  ROLE_OF,
  casesFileSchema,
  runCase,
  setupsFileSchema,
  summarize,
  summaryMarkdown,
  type BenchCase,
  type BenchSetup,
  type CaseResult,
} from './benchmark.js';

const exec = promisify(execFile);

/** The diff a reviewer saw: base to the reviewed commit, git's default format pinned. */
async function diffBetween(repo: string, base: string, head: string): Promise<string> {
  assertSafeRef(base);
  assertSafeRef(head);
  const args = ['-C', repo, 'diff', '--no-color', '--no-ext-diff', '--src-prefix=a/', '--dst-prefix=b/', '--find-renames', '--end-of-options', base, head];
  return (await exec('git', args, { maxBuffer: 64 * 1024 * 1024 })).stdout;
}

/** Total text of changed files a reviewer is handed up front; the rest it can read with its tools. */
const MAX_FULL_FILE_CHARS = 200_000;

/** Full text of the files a diff changes, at the reviewed commit: deleted and binary files left out. */
async function changedFiles(git: (args: string[]) => Promise<string>, commit: string, diff: string): Promise<Array<{ path: string; content: string }>> {
  const out: Array<{ path: string; content: string }> = [];
  let total = 0;
  for (const f of parseUnifiedDiff(diff)) {
    if (f.status === 'deleted') continue;
    let content: string;
    try {
      content = await git(['show', `${commit}:${f.path}`]);
    } catch {
      continue;
    }
    if (content.includes('\0')) continue;
    if (total + content.length > MAX_FULL_FILE_CHARS) {
      out.push({ path: f.path, content: '[not included: over the size allowance; read it with read_file]' });
      continue;
    }
    total += content.length;
    out.push({ path: f.path, content });
  }
  return out;
}

/** Results recorded so far (one JSON line each), so a stopped run picks up where it left off. */
async function readResults(file: string): Promise<CaseResult[]> {
  try {
    return (await readFile(file, 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l) as CaseResult);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
}

async function runBenchmarkCommand(args: string[], ctx: GraphContext): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      repo: { type: 'string' },
      cases: { type: 'string' },
      setups: { type: 'string' },
      label: { type: 'string' },
      only: { type: 'string' },
    },
  });
  if (!values.cases || !values.setups || !values.label) {
    ctx.print('Usage: fsa run benchmark --cases <file> --setups <file> --label <name> [--repo <dir>] [--only <setup>]');
    return 2;
  }
  const repo = values.repo ?? process.cwd();
  const { cases } = casesFileSchema.parse(JSON.parse(await readFile(values.cases, 'utf8')));
  let { setups } = setupsFileSchema.parse(JSON.parse(await readFile(values.setups, 'utf8')));
  if (values.only) setups = setups.filter((s) => s.name === values.only);
  const label = values.label.replace(/[^A-Za-z0-9._-]+/g, '-');

  const hasChecklist = await access(join(repo, CHECKLIST_FILE)).then(() => true, () => false);
  const checklist = hasChecklist ? await loadChecklist(repo) : undefined;

  // Each setup gets its own registry: its model on its reviewer's role, the usual judge for
  // grading, and run caps sized for a whole benchmark rather than one review.
  const { config: base } = await loadModelsConfig(ctx.configDir);
  const registries = new Map<string, ModelRegistry>();
  const registryFor = (setup: BenchSetup): ModelRegistry => {
    let reg = registries.get(setup.name);
    if (!reg) {
      const merged = mergeModelsConfig(base as unknown as typeof DEFAULT_MODELS_CONFIG, {
        roles: { [ROLE_OF[setup.reviewer]]: setup.model },
        budget: { perRunTokens: 50_000_000 },
        local: { maxCallsPerRun: 1_000 },
      });
      reg = registryFromConfig(ctx.settings, parseModelsConfig(merged), ctx.print);
      registries.set(setup.name, reg);
    }
    return reg;
  };
  const diffs = new Map<string, string>();
  const diffFor = async (c: BenchCase) => {
    if (!diffs.has(c.id)) diffs.set(c.id, await diffBetween(repo, c.base, c.reviewedCommit));
    return diffs.get(c.id)!;
  };
  const checklistFor = (diff: string) => (checklist ? matchRules(checklist, parseUnifiedDiff(diff)) : []);
  const git = realGit(repo);
  const fullFor = async (c: BenchCase, diff: string): Promise<FullContext> => ({
    files: await changedFiles(git, c.reviewedCommit, diff),
    ...(c.ci ? { ci: c.ci } : {}),
    tools: repoTools(git, c.reviewedCommit),
  });

  const dir = join(stateDir(ctx.settings), 'benchmarks');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const resultsFile = join(dir, `${label}.jsonl`);
  const done = await readResults(resultsFile);
  const key = (setup: string, caseId: string) => `${setup}\u0000${caseId}`;
  const seen = new Set(done.map((r) => key(r.setup, r.caseId)));

  // One setup at a time, every case, so local models swap once per setup, not once per case.
  try {
    for (const setup of setups) {
      for (const c of cases) {
        if (seen.has(key(setup.name, c.id))) continue;
        const r = await runCase({ registryFor, diffFor, checklistFor, fullFor }, setup, c);
        await appendFile(resultsFile, JSON.stringify(r) + '\n', { mode: 0o600 });
        done.push(r);
        ctx.print(`${setup.name} ${c.id}: ${r.status}, caught ${r.caught}/${r.expected}, ${r.findings} finding(s), ${(r.ms / 1000).toFixed(0)} s${r.note ? ` (${r.note})` : ''}`);
      }
    }
  } finally {
    for (const reg of registries.values()) await reg.finish().catch(() => undefined);
  }

  const rows = summarize(done, cases);
  await writeFile(join(dir, `${label}.md`), summaryMarkdown(label, rows), { mode: 0o600 });
  ctx.print(summaryMarkdown(label, rows));
  ctx.print(`Results: ${resultsFile} (one line per setup and case; rerun to resume).`);
  return 0;
}

export const BENCHMARK_GRAPH: GraphEntry = {
  description: 'Replay benchmark: run reviewer setups on past changes with known problems, and grade them',
  run: runBenchmarkCommand,
};
