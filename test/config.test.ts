import { strict as assert } from 'node:assert';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { configLocation, loadSettings, parseEnvFile } from '../src/config.js';

describe('parseEnvFile', () => {
  it('reads KEY=VALUE lines, skipping blanks and comments', () => {
    assert.deepEqual(parseEnvFile('# note\n\nA=1\nB = two \n'), { A: '1', B: 'two' });
  });

  it('strips matching quotes and an export prefix, and keeps = inside values', () => {
    assert.deepEqual(parseEnvFile(`export A="x=y"\nB='z'\nC="unterminated`), { A: 'x=y', B: 'z', C: '"unterminated' });
  });

  it('ignores lines without a key', () => {
    assert.deepEqual(parseEnvFile('=nokey\njunk\n'), {});
  });
});

describe('configLocation', () => {
  it('uses FSA_CONFIG_DIR and the default profile', () => {
    const loc = configLocation({ FSA_CONFIG_DIR: '/cfg' });
    assert.equal(loc.profile, 'studio');
    assert.equal(loc.file, join('/cfg', 'studio.env'));
  });

  it('lets the flag win over FSA_PROFILE', () => {
    assert.equal(configLocation({ FSA_CONFIG_DIR: '/cfg', FSA_PROFILE: 'a' }, 'b').profile, 'b');
  });

  it('rejects a profile name that could escape the directory', () => {
    assert.throws(() => configLocation({ FSA_CONFIG_DIR: '/cfg' }, '../x'), /Profile names/);
  });
});

describe('loadSettings', () => {
  it('lets the shell environment override the file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fsa-'));
    await writeFile(join(dir, 'studio.env'), 'A=file\nB=file\n');
    const loc = configLocation({ FSA_CONFIG_DIR: dir });
    const { settings, fileFound } = await loadSettings(loc, { B: 'shell' });
    assert.equal(fileFound, true);
    assert.equal(settings.A, 'file');
    assert.equal(settings.B, 'shell');
  });

  it('works with no file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fsa-'));
    const { settings, fileFound } = await loadSettings(configLocation({ FSA_CONFIG_DIR: dir }), { A: '1' });
    assert.equal(fileFound, false);
    assert.equal(settings.A, '1');
  });
});
