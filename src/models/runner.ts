import { spawn } from 'node:child_process';

/** A coding task for the coder role: what to do, and the worktree to do it in. */
export interface CodingTask {
  prompt: string;
  worktree: string;
}

export interface CodingOutcome {
  /** The agent's own summary. Never trusted as proof: CI and the reviewers check the work. */
  summary: string;
  ok: boolean;
}

/** The coder role runs an agent, not a single model call, so it has its own interface. */
export interface AgentRunner {
  readonly kind: 'claude-code' | 'api-agent';
  run(task: CodingTask): Promise<CodingOutcome>;
}

export class NotBuiltYetError extends Error {
  constructor(what: string) {
    super(`${what} is not built yet`);
    this.name = 'NotBuiltYetError';
  }
}

/** Spawns a program and collects its output, killing it at the timeout. */
export const realSpawn: Spawner = (cmd, args, opts) =>
  new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
    child.stderr.on('data', (d: Buffer) => (stderr = (stderr + d.toString()).slice(-20_000)));
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 10_000).unref();
    }, opts.timeoutMs);
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr: `${stderr}${err.message}`, timedOut });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    });
  });

/** Runs a program; injected so tests don't start Claude Code. Never rejects on a non-zero exit. */
export type Spawner = (
  cmd: string,
  args: string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number },
) => Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }>;

export interface ClaudeCodeOptions {
  /** The model Claude Code runs on: a Claude model, or a local model's name behind baseUrl. */
  model: string;
  /**
   * An Anthropic-compatible endpoint other than the Claude API, e.g. a local Ollama server. With it
   * the run costs nothing and touches no Claude credentials; without it, Claude Code bills the API.
   */
  baseUrl?: string;
  /** Built-in tools the agent may use. Default: file tools only (no shell). */
  tools?: string[];
  timeoutMs?: number;
  /** Extra text added to Claude Code's system prompt (project context in place of CLAUDE.md). */
  appendSystemPrompt?: string;
}

/** What a Claude Code run reported (its --output-format json result). */
export interface ClaudeCodeReport {
  ok: boolean;
  subtype: string;
  turns: number;
  durationMs: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  /** Claude Code's own cost figure: meaningless for a local model, the API bill otherwise. */
  costUsd: number;
  summary: string;
  timedOut: boolean;
}

export const DEFAULT_CODER_TOOLS = ['Read', 'Edit', 'Write', 'Glob', 'Grep'];

/**
 * Headless Claude Code (`claude -p`) in the task's worktree. Bare mode: no CLAUDE.md discovery,
 * hooks, plugins or MCP servers, so the prompt holds only what the task gives it (a local model's
 * context window is small). Edits are accepted without asking; only the listed tools exist.
 */
export class ClaudeCodeRunner implements AgentRunner {
  readonly kind = 'claude-code' as const;
  constructor(
    private readonly opts: ClaudeCodeOptions,
    private readonly spawn: Spawner,
    private readonly baseEnv: NodeJS.ProcessEnv = process.env,
  ) {}

  async run(task: CodingTask): Promise<CodingOutcome> {
    const r = await this.runReport(task);
    return { summary: r.summary, ok: r.ok };
  }

  async runReport(task: CodingTask): Promise<ClaudeCodeReport> {
    const args = [
      '--bare',
      '-p',
      task.prompt,
      '--model',
      this.opts.model,
      '--tools',
      (this.opts.tools ?? DEFAULT_CODER_TOOLS).join(','),
      '--permission-mode',
      'acceptEdits',
      '--strict-mcp-config',
      '--output-format',
      'json',
      ...(this.opts.appendSystemPrompt ? ['--append-system-prompt', this.opts.appendSystemPrompt] : []),
    ];
    const env: NodeJS.ProcessEnv = { ...this.baseEnv, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' };
    if (this.opts.baseUrl) {
      // A local endpoint: never send it a real key, and never let a real key reach the API instead.
      env.ANTHROPIC_BASE_URL = this.opts.baseUrl;
      env.ANTHROPIC_API_KEY = 'local';
      delete env.ANTHROPIC_AUTH_TOKEN;
    } else {
      // The Claude API: never an endpoint inherited from the shell, which would receive the real key.
      delete env.ANTHROPIC_BASE_URL;
    }
    const timeoutMs = this.opts.timeoutMs ?? 30 * 60_000;
    const out = await this.spawn('claude', args, { cwd: task.worktree, env, timeoutMs });
    return parseClaudeCodeReport(out.stdout, out.timedOut, out.stderr);
  }
}

/** Reads Claude Code's JSON result; anything else (a crash, a timeout) is a failed report. */
export function parseClaudeCodeReport(stdout: string, timedOut: boolean, stderr = ''): ClaudeCodeReport {
  const failed = (summary: string): ClaudeCodeReport => ({ ok: false, subtype: timedOut ? 'timeout' : 'no_result', turns: 0, durationMs: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: 0, summary, timedOut });
  const line = stdout.trim().split('\n').reverse().find((l) => l.startsWith('{'));
  if (!line) return failed(timedOut ? 'timed out' : (stderr.trim().split('\n').pop() ?? 'no output').slice(0, 300));
  let r: Record<string, unknown>;
  try {
    r = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return failed('unreadable result');
  }
  const u = (r.usage ?? {}) as Record<string, number | undefined>;
  return {
    ok: r.is_error === false && r.subtype === 'success' && !timedOut,
    subtype: String(r.subtype ?? 'unknown'),
    turns: Number(r.num_turns ?? 0),
    durationMs: Number(r.duration_ms ?? 0),
    inputTokens: u.input_tokens ?? 0,
    outputTokens: u.output_tokens ?? 0,
    cacheReadTokens: u.cache_read_input_tokens ?? 0,
    costUsd: Number(r.total_cost_usd ?? 0),
    summary: String(r.result ?? '').slice(0, 2_000),
    timedOut,
  };
}

/** An agent loop on the Claude API with file and shell tools. Built with the coder role (M5). */
export class ApiAgentRunner implements AgentRunner {
  readonly kind = 'api-agent' as const;
  constructor(readonly model: string | undefined) {}
  async run(_task: CodingTask): Promise<CodingOutcome> {
    throw new NotBuiltYetError('The API agent runner');
  }
}
