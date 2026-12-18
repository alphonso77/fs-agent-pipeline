import { strict as assert } from 'node:assert';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { describe, it } from 'node:test';

import { type CheckDeps, runChecks } from '../src/checks.js';
import { scanSource, undeclared } from '../src/needs.js';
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

  it('ignores writes to a child environment, comments, and commands given by the caller', () => {
    const src = [
      'env.ANTHROPIC_BASE_URL = this.opts.baseUrl;',
      'delete env.ANTHROPIC_AUTH_TOKEN;',
      "// settings.IN_A_COMMENT and execFile('commented')",
      'await exec(grader, args);',
      'if (env.MODE === "x") run();',
    ].join('\n');
    assert.deepEqual(scanSource('src/y.ts', src).map((f) => f.name), ['MODE']);
  });
});
