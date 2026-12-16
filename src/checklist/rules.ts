import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { z } from 'zod';

import type { ChangedFile } from './diff.js';
import { describeConfigError } from '../models/config.js';

/**
 * A product repo's checklist: rules that map a change to the reviewer rules it touches (a gotcha,
 * an ADR, a docs-maintenance step). It lives in that repo, at `CHECKLIST_FILE`, so the engine
 * here stays generic. Each rule fires when any of its conditions holds; a condition holds when
 * every field it sets holds.
 */
export const CHECKLIST_FILE = 'agents/checklist.json';

const condition = z
  .strictObject({
    /** Any changed file (added, modified, renamed, or deleted) matches one of these globs. */
    paths: z.array(z.string().min(1)).min(1).optional(),
    /** Any added line matches this regular expression (in files matching `paths`, when set). */
    addedLine: z.string().min(1).optional(),
    /** Match `addedLine` ignoring case. */
    ignoreCase: z.boolean().default(false),
    /** Only these change kinds count, e.g. ["added"] for a new file. */
    status: z.array(z.enum(['added', 'modified', 'deleted', 'renamed'])).min(1).optional(),
  })
  .refine((c) => c.paths || c.addedLine, { message: 'a condition needs "paths" or "addedLine"' });

const rule = z.strictObject({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, 'ids are lowercase words joined by dashes'),
  title: z.string().min(1),
  /** Where the rule is written down, e.g. "docs/gotchas.md #25". */
  ref: z.string().min(1),
  when: z.array(condition).min(1),
});

const example = z.strictObject({
  /** What the example shows, for the verify report. */
  name: z.string().min(1),
  /** The changed files, as `path` or `path: added line text`, optionally prefixed `[added] `, `[deleted] ` or `[renamed] `. */
  changes: z.array(z.string().min(1)).min(1),
  /** Rule ids that must fire. */
  expect: z.array(z.string()).default([]),
  /** Rule ids that must not fire. */
  expectNot: z.array(z.string()).default([]),
}).refine((e) => e.expect.length + e.expectNot.length > 0, { message: 'an example needs "expect" or "expectNot"' });

export const checklistSchema = z.strictObject({
  /** The branch PRs are compared against when no base is given, e.g. "origin/development". */
  base: z
    .string()
    .regex(/^[A-Za-z0-9_][A-Za-z0-9_./^~@-]*$/, 'a branch or ref name, not an option')
    .refine((s) => !s.includes('..'), 'a single ref, not a range')
    .default('origin/main'),
  rules: z.array(rule).min(1),
  examples: z.array(example).default([]),
});

export type Checklist = z.infer<typeof checklistSchema>;
export type ChecklistRule = Checklist['rules'][number];

export interface RuleMatch {
  id: string;
  title: string;
  ref: string;
  /** Why it fired: the paths or added lines that matched (at most a few). */
  reasons: string[];
}

/** Globs: `**` crosses directories, `*` and `?` stay within one, `{a,b}` lists choices. */
export function globToRegExp(glob: string): RegExp {
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === '*') {
      if (glob[i + 1] === '*') {
        i++;
        if (glob[i + 1] === '/') {
          i++;
          out += '(?:.*/)?';
        } else {
          out += '.*';
        }
      } else {
        out += '[^/]*';
      }
    } else if (c === '?') out += '[^/]';
    else if (c === '{') {
      const end = glob.indexOf('}', i);
      if (end === -1) out += '\\{';
      else {
        // Each choice is a glob of its own, so {a*,b} means a-anything or b.
        out += `(?:${glob.slice(i + 1, end).split(',').map((g) => globToRegExp(g).source.slice(1, -1)).join('|')})`;
        i = end;
      }
    } else out += escape(c);
  }
  return new RegExp(`^${out}$`);
}

function escape(s: string): string {
  return s.replace(/[.+^$()|[\]\\]/g, '\\$&');
}

const MAX_REASONS = 3;
/** The longest stretch of one added line a pattern is tested on. */
export const MAX_LINE_CHARS = 2_000;

