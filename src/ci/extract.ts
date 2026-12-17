/**
 * The deterministic first pass of CI triage: trims a failing CI log to what explains the failure,
 * so a small local model can read it (or a reviewer can, when no model is available). No model
 * is involved here.
 */

export interface LogLine {
  /** The CI step the line came from, when the log says (GitHub's `gh run view --log-failed`). */
  step: string;
  text: string;
}

/** The most text the extract keeps: it must fit a local model's context with room to answer. */
export const MAX_EXTRACT_CHARS = 12_000;

// ANSI color codes, written raw or as caret notation (^[[31m) when the log was escaped.
const ANSI = /(?:\u001b|\^\[)\[[0-9;]*[A-Za-z]/g;
// A leading ISO timestamp, and the byte-order mark GitHub puts at the start of a step's log.
const TIMESTAMP = /^﻿?\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z ?/;

/** Lines that are noise in any project's log, however often they repeat. */
const NOISE = [
  /DeprecationWarning|ExperimentalWarning/,
  /^\s*at (?:node:|internal\/|process\.|async )/, // runtime frames of a stack trace
  /node_modules\/(?!.*\.test\.)/, // library frames
  /^##\[(?:group|endgroup)\]/,
  /^\s*$/,
  /^\s*(?:✔|✓|√|ok \d+ )/, // a passing test, whatever its name says
  /^=+(?: Coverage summary =+)?$/,
  /^(?:Statements|Branches|Functions|Lines)\s*:/,
];

/** Where a test runner's or tool's own account of the failure starts. */
const FAILURE_START = [
  /^\s*\d+ failing\b/, // Mocha
  /^\s*✖ failing tests:/, // node:test
  /^\s*(?:FAIL|●) /, // Jest, Vitest
  /^Tests?:\s+\d+ failed/, // Jest summary
  /\berror TS\d+:/, // tsc
  /^\s*✖ \d+ problems?/, // ESLint summary
  /^npm ERR!|^npm error /,
];

/** The heading of one failure in a runner's report. */
const FAILURE_HEADING = /^\s*(?:\d+\) |● )/;

/** Lines worth keeping wherever they appear. */
const SIGNAL = [/\b(?:Error|Exception|AssertionError|FAILED?|failing)\b/, /\bE[A-Z]{3,}\b.*\d+\.\d+\.\d+\.\d+/, /error TS\d+:/, /^##\[error\]/, /✖/, /expected .* to /i];

/**
 * Parses a log. GitHub's failed-step log is "<job>\t<step>\t<timestamp> <text>" per line; any other
 * log is taken line by line with no step.
 */
export function parseLog(raw: string): LogLine[] {
  return raw.split('\n').map((line) => {
    const parts = line.split('\t');
    const [step, rest] = parts.length >= 3 ? [parts[1]!, parts.slice(2).join('\t')] : ['', line];
    return { step, text: rest.replace(TIMESTAMP, '').replace(/^\uFEFF/, '').replace(ANSI, '').replace(/\r$/, '') };
  });
}

/** A line with its numbers blanked, so repeats that differ only in ids or times collapse. */
const shape = (s: string) => s.replace(/\d+/g, '#').trim();

export interface Extract {
  /** Failing steps, from the log (or as given by the caller from the run's metadata). */
  steps: string[];
  /** The trimmed text: per failing step, the failure section and other error lines. */
  text: string;
  /** True when a test runner's or tool's failure section was found. */
  foundFailureSection: boolean;
  /** True when the extract had to be cut to fit MAX_EXTRACT_CHARS. */
  truncated: boolean;
}

/**
 * Builds the extract: per step, everything from the first failure section on, plus the error
 * lines before it; noise dropped and repeats collapsed; cut to fit.
 */
export function extractFailures(raw: string, failingSteps: string[] = []): Extract {
  const lines = parseLog(raw);
  const steps = failingSteps.length ? failingSteps : [...new Set(lines.map((l) => l.step).filter(Boolean))];
  const groups = steps.length ? steps.map((s) => ({ step: s, lines: lines.filter((l) => l.step === s) })) : [{ step: '', lines }];
  // A step the metadata names but the log doesn't show still gets its heading.
  let foundFailureSection = false;
  const sections: string[] = [];
  for (const g of groups) {
    const start = g.lines.findIndex((l) => FAILURE_START.some((re) => re.test(l.text)));
    if (start !== -1) foundFailureSection = true;
    const kept: string[] = [];
    // Repeats collapse within one failure: each numbered failure (Mocha's "2) ...", Jest's "●")
    // starts afresh, so a second failure that looks like the first is never dropped.
    let seen = new Map<string, number>();
    const keep = (text: string) => {
      if (NOISE.some((re) => re.test(text))) return;
      if (FAILURE_HEADING.test(text)) seen = new Map();
      const k = shape(text);
      const n = (seen.get(k) ?? 0) + 1;
      seen.set(k, n);
      if (n === 2) kept.push('  [repeated lines like the one above left out]');
      if (n > 1) return;
      kept.push(text.trimEnd());
    };
    // With a failure section, it is the account of the failure: keep it alone, since error lines
    // before it are mostly errors the passing tests produced on purpose. Without one, keep every
    // error-looking line of the step.
    g.lines.forEach((l, i) => {
      if (start !== -1) {
        if (i >= start) keep(l.text);
      } else if (SIGNAL.some((re) => re.test(l.text))) keep(l.text);
    });
    // No failure section and no error lines: the step's last lines are the best clue.
    if (!kept.length) g.lines.slice(-20).forEach((l) => keep(l.text));
    sections.push(`${g.step ? `== Step: ${g.step} ==\n` : ''}${kept.join('\n')}`);
  }
  let text = sections.join('\n\n');
  let truncated = false;
  if (text.length > MAX_EXTRACT_CHARS) {
    text = `${text.slice(0, MAX_EXTRACT_CHARS)}\n[cut: the extract was longer than ${MAX_EXTRACT_CHARS} characters]`;
    truncated = true;
  }
  return { steps, text, foundFailureSection, truncated };
}
