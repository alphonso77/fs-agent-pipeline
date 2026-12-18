import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import { type CheckDeps, checkAnthropicKey, checkAuditDb, checkNode, checkOllama, runChecks } from '../src/checks.js';
import { getProfile } from '../src/profiles.js';

function deps(over: Partial<CheckDeps> = {}): CheckDeps {
  return {
    nodeVersion: '24.1.0',
    canConnect: async () => true,
    fetch: (async () => new Response(JSON.stringify({ models: [{ name: 'm1' }] }), { status: 200 })) as typeof fetch,
    commandPath: async (name) => `/usr/bin/${name}`,
    ...over,
  };
}

describe('checkNode', () => {
  it('passes on 22 and later, fails before', () => {
    assert.equal(checkNode(deps({ nodeVersion: '22.0.0' })).status, 'pass');
    assert.equal(checkNode(deps({ nodeVersion: '20.11.1' })).status, 'fail');
  });
});

describe('checkOllama', () => {
  it('passes when the loopback server lists models', async () => {
    const r = await checkOllama({}, deps());
    assert.equal(r.status, 'pass');
    assert.match(r.detail, /1 model/);
  });

  it('fails clearly when nothing answers', async () => {
    const r = await checkOllama({}, deps({ fetch: (async () => { throw new Error('ECONNREFUSED'); }) as typeof fetch }));
    assert.equal(r.status, 'fail');
    assert.match(r.detail, /is Ollama running/);
  });

  it('refuses a non-loopback address without calling it', async () => {
    let called = false;
    const r = await checkOllama({ OLLAMA_URL: 'http://10.0.0.5:11434' }, deps({ fetch: (async () => { called = true; return new Response('{}'); }) as typeof fetch }));
    assert.equal(r.status, 'fail');
    assert.match(r.detail, /loopback/);
    assert.equal(called, false);
  });

  it('warns when no models are installed', async () => {
    const r = await checkOllama({}, deps({ fetch: (async () => new Response('{"models":[]}')) as typeof fetch }));
    assert.equal(r.status, 'warn');
  });
});

describe('checkAnthropicKey', () => {
  it('fails when missing or malformed, and never echoes the key', () => {
    assert.equal(checkAnthropicKey({}).status, 'fail');
    const bad = checkAnthropicKey({ ANTHROPIC_API_KEY: 'secret-value' });
    assert.equal(bad.status, 'fail');
    assert.doesNotMatch(bad.detail, /secret-value/);
    const good = checkAnthropicKey({ ANTHROPIC_API_KEY: 'sk-ant-abc123' });
    assert.equal(good.status, 'pass');
    assert.doesNotMatch(good.detail, /abc123/);
  });
});

describe('checkAuditDb', () => {
  it('warns when optional and unset, fails when required and unset', async () => {
    assert.equal((await checkAuditDb({}, false, deps())).status, 'warn');
    assert.equal((await checkAuditDb({}, true, deps())).status, 'fail');
  });

  it('checks the port without showing the password', async () => {
    let target = '';
    const r = await checkAuditDb({ FSA_AUDIT_DATABASE_URL: 'postgres://u:pw123@127.0.0.1:5433/audit' }, false, deps({
      canConnect: async (h, p) => { target = `${h}:${p}`; return false; },
    }));
    assert.equal(target, '127.0.0.1:5433');
    assert.equal(r.status, 'fail');
    assert.doesNotMatch(r.detail, /pw123/);
  });
});

describe('runChecks for the studio profile', () => {
  it('fails when the key is missing even if Ollama is up', async () => {
    const results = await runChecks(getProfile('studio'), {}, deps());
    assert.deepEqual(results.map((r) => [r.name, r.status]), [
      ['Node.js', 'pass'],
      ['Ollama', 'pass'],
      ['Claude API key', 'fail'],
      ['Audit log database', 'warn'],
      ['Command: git', 'pass'],
      ['Command: gh', 'pass'],
      ['Command: claude', 'pass'],
    ]);
  });

  it('fails on a missing required command and warns on a missing optional one, saying what it is for', async () => {
    const results = await runChecks(getProfile('studio'), { ANTHROPIC_API_KEY: 'sk-ant-x' }, deps({ commandPath: async () => null }));
    const byName = Object.fromEntries(results.map((r) => [r.name, r]));
    assert.equal(byName['Command: git']!.status, 'fail');
    assert.equal(byName['Command: gh']!.status, 'warn');
    assert.match(byName['Command: gh']!.detail, /not found on the PATH\. Reads CI runs for triage/);
  });
});
