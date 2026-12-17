import { parseUnifiedDiff } from '../checklist/diff.js';
import type { FullContext } from './graph.js';
import { repoTools, type GitRunner } from './repo-tools.js';

/** Total file text a reviewer is handed up front; the rest it can read with its tools. */
export const MAX_FULL_FILE_CHARS = 200_000;

/** Full text of the files a diff changes, at `commit`: deleted and binary files left out. */
export async function changedFiles(git: GitRunner, commit: string, diff: string): Promise<Array<{ path: string; content: string }>> {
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

/**
 * What a correctness reviewer gets besides the diff (ADR-0012): the changed files and read-only
 * repository tools, both at `commit` (the code after the change), and the CI result when known.
 */
export async function buildFullContext(git: GitRunner, commit: string, diff: string, ci?: string): Promise<FullContext> {
  return { files: await changedFiles(git, commit, diff), ...(ci ? { ci } : {}), tools: repoTools(git, commit) };
}
