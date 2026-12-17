import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { z } from 'zod';

import { assertSafeRef } from '../commands/checklist.js';
import type { ChatTool } from '../models/types.js';

const exec = promisify(execFile);

/** Runs git and returns stdout. Injected so tests don't need a repository. */
export type GitRunner = (args: string[]) => Promise<string>;

export function realGit(repo: string): GitRunner {
  return async (args) => (await exec('git', ['-C', repo, ...args], { maxBuffer: 64 * 1024 * 1024 })).stdout;
}

/** A repository path from a model: relative, inside the repository, no tricks. */
const repoPath = z
  .string()
  .min(1)
  .max(500)
  .refine((p) => !p.startsWith('/') && !p.startsWith('-') && !p.split('/').includes('..') && !p.includes('\0') && !p.includes(':'), 'a relative path inside the repository');

const readInput = z.strictObject({
  path: repoPath,
  startLine: z.number().int().positive().optional(),
  endLine: z.number().int().positive().optional(),
});
const grepInput = z.strictObject({
  pattern: z.string().min(1).max(300),
  pathGlob: repoPath.optional(),
});
const listInput = z.strictObject({ dir: z.union([repoPath, z.literal('')]).optional() });

const MAX_GREP_LINES = 200;
const MAX_LIST_ENTRIES = 500;

/**
 * Read-only tools over the repository as it was at one commit (the reviewed commit): read a file,
 * search the code, list a directory. They use `git show`, `git grep` and `git ls-tree` against that
 * commit, so nothing is checked out and the working tree is never touched.
 */
export function repoTools(git: GitRunner, commit: string): ChatTool[] {
  assertSafeRef(commit);
  return [
    {
      name: 'read_file',
      description: 'Read a file of the repository as of the change under review, with line numbers. Give startLine and endLine for part of a long file.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['path'],
        properties: {
          path: { type: 'string', description: 'Path from the repository root, e.g. src/services/a.ts' },
          startLine: { type: 'integer' },
          endLine: { type: 'integer' },
        },
      },
      run: async (raw) => {
        const input = readInput.parse(raw);
        let text: string;
        try {
          text = await git(['show', `${commit}:${input.path}`]);
        } catch {
          throw new Error(`No file ${input.path} at this commit`);
        }
        const lines = text.split('\n');
        const from = Math.max(1, input.startLine ?? 1);
        const to = Math.min(lines.length, input.endLine ?? lines.length);
        return lines
          .slice(from - 1, to)
          .map((l, i) => `${from + i}\t${l}`)
          .join('\n');
      },
    },
    {
      name: 'search_code',
      description: `Search the repository (as of the change) with a regular expression (git grep -E). Returns file:line:text, at most ${MAX_GREP_LINES} lines. Narrow it with pathGlob, e.g. 'src/**/*.ts'.`,
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['pattern'],
        properties: { pattern: { type: 'string' }, pathGlob: { type: 'string' } },
      },
      run: async (raw) => {
        const input = grepInput.parse(raw);
        const args = ['grep', '-n', '-I', '-E', '-e', input.pattern, commit, '--'];
        if (input.pathGlob) args.push(`:(glob)${input.pathGlob}`);
        let out: string;
        try {
          out = await git(args);
        } catch (err) {
          // git grep exits 1 when nothing matches.
          if ((err as { code?: number }).code === 1) return 'No matches.';
          throw new Error(`Search failed: ${(err as Error).message.split('\n')[0]}`);
        }
        const prefix = `${commit}:`;
        const lines = out.split('\n').filter(Boolean).map((l) => (l.startsWith(prefix) ? l.slice(prefix.length) : l));
        const shown = lines.slice(0, MAX_GREP_LINES).join('\n');
        return lines.length > MAX_GREP_LINES ? `${shown}\n[${lines.length - MAX_GREP_LINES} more matches; narrow the search]` : shown;
      },
    },
    {
      name: 'list_files',
      description: `List the files and folders in a directory of the repository (as of the change). Empty for the root.`,
      inputSchema: { type: 'object', additionalProperties: false, properties: { dir: { type: 'string' } } },
      run: async (raw) => {
        const input = listInput.parse(raw ?? {});
        const dir = input.dir ? input.dir.replace(/\/+$/, '') : '';
        let out: string;
        try {
          out = await git(['ls-tree', dir ? `${commit}:${dir}` : commit]);
        } catch {
          throw new Error(`No directory ${dir} at this commit`);
        }
        // "<mode> <type> <sha>\t<name>": folders get a trailing slash.
        const names = out
          .split('\n')
          .filter(Boolean)
          .map((l) => {
            const [meta, name] = l.split('\t');
            return meta?.split(' ')[1] === 'tree' ? `${name}/` : name!;
          });
        const shown = names.slice(0, MAX_LIST_ENTRIES).join('\n');
        return names.length > MAX_LIST_ENTRIES ? `${shown}\n[${names.length - MAX_LIST_ENTRIES} more]` : shown || '(empty)';
      },
    },
  ];
}
