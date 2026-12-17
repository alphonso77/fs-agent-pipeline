import type { RuleMatch } from '../checklist/rules.js';
import type { Finding, ReviewerId } from './findings.js';

const SEVERITY_GUIDE = `Severity:
- must_fix: wrong behavior, a security or privacy hole, data loss or corruption, a tenant seeing another tenant's data, wrong billing, personal data kept that should be erased.
- should_fix: a likely bug, an unhandled case that will happen in practice, new behavior with no test, a broken project rule.
- nit: style, naming, a comment, anything that doesn't change behavior.`;

const OUTPUT_GUIDE = `Report only problems you can point to in this change, each with the file, the line in the new file (0 for the whole file) and a concrete failing case. Don't report what the change doesn't touch, and don't praise. An empty list is a good answer when you find nothing real. Answer with JSON only, in the requested format.`;

export const CORRECTNESS_SYSTEM = `You are a senior engineer reviewing a code change for correctness: logic errors, edge cases, concurrency, error handling, security, tenant isolation, data integrity and billing. You see the change and the story it implements, never the author's own description of it; judge the code, not intentions.

${SEVERITY_GUIDE}

${OUTPUT_GUIDE}`;

export const INDEPENDENT_SYSTEM = `You are reviewing a code change on your own, as a second, independent reviewer. Look for anything that would make it behave wrongly: logic, edge cases, error paths, concurrency, security, data handling. Think about how the code runs, not how it reads.

${SEVERITY_GUIDE}

${OUTPUT_GUIDE}`;

export function rulesSystem(matches: RuleMatch[]): string {
  const rules = matches.map((m) => `- [${m.id}] ${m.title} (see ${m.ref}). Applies because: ${m.reasons.join('; ')}`).join('\n');
  return `You check a code change against this project's own rules. Check only the rules listed below, which a checklist matched to this change; ignore everything else. For each rule, decide whether the change breaks it. A broken rule is usually should_fix; use must_fix only when breaking it also causes wrong behavior, a security or privacy problem, or data loss. Name the rule id at the start of "problem".

Rules that apply to this change:
${rules}

${SEVERITY_GUIDE}

${OUTPUT_GUIDE}`;
}

/** Added to a reviewer's system prompt when it gets the full context and tools. */
export const FULL_CONTEXT_GUIDE = `Besides the change, you get the full text of the files it changes, the project's known traps that a checklist matched to it, and the CI result when there is one. You also have read-only tools to read and search the repository as it is with the change applied. Use them to check what the change touches beyond the diff: callers of changed functions, tests that pin the old behavior, types, schema, and the code paths a failing case would take. Review the change, not the rest of the repository: report only problems this change introduces or makes worse.`;

export function fullContextUserMessage(
  diff: string,
  story: string | undefined,
  files: Array<{ path: string; content: string }>,
  checklist: RuleMatch[],
  ci: string | undefined,
): string {
  const traps = checklist.map((m) => `- ${m.title} (${m.ref}). Matched because: ${m.reasons.join('; ')}`).join('\n');
  const fileText = files.map((f) => `--- ${f.path} (after the change) ---\n${f.content}`).join('\n\n');
  return [
    story ? `The story this change implements:\n\n${story}` : '',
    `The change (git diff):\n\n${diff}`,
    fileText ? `Full text of the changed files, after the change:\n\n${fileText}` : '',
    traps ? `Known traps in this project that apply to this change (from its checklist):\n${traps}` : '',
    ci ? `CI result for this change:\n${ci}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');
}

export function reviewUserMessage(diff: string, story: string | undefined): string {
  return `${story ? `The story this change implements:\n\n${story}\n\n` : ''}The change (git diff):\n\n${diff}`;
}

export const JUDGE_SYSTEM = `You are the judge for a code review. Several reviewers reported findings on one change. Check each finding against the code you are shown and rule on it:
- confirmed: true only if the code shown proves the problem. A finding you can't verify from the code, that rests on a guess about code you can't see, or whose failing case wouldn't actually fail, is not confirmed.
- severity: your own call, using the same scale (must_fix, should_fix, nit).
- duplicateOf: if a finding describes the same problem as an earlier one in the list, give that earlier index; otherwise -1.
- reason: one sentence on why.
Rule on every finding, by its index. Answer with JSON only, in the requested format.`;

export function judgeUserMessage(
  diff: string,
  story: string | undefined,
  findings: Array<Finding & { reviewer: ReviewerId }>,
  files: Array<{ path: string; content: string }>,
): string {
  const list = findings
    .map((f, i) => `[${i}] (${f.reviewer}, ${f.severity}) ${f.file}:${f.line}\nProblem: ${f.problem}\nFailing case: ${f.failingCase}`)
    .join('\n\n');
  const fileText = files.map((f) => `--- ${f.path} (after the change) ---\n${f.content}`).join('\n\n');
  return `${story ? `The story:\n\n${story}\n\n` : ''}The change (git diff):\n\n${diff}\n\n${fileText ? `Full text of the files the findings name:\n\n${fileText}\n\n` : ''}Findings to rule on:\n\n${list}`;
}
