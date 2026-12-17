import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import { DEFAULT_MODELS_CONFIG, mergeModelsConfig, parseModelsConfig } from '../src/models/config.js';
import { LOCK_FILE, startGuard, type GuardDeps } from '../src/models/guard.js';
import { restoreResident } from '../src/models/ollama.js';
import { minutesInZone, quietBlock, waitForQuiet, windowAt } from '../src/models/quiet.js';

const NY = 'America/New_York';
// 2026-12-17 is EST (UTC-5): 08:00Z is 03:00 in New York.
const at = (hhmmEst: string) => Date.parse(`2026-12-17T${hhmmEst}:00-05:00`);
const WINDOWS = [
  { start: '02:15', end: '02:30' },
  { start: '03:15', end: '03:30' },
  { start: '04:30', end: '05:15' },
];

describe('quiet windows', () => {
  it('reads the wall clock in the given time zone, across daylight saving', () => {
    assert.equal(minutesInZone(at('03:20'), NY), 3 * 60 + 20);
    // July is EDT (UTC-4): 07:20Z is 03:20 in New York.
    assert.equal(minutesInZone(Date.parse('2026-07-01T07:20:00Z'), NY), 3 * 60 + 20);
  });

  it('knows when a window is under way, including one that crosses midnight', () => {
    assert.deepEqual(windowAt(at('03:20'), WINDOWS, NY), WINDOWS[1]);
    assert.equal(windowAt(at('03:30'), WINDOWS, NY), undefined, 'the end minute is outside');
    const overnight = [{ start: '23:50', end: '00:10' }];
    assert.ok(windowAt(Date.parse('2026-12-17T00:05:00-05:00'), overnight, NY));
    assert.ok(windowAt(Date.parse('2026-12-16T23:55:00-05:00'), overnight, NY));
  });

  it('finds the window that work of a given length would run into', () => {
    assert.equal(quietBlock(at('02:50'), WINDOWS, NY, 10 * 60_000), null, 'ten minutes fit before 03:15');
    const b = quietBlock(at('03:00'), WINDOWS, NY, 30 * 60_000)!;
    assert.deepEqual(b.window, WINDOWS[1]);
    assert.equal(b.startsAt, at('03:15'));
    assert.equal(b.endsAt, at('03:30'));
    const inside = quietBlock(at('04:40'), WINDOWS, NY, 0)!;
    assert.equal(inside.endsAt, at('05:15'));
    assert.equal(quietBlock(at('03:00'), [], NY, 60 * 60_000), null);
  });

  it('waits a window out, restoring the resident model first, then lets the work start', async () => {
    let now = at('03:10');
    const sleeps: number[] = [];
    let restored = 0;
    const lines: string[] = [];
    const paused = await waitForQuiet(
      {
        windows: WINDOWS,
        timeZone: NY,
        now: () => now,
        sleep: async (ms) => {
          sleeps.push(ms);
          now += ms;
        },
        beforePause: async () => {
          restored += 1;
        },
        log: (l) => lines.push(l),
      },
      10 * 60_000,
    );
    assert.equal(restored, 1);
    assert.deepEqual(sleeps, [at('03:30') - at('03:10')]);
    assert.equal(paused, sleeps[0]);
    assert.match(lines[0]!, /03:15-03:30 quiet window/);
  });

  it('config: windows default to none; a bad time or zone is refused', () => {
    const base = parseModelsConfig(mergeModelsConfig(DEFAULT_MODELS_CONFIG, {}));
    assert.deepEqual(base.local.quietWindows, []);
    const withWindows = parseModelsConfig(mergeModelsConfig(DEFAULT_MODELS_CONFIG, { local: { quietWindows: WINDOWS, timeZone: NY } }));
    assert.equal(withWindows.local.quietWindows.length, 3);
    assert.throws(() => parseModelsConfig(mergeModelsConfig(DEFAULT_MODELS_CONFIG, { local: { quietWindows: [{ start: '3:15', end: '03:30' }] } })));
    assert.throws(() => parseModelsConfig(mergeModelsConfig(DEFAULT_MODELS_CONFIG, { local: { timeZone: 'Mars/Olympus' } })));
  });
});

