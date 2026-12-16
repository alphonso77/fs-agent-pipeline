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

  /**
   * Records the call's real cost, then releases its reservation. Both happen under the same lock
   * as `reserve`, so no check ever sees the reservation gone before the cost is written.
   */
  settle(r: Reservation, actualUsd: number): Promise<number> {
    // If the write fails, the reservation is kept: the budget stays held rather than freed for a
    // cost that was never recorded (it fails closed).
    const next = this.lock.then(async () => {
      const total = await this.store.add(monthKey(this.now()), actualUsd);
      this.reserved = Math.max(0, this.reserved - r.usd);
      return total;
    });
    this.lock = next.catch(() => undefined);
    return next;
  }

  async spent(): Promise<number> {
    return this.store.read(monthKey(this.now()));
  }
}

/** A call's hold on the run's token cap. */
export interface RunHold {
  readonly tokens: number;
}

/**
 * Per-run limits: total tokens across providers, and the number of local model calls. A call holds
 * its largest possible use until it reports its real use, so parallel calls can't share the room.
 */
export class RunBudget {
  private tokens = 0;
  private held = 0;
  private localCalls = 0;

  constructor(
    readonly maxTokens: number,
    readonly maxLocalCalls: number,
  ) {}

  /** Holds room for a call, or refuses it if used + held + its largest possible use passes the cap. */
  reserve(estimatedInputTokens: number, maxOutputTokens: number): RunHold {
    const need = estimatedInputTokens + maxOutputTokens;
    if (this.tokens + this.held + need > this.maxTokens) {
      throw new BudgetExceededError(`Run token cap: ${this.tokens} used and ${this.held} held of ${this.maxTokens}; this call could need ${need}`);
    }
    this.held += need;
    return { tokens: need };
  }

  /** Records a call's real use and releases its hold. */
  settle(hold: RunHold, usage: TokenUsage): void {
    this.tokens += totalTokens(usage);
    this.held = Math.max(0, this.held - hold.tokens);
  }

  startLocalCall(): void {
    if (this.localCalls >= this.maxLocalCalls) {
      throw new BudgetExceededError(`Run limit of ${this.maxLocalCalls} local model calls reached`);
    }
    this.localCalls += 1;
  }

  get used(): { tokens: number; held: number; localCalls: number } {
    return { tokens: this.tokens, held: this.held, localCalls: this.localCalls };
  }
}

/**
 * A deliberately high estimate of a prompt's tokens, for budget checks: about 3 ASCII characters
 * per token, and a whole token for every other character (CJK text runs close to one per character).
 */
export function estimateTokens(text: string): number {
  let ascii = 0;
  let other = 0;
  for (const ch of text) {
    if (ch.charCodeAt(0) < 128) ascii += 1;
    else other += 1;
  }
  return Math.ceil(ascii / 3) + other;
}
