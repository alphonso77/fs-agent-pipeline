import { strict as assert } from 'node:assert';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { describe, it } from 'node:test';

import { type CheckDeps, runChecks } from '../src/checks.js';
import { scanSource, undeclared, withoutComments } from '../src/needs.js';
import { COMMANDS, ENV_OVERRIDES, PROFILES, SETTING_KEYS } from '../src/profiles.js';

/*
 * The one-tool-per-machine rule, checked (CLAUDE.md): everything the code needs from a machine is
 * declared in src/profiles.ts, and everything declared has an fsa doctor check.
 */

const ROOT = join(import.meta.dirname, '..');

async function sourceFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...(await sourceFiles(p)));
    else if (e.name.endsWith('.ts')) out.push(p);
  }
  return out;
}

const declaredSettings = new Set([...SETTING_KEYS.map((s) => s.key), ...ENV_OVERRIDES.map((s) => s.key)]);
const declaredCommands = new Set(COMMANDS.map((c) => c.name));

const allUp: CheckDeps = {
  nodeVersion: '26.0.0',
  canConnect: async () => true,
  fetch: (async () => new Response('{"models":[{"name":"m"}]}')) as typeof fetch,
  commandPath: async (name) => `/usr/bin/${name}`,
};

describe('one tool per machine: needs are declared and checked', () => {
  it('every setting the code reads and every command it runs is declared in src/profiles.ts', async () => {
    const found = [];
    for (const file of await sourceFiles(join(ROOT, 'src'))) found.push(...scanSource(relative(ROOT, file), await readFile(file, 'utf8')));
    assert.ok(found.some((f) => f.kind === 'command' && f.name === 'git'), 'the scan finds the commands the code runs');
    assert.ok(found.some((f) => f.kind === 'setting' && f.name === 'OLLAMA_URL'), 'the scan finds the settings the code reads');
    const problems = undeclared(found, declaredSettings, declaredCommands);
    assert.deepEqual(problems, [], problems.join('\n'));
  });

  it('every declared setting and command has an fsa doctor check on the profiles that need it', async () => {
    for (const profile of Object.values(PROFILES)) {
      const names = new Set((await runChecks(profile, {}, allUp)).map((r) => r.name));
      for (const s of SETTING_KEYS) assert.ok(names.has(s.doctor), `${s.key}: doctor has no "${s.doctor}" check on the ${profile.name} profile`);
      for (const c of COMMANDS) {
        if (c.profiles[profile.name]) assert.ok(names.has(`Command: ${c.name}`), `${c.name}: doctor doesn't check it on the ${profile.name} profile`);
      }
    }
  });

  it('only the listed files start outside programs (a tripwire for what the scan cannot see)', async () => {
    // A new file here must have every command it runs declared in COMMANDS; add it on purpose.
    const ALLOWED = new Set([
      'src/benchmark/coding-command.ts',
      'src/benchmark/command.ts',
      'src/ci/command.ts',
      'src/commands/checklist.ts',
      'src/models/runner.ts',
      'src/review/command.ts',
      'src/review/repo-tools.ts',
    ]);
    const importers = [];
    for (const file of await sourceFiles(join(ROOT, 'src'))) {
      if (/from\s+['"](?:node:)?child_process['"]|require\(\s*['"](?:node:)?child_process['"]/.test(await readFile(file, 'utf8'))) importers.push(relative(ROOT, file));
    }
    const unexpected = importers.filter((f) => !ALLOWED.has(f));
    assert.deepEqual(unexpected, [], `${unexpected.join(', ')} imports node:child_process: declare every command it runs in COMMANDS (src/profiles.ts), then add it to this list.`);
  });

  it('a commands entry names only profiles that exist', () => {
    for (const c of COMMANDS) for (const p of Object.keys(c.profiles)) assert.ok(PROFILES[p], `${c.name} names unknown profile ${p}`);
  });
});

describe('the needs scanner', () => {
  it('finds settings reads and commands, and names each undeclared one with the rule', () => {
    const src = [
      "const url = settings.NEW_SERVICE_URL || 'x';",
      "const key = settings['OTHER_KEY'];",
      'const dir = env.SOME_DIR ?? home;',
      "await execFile('newtool', ['--version']);",
      "this.spawn('claude', args, opts);",
    ].join('\n');
    const found = scanSource('src/x.ts', src);
    assert.deepEqual(
      found.map((f) => `${f.kind}:${f.name}:${f.line}`),
      ['setting:NEW_SERVICE_URL:1', 'setting:OTHER_KEY:2', 'setting:SOME_DIR:3', 'command:newtool:4', 'command:claude:5'],
    );
    const problems = undeclared(found, new Set(['OTHER_KEY', 'SOME_DIR']), new Set(['claude']));
    assert.equal(problems.length, 2);
    assert.match(problems[0]!, /src\/x\.ts:1 reads setting NEW_SERVICE_URL.*one tool per machine/);
    assert.match(problems[1]!, /src\/x\.ts:4 runs the command newtool.*fsa doctor/);
  });

  it('reads the other common shapes: bracket, optional and destructured reads; calls over lines, template literals, aliases, constants', () => {
    const src = [
      "const a = process.env['BRACKET_KEY'];",
      'const b = opts.env?.OPTIONAL_KEY;',
      'const { DESTRUCT_URL, OTHER: o, WITH_DEFAULT = "x" } = settings;',
      'const { ENV_DIR: dir } = deps.env;',
      'await execFile(',
      "  'multiline-tool',",
      '  args,',
      ');',
      'execFile(`template-tool`, []);',
      'const run = promisify(execFile);',
      "await run('alias-tool', ['x']);",
      "const TOOL = 'constant-tool';",
      'spawn(TOOL, []);',
      "import { spawn as sp } from 'node:child_process';",
      "sp('renamed-tool', []);",
    ].join('\n');
    const found = scanSource('src/z.ts', src);
    const names = (kind: string) => found.filter((f) => f.kind === kind).map((f) => f.name);
    assert.deepEqual(names('setting'), ['BRACKET_KEY', 'OPTIONAL_KEY', 'DESTRUCT_URL', 'OTHER', 'WITH_DEFAULT', 'ENV_DIR']);
    assert.deepEqual(names('command'), ['multiline-tool', 'template-tool', 'alias-tool', 'constant-tool', 'renamed-tool']);
    assert.equal(found.find((f) => f.name === 'multiline-tool')!.line, 5, 'line numbers survive calls over several lines');
  });

  it('a comment marker inside a string does not hide the code after it', () => {
    const src = [
      "const globs = ['src/*', 'docs/*.md'];",
      'const url = "http://example.test/a";',
      "await execFile('newtool', globs);",
      'const u = settings.NEW_URL;',
      '/** a later doc comment */',
      "const t = `a // b ${'x'}`; spawn('after-template', []);",
    ].join('\n');
    assert.deepEqual(scanSource('src/q.ts', src).map((f) => `${f.kind}:${f.name}:${f.line}`), ['setting:NEW_URL:4', 'command:newtool:3', 'command:after-template:6']);
    assert.equal(withoutComments("a /* x */ b // y\nc 'd // e'"), "a         b     \nc 'd // e'");
  });

  it('ignores writes to a child environment, comments, and commands given by the caller', () => {
    const src = [
      'env.ANTHROPIC_BASE_URL = this.opts.baseUrl;',
      'delete env.ANTHROPIC_AUTH_TOKEN;',
      "// settings.IN_A_COMMENT and execFile('commented')",
      "/* env.BLOCK_COMMENT and spawn('blocked') */",
      "env['WRITTEN'] = 'x';",
      'await exec(grader, args);',
      'if (env.MODE === "x") run();',
    ].join('\n');
    assert.deepEqual(scanSource('src/y.ts', src).map((f) => f.name), ['MODE']);
  });
});
