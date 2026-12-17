import { type AnthropicClientLike, AnthropicChatModel } from './anthropic.js';
import { type MonthlyBudget, RunBudget } from './budget.js';
import { type ModelsConfig, priceTable, roleConfigFor } from './config.js';
import { OllamaChatModel, keepResident, loadedModels } from './ollama.js';
import { ApiAgentRunner, NotBuiltYetError, type AgentRunner } from './runner.js';
import type { ChatModel, ChatRole } from './types.js';

export interface RegistryDeps {
  /** Created on first use, so a run that only uses local models needs no API key. */
  anthropicClient: () => AnthropicClientLike;
  monthly: MonthlyBudget;
  fetch: typeof fetch;
  ollamaUrl: string;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  onRetry?: (attempt: number, reason: string) => void;
  onPause?: (line: string) => void;
}

/**
 * Everything one pipeline run needs from models: a chat model per role, the coder's runner, and
 * the run's budget. A role's provider and model come only from config.
 */
export class ModelRegistry {
  readonly run: RunBudget;
  private client: AnthropicClientLike | undefined;
  private readonly usedLocal = new Set<string>();

  constructor(
    readonly config: ModelsConfig,
    private readonly deps: RegistryDeps,
  ) {
    this.run = new RunBudget(config.budget.perRunTokens, config.local.maxCallsPerRun);
  }

  chat(role: ChatRole): ChatModel {
    const cfg = roleConfigFor(this.config, role);
    if (cfg.provider === 'anthropic') {
      this.client ??= this.deps.anthropicClient();
      return new AnthropicChatModel(cfg, { client: this.client, prices: priceTable(this.config), monthly: this.deps.monthly, run: this.run });
    }
    this.usedLocal.add(cfg.model);
    return new OllamaChatModel(cfg, {
      fetch: this.deps.fetch,
      baseUrl: this.deps.ollamaUrl,
      local: this.config.local,
      run: this.run,
      sleep: this.deps.sleep,
      now: this.deps.now,
      onRetry: this.deps.onRetry,
      onPause: this.deps.onPause,
    });
  }

  coder(): AgentRunner {
    // The pipeline's coder is wired with M5: a Claude Code run on the API must be held against the
    // monthly budget first. The coding benchmark uses ClaudeCodeRunner directly, on a local model.
    if (this.config.coder.runner === 'claude-code') {
      return {
        kind: 'claude-code',
        run: async () => {
          throw new NotBuiltYetError('The pipeline coder (Claude Code with budget tracking)');
        },
      };
    }
    return new ApiAgentRunner(this.config.coder.model);
  }

  /**
   * End of a run: if it used a local model other than the resident one, or the resident one is
   * no longer loaded, load the resident model again and keep it loaded.
   */
  async finish(): Promise<{ reloaded: boolean }> {
    const resident = this.config.local.residentModel;
    const usedOther = [...this.usedLocal].some((m) => m !== resident);
    if (!usedOther && this.usedLocal.size === 0) return { reloaded: false };
    const loaded = await loadedModels({ fetch: this.deps.fetch, baseUrl: this.deps.ollamaUrl });
    if (!usedOther && loaded.includes(resident)) return { reloaded: false };
    await keepResident({ fetch: this.deps.fetch, baseUrl: this.deps.ollamaUrl, local: this.config.local, sleep: this.deps.sleep, onRetry: this.deps.onRetry }, resident);
    return { reloaded: true };
  }
}
