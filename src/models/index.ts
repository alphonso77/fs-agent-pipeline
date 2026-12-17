import { homedir } from 'node:os';
import { join } from 'node:path';

import type { Settings } from '../config.js';
import { DEFAULT_OLLAMA_URL } from '../checks.js';
import { realAnthropicClient } from './anthropic.js';
import { MonthlyBudget, fileSpendStore } from './budget.js';
import { loadModelsConfig, type ModelsConfig } from './config.js';
import { restoreResident } from './ollama.js';
import { ModelRegistry } from './registry.js';

export { ModelRegistry } from './registry.js';
export { BudgetExceededError } from './budget.js';
export type { ChatModel, ChatRequest, ChatResult, ChatRole } from './types.js';

/** Where state that outlives a run (the month's spend) is kept. Never inside the repo. */
export function stateDir(settings: Settings): string {
  return settings.FSA_STATE_DIR || join(settings.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'fsa');
}

/** A registry wired to the real Claude API, the local Ollama, and the monthly spend file. */
export async function createRegistry(settings: Settings, configDir: string, log: (line: string) => void = console.error): Promise<ModelRegistry> {
  const { config } = await loadModelsConfig(configDir);
  return registryFromConfig(settings, config, log);
}

/** The same wiring for a config built in code (the benchmark gives each setup its own). */
export function registryFromConfig(settings: Settings, config: ModelsConfig, log: (line: string) => void = console.error): ModelRegistry {
  return new ModelRegistry(config, {
    anthropicClient: () => realAnthropicClient(settings.ANTHROPIC_API_KEY),
    monthly: new MonthlyBudget(fileSpendStore(stateDir(settings)), config.budget.monthlyUsd),
    fetch: globalThis.fetch,
    ollamaUrl: settings.OLLAMA_URL || DEFAULT_OLLAMA_URL,
    onRetry: (attempt, reason) => log(`local model call failed (${reason}); retry ${attempt} after a pause`),
    onPause: log,
  });
}

/** Restores the configured resident local model on this machine's Ollama (see guard.ts). */
export async function residentRestorer(settings: Settings, configDir: string): Promise<() => Promise<{ unloaded: string[]; loaded: boolean }>> {
  const { config } = await loadModelsConfig(configDir);
  const deps = { fetch: globalThis.fetch, baseUrl: settings.OLLAMA_URL || DEFAULT_OLLAMA_URL, local: config.local };
  return () => restoreResident(deps, config.local.residentModel);
}