describe('restoring the resident model', () => {
  function fakeOllama(loaded: string[]) {
    const calls: Array<{ path: string; body?: Record<string, unknown> }> = [];
    const fetchFn = (async (url: URL, init?: RequestInit) => {
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
      calls.push({ path: url.pathname, body });
      if (url.pathname === '/api/ps') return new Response(JSON.stringify({ models: loaded.map((name) => ({ name })) }));
      return new Response('{}');
    }) as unknown as typeof fetch;
    return { fetchFn, calls };
  }
  const local = parseModelsConfig(mergeModelsConfig(DEFAULT_MODELS_CONFIG, {})).local;

  it('unloads a leftover model and loads the resident one to stay', async () => {
    const { fetchFn, calls } = fakeOllama(['glm-4.7-flash']);
    const r = await restoreResident({ fetch: fetchFn, baseUrl: 'http://127.0.0.1:11434', local, sleep: async () => {} }, 'qwen3.6:35b-a3b');
    assert.deepEqual(r, { unloaded: ['glm-4.7-flash'], loaded: true });
    assert.deepEqual(calls[1]!.body, { model: 'glm-4.7-flash', keep_alive: 0 });
    assert.deepEqual(calls[2]!.body, { model: 'qwen3.6:35b-a3b', keep_alive: -1 });
  });

  it('does nothing when only the resident model is loaded', async () => {
    const { fetchFn, calls } = fakeOllama(['qwen3.6:35b-a3b']);
    const r = await restoreResident({ fetch: fetchFn, baseUrl: 'http://127.0.0.1:11434', local, sleep: async () => {} }, 'qwen3.6:35b-a3b');
    assert.deepEqual(r, { unloaded: [], loaded: false });
    assert.equal(calls.length, 1);
  });
});

describe('the run guard', () => {
  function deps(over: Partial<GuardDeps> & { lock?: string } = {}) {
    const files = new Map<string, string>();
    if (over.lock !== undefined) files.set(`/state/${LOCK_FILE}`, over.lock);
    let restores = 0;
    const lines: string[] = [];
    const d: GuardDeps = {
      stateDir: '/state',
      pid: 100,
      restore: async () => {
        restores += 1;
        return { unloaded: ['glm-4.7-flash'], loaded: true };
      },
      pidAlive: () => false,
      print: (l) => lines.push(l),
      readFile: async (p) => {
        if (!files.has(p)) throw new Error('ENOENT');
        return files.get(p)!;
      },
      writeFile: async (p, t) => {
        files.set(p, t);
      },
      rm: async (p) => {
        files.delete(p);
      },
      ...over,
    };
    return { d, files, lines, restores: () => restores };
  }

  it('restores leftovers at start when no live run holds the lock, and releases the lock', async () => {
    const t = deps({ lock: '55' });
    const g = await startGuard(t.d);
    assert.equal(g.owner, true);
    assert.equal(t.restores(), 1);
    assert.match(t.lines[0]!, /left loaded by an earlier run/);
    assert.equal(t.files.get(`/state/${LOCK_FILE}`), '100');
    await g.release();
    assert.equal(t.files.has(`/state/${LOCK_FILE}`), false);
  });

  it('leaves the models alone while another live run holds the lock', async () => {
    const t = deps({ lock: '55', pidAlive: (pid) => pid === 55 });
    const g = await startGuard(t.d);
    assert.equal(g.owner, false);
    assert.equal(t.restores(), 0);
    await g.release();
    assert.equal(t.files.get(`/state/${LOCK_FILE}`), '55', "another run's lock is never removed");
  });

  it('a stop restores the resident model and releases the lock', async () => {
    const t = deps();
    const g = await startGuard(t.d);
    await g.stop('SIGTERM');
    assert.equal(t.restores(), 2);
    assert.match(t.lines.at(-1)!, /Stopping \(SIGTERM\)/);
    assert.equal(t.files.has(`/state/${LOCK_FILE}`), false);
  });

  it('stays quiet on a machine without Ollama', async () => {
    const t = deps({
      restore: async () => {
        throw new TypeError('fetch failed');
      },
    });
    await startGuard(t.d);
    assert.deepEqual(t.lines, []);
  });
});
