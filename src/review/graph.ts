import { Annotation, END, START, StateGraph } from '@langchain/langgraph';

import { parseUnifiedDiff } from '../checklist/diff.js';
import type { RuleMatch } from '../checklist/rules.js';
import { PartialChatError } from '../models/anthropic.js';
import type { ModelRegistry } from '../models/registry.js';
import type { ChatRole, ChatTool } from '../models/types.js';
import {
  JUDGE_JSON_SCHEMA,
  REVIEW_JSON_SCHEMA,
  type Finding,
  type ReviewerId,
  judgeResponseSchema,
  parseJsonAnswer,
  parseReviewAnswer,
} from './findings.js';
import { CORRECTNESS_SYSTEM, FULL_CONTEXT_GUIDE, INDEPENDENT_SYSTEM, JUDGE_SYSTEM, fullContextUserMessage, judgeUserMessage, reviewUserMessage, rulesSystem } from './prompts.js';
import { applyJudgements, verdictFor, type ReviewVerdict } from './verdict.js';

export interface ReviewInput {
  diff: string;
  /** The story the change implements (e.g. the ticket's description). Never the author's summary. */
  story?: string;
  checklist: RuleMatch[];
  /**
   * Full context for the Claude reviewers (correctness, independent): the changed files, the CI
   * result and read-only repository tools. Without it a reviewer sees only the diff and the story.
   * Local models never get it: their context window can't hold it, and they take no tools.
   */
  full?: FullContext;
}

export interface FullContext {
  /** Full text of the changed files after the change (deleted and binary files left out). */
  files: Array<{ path: string; content: string }>;
  ci?: string;
  tools: ChatTool[];
}

export interface ReviewDeps {
  registry: ModelRegistry;
  /**
   * The full text of a file after the change, or null; the judge reads the files findings name.
   * Called only for paths the diff changes.
   */
  readFile: (path: string) => Promise<string | null>;
}

/** What one model call cost, for the record. */
export interface CallRecord {
  step: string;
  provider: string;
  model: string;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  toolCalls?: number;
  finish: string;
}

export interface ReviewResult extends ReviewVerdict {
  notes: string[];
  calls: CallRecord[];
  findingsByReviewer: Record<ReviewerId, number>;
}

/** The largest diff the graph will review. Larger diffs are refused, never cut short silently. */
export const MAX_DIFF_CHARS = 400_000;
/** Total file text the judge is shown. */
const MAX_JUDGE_FILE_CHARS = 150_000;
const REVIEW_MAX_TOKENS = 16_000;
/** Local reviewers answer in less, leaving their context window for the diff. */
const LOCAL_REVIEW_MAX_TOKENS = 4_096;
const JUDGE_MAX_TOKENS = 16_000;

const ROLE: Record<ReviewerId, ChatRole> = {
  correctness: 'reviewer_correctness',
  rules: 'reviewer_rules',
  independent: 'reviewer_independent',
};


/** What one reviewer produced: its findings, its model call, and whether it answered, failed or was skipped. */
export interface ReviewerOutcome {
  status: 'answered' | 'failed' | 'skipped';
  findings: Array<Finding & { reviewer: ReviewerId }>;
  call?: CallRecord;
  note?: string;
  /** Wall-clock time of the model call, in milliseconds. */
  ms: number;
}

/**
 * Runs one reviewer on a change. Used by the graph, and alone by the benchmark (FS-525). Never
 * throws: a failure comes back as status 'failed' with a note.
 */
