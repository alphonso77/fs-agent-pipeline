import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import { assertRunId, runInfo, type GhRunner } from '../src/ci/command.js';
import { MAX_EXTRACT_CHARS, extractFailures, parseLog } from '../src/ci/extract.js';
import { triageRun } from '../src/ci/triage.js';
import type { ChatModel, ChatRequest, ChatResult } from '../src/models/types.js';

/** A GitHub failed-step log: "<job>\t<step>\t<timestamp> <text>". */
const gh = (step: string, lines: string[]) => lines.map((l, i) => `build\t${step}\t2026-12-17T10:00:${String(i % 60).padStart(2, '0')}.1234567Z ${l}`).join('\n');

const MOCHA_LOG = gh('Unit tests', [
  '﻿##[group]Run npm test',
  '\u001b[36;1mnpm test\u001b[0m',
  '    ✔ reports a failing payment as failed',
  '    ✔ handles a thrown Error with 500',
  'app error: expected failure in a test {"stack":"Error: boom"}',
  '(node:123) [DEP0205] DeprecationWarning: something is deprecated',
  'Redis error: connect ECONNREFUSED 127.0.0.1:6379',
  'Redis error: connect ECONNREFUSED 127.0.0.1:6379',
  '  41 passing (2s)',
  '  1 failing',
  '',
  '  1) invoices',
  '       totals a refund:',
  '     AssertionError: expected 90 to equal 100',
  '      at Context.<anonymous> (test/invoices.test.ts:42:10)',
  '      at process.processImmediate (node:internal/timers:483:21)',
  '      at node_modules/mocha/lib/runner.js:1:1',
  '##[error]Process completed with exit code 1.',
]);

describe('CI log extract', () => {
  it('reads GitHub step logs: step names, no timestamps, no color codes', () => {
    const lines = parseLog(MOCHA_LOG);
    assert.equal(lines[1]!.step, 'Unit tests');
    assert.equal(lines[1]!.text, 'npm test');
    assert.equal(lines[0]!.text, '##[group]Run npm test');
  });

  it("keeps the test runner's failure section alone, without noise, passing tests or library frames", () => {
    const e = extractFailures(MOCHA_LOG);
    assert.deepEqual(e.steps, ['Unit tests']);
    assert.equal(e.foundFailureSection, true);
    assert.match(e.text, /== Step: Unit tests ==/);
    assert.match(e.text, /1 failing/);
    assert.match(e.text, /AssertionError: expected 90 to equal 100/);
    assert.match(e.text, /test\/invoices\.test\.ts:42:10/);
    // The connection errors here come before the failure section, so they are left out.
    for (const gone of [/✔/, /DeprecationWarning/, /ECONNREFUSED/, /node:internal/, /node_modules/, /expected failure in a test/]) assert.doesNotMatch(e.text, gone);
  });

  it('finds a type-check failure with no test section, and collapses repeats', () => {
    const log = gh('Typecheck', [
      '> tsc --noEmit',
      'src/a.ts(3,5): error TS2322: Type string is not assignable to type number.',
      'src/b.ts(9,1): error TS2304: Cannot find name foo.',
      'src/b.ts(10,1): error TS2304: Cannot find name foo.',
      'src/b.ts(11,1): error TS2304: Cannot find name foo.',
    ]);
    const e = extractFailures(log);
    assert.equal(e.foundFailureSection, true);
    assert.match(e.text, /src\/a\.ts\(3,5\): error TS2322/);
    assert.match(e.text, /repeated lines like the one above left out/);
    assert.equal((e.text.match(/Cannot find name foo/g) ?? []).length, 1);
  });

  it('falls back to error lines, then to the last lines, when there is no failure section', () => {
    assert.match(extractFailures(gh('Build', ['compiling', 'Error: out of memory', 'done'])).text, /Error: out of memory/);
    const quiet = extractFailures(gh('Deploy', ['step one', 'step two', 'exit 3']));
    assert.equal(quiet.foundFailureSection, false);
    assert.match(quiet.text, /exit 3/);
  });

  it('takes the failing steps the run reports, and plain logs without steps', () => {
    const e = extractFailures(MOCHA_LOG, ['Unit tests', 'Lint']);
    assert.deepEqual(e.steps, ['Unit tests', 'Lint']);
    assert.match(e.text, /== Step: Lint ==/);
    assert.match(extractFailures('  1 failing\n  1) x\n     Error: y').text, /Error: y/);
  });

  it('keeps every failure of a step, even when two look alike', () => {
    const log = gh('Unit tests', [
      '  2 failing',
      '  1) invoices',
      '       totals a refund:',
      '     AssertionError: expected 90 to equal 100',
      '  2) invoices',
      '       totals a credit:',
      '     AssertionError: expected 80 to equal 100',
    ]);
    const e = extractFailures(log);
    assert.match(e.text, /totals a refund/);
    assert.match(e.text, /2\) invoices/);
    assert.match(e.text, /totals a credit/);
    assert.match(e.text, /expected 80 to equal 100/);
    assert.doesNotMatch(e.text, /repeated lines/);
  });

  it('keeps connection errors when they are why a step failed', () => {
    const log = gh('Migrate', ['> knex migrate:latest', 'connect ECONNREFUSED 127.0.0.1:5432', 'connect ECONNREFUSED 127.0.0.1:5432', 'connect ECONNREFUSED 127.0.0.1:5432']);
    const e = extractFailures(log);
    assert.match(e.text, /connect ECONNREFUSED 127\.0\.0\.1:5432/);
    assert.equal((e.text.match(/ECONNREFUSED/g) ?? []).length, 1, 'repeats still collapse');
  });

  it('cuts an extract that would not fit, and says so', () => {
    // Lines that differ in words, not just numbers, so they don't collapse as repeats.
    const word = (i: number) => i.toString(26).replace(/\d/g, (d) => 'qrstuvwxyz'[Number(d)]!);
    const big = gh('Unit tests', ['  1 failing', ...Array.from({ length: 2000 }, (_, i) => `     Error: distinct problem ${word(i)} ${word(i * 7)}`)]);
    const e = extractFailures(big);
    assert.equal(e.truncated, true);
    assert.ok(e.text.length <= MAX_EXTRACT_CHARS + 100);
  });
});

