/** The roles the pipeline gives a model. Each one picks its provider and model in config. */
export const CHAT_ROLES = ['planner', 'architect', 'reviewer_correctness', 'reviewer_rules', 'reviewer_independent', 'judge', 'qa', 'summarizer'] as const;
export type ChatRole = (typeof CHAT_ROLES)[number];

export interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface ChatRequest {
  system?: string;
  messages: ChatMessage[];
  /** Upper bound on output tokens (thinking included). */
  maxTokens: number;
  /**
   * A JSON Schema the answer must follow. Claude gets it as a structured output format, Ollama
   * as its `format`; the answer text is then a JSON document (still validate it).
   */
  jsonSchema?: Record<string, unknown>;
  /**
   * Tools the model may call before it answers (Claude only; a local model refuses a request with
   * tools). Each call runs here and its result goes back to the model, up to maxToolTurns rounds.
   */
  tools?: ChatTool[];
  /** Rounds of tool calls allowed before the model must answer without tools. Default 20. */
  maxToolTurns?: number;
}

/** A tool the model can call: read-only lookups such as reading a file at a commit. */
export interface ChatTool {
  name: string;
  description: string;
  /** JSON Schema of the tool's input. */
  inputSchema: Record<string, unknown>;
  /** Runs the call and returns the text the model sees. A thrown error goes back as a tool error. */
  run(input: unknown): Promise<string>;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface ChatResult {
  text: string;
  provider: string;
  /** The model that actually answered (a fallback model, after a refusal, can differ from the one asked). */
  model: string;
  usage: TokenUsage;
  costUsd: number;
  /** 'complete', 'max_tokens' (cut off), 'refusal', or 'forced_answer' (a local model's thinking hit its cap). */
  finish: 'complete' | 'max_tokens' | 'refusal' | 'forced_answer';
  /** Tool calls the model made (0 or absent without tools). */
  toolCalls?: number;
}

/** A chat model behind a provider. The pipeline sees only this. */
export interface ChatModel {
  readonly provider: string;
  readonly model: string;
  chat(req: ChatRequest): Promise<ChatResult>;
}

export const ZERO_USAGE: TokenUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };

export function totalTokens(u: TokenUsage): number {
  return u.inputTokens + u.outputTokens + u.cacheReadTokens + u.cacheWriteTokens;
}
