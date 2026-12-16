import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import type { TokenUsage } from './types.js';
import { totalTokens } from './types.js';

export class BudgetExceededError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BudgetExceededError';
  }
}

/** Where a month's Claude spend is kept between runs. The audit log replaces this file later. */
export interface SpendStore {
  read(month: string): Promise<number>;
  add(month: string, usd: number): Promise<number>;
}

export function monthKey(now: Date): string {
  return now.toISOString().slice(0, 7);
}

/**
 * A JSON file per month under the state directory, written atomically. Adds are serialized within
 * the process; only one pipeline process may use a state directory at a time.
 */
export function fileSpendStore(stateDir: string): SpendStore {
  const file = (month: string) => join(stateDir, `spend-${month}.json`);
  const read = async (month: string) => {
    let text: string;
    try {
      text = await readFile(file(month), 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 0;
      throw err;
    }
    // Fail closed: a file we can't read as a spend total stops spending rather than reading as $0.
    const data = JSON.parse(text) as { usd?: unknown };
    if (typeof data.usd !== 'number' || !Number.isFinite(data.usd) || data.usd < 0) {
      throw new Error(`${file(month)} does not hold a valid spend total`);
    }
    return data.usd;
  };
  let queue: Promise<unknown> = Promise.resolve();
  return {
    read,
    add(month, usd) {
      const next = queue.then(async () => {
        const total = (await read(month)) + usd;
        const f = file(month);
        await mkdir(dirname(f), { recursive: true, mode: 0o700 });
        await writeFile(`${f}.tmp`, JSON.stringify({ month, usd: total }) + '\n', { mode: 0o600 });
        await rename(`${f}.tmp`, f);
        return total;
      });
      queue = next.catch(() => undefined);
      return next;
    },
  };
}

export function memorySpendStore(start: Record<string, number> = {}): SpendStore {
  const m = { ...start };
  return {
    read: async (month) => m[month] ?? 0,
    add: async (month, usd) => (m[month] = (m[month] ?? 0) + usd),
  };
}

/** A call's hold on the monthly budget, released when its real cost is recorded. */
export interface Reservation {
  readonly usd: number;
}

/**
 * The monthly Claude spend cap. Before a call it reserves the call's worst case, so calls running
 * in parallel can't each see the same room; after the call it records the real cost and releases
 * the reservation.
 */
export class MonthlyBudget {
  private reserved = 0;
  private lock: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly store: SpendStore,
    private readonly capUsd: number,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** Reserves `worstCaseUsd`, or throws if spent + reserved + this call could pass the cap. */
  reserve(worstCaseUsd: number): Promise<Reservation> {
    const next = this.lock.then(async () => {
      const spent = await this.store.read(monthKey(this.now()));
      if (spent + this.reserved + worstCaseUsd > this.capUsd) {
        throw new BudgetExceededError(
          `Monthly Claude budget: $${spent.toFixed(2)} spent and $${this.reserved.toFixed(2)} held of $${this.capUsd.toFixed(2)}; this call could cost up to $${worstCaseUsd.toFixed(2)}`,
        );
      }
      this.reserved += worstCaseUsd;
      return { usd: worstCaseUsd };
    });
    this.lock = next.catch(() => undefined);
    return next;
  }

  /** Records the call's real cost and releases its reservation. */
  async settle(r: Reservation, actualUsd: number): Promise<number> {
    this.reserved = Math.max(0, this.reserved - r.usd);
    return this.store.add(monthKey(this.now()), actualUsd);
  }

  async spent(): Promise<number> {
    return this.store.read(monthKey(this.now()));
  }
}

/** Per-run limits: total tokens across providers, and the number of local model calls. */
export class RunBudget {
  private tokens = 0;
  private localCalls = 0;

  constructor(
    readonly maxTokens: number,
    readonly maxLocalCalls: number,
  ) {}

  /** Refuses a call whose largest possible output would take the run past its token cap. */
  ensureRoom(maxOutputTokens: number, estimatedInputTokens: number): void {
    if (this.tokens + estimatedInputTokens + maxOutputTokens > this.maxTokens) {
      throw new BudgetExceededError(`Run token cap: ${this.tokens} of ${this.maxTokens} used; this call could need ${estimatedInputTokens + maxOutputTokens}`);
    }
  }

  startLocalCall(): void {
    if (this.localCalls >= this.maxLocalCalls) {
      throw new BudgetExceededError(`Run limit of ${this.maxLocalCalls} local model calls reached`);
    }
    this.localCalls += 1;
  }

  record(usage: TokenUsage): void {
    this.tokens += totalTokens(usage);
  }

  get used(): { tokens: number; localCalls: number } {
    return { tokens: this.tokens, localCalls: this.localCalls };
  }
}

/** A deliberately high estimate of a prompt's tokens (about 3 characters per token), for budget checks. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 3);
}