export async function runReviewer(registry: ModelRegistry, id: ReviewerId, input: ReviewInput): Promise<ReviewerOutcome> {
  const role = ROLE[id];
  if (!registry.config.roles[role]) return { status: 'skipped', findings: [], note: `${id} reviewer: no model configured, skipped`, ms: 0 };
  if (id === 'rules' && input.checklist.length === 0) return { status: 'skipped', findings: [], note: 'rules reviewer: no checklist rule applies, skipped', ms: 0 };
  const baseSystem = id === 'rules' ? rulesSystem(input.checklist) : id === 'independent' ? INDEPENDENT_SYSTEM : CORRECTNESS_SYSTEM;
  const started = Date.now();
  try {
    const model = registry.chat(role);
    const full = id !== 'rules' && model.provider !== 'ollama' ? input.full : undefined;
    const r = await model.chat({
      system: full ? `${baseSystem}\n\n${FULL_CONTEXT_GUIDE}` : baseSystem,
      messages: [{ role: 'user', content: full ? fullContextUserMessage(input.diff, input.story, full.files, input.checklist, full.ci) : reviewUserMessage(input.diff, input.story) }],
      maxTokens: model.provider === 'ollama' ? LOCAL_REVIEW_MAX_TOKENS : REVIEW_MAX_TOKENS,
      jsonSchema: REVIEW_JSON_SCHEMA,
      ...(full ? { tools: full.tools } : {}),
    });
    const call: CallRecord = {
      step: id,
      provider: r.provider,
      model: r.model,
      costUsd: r.costUsd,
      inputTokens: r.usage.inputTokens,
      outputTokens: r.usage.outputTokens,
      cacheReadTokens: r.usage.cacheReadTokens,
      cacheWriteTokens: r.usage.cacheWriteTokens,
      ...(r.toolCalls !== undefined ? { toolCalls: r.toolCalls } : {}),
      finish: r.finish,
    };
    const ms = Date.now() - started;
    if (r.finish === 'refusal') return { status: 'failed', findings: [], call, note: `${id} reviewer: the model declined`, ms };
    if (r.finish === 'max_tokens') return { status: 'failed', findings: [], call, note: `${id} reviewer: the answer was cut off at the token limit`, ms };
    const parsed = parseReviewAnswer(r.text);
    const note = parsed.dropped ? `${id} reviewer: ${parsed.dropped} finding(s) dropped for not matching the schema` : undefined;
    return { status: 'answered', findings: parsed.findings.map((f) => ({ ...f, reviewer: id })), call, ms, ...(note ? { note } : {}) };
  } catch (err) {
    // One reviewer failing doesn't stop the others; the note says what happened. A tool loop that
    // failed partway still reports what its billed rounds cost.
    const note = `${id} reviewer failed: ${(err as Error).message.split('\n')[0]}`;
    if (err instanceof PartialChatError) {
      const cfg = registry.config.roles[role]!;
      const call: CallRecord = {
        step: id,
        provider: cfg.provider,
        model: cfg.model,
        costUsd: err.costUsd,
        inputTokens: err.usage.inputTokens,
        outputTokens: err.usage.outputTokens,
        cacheReadTokens: err.usage.cacheReadTokens,
        cacheWriteTokens: err.usage.cacheWriteTokens,
        toolCalls: err.toolCalls,
        finish: 'error',
      };
      return { status: 'failed', findings: [], call, note, ms: Date.now() - started };
    }
    return { status: 'failed', findings: [], note, ms: Date.now() - started };
  }
}

const State = Annotation.Root({
  input: Annotation<ReviewInput>(),
  findings: Annotation<Array<Finding & { reviewer: ReviewerId }>>({ reducer: (a, b) => a.concat(b), default: () => [] }),
  notes: Annotation<string[]>({ reducer: (a, b) => a.concat(b), default: () => [] }),
  /** Reviewers that ran but gave no usable answer (an error, a refusal, bad JSON). Skips aren't failures. */
  failed: Annotation<ReviewerId[]>({ reducer: (a, b) => a.concat(b), default: () => [] }),
  /** Reviewers that answered. */
  answered: Annotation<ReviewerId[]>({ reducer: (a, b) => a.concat(b), default: () => [] }),
  calls: Annotation<CallRecord[]>({ reducer: (a, b) => a.concat(b), default: () => [] }),
  result: Annotation<ReviewVerdict | undefined>(),
});
type ReviewState = typeof State.State;

/**
 * The review graph. The correctness reviewer (a cloud model) runs alongside the rules reviewer
 * and then the independent one (local models, one after the other, so one model swap at most).
 * The judge checks every finding against the code, and the verdict is a rule in code. Shadow
 * mode: the result is returned for the caller to write down; nothing is posted anywhere.
 */