/** The rules a change touches, in the checklist's order, each with why it fired. */
export function matchRules(checklist: Checklist, files: ChangedFile[]): RuleMatch[] {
  const matches: RuleMatch[] = [];
  for (const r of checklist.rules) {
    const reasons: string[] = [];
    for (const c of r.when) {
      const globs = c.paths?.map(globToRegExp);
      const lineRe = c.addedLine ? new RegExp(c.addedLine, c.ignoreCase ? 'i' : '') : undefined;
      for (const f of files) {
        if (c.status && !c.status.includes(f.status)) continue;
        const pathHit = !globs || globs.some((g) => g.test(f.path) || (f.oldPath !== undefined && g.test(f.oldPath)));
        if (!pathHit) continue;
        if (!lineRe) {
          reasons.push(`${f.path} (${f.status})`);
          continue;
        }
        // Patterns come from a reviewed file but run on every added line: test at most the first
        // MAX_LINE_CHARS of a line, so a pattern that backtracks badly can't stall on a huge one.
        const hit = f.addedLines.find((l) => lineRe.test(l.text.length > MAX_LINE_CHARS ? l.text.slice(0, MAX_LINE_CHARS) : l.text));
        if (hit) reasons.push(`${f.path}:${hit.line} adds a line matching /${c.addedLine}/`);
      }
    }
    if (reasons.length) {
      const unique = [...new Set(reasons)];
      matches.push({ id: r.id, title: r.title, ref: r.ref, reasons: unique.slice(0, MAX_REASONS).concat(unique.length > MAX_REASONS ? [`and ${unique.length - MAX_REASONS} more`] : []) });
    }
  }
  return matches;
}

export async function loadChecklist(repoDir: string): Promise<Checklist> {
  const file = join(repoDir, CHECKLIST_FILE);
  let parsed: Checklist;
  try {
    parsed = checklistSchema.parse(JSON.parse(await readFile(file, 'utf8')));
  } catch (err) {
    if (err instanceof z.ZodError) throw new Error(`${CHECKLIST_FILE}: ${describeConfigError(err)}`);
    throw err;
  }
  const ids = parsed.rules.map((r) => r.id);
  const dup = ids.find((id, i) => ids.indexOf(id) !== i);
  if (dup) throw new Error(`${CHECKLIST_FILE}: rule id "${dup}" is used twice`);
  for (const r of parsed.rules) for (const c of r.when) if (c.addedLine) new RegExp(c.addedLine, c.ignoreCase ? 'i' : ''); // throws on a bad pattern
  return parsed;
}

/** Turns an example's changes (`path` or `path: added text`) into changed files. */
export function exampleFiles(changes: string[]): ChangedFile[] {
  const byPath = new Map<string, ChangedFile>();
  for (const c of changes) {
    // "[added] path", "[deleted] path" or "[renamed] path" set the change kind; plain is modified.
    const kind = /^\[(added|deleted|renamed|modified)\] /.exec(c);
    const rest = kind ? c.slice(kind[0].length) : c;
    const sep = rest.indexOf(': ');
    const path = sep === -1 ? rest : rest.slice(0, sep);
    const f = byPath.get(path) ?? { path, status: (kind?.[1] ?? 'modified') as ChangedFile['status'], addedLines: [] };
    if (sep !== -1) f.addedLines.push({ line: f.addedLines.length + 1, text: rest.slice(sep + 2) });
    byPath.set(path, f);
  }
  return [...byPath.values()];
}

export interface ExampleResult {
  name: string;
  ok: boolean;
  missing: string[];
  unexpected: string[];
}

/** Runs the checklist's own examples: each says which rules a change must, and must not, fire. */
export function verifyChecklist(checklist: Checklist): ExampleResult[] {
  const known = new Set(checklist.rules.map((r) => r.id));
  return checklist.examples.map((e) => {
    const fired = new Set(matchRules(checklist, exampleFiles(e.changes)).map((m) => m.id));
    const unknown = [...e.expect, ...e.expectNot].filter((id) => !known.has(id)).map((id) => `${id} (no such rule)`);
    const missing = e.expect.filter((id) => !fired.has(id) && known.has(id)).concat(unknown);
    const unexpected = e.expectNot.filter((id) => fired.has(id));
    return { name: e.name, ok: missing.length === 0 && unexpected.length === 0, missing, unexpected };
  });
}
