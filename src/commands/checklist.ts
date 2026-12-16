import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';

import { parseUnifiedDiff } from '../checklist/diff.js';
import { CHECKLIST_FILE, loadChecklist, matchRules, verifyChecklist } from '../checklist/rules.js';

const run = promisify(execFile);

export interface ChecklistOptions {
  repo: string;
  /** Compare HEAD with this ref (merge-base diff, as a PR shows it). Defaults to the checklist's `base`. */
  base?: string;
  /** Read the diff from this file instead of git; "-" reads stdin. */
  diffFile?: string;
  json?: boolean;
}

export interface ChecklistDeps {
  gitDiff: (repo: string, base: string) => Promise<string>;
  readText: (path: string) => Promise<string>;
}

/** A ref that can't be read as a git option or a range of its own. */
export function assertSafeRef(ref: string): void {
  if (!/^[A-Za-z0-9_][A-Za-z0-9_./^~@-]*$/.test(ref) || ref.includes('..')) {
    throw new Error(`Not a usable base ref: "${ref}"`);
  }
}

export const realChecklistDeps: ChecklistDeps = {
  // execFile, not a shell, and the ref is checked and placed after --end-of-options, so neither
  // the command line nor a repo's checklist file can pass git an option. The prefixes and
  // --no-ext-diff pin the output format against the user's git config (noprefix, an external diff).
  gitDiff: async (repo, base) => {
    assertSafeRef(base);
    const args = ['-C', repo, 'diff', '--no-color', '--no-ext-diff', '--src-prefix=a/', '--dst-prefix=b/', '--find-renames', '--end-of-options', `${base}...HEAD`];
    return (await run('git', args, { maxBuffer: 64 * 1024 * 1024 })).stdout;
  },
  readText: async (path) => (path === '-' ? readStdin() : readFile(path, 'utf8')),
};

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

/** Prints the rules a change touches. Returns the exit code. */
export async function checklist(opts: ChecklistOptions, deps: ChecklistDeps, print: (line: string) => void): Promise<number> {
  const cl = await loadChecklist(opts.repo);
  const diff = opts.diffFile ? await deps.readText(opts.diffFile) : await deps.gitDiff(opts.repo, opts.base ?? cl.base);
  const files = parseUnifiedDiff(diff);
  const matches = matchRules(cl, files);
  if (opts.json) {
    print(JSON.stringify({ files: files.length, matches }, null, 2));
    return 0;
  }
  print(`${files.length} file(s) changed; ${matches.length} checklist rule(s) apply.`);
  for (const m of matches) {
    print(`- ${m.id}: ${m.title} (${m.ref})`);
    for (const r of m.reasons) print(`    ${r}`);
  }
  return 0;
}

/** Runs the checklist's own examples. Returns 1 if any fails. */
export async function checklistVerify(repo: string, print: (line: string) => void): Promise<number> {
  const cl = await loadChecklist(repo);
  const results = verifyChecklist(cl);
  if (results.length === 0) {
    print(`${CHECKLIST_FILE} has no examples to verify.`);
    return 1;
  }
  for (const r of results) {
    print(`${r.ok ? 'ok  ' : 'FAIL'}  ${r.name}`);
    if (r.missing.length) print(`      did not fire: ${r.missing.join(', ')}`);
    if (r.unexpected.length) print(`      fired but should not: ${r.unexpected.join(', ')}`);
  }
  const failed = results.filter((r) => !r.ok).length;
  print(failed ? `${failed} of ${results.length} example(s) failed.` : `All ${results.length} examples pass (${cl.rules.length} rules).`);
  return failed ? 1 : 0;
}
