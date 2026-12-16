/** One file in a unified diff (`git diff` output). */
export interface ChangedFile {
  /** The file's path after the change (its old path when deleted). */
  path: string;
  /** The path before a rename. */
  oldPath?: string;
  status: 'added' | 'modified' | 'deleted' | 'renamed';
  /** Lines the change adds, with their line numbers in the new file. */
  addedLines: Array<{ line: number; text: string }>;
}

const HUNK = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

/**
 * Undoes git's C-style quoting of a path ("caf\303\251.js" becomes "café.js"): octal escapes are
 * UTF-8 bytes; \t, \n, \", \\ are the usual escapes.
 */
export function unquoteGitPath(s: string): string {
  if (!(s.startsWith('"') && s.endsWith('"'))) return s;
  const body = s.slice(1, -1);
  const bytes: number[] = [];
  const simple: Record<string, number> = { n: 10, t: 9, r: 13, '"': 34, '\\': 92, a: 7, b: 8, f: 12, v: 11 };
  for (let i = 0; i < body.length; i++) {
    const c = body[i]!;
    if (c !== '\\') {
      bytes.push(...Buffer.from(c, 'utf8'));
      continue;
    }
    const next = body[i + 1] ?? '';
    if (/[0-7]/.test(next)) {
      bytes.push(parseInt(body.slice(i + 1, i + 4), 8));
      i += 3;
    } else {
      bytes.push(simple[next] ?? next.charCodeAt(0));
      i += 1;
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

/** The path in a `--- a/x` or `+++ b/x` line (quoted or not), or null for /dev/null. */
function headerPath(rest: string, prefix: 'a/' | 'b/'): string | null {
  if (rest === '/dev/null') return null;
  const p = unquoteGitPath(rest.replace(/\t.*$/, ''));
  return p.startsWith(prefix) ? p.slice(2) : p;
}

/** The two paths in a `diff --git` line. Unambiguous when quoted; otherwise split at " b/". */
function gitHeaderPaths(rest: string): [string, string] | null {
  const quoted = /^("(?:[^"\\]|\\.)*"|\S+) ("(?:[^"\\]|\\.)*"|.+)$/.exec(rest);
  if (rest.startsWith('"') || rest.endsWith('"')) {
    if (!quoted) return null;
    const a = unquoteGitPath(quoted[1]!);
    const b = unquoteGitPath(quoted[2]!);
    return [a.replace(/^a\//, ''), b.replace(/^b\//, '')];
  }
  // Unquoted: "a/<old> b/<new>". With identical paths, split in the middle; else at the last " b/".
  const half = (rest.length - 1) / 2;
  if (Number.isInteger(half) && rest.slice(2, half) === rest.slice(half + 3) && rest.startsWith('a/') && rest.slice(half + 1, half + 3) === 'b/') {
    return [rest.slice(2, half), rest.slice(half + 3)];
  }
  const at = rest.lastIndexOf(' b/');
  if (!rest.startsWith('a/') || at === -1) return null;
  return [rest.slice(2, at), rest.slice(at + 3)];
}

/**
 * Parses `git diff` output into the files it touches and the lines it adds. Paths come from the
 * `---`/`+++` lines when there are any (exact even with spaces), else from the `diff --git` line
 * or the rename lines; quoted paths are unquoted. Binary files and mode-only changes appear with
 * no added lines. Expects git's default a/ and b/ prefixes (the checklist command asks for them).
 */
export function parseUnifiedDiff(text: string): ChangedFile[] {
  const files: ChangedFile[] = [];
  let file: ChangedFile | undefined;
  let newLine = 0;
  let inHunk = false;

  for (const raw of text.split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    // A line starting "diff " at column 0 is always a new file's header: hunk content lines
    // start with a space, "+", "-" or "\".
    if (line.startsWith('diff --git ')) {
      inHunk = false;
      const paths = gitHeaderPaths(line.slice('diff --git '.length));
      file = { path: paths?.[1] ?? '', status: 'modified', addedLines: [] };
      if (paths && paths[0] !== paths[1]) {
        file.oldPath = paths[0];
        file.status = 'renamed';
      }
      files.push(file);
      continue;
    }
    if (!file) continue;
    if (!inHunk) {
      if (line.startsWith('new file mode')) file.status = 'added';
      else if (line.startsWith('deleted file mode')) file.status = 'deleted';
      else if (line.startsWith('rename from ')) {
        file.oldPath = unquoteGitPath(line.slice('rename from '.length));
        file.status = 'renamed';
      } else if (line.startsWith('rename to ')) file.path = unquoteGitPath(line.slice('rename to '.length));
      else if (line.startsWith('--- ')) {
        const p = headerPath(line.slice(4), 'a/');
        if (p !== null && file.status === 'deleted') file.path = p;
        if (p !== null && file.status === 'renamed') file.oldPath = p;
      } else if (line.startsWith('+++ ')) {
        const p = headerPath(line.slice(4), 'b/');
        if (p !== null) file.path = p;
      }
    }
    const hunk = HUNK.exec(line);
    if (hunk) {
      newLine = Number(hunk[1]);
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith('+')) {
      file.addedLines.push({ line: newLine, text: line.slice(1) });
      newLine += 1;
    } else if (line.startsWith(' ')) {
      newLine += 1;
    }
    // '-' lines and '\ No newline at end of file' don't advance the new file's line count.
  }
  return files.filter((f) => f.path !== '');
}