export function buildReviewGraph(deps: ReviewDeps) {
  const reviewer = (id: ReviewerId) => async (s: ReviewState): Promise<Partial<ReviewState>> => {
    const out = await runReviewer(deps.registry, id, s.input);
    return {
      notes: out.note ? [out.note] : [],
      findings: out.findings,
      calls: out.call ? [out.call] : [],
      ...(out.status === 'failed' ? { failed: [id] } : out.status === 'answered' ? { answered: [id] } : {}),
    };
  };

  const judge = async (s: ReviewState): Promise<Partial<ReviewState>> => {
    // A review that didn't happen must not read as "found nothing": without the correctness
    // reviewer's answer, or with no reviewer answering at all, there is no verdict.
    const incomplete = s.failed.includes('correctness') ? 'the correctness reviewer gave no usable answer' : s.answered.length === 0 ? 'no reviewer gave a usable answer' : undefined;
    if (incomplete) {
      return {
        result: {
          verdict: 'no_verdict',
          confirmed: [],
          dropped: s.findings.map((f) => ({ ...f, judgeReason: `unjudged: ${incomplete}` })),
          agreement: { multiReviewer: 0, confirmed: 0 },
        },
        notes: [`no verdict: ${incomplete}`],
      };
    }
    if (s.findings.length === 0) {
      return { result: { verdict: verdictFor([]), confirmed: [], dropped: [], agreement: { multiReviewer: 0, confirmed: 0 } } };
    }
    const files: Array<{ path: string; content: string }> = [];
    let budget = MAX_JUDGE_FILE_CHARS;
    const changed = new Set(parseUnifiedDiff(s.input.diff).map((f) => f.path));
    // Only files the change touches: a model-named path can't pull other files into the prompt.
    for (const path of [...new Set(s.findings.map((f) => f.file))].filter((p) => changed.has(p))) {
      const content = await deps.readFile(path);
      if (content === null || content.length > budget) continue;
      files.push({ path, content });
      budget -= content.length;
    }
    const noVerdict = (why: string, calls: CallRecord[] = []): Partial<ReviewState> => ({
      result: {
        verdict: 'no_verdict',
        confirmed: [],
        dropped: s.findings.map((f) => ({ ...f, judgeReason: `unjudged: ${why}` })),
        agreement: { multiReviewer: 0, confirmed: 0 },
      },
      notes: [`judge failed: ${why}`],
      calls,
    });
    try {
      const r = await deps.registry.chat('judge').chat({
        system: JUDGE_SYSTEM,
        messages: [{ role: 'user', content: judgeUserMessage(s.input.diff, s.input.story, s.findings, files) }],
        maxTokens: JUDGE_MAX_TOKENS,
        jsonSchema: JUDGE_JSON_SCHEMA,
      });
      const call: CallRecord = { step: 'judge', provider: r.provider, model: r.model, costUsd: r.costUsd, inputTokens: r.usage.inputTokens, outputTokens: r.usage.outputTokens, finish: r.finish };
      if (r.finish === 'refusal') return noVerdict('the model declined to rule', [call]);
      const parsed = parseJsonAnswer(r.text, judgeResponseSchema);
      return { result: applyJudgements(s.findings, parsed.judgements), calls: [call] };
    } catch (err) {
      // The reviewers' findings and costs are kept, and the file still gets written.
      return noVerdict((err as Error).message.split('\n')[0] ?? 'unknown error');
    }
  };

  return new StateGraph(State)
    .addNode('correctness', reviewer('correctness'))
    .addNode('rules', reviewer('rules'))
    .addNode('independent', reviewer('independent'))
    .addNode('judge', judge)
    .addEdge(START, 'correctness')
    .addEdge(START, 'rules')
    .addEdge('rules', 'independent')
    .addEdge(['correctness', 'independent'], 'judge')
    .addEdge('judge', END)
    .compile();
}

/** Runs one review; afterwards the resident local model is loaded again if a swap displaced it. */
export async function runReview(deps: ReviewDeps, input: ReviewInput): Promise<ReviewResult> {
  if (input.diff.length > MAX_DIFF_CHARS) {
    throw new Error(`The diff is ${input.diff.length} characters; the review graph takes at most ${MAX_DIFF_CHARS}. Review it in parts.`);
  }
  try {
    const out = await buildReviewGraph(deps).invoke({ input });
    const result = out.result!;
    const findingsByReviewer: Record<ReviewerId, number> = { correctness: 0, rules: 0, independent: 0 };
    for (const f of out.findings) findingsByReviewer[f.reviewer] += 1;
    return { ...result, notes: out.notes, calls: out.calls, findingsByReviewer };
  } finally {
    await deps.registry.finish().catch(() => undefined);
  }
}
