import type { ChatModel } from '../models/types.js';
import { extractFailures } from './extract.js';

/** What the CI system says about a run. */
export interface RunInfo {
  /** e.g. completed, in_progress, queued. */
  status: string;
  /** e.g. success, failure, cancelled, timed_out; null while running. */
  conclusion: string | null;
  failingSteps: string[];
}

export interface TriageResult {
  /** The triage text handed to the reviewer and the coder. */
  text: string;
  /** passed, failed, not_finished or no_result (cancelled, timed out, skipped). */
  outcome: 'passed' | 'failed' | 'not_finished' | 'no_result';
  usedModel: boolean;
  /** Why the local model wasn't used, when it wasn't. */
  note?: string;
}

export interface TriageDeps {
  /**
   * The summarizer (the local model, ADR-0012). It reads the extract, never the full raw log. CI
   * logs come from tests run on synthetic data; the triage, or the extract when there is none, goes
   * on to the reviewer.
   */
  model?: ChatModel;
  /** A reason not to call the local model now (a quiet window), or undefined. */
  holdReason?: () => string | undefined;
}

export const TRIAGE_SYSTEM = `You triage a failing CI run for a code reviewer and the engineer who will fix it. You get an extract of the run's log: for each failing step, the test runner's or tool's own report of the failure.

Report, in plain Markdown, at most 20 lines:
- each failing step, by name;
- each failing test: its name and, where the extract shows it, its file and line;
- the key error for each, in a line or two, quoted closely from the extract;
- when the extract shows a diff of expected and actual values, the lines that differ (the ones marked + or -), quoted exactly.

Use only what the extract shows. Don't guess at causes or fixes, and don't mention tests that passed. If the extract doesn't show why a step failed, say so.`;

const MAX_TRIAGE_TOKENS = 1_500;

/** Triage of one CI run. Never throws for a model failure: it falls back to the extract. */
export async function triageRun(deps: TriageDeps, info: RunInfo | undefined, log: string | undefined): Promise<TriageResult> {
  if (info && info.status !== 'completed') {
    return { text: `CI hasn't finished on this commit (status: ${info.status}), so there is no result yet.`, outcome: 'not_finished', usedModel: false };
  }
  if (info?.conclusion === 'success') return { text: 'CI passed on this commit.', outcome: 'passed', usedModel: false };
  // A run that timed out stopped partway; its log shows where, so it is triaged like a failure.
  if (info && info.conclusion !== 'failure' && info.conclusion !== 'timed_out') {
    return { text: `CI ended as "${info.conclusion ?? 'unknown'}" on this commit, without a result.`, outcome: 'no_result', usedModel: false };
  }

  const extract = extractFailures(log ?? '', info?.failingSteps ?? []);
  const verb = info?.conclusion === 'timed_out' ? 'timed out' : 'failed';
  const stepsLine = extract.steps.length ? `CI ${verb} on this commit, in: ${extract.steps.join('; ')}.` : `CI ${verb} on this commit.`;
  const fallback = (note: string): TriageResult => ({
    text: `${stepsLine}\n\nLog extract (${note}):\n\n${extract.text || '(the log showed nothing for the failing steps)'}`,
    outcome: 'failed',
    usedModel: false,
    note,
  });

  if (!deps.model) return fallback('no model configured for triage');
  const hold = deps.holdReason?.();
  if (hold) return fallback(hold);
  if (!extract.text.trim()) return fallback('nothing in the log to triage');

  try {
    const r = await deps.model.chat({
      system: TRIAGE_SYSTEM,
      messages: [{ role: 'user', content: `Log extract of the failing CI run${extract.truncated ? ' (cut to fit)' : ''}:\n\n${extract.text}` }],
      maxTokens: MAX_TRIAGE_TOKENS,
    });
    const answer = r.text.trim();
    if (!answer || r.finish === 'max_tokens') return fallback('the local model gave no usable triage');
    return { text: `${stepsLine}\n\n${answer}`, outcome: 'failed', usedModel: true };
  } catch (err) {
    return fallback(`the local model failed: ${(err as Error).message.split('\n')[0]!.slice(0, 200)}`);
  }
}