function fakeModel(provider: string, answer: (req: ChatRequest) => string | Error, finish: ChatResult['finish'] = 'complete') {
  const requests: ChatRequest[] = [];
  const model: ChatModel = {
    provider,
    model: 'm',
    chat: async (req) => {
      requests.push(req);
      const a = answer(req);
      if (a instanceof Error) throw a;
      return { text: a, provider, model: 'm', usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 }, costUsd: 0, finish };
    },
  };
  return { model, requests };
}
const FAILED = { status: 'completed', conclusion: 'failure', failingSteps: ['Unit tests'] };

describe('CI triage', () => {
  it('needs no model for a run that passed, was cancelled or has not finished', async () => {
    const { model, requests } = fakeModel('ollama', () => 'x');
    assert.equal((await triageRun({ model }, { status: 'completed', conclusion: 'success', failingSteps: [] }, undefined)).outcome, 'passed');
    const cancelled = await triageRun({ model }, { status: 'completed', conclusion: 'cancelled', failingSteps: [] }, undefined);
    assert.equal(cancelled.outcome, 'no_result');
    assert.match(cancelled.text, /cancelled/);
    assert.equal((await triageRun({ model }, { status: 'in_progress', conclusion: null, failingSteps: [] }, undefined)).outcome, 'not_finished');
    assert.equal(requests.length, 0);
  });

  it("has the local model triage the extract, and leads with the failing steps", async () => {
    const { model, requests } = fakeModel('ollama', () => '- invoices / totals a refund (test/invoices.test.ts:42): expected 90 to equal 100');
    const r = await triageRun({ model }, FAILED, MOCHA_LOG);
    assert.equal(r.usedModel, true);
    assert.match(r.text, /^CI failed on this commit, in: Unit tests\./);
    assert.match(r.text, /expected 90 to equal 100/);
    assert.match(requests[0]!.messages[0]!.content, /1 failing/);
    assert.doesNotMatch(requests[0]!.messages[0]!.content, /DeprecationWarning/, 'the model sees the extract, not the raw log');
  });

  it('falls back to the extract when the model fails, is cut off, or is held for a quiet window', async () => {
    for (const [deps, note] of [
      [{ model: fakeModel('ollama', () => new Error('connect refused')).model }, /local model failed: connect refused/],
      [{ model: fakeModel('ollama', () => 'partial', 'max_tokens').model }, /no usable triage/],
      [{ model: fakeModel('ollama', () => 'x').model, holdReason: () => 'the 03:15-03:30 quiet window is under way or close' }, /quiet window/],
      [{}, /no model configured/],
    ] as const) {
      const r = await triageRun(deps, FAILED, MOCHA_LOG);
      assert.equal(r.usedModel, false);
      assert.match(r.note!, note);
      assert.match(r.text, /AssertionError: expected 90 to equal 100/, 'the extract stands in for the triage');
    }
  });

  it('triages a run that timed out like a failure', async () => {
    const { model, requests } = fakeModel('ollama', () => '- the step stopped at the time limit');
    const r = await triageRun({ model }, { status: 'completed', conclusion: 'timed_out', failingSteps: ['Unit tests'] }, MOCHA_LOG);
    assert.equal(requests.length, 1);
    assert.match(r.text, /^CI timed out on this commit, in: Unit tests\./);
  });
});

describe('CI runs from GitHub', () => {
  it('names failing steps, with their job when the run has several jobs', async () => {
    const run = {
      status: 'completed',
      conclusion: 'failure',
      jobs: [
        { name: 'unit', conclusion: 'failure', steps: [{ name: 'Checkout', conclusion: 'success' }, { name: 'Test', conclusion: 'failure' }] },
        { name: 'lint', conclusion: 'success', steps: [{ name: 'Lint', conclusion: 'success' }] },
      ],
    };
    const calls: string[][] = [];
    const fake: GhRunner = async (args) => {
      calls.push(args);
      return JSON.stringify(run);
    };
    assert.deepEqual(await runInfo(fake, '/repo', '123'), { status: 'completed', conclusion: 'failure', failingSteps: ['unit / Test'] });
    assert.deepEqual(calls[0], ['run', 'view', '123', '--json', 'status,conclusion,jobs']);
  });

  it('refuses anything but a numeric run id', () => {
    for (const bad of ['', '12a', '--web', '1;rm', '1 2']) assert.throws(() => assertRunId(bad), /Not a CI run id/, bad);
    assert.doesNotThrow(() => assertRunId('41113713247'));
  });
});
