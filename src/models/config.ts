import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { z } from 'zod';

import { quietWindowSchema } from './quiet.js';

import { DEFAULT_PRICES, type ModelPrice } from './pricing.js';
import { CHAT_ROLES, type ChatRole } from './types.js';

const effort = z.enum(['low', 'medium', 'high', 'xhigh', 'max']);

const anthropicRole = z.strictObject({
  provider: z.literal('anthropic'),
  model: z.string().min(1),
  /** Claude's thinking depth; current models think adaptively and take effort as the control. */
  effort: effort.default('high'),
});

const ollamaRole = z.strictObject({
  provider: z.literal('ollama'),
  model: z.string().min(1),
  /** Let the model think before answering. When it does, its thinking is capped (see `local`). */
  think: z.boolean().default(false),
});

const roleConfig = z.discriminatedUnion('provider', [anthropicRole, ollamaRole]);
export type RoleConfig = z.infer<typeof roleConfig>;
export type AnthropicRoleConfig = z.infer<typeof anthropicRole>;
export type OllamaRoleConfig = z.infer<typeof ollamaRole>;

const priceSchema = z.strictObject({
  input: z.number().nonnegative(),
  output: z.number().nonnegative(),
  cacheRead: z.number().nonnegative(),
  cacheWrite: z.number().nonnegative(),
});

export const modelsConfigSchema = z.strictObject({
  /** A role left out has no model yet; asking for it is an error that names the role. */
  roles: z.partialRecord(z.enum(CHAT_ROLES), roleConfig),
  coder: z.strictObject({
    /** `claude-code`: headless Claude Code (`claude -p`). `api-agent`: an agent loop on the API. */
    runner: z.enum(['claude-code', 'api-agent']),
    model: z.string().min(1).optional(),
  }),
  budget: z.strictObject({
    /** Claude API spend allowed per calendar month (UTC), in US dollars. */
    monthlyUsd: z.number().positive(),
    /** Tokens one pipeline run may use, across every provider. */
    perRunTokens: z.number().int().positive(),
  }),
  local: z.strictObject({
    /** The model kept loaded between runs; reloaded after a run that swapped it out. */
    residentModel: z.string().min(1),
    /** Thinking tokens a local model may spend before it must answer. */
    maxThinkingTokens: z.number().int().positive(),
    /** Tokens allowed for the answer when thinking is on, on top of the thinking cap; also the forced answer's limit. */
    maxAnswerTokens: z.number().int().positive(),
    /** The context window local calls ask for (Ollama's num_ctx); a call whose input plus output wouldn't fit is refused. */
    contextTokens: z.number().int().positive(),
    /** Wall-clock limit per local call, loading time included. */
    callTimeoutMs: z.number().int().positive(),
    /** Local calls one run may make. */
    maxCallsPerRun: z.number().int().positive(),
    /** Retries when a call fails while a model is loading or being swapped. */
    swapRetries: z.number().int().nonnegative(),
    swapRetryDelayMs: z.number().int().nonnegative(),
    /**
     * Times of day when other jobs need the local model (e.g. a nightly smoke test): local work
     * pauses across them and leaves the resident model loaded. In `timeZone`. None by default.
     */
    quietWindows: z.array(quietWindowSchema).default([]),
    /** IANA time zone of the quiet windows, e.g. America/New_York. */
    timeZone: z
      .string()
      .default('UTC')
      .refine((tz) => {
        try {
          new Intl.DateTimeFormat('en-US', { timeZone: tz });
          return true;
        } catch {
          return false;
        }
      }, 'an IANA time zone, e.g. America/New_York'),
  }),
  /** Extra or corrected prices, in US dollars per million tokens. */
  prices: z.record(z.string(), priceSchema).default({}),
});

export type ModelsConfig = z.infer<typeof modelsConfigSchema>;

/**
 * Built-in defaults (ADR-0012 in the Fratelli repo): Claude roles use the current Opus, and one
 * correctness reviewer with full context does the reviewing. The rules and independent reviewers
 * have no model, so the graph skips them; setting one in models.json turns it back on. The local
 * model does text work only (the summarizer).
 */
