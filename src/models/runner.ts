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

/** Headless Claude Code (`claude -p`) in the task's worktree. Built with the coder role (M5). */
export class ClaudeCodeRunner implements AgentRunner {
  readonly kind = 'claude-code' as const;
  async run(_task: CodingTask): Promise<CodingOutcome> {
    throw new NotBuiltYetError('The headless Claude Code runner');
  }
}

/** An agent loop on the Claude API with file and shell tools. Built with the coder role (M5). */
export class ApiAgentRunner implements AgentRunner {
  readonly kind = 'api-agent' as const;
  constructor(readonly model: string | undefined) {}
  async run(_task: CodingTask): Promise<CodingOutcome> {
    throw new NotBuiltYetError('The API agent runner');
  }
}
