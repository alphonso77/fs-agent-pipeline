import { z } from 'zod';

/**
 * Quiet windows: times of day when other jobs need the local model (a nightly smoke test that asks
 * it a question, a scheduled harness). Pipeline work leaves the local model alone in them: before a
 * local call or a coding case, a run checks whether a window is under way or would start before
 * the work could finish, and if so restores the resident model and waits until the window ends.
 */
const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'a time as HH:MM (24-hour)');
export const quietWindowSchema = z.strictObject({ start: hhmm, end: hhmm }).refine((w) => w.start !== w.end, 'a window needs different start and end times');
export type QuietWindow = z.infer<typeof quietWindowSchema>;

const toMinutes = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));

/** Minutes since midnight at instant `t` (ms) in an IANA time zone. */
export function minutesInZone(t: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(t));
  const hour = Number(parts.find((p) => p.type === 'hour')!.value);
  const minute = Number(parts.find((p) => p.type === 'minute')!.value);
  return hour * 60 + minute;
}

/** The window instant `t` falls in, if any. A window whose end is before its start crosses midnight. */
export function windowAt(t: number, windows: QuietWindow[], timeZone: string): QuietWindow | undefined {
  const m = minutesInZone(t, timeZone);
  return windows.find((w) => {
    const s = toMinutes(w.start);
    const e = toMinutes(w.end);
    return s <= e ? m >= s && m < e : m >= s || m < e;
  });
}

export interface QuietBlock {
  window: QuietWindow;
  /** When the window starts (or `now`, when it is already under way), and when it ends. */
  startsAt: number;
  endsAt: number;
}

const MINUTE = 60_000;

/**
 * The quiet window that work starting now and lasting up to `lookaheadMs` would run into, or null.
 * Checked minute by minute, which keeps it right across daylight-saving changes.
 */
export function quietBlock(now: number, windows: QuietWindow[], timeZone: string, lookaheadMs: number): QuietBlock | null {
  if (!windows.length) return null;
  // Every minute from now, and the moment the work would end (which may fall between two).
  const times: number[] = [];
  for (let t = now; t < now + lookaheadMs; t += MINUTE) times.push(t);
  times.push(now + lookaheadMs);
  for (const t of times) {
    const w = windowAt(t, windows, timeZone);
    if (!w) continue;
    let end = t;
    // Find the first minute after the window (several windows back to back count as one block).
    while (windowAt(end, windows, timeZone) && end - t < 24 * 60 * MINUTE) end += MINUTE;
    // Round to the start of that minute in wall-clock terms.
    end -= end % MINUTE;
    return { window: w, startsAt: t, endsAt: end };
  }
  return null;
}

export interface QuietDeps {
  windows: QuietWindow[];
  timeZone: string;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Called once before each pause: puts the resident model back so the other job finds it loaded. */
  beforePause?: () => Promise<void>;
  log?: (line: string) => void;
}

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Returns once work lasting up to `lookaheadMs` can start without running into a quiet window,
 * pausing as long as needed. Returns how long it paused.
 */
export async function waitForQuiet(deps: QuietDeps, lookaheadMs: number, what = 'local model work'): Promise<number> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? realSleep;
  let paused = 0;
  for (;;) {
    const block = quietBlock(now(), deps.windows, deps.timeZone, lookaheadMs);
    if (!block) return paused;
    deps.log?.(`Pausing ${what}: the ${block.window.start}-${block.window.end} quiet window (${deps.timeZone}) is under way or would start before it finishes. Resuming at ${new Date(block.endsAt).toISOString()}.`);
    await deps.beforePause?.().catch((err) => deps.log?.(`Could not restore the resident model before pausing: ${(err as Error).message}`));
    const wait = Math.max(MINUTE, block.endsAt - now());
    await sleep(wait);
    paused += wait;
  }
}
