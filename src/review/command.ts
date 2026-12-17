import { execFile } from 'node:child_process';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { parseArgs } from 'node:util';

import { parseUnifiedDiff } from '../checklist/diff.js';
import { CHECKLIST_FILE, loadChecklist, matchRules, type RuleMatch } from '../checklist/rules.js';
import { assertSafeRef, realChecklistDeps } from '../commands/checklist.js';
import type { GraphContext, GraphEntry } from '../commands/run.js';
import { createRegistry, stateDir } from '../models/index.js';
import { triageCi } from '../ci/command.js';
import { buildFullContext } from './context.js';
import { runReview, type ReviewResult } from './graph.js';
import { realGit } from './repo-tools.js';

const exec = promisify(execFile);

/** The full text of `path` at `ref`, or null (deleted, too large, or not a plain repo path). */
async function fileAt(repo: string, ref: string, path: string): Promise<string | null> {
  if (path.startsWith('-') || path.startsWith('/') || path.split('/').includes('..')) return null;
  try {
    const { stdout } = await exec('git', ['-C', repo, 'show', '--no-ext-diff', `${ref}:${path}`], { maxBuffer: 8 * 1024 * 1024 });
    return stdout;
  } catch {
    return null;
  }
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

const VERDICT_TEXT: Record<ReviewResult['verdict'], string> = {
  approve: 'approve',
  changes_requested: 'changes requested',
  no_verdict: 'no verdict (the review was incomplete; any findings are kept unjudged)',
};

export function reviewMarkdown(label: string, r: ReviewResult): string {
  const lines = [
    `# Shadow review: ${label}`,
    '',
    `**Verdict:** ${VERDICT_TEXT[r.verdict]}`,
    '',
    `Confirmed findings: ${r.confirmed.length} (${r.agreement.multiReviewer} raised by more than one reviewer); dropped by the judge: ${r.dropped.length}.`,
    '',
  ];
  for (const f of r.confirmed) {
    lines.push(`- **${f.severity}** \`${f.file}:${f.line}\` (${f.raisedBy.join(', ')}): ${f.problem}`, `  - Failing case: ${f.failingCase}`, `  - Judge: ${f.judgeReason}`);
  }
  if (r.dropped.length) {
    lines.push('', r.verdict === 'no_verdict' ? '## Unjudged findings' : '## Dropped by the judge', '');
    for (const f of r.dropped) lines.push(`- (${f.reviewer}, ${f.severity}) \`${f.file}:${f.line}\`: ${f.problem} (judge: ${f.judgeReason})`);
  }
  if (r.notes.length) lines.push('', '## Notes', '', ...r.notes.map((n) => `- ${n}`));
  const cost = r.calls.reduce((s, c) => s + c.costUsd, 0);
  lines.push('', '## Model calls', '', ...r.calls.map((c) => `- ${c.step}: ${c.model} (${c.provider}), ${c.inputTokens} in / ${c.outputTokens} out, $${c.costUsd.toFixed(4)}, ${c.finish}`), '', `Total cost: $${cost.toFixed(4)}`);
  return lines.join('\n') + '\n';
}

async function runReviewCommand(args: string[], ctx: GraphContext): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      repo: { type: 'string' },
      base: { type: 'string' },
      story: { type: 'string' },
      label: { type: 'string' },
      diff: { type: 'string' },
      /** With --diff: the ref holding the code after the change, for the reviewer and judge to read. */
      head: { type: 'string' },
      /** A file holding the CI result for the change (e.g. a failing step and its log), for the reviewer. */
      ci: { type: 'string' },
      /** A CI run of the change: triaged by the local model (FS-533) and given to the reviewer. */
      'ci-run': { type: 'string' },
    },
  });
  const repo = values.repo ?? process.cwd();

  let checklist: RuleMatch[] = [];
  let base = values.base;
  const diff = values.diff === '-' ? await readStdin() : values.diff ? await readFile(values.diff, 'utf8') : undefined;
  const hasChecklist = await access(join(repo, CHECKLIST_FILE)).then(() => true, () => false);
  const cl = hasChecklist ? await loadChecklist(repo) : undefined;
  base ??= cl?.base ?? 'origin/main';
  const diffText = diff ?? (await realChecklistDeps.gitDiff(repo, base));
  if (!diffText.trim()) {
    ctx.print('The diff is empty; nothing to review.');
    return 1;
  }
  if (cl) checklist = matchRules(cl, parseUnifiedDiff(diffText));
  const story = values.story ? await readFile(values.story, 'utf8') : undefined;

  const registry = await createRegistry(ctx.settings, ctx.configDir, ctx.print);
  ctx.print(`Reviewing ${parseUnifiedDiff(diffText).length} file(s); ${checklist.length} checklist rule(s) apply.`);
  // The judge reads files as they are after the change: HEAD for a git diff, or --head with --diff.
  // A diff from a file with no --head gives the judge the diff alone, rather than unrelated text.
  const head = values.diff ? values.head : 'HEAD';
  if (head) assertSafeRef(head);
  if (values.diff && !head) ctx.print('note: no --head given, so the judge sees the diff without the full files.');
  // The correctness reviewer gets the full context (ADR-0012) when the code after the change is in
  // the repository: the changed files and read-only tools, pinned to that commit, and the CI result.
  if (values.ci && values['ci-run']) {
    ctx.print('Give --ci or --ci-run, not both.');
    return 2;
  }
  let ci = values.ci ? await readFile(values.ci, 'utf8') : undefined;
  if (values['ci-run']) {
    const t = await triageCi(ctx, { repo, runId: values['ci-run'] });
    ci = t.text;
    ctx.print(`CI ${t.outcome}${t.outcome === 'failed' ? (t.usedModel ? ', triaged by the local model' : ` (no local-model triage: ${t.note})`) : ''}.`);
  }
  let full;
  if (head) {
    const git = realGit(repo);
    const commit = (await git(['rev-parse', '--verify', '--end-of-options', `${head}^{commit}`])).trim();
    full = await buildFullContext(git, commit, diffText, ci);
    if (!values.diff && (await git(['status', '--porcelain', '--untracked-files=no'])).trim()) {
      ctx.print('note: the working tree has uncommitted changes; the reviewer reads files as committed at HEAD.');
    }
  }
  const result = await runReview(
    { registry, readFile: async (p) => (head ? fileAt(repo, head, p) : null) },
    { diff: diffText, story, checklist, ...(full ? { full } : {}) },
  );

  const label = (values.label ?? 'review').replace(/[^A-Za-z0-9._-]+/g, '-');
  const dir = join(stateDir(ctx.settings), 'reviews');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const base_ = join(dir, `${label}-${stamp}`);
  await writeFile(`${base_}.json`, JSON.stringify({ label, base, checklist, ...result }, null, 2) + '\n', { mode: 0o600 });
  await writeFile(`${base_}.md`, reviewMarkdown(label, result), { mode: 0o600 });

  ctx.print(`Verdict: ${VERDICT_TEXT[result.verdict]} (${result.confirmed.length} confirmed, ${result.dropped.length} dropped).`);
  for (const n of result.notes) ctx.print(`  note: ${n}`);
  ctx.print(`Written to ${base_}.md and .json (shadow mode: nothing posted).`);
  return 0;
}

export const REVIEW_GRAPH: GraphEntry = {
  description: 'Shadow review of a change: a correctness reviewer with full context, a judge, a verdict rule; writes the result to a file',
  run: runReviewCommand,
};
