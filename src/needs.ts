/**
 * Finds what source code needs from a machine, without running it: the settings it reads and the
 * outside commands it starts. test/needs.test.ts compares this with the declarations in
 * src/profiles.ts, so a new need without a declaration (and so without a doctor check) fails.
 */

export interface FoundNeed {
  kind: 'setting' | 'command';
  name: string;
  file: string;
  line: number;
}

// settings.FOO or settings['FOO']: a read of the merged settings.
const SETTING_READ = /\bsettings(?:\.|\[['"])([A-Z][A-Z0-9_]*)/g;
// env.FOO read from the process environment (not a write such as `env.FOO = x` or `delete env.FOO`).
const ENV_READ = /(?<!delete\s)\benv\.([A-Z][A-Z0-9_]*)\b(?!\s*=(?!=))/g;
// exec('cmd'…), execFile('cmd'…), spawn('cmd'…), this.spawn('cmd'…): a named outside command.
const COMMAND_RUN = /\b(?:exec|execFile|execFileSync|spawn|spawnSync|this\.spawn)\(\s*['"]([A-Za-z0-9._-]+)['"]/g;

export function scanSource(file: string, text: string): FoundNeed[] {
  const found: FoundNeed[] = [];
  const lines = text.split('\n');
  lines.forEach((line, i) => {
    if (/^\s*(?:\/\/|\*|\/\*)/.test(line)) return; // comments
    for (const [re, kind] of [
      [SETTING_READ, 'setting'],
      [ENV_READ, 'setting'],
      [COMMAND_RUN, 'command'],
    ] as const) {
      re.lastIndex = 0;
      for (const m of line.matchAll(re)) found.push({ kind, name: m[1]!, file, line: i + 1 });
    }
  });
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
