import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';

import { DEFAULT_MODELS_CONFIG, mergeModelsConfig, parseModelsConfig } from '../src/models/config.js';
import { LOCK_DIR, startGuard, withGuard, type GuardDeps, type GuardFs } from '../src/models/guard.js';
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
  const DIR = `/state/${LOCK_DIR}`;
  function setup(over: Partial<GuardDeps> & { locks?: Record<string, string>; alive?: number[] } = {}) {
    const files = new Map<string, string>(Object.entries(over.locks ?? {}).map(([pid, t]) => [`${DIR}/${pid}`, t]));
    let restores = 0;
    const lines: string[] = [];
    const fs: GuardFs = {
      mkdir: async () => {},
      list: async (dir) => [...files.keys()].filter((k) => k.startsWith(`${dir}/`)).map((k) => k.slice(dir.length + 1)),
      read: async (p) => {
        if (!files.has(p)) throw new Error('ENOENT');
        return files.get(p)!;
      },
      write: async (p, t) => {
        files.set(p, t);
      },
      rm: async (p) => {
        files.delete(p);
      },
    };
    const d: GuardDeps = {
      stateDir: '/state',
      pid: 100,
      now: () => 1_000_000_000,
      restore: async () => {
        restores += 1;
        return { unloaded: ['glm-4.7-flash'], loaded: true };
      },
      pidAlive: (pid) => (over.alive ?? []).includes(pid),
      print: (l) => lines.push(l),
      fs,
      ...over,
    };
    return { d, files, lines, restores: () => restores };
  }

  it('alone: restores leftovers at start and the resident model at the end, then unregisters', async () => {
    const t = setup({ locks: { '55': '999999999' } }); // a dead run's lock
    const g = await startGuard(t.d);
    assert.equal(t.restores(), 1);
    assert.match(t.lines[0]!, /left loaded by an earlier run/);
    assert.equal(t.files.has(`${DIR}/55`), false, "a dead run's lock is cleared");
    assert.equal(t.files.has(`${DIR}/100`), true);
    await g.end();
    assert.equal(t.restores(), 2);
    assert.equal(t.files.has(`${DIR}/100`), false);
  });

  it('with another live run: never restores (it may be using its own model), at start, end or stop', async () => {
    const t = setup({ locks: { '55': '999999999' }, alive: [55] });
    const g = await startGuard(t.d);
    await g.end('SIGINT');
    assert.equal(t.restores(), 0);
    assert.equal(t.files.has(`${DIR}/55`), true, "another run's lock is never removed");
    assert.equal(t.files.has(`${DIR}/100`), false);
  });

  it('the run that ends last restores, whichever started first', async () => {
    const t = setup({ alive: [100, 200], usedNonResident: () => true });
    const a = await startGuard(t.d); // pid 100, alone at start
    const b = await startGuard({ ...t.d, pid: 200 });
    const afterStarts = t.restores();
    await a.end();
    assert.equal(t.restores(), afterStarts, 'the first to end leaves the other run alone');
    await b.end();
    assert.equal(t.restores(), afterStarts + 1);
  });

  it("treats a lock older than a day as stale, even if its pid was reused", async () => {
    const t = setup({ locks: { '55': '0' }, alive: [55] });
    await startGuard(t.d);
    assert.equal(t.restores(), 1);
  });

  it('a normal end under withGuard restores the resident model after non-resident use (graphs without a registry)', async () => {
    const t = setup({ usedNonResident: () => true });
    const out = await withGuard(t.d, async () => 7);
    assert.equal(out, 7);
    assert.equal(t.restores(), 1, 'at the end only: no dead run was found at start');
  });

  it('leaves the models alone when no run died and this one used only the resident model', async () => {
    const t = setup({ usedNonResident: () => false });
    const g = await startGuard(t.d);
    await g.end('SIGTERM');
    assert.equal(t.restores(), 0, 'a model someone loaded by hand stays loaded');
  });

  it('stays quiet on a machine without Ollama', async () => {
    const t = setup({
      locks: { '55': '999999999' },
      usedNonResident: () => true,
      restore: async () => {
        throw new TypeError('fetch failed');
      },
    });
    const g = await startGuard(t.d);
    await g.end();
    assert.deepEqual(t.lines, []);
  });
});

describe('quiet window edge cases', () => {
  it('checks the moment the work would end, not only whole minutes', () => {
    // 02:14:30 plus 45 s ends at 02:15:15, inside 02:15-02:30.
    const now = Date.parse('2026-12-17T02:14:30-05:00');
    assert.ok(quietBlock(now, WINDOWS, NY, 45_000));
  });

  it('refuses a window whose start equals its end', () => {
    assert.throws(() => parseModelsConfig(mergeModelsConfig(DEFAULT_MODELS_CONFIG, { local: { quietWindows: [{ start: '00:00', end: '00:00' }] } })));
  });
});
