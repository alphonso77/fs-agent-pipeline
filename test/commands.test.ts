import { strict as assert } from 'node:assert';
import { chmod, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { configLocation } from '../src/config.js';
import { getProfile } from '../src/profiles.js';
import type { CheckDeps } from '../src/checks.js';
import { doctor } from '../src/commands/doctor.js';
import { install } from '../src/commands/install.js';
import { type GraphEntry, run } from '../src/commands/run.js';
import { main } from '../src/cli.js';

const upDeps: CheckDeps = {
  nodeVersion: '24.0.0',
  canConnect: async () => true,
  fetch: (async () => new Response('{"models":[{"name":"m"}]}')) as typeof fetch,
};

function collect(): { lines: string[]; print: (l: string) => void } {
  const lines: string[] = [];
  return { lines, print: (l) => lines.push(l) };
}

describe('install', () => {
  it('writes a private template once and never overwrites it', async () => {
    const dir = join(await mkdtemp(join(tmpdir(), 'fsa-')), 'nested');
    const loc = configLocation({ FSA_CONFIG_DIR: dir });
    const out = collect();
    assert.equal(await install(getProfile('studio'), loc, out.print), 0);
    const text = await readFile(loc.file, 'utf8');
    assert.match(text, /^ANTHROPIC_API_KEY=$/m);
    assert.equal((await stat(loc.file)).mode & 0o777, 0o600);
    assert.equal((await stat(dir)).mode & 0o777, 0o700);

    await writeFile(loc.file, 'ANTHROPIC_API_KEY=kept\n');
    await install(getProfile('studio'), loc, out.print);
    assert.equal(await readFile(loc.file, 'utf8'), 'ANTHROPIC_API_KEY=kept\n');
    assert.match(out.lines.at(-1) ?? '', /already exists/);
  });
});

describe('install with an existing directory', () => {
  it('leaves its mode alone and warns when others can read it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fsa-'));
    await chmod(dir, 0o755);
    const out = collect();
    await install(getProfile('studio'), configLocation({ FSA_CONFIG_DIR: dir }), out.print);
    assert.equal((await stat(dir)).mode & 0o777, 0o755);
    assert.ok(out.lines.some((l) => l.startsWith('Warning:')));
  });
});

describe('doctor', () => {
  it('exits 0 when everything required passes', async () => {
    const loc = configLocation({ FSA_CONFIG_DIR: '/none' });
    const out = collect();
    const code = await doctor(getProfile('studio'), loc, { ANTHROPIC_API_KEY: 'sk-ant-x' }, true, upDeps, out.print);
    assert.equal(code, 0);
    assert.match(out.lines.at(-1) ?? '', /All required checks passed/);
  });

  it('exits 1 and names the failure when Ollama is down', async () => {
    const loc = configLocation({ FSA_CONFIG_DIR: '/none' });
    const out = collect();
    const down = { ...upDeps, fetch: (async () => { throw new Error('down'); }) as typeof fetch };
    const code = await doctor(getProfile('studio'), loc, { ANTHROPIC_API_KEY: 'sk-ant-x' }, false, down, out.print);
    assert.equal(code, 1);
    assert.ok(out.lines.some((l) => l.includes('FAIL') && l.includes('Ollama')));
    assert.ok(out.lines.some((l) => l.includes('fsa install')));
  });
});

describe('run', () => {
  it('lists graphs, refuses an unknown one, and runs a known one', async () => {
    const out = collect();
    assert.equal(await run(undefined, [], {}, out.print, {}), 0);
    assert.match(out.lines.join('\n'), /No graphs/);
    assert.equal(await run('nope', [], {}, out.print, {}), 1);
    const graphs: Record<string, GraphEntry> = { hello: { description: 'test', run: async (args) => (args[0] === 'ok' ? 0 : 3) } };
    assert.equal(await run('hello', ['ok'], {}, out.print, graphs), 0);
  });
});

describe('main', () => {
  it('prints usage and exits 2 with no command, 0 with --help', async () => {
    const out = collect();
    assert.equal(await main([], out.print), 2);
    assert.equal(await main(['--help'], out.print), 0);
    assert.match(out.lines.join('\n'), /Usage: fsa/);
  });

  it('rejects an unknown command and an unknown profile', async () => {
    const out = collect();
    assert.equal(await main(['bogus'], out.print), 2);
    assert.equal(await main(['doctor', '--profile', 'nosuch'], out.print), 1);
    assert.match(out.lines.at(-1) ?? '', /Unknown profile/);
  });
});
