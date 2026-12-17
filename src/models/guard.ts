import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Keeps the resident local model in place around `fsa run`, however the run ends.
 *
 * - At start: if no other live run holds the lock, a model other than the resident one may be a
 *   leftover from a run that was killed outright (SIGKILL skips every cleanup), so the resident
 *   model is restored before anything else happens.
 * - On SIGTERM, SIGINT or SIGHUP: the resident model is restored before the process exits.
 *
 * A normal end is already handled by each graph (ModelRegistry.finish).
 */
export interface GuardDeps {
  stateDir: string;
  pid: number;
  /** Restores the resident model; returns the models it unloaded and whether it loaded the resident one. */
  restore: () => Promise<{ unloaded: string[]; loaded: boolean }>;
  pidAlive: (pid: number) => boolean;
  print: (line: string) => void;
  readFile?: (path: string) => Promise<string>;
  writeFile?: (path: string, text: string) => Promise<void>;
  rm?: (path: string) => Promise<void>;
}

export const LOCK_FILE = 'local-run.pid';

export function realPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: the process exists but belongs to someone else.
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Whether an error means Ollama isn't running here (a machine without it): nothing to restore. */
function unreachable(err: unknown): boolean {
  return err instanceof TypeError || (err as Error)?.name === 'TimeoutError';
}

export interface Guard {
  /** True when this run holds the lock (no other live run did when it started). */
  owner: boolean;
  /** Restores the resident model (best effort) and releases the lock. */
  stop: (reason: string) => Promise<void>;
  release: () => Promise<void>;
}

export async function startGuard(deps: GuardDeps): Promise<Guard> {
  const read = deps.readFile ?? ((p: string) => readFile(p, 'utf8'));
  const write = deps.writeFile ?? ((p: string, t: string) => writeFile(p, t, { mode: 0o600 }));
  const remove = deps.rm ?? ((p: string) => rm(p, { force: true }));
  const lock = join(deps.stateDir, LOCK_FILE);

  let holder: number | undefined;
  try {
    const n = Number((await read(lock)).trim());
    if (Number.isInteger(n) && n > 0) holder = n;
  } catch {
    // No lock file.
  }
  const owner = !(holder && holder !== deps.pid && deps.pidAlive(holder));
  if (owner) {
    await write(lock, String(deps.pid)).catch(() => undefined);
    try {
      const r = await deps.restore();
      if (r.unloaded.length) deps.print(`Unloaded ${r.unloaded.join(', ')}, left loaded by an earlier run, and restored the resident model.`);
    } catch (err) {
      if (!unreachable(err)) deps.print(`Could not check the local models at start: ${(err as Error).message}`);
    }
  }

  const release = async () => {
    if (!owner) return;
    try {
      if (Number((await read(lock)).trim()) === deps.pid) await remove(lock);
    } catch {
      // Already gone.
    }
  };
  const stop = async (reason: string) => {
    deps.print(`Stopping (${reason}): restoring the resident local model first.`);
    try {
      await deps.restore();
    } catch (err) {
      if (!unreachable(err)) deps.print(`Could not restore the resident model: ${(err as Error).message}`);
    }
    await release();
  };
  return { owner, stop, release };
}

const STOP_SIGNALS = ['SIGTERM', 'SIGINT', 'SIGHUP'] as const;
const EXIT_CODE: Record<(typeof STOP_SIGNALS)[number], number> = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 };
/** How long a stop waits for the restore before exiting anyway. */
const STOP_TIMEOUT_MS = 120_000;

/**
 * Runs `fn` under the guard: restores leftovers at start, and on a stop signal restores the
 * resident model, then exits. Handlers are removed when `fn` ends.
 */
export async function withGuard<T>(deps: GuardDeps, fn: () => Promise<T>, exit: (code: number) => never = process.exit): Promise<T> {
  const guard = await startGuard(deps);
  let stopping = false;
  const handlers = STOP_SIGNALS.map((sig) => {
    const h = () => {
      if (stopping) return;
      stopping = true;
      const timeout = new Promise<void>((r) => setTimeout(r, STOP_TIMEOUT_MS).unref());
      void Promise.race([guard.stop(sig), timeout]).finally(() => exit(EXIT_CODE[sig]));
    };
    process.on(sig, h);
    return [sig, h] as const;
  });
  try {
    return await fn();
  } finally {
    for (const [sig, h] of handlers) process.off(sig, h);
    if (!stopping) await guard.release();
  }
}
