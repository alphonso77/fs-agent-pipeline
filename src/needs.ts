/**
 * Finds what source code needs from a machine, without running it: the settings it reads and the
 * outside commands it starts. test/needs.test.ts compares this with the declarations in
 * src/profiles.ts, so a new need without a declaration (and so without a doctor check) fails.
 *
 * It reads the common shapes, not every possible one: settings or env read with `.X`, `?.X` or
 * `['X']`, or destructured; commands named by a string or template literal (across lines) in a call
 * to exec/execFile/spawn, a promisified or renamed alias of them, or a constant holding the name. A
 * command built at run time is invisible to it, which is why a test also limits which files may
 * import node:child_process at all (see test/needs.test.ts).
 */

export interface FoundNeed {
  kind: 'setting' | 'command';
  name: string;
  file: string;
  line: number;
}

const NAME = '([A-Z][A-Z0-9_]*)';
const SOURCES = '(?:settings|env)';
// settings.X, settings?.X, settings['X'], env.X, env?.X, env?.["X"] (process.env included).
const READ = new RegExp(`\\b${SOURCES}(?:\\??\\.|\\??\\.?\\[\\s*['"\`])${NAME}\\b`, 'g');
// const { A, B: b, C = 'x' } = settings / env / something.env
const DESTRUCTURED = new RegExp(`\\{([^{}]*)\\}\\s*=\\s*(?:[\\w.]*\\.)?${SOURCES}\\b`, 'g');
const RUNNERS = ['exec', 'execFile', 'execFileSync', 'execSync', 'spawn', 'spawnSync', 'fork'];

/**
 * Blanks comments, keeping offsets (and so line numbers) as they were. Walks the text with a quote
 * state, so a comment marker inside a string or template literal ('src/*', "http://x") is left alone.
 * Regex literals aren't tracked: one holding a quote character can flip the quote state (rare, and
 * mostly a false positive, since the test then reports a need that isn't there).
 */
export function withoutComments(text: string): string {
  const out = text.split('');
  let quote: string | undefined; // ', " or ` while inside a literal
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quote) {
      if (c === '\\') i++; // skip the escaped character
      else if (c === quote) quote = undefined;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      quote = c;
      continue;
    }
    if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') out[i++] = ' ';
      i--;
    } else if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      const stop = end === -1 ? text.length : end + 2;
      for (; i < stop; i++) if (text[i] !== '\n') out[i] = ' ';
      i--;
    }
  }
  return out.join('');
}

const lineAt = (text: string, index: number) => text.slice(0, index).split('\n').length;

export function scanSource(file: string, raw: string): FoundNeed[] {
  const text = withoutComments(raw);
  const found: FoundNeed[] = [];
  const add = (kind: FoundNeed['kind'], name: string, index: number) => found.push({ kind, name, file, line: lineAt(text, index) });

  for (const m of text.matchAll(READ)) {
    const after = text.slice(m.index! + m[0].length);
    const before = text.slice(Math.max(0, m.index! - 7), m.index!);
    // A write to a child process's environment (env.X = ..., delete env.X) is not a read.
    if (/^\s*['"`]?\]?\s*=(?!=)/.test(after) || /delete\s*$/.test(before)) continue;
    add('setting', m[1]!, m.index!);
  }
  for (const m of text.matchAll(DESTRUCTURED)) {
    for (const part of m[1]!.split(',')) {
      const key = part.split(/[:=]/)[0]!.trim();
      if (/^[A-Z][A-Z0-9_]*$/.test(key)) add('setting', key, m.index!);
    }
  }

  // Names that run a command: the runners, `this.spawn`, and aliases such as
  // `const run = promisify(execFile)` or `import { spawn as sp }`.
  const callers = new Set(RUNNERS);
  for (const m of text.matchAll(/\b(?:const|let|var)\s+(\w+)\s*=\s*promisify\(\s*(\w+)\s*\)/g)) if (callers.has(m[2]!)) callers.add(m[1]!);
  for (const m of text.matchAll(/\b(\w+)\s+as\s+(\w+)/g)) if (callers.has(m[1]!)) callers.add(m[2]!);
  // Constants holding a command name: const TOOL = 'name';
  const constants = new Map<string, string>();
  for (const m of text.matchAll(/\bconst\s+(\w+)\s*=\s*(['"`])([A-Za-z0-9._-]+)\2\s*;/g)) constants.set(m[1]!, m[3]!);

  const callerAlt = [...callers].join('|');
  const call = new RegExp(`(?:\\bthis\\.spawn|(?<![.\\w])(?:${callerAlt}))\\(\\s*(?:(['"\`])([A-Za-z0-9._-]+)\\1|([A-Za-z_]\\w*)\\s*[,)])`, 'g');
  for (const m of text.matchAll(call)) {
    const name = m[2] ?? (m[3] ? constants.get(m[3]) : undefined);
    if (name) add('command', name, m.index!);
  }
  return found;
}

/** The needs found that nothing declares, with a message naming each and the rule. */
export function undeclared(found: FoundNeed[], settings: ReadonlySet<string>, commands: ReadonlySet<string>): string[] {
  return found
    .filter((f) => !(f.kind === 'setting' ? settings : commands).has(f.name))
    .map((f) =>
      f.kind === 'setting'
        ? `${f.file}:${f.line} reads setting ${f.name}, which src/profiles.ts doesn't declare. Add it to SETTING_KEYS with its fsa doctor check, or to ENV_OVERRIDES if it only overrides a default (CLAUDE.md, one tool per machine).`
        : `${f.file}:${f.line} runs the command ${f.name}, which src/profiles.ts doesn't declare. Add it to COMMANDS so fsa doctor checks it is installed (CLAUDE.md, one tool per machine).`,
    );
}
