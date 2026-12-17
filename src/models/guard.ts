import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Keeps the resident local model in place around `fsa run`, however the run ends.
 *
 * Each run registers itself with a lock file of its own (local-runs/<pid>). The resident model is
 * restored, by unloading every other model and loading it, only when no other live run is
 * registered (another run may be using a model of its own), and only when this run has reason to:
 * - at start, when it finds the lock of a run that died (SIGKILL skips every handler, so that run
 *   may have left its model loaded);
 * - at the end, normal or not (SIGTERM, SIGINT, SIGHUP), when this run used a local model other
 *   than the resident one, or found a dead run's lock.
 * A model someone loaded by hand is left alone otherwise. A second stop signal exits at once.
 */
export interface GuardDeps {
  stateDir: string;
  pid: number;
  /** Restores the resident model; returns the models it unloaded and whether it loaded the resident one. */
  restore: () => Promise<{ unloaded: string[]; loaded: boolean }>;
  pidAlive: (pid: number) => boolean;
  print: (line: string) => void;
  /** Whether this run used a local model other than the resident one. Default: markNonResidentUse was called. */
  usedNonResident?: () => boolean;
  now?: () => number;
  fs?: GuardFs;
}

export interface GuardFs {
  mkdir: (dir: string) => Promise<void>;
  list: (dir: string) => Promise<string[]>;
  read: (path: string) => Promise<string>;
  write: (path: string, text: string) => Promise<void>;
  rm: (path: string) => Promise<void>;
}

const realFs: GuardFs = {
  mkdir: async (dir) => {
    await mkdir(dir, { recursive: true, mode: 0o700 });
  },
  list: (dir) => readdir(dir).catch(() => []),
  read: (path) => readFile(path, 'utf8'),
  write: (path, text) => writeFile(path, text, { mode: 0o600 }),
  rm: (path) => rm(path, { force: true }),
};

export const LOCK_DIR = 'local-runs';

let usedOtherModel = false;
/** Called when this process uses a local model other than the resident one (it must be restored after). */
export function markNonResidentUse(): void {
  usedOtherModel = true;
}
export function nonResidentUsed(): boolean {
  return usedOtherModel;
}
/** For tests. */
export function resetNonResidentUse(): void {
  usedOtherModel = false;
}
/** A lock older than this is stale even if its pid is alive again (pids are reused). */
const MAX_LOCK_AGE_MS = 24 * 60 * 60_000;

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
  /** Restores the resident model if no other live run is registered, then unregisters this run. */
  end: (reason?: string) => Promise<void>;
}

export async function startGuard(deps: GuardDeps): Promise<Guard> {
  const fs = deps.fs ?? realFs;
  const now = deps.now ?? Date.now;
  const dir = join(deps.stateDir, LOCK_DIR);
  const mine = join(dir, String(deps.pid));

  let foundStale = false;
  /** Live runs other than this one; stale lock files (dead or too old) are removed and noted. */
  const others = async (): Promise<number[]> => {
    const live: number[] = [];
    for (const name of await fs.list(dir)) {
      const pid = Number(name);
      if (!Number.isInteger(pid) || pid <= 0 || pid === deps.pid) continue;
      let started = 0;
      try {
        started = Number((await fs.read(join(dir, name))).trim());
      } catch {
        continue;
      }
      if (deps.pidAlive(pid) && now() - started < MAX_LOCK_AGE_MS) live.push(pid);
      else {
        foundStale = true;
        await fs.rm(join(dir, name)).catch(() => undefined);
      }
    }
    return live;
  };

  const restoreIfAlone = async (when: 'start' | 'end') => {
    if ((await others()).length) return;
    try {
      const r = await deps.restore();
      if (when === 'start' && r.unloaded.length) deps.print(`Unloaded ${r.unloaded.join(', ')}, left loaded by an earlier run, and restored the resident model.`);
    } catch (err) {
      if (!unreachable(err)) deps.print(`Could not restore the resident local model at ${when}: ${(err as Error).message}`);
    }
  };

  const usedNonResident = deps.usedNonResident ?? nonResidentUsed;
  await fs.mkdir(dir);
  // Register first, so a run starting a moment later sees this one and leaves its model alone.
  await fs.write(mine, String(now()));
  // Clean up only after a dead run (others() notes one while it clears stale locks); the restore
  // checks again that no other run is live.
  await others();
  if (foundStale) await restoreIfAlone('start');

  let ended = false;
  return {
    end: async (reason?: string) => {
      if (ended) return;
      ended = true;
      if (reason) deps.print(`Stopping (${reason}): restoring the resident local model first.`);
      try {
        if (usedNonResident() || foundStale) await restoreIfAlone('end');
      } finally {
        await fs.rm(mine).catch(() => undefined);
      }
    },
  };
}

const STOP_SIGNALS = ['SIGTERM', 'SIGINT', 'SIGHUP'] as const;
const EXIT_CODE: Record<(typeof STOP_SIGNALS)[number], number> = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 };
/** How long a stop waits for the restore before exiting anyway. */
const STOP_TIMEOUT_MS = 120_000;

/**
 * Runs `fn` under the guard. On a stop signal it restores the resident model (when no other run
 * is live), then exits; a second signal exits at once. Handlers are removed when `fn` ends.
 */
export async function withGuard<T>(deps: GuardDeps, fn: () => Promise<T>, exit: (code: number) => never = process.exit): Promise<T> {
  const guard = await startGuard(deps);
  let stopping = false;
  const handlers = STOP_SIGNALS.map((sig) => {
    const h = () => {
      if (stopping) exit(EXIT_CODE[sig]);
      stopping = true;
      const timeout = new Promise<void>((r) => setTimeout(r, STOP_TIMEOUT_MS).unref());
      void Promise.race([guard.end(sig), timeout]).finally(() => exit(EXIT_CODE[sig]));
    };
    process.on(sig, h);
    return [sig, h] as const;
  });
  try {
    return await fn();
  } finally {
    for (const [sig, h] of handlers) process.off(sig, h);
    // A normal end restores too: not every graph has a registry to do it (the coding benchmark).
    if (!stopping) await guard.end();
  }
}