export const DEFAULT_MODELS_CONFIG: z.input<typeof modelsConfigSchema> = {
  roles: {
    planner: { provider: 'anthropic', model: 'claude-opus-5-5', effort: 'high' },
    architect: { provider: 'anthropic', model: 'claude-opus-5-5', effort: 'high' },
    reviewer_correctness: { provider: 'anthropic', model: 'claude-opus-5-5', effort: 'high' },
    judge: { provider: 'anthropic', model: 'claude-opus-5-5', effort: 'high' },
    qa: { provider: 'anthropic', model: 'claude-opus-5-5', effort: 'medium' },
    summarizer: { provider: 'ollama', model: 'qwen3.6:35b-a3b', think: false },
  },
  coder: { runner: 'claude-code' },
  budget: { monthlyUsd: 100, perRunTokens: 2_000_000 },
  local: {
    residentModel: 'qwen3.6:35b-a3b',
    maxThinkingTokens: 4096,
    maxAnswerTokens: 4096,
    contextTokens: 32_768,
    callTimeoutMs: 600_000,
    maxCallsPerRun: 40,
    swapRetries: 3,
    swapRetryDelayMs: 15_000,
  },
};

export const MODELS_FILE = 'models.json';

/**
 * Merges an override onto the defaults: `roles` and `prices` merge per key (a role set in the
 * override replaces that role whole), the other sections merge per field.
 */
export function mergeModelsConfig(base: z.input<typeof modelsConfigSchema>, override: Record<string, unknown>): unknown {
  const o = override as Partial<Record<string, Record<string, unknown>>>;
  // Unknown top-level keys are passed through, so the strict schema rejects a typo such as
  // "budjet" instead of the override being silently ignored.
  const known = new Set(['roles', 'coder', 'budget', 'local', 'prices']);
  const unknown = Object.fromEntries(Object.entries(override).filter(([k]) => !known.has(k)));
  return {
    ...unknown,
    roles: { ...base.roles, ...(o.roles ?? {}) },
    coder: { ...base.coder, ...(o.coder ?? {}) },
    budget: { ...base.budget, ...(o.budget ?? {}) },
    local: { ...base.local, ...(o.local ?? {}) },
    prices: { ...(base.prices ?? {}), ...(o.prices ?? {}) },
  };
}

export function priceTable(cfg: ModelsConfig): Record<string, ModelPrice> {
  return { ...DEFAULT_PRICES, ...cfg.prices };
}

/** Validates a merged config; every Claude model in use must have a price, or its spend can't be capped. */
export function parseModelsConfig(raw: unknown): ModelsConfig {
  const cfg = modelsConfigSchema.parse(raw);
  const prices = priceTable(cfg);
  const claudeModels = Object.values(cfg.roles).filter((r) => r?.provider === 'anthropic').map((r) => r!.model);
  if (cfg.coder.runner === 'api-agent' && cfg.coder.model) claudeModels.push(cfg.coder.model);
  const unpriced = [...new Set(claudeModels)].filter((m) => !prices[m]);
  if (unpriced.length) {
    throw new Error(`No price for ${unpriced.join(', ')}: add it under "prices" so its spend can be capped`);
  }
  return cfg;
}

/** Defaults, then `<config dir>/models.json` if it exists. */
export async function loadModelsConfig(configDir: string): Promise<{ config: ModelsConfig; overrideFound: boolean }> {
  let override: Record<string, unknown> = {};
  let overrideFound = false;
  let text: string | undefined;
  try {
    text = await readFile(join(configDir, MODELS_FILE), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  if (text !== undefined) {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error(`${MODELS_FILE} must hold a JSON object`);
    }
    override = parsed as Record<string, unknown>;
    overrideFound = true;
  }
  return { config: parseModelsConfig(mergeModelsConfig(DEFAULT_MODELS_CONFIG, override)), overrideFound };
}

/** One readable line for a config error: the failing fields for a schema error, else the message. */
export function describeConfigError(err: unknown): string {
  if (err instanceof z.ZodError) {
    return err.issues.map((i) => `${i.path.join('.') || '(top level)'}: ${i.message}`).join('; ');
  }
  return (err as Error).message.split('\n')[0] || 'invalid';
}

export function roleConfigFor(cfg: ModelsConfig, role: ChatRole): RoleConfig {
  const r = cfg.roles[role];
  if (!r) throw new Error(`No model is configured for the "${role}" role`);
  return r;
}
