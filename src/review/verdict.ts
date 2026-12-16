import type { z } from 'zod';

import type { Finding, ReviewerId, Severity, judgementSchema } from './findings.js';

type Judgement = z.infer<typeof judgementSchema>;

/** A finding after the judge: confirmed, with its final severity and every reviewer that raised it. */
export interface JudgedFinding extends Finding {
  raisedBy: ReviewerId[];
  judgeReason: string;
}

export interface ReviewVerdict {
  /**
   * 'no_verdict' when the review is incomplete (the correctness reviewer, or every reviewer, gave
   * no usable answer) or the judge failed: the findings are kept, unjudged, in `dropped`.
   */
  verdict: 'approve' | 'changes_requested' | 'no_verdict';
  confirmed: JudgedFinding[];
  /** Findings the judge could not confirm, kept for the quality measures. */
  dropped: Array<Finding & { reviewer: ReviewerId; judgeReason: string }>;
  /** Confirmed findings raised by two or more reviewers, and the count of all confirmed ones. */
  agreement: { multiReviewer: number; confirmed: number };
}

/**
 * The verdict is a rule in code, not a model's opinion: any confirmed must-fix or should-fix
 * sends the work back (changes requested); only nits, or nothing, approves.
 */
export function verdictFor(confirmed: Array<{ severity: Severity }>): 'approve' | 'changes_requested' {
  return confirmed.some((f) => f.severity === 'must_fix' || f.severity === 'should_fix') ? 'changes_requested' : 'approve';
}

/**
 * Applies the judge's rulings to the findings it was given (in order). A finding the judge
 * didn't rule on counts as unconfirmed. A duplicate adds its reviewer to the finding it repeats.
 */
export function applyJudgements(findings: Array<Finding & { reviewer: ReviewerId }>, judgements: Judgement[]): ReviewVerdict {
  const byIndex = new Map<number, Judgement>();
  for (const j of judgements) if (j.index >= 0 && j.index < findings.length && !byIndex.has(j.index)) byIndex.set(j.index, j);

  const kept = new Map<number, JudgedFinding>();
  /** For each confirmed finding, the index of the kept finding it belongs to (itself, or the root of its duplicate chain). */
  const rootOf = new Map<number, number>();
  const rank: Record<Severity, number> = { nit: 0, should_fix: 1, must_fix: 2 };
  const dropped: ReviewVerdict['dropped'] = [];
  findings.forEach((f, i) => {
    const j = byIndex.get(i);
    if (!j || !j.confirmed) {
      dropped.push({ ...f, judgeReason: j?.reason ?? 'not ruled on by the judge' });
      return;
    }
    const root = j.duplicateOf >= 0 && j.duplicateOf < i ? rootOf.get(j.duplicateOf) : undefined;
    const target = root === undefined ? undefined : kept.get(root);
    if (target && root !== undefined) {
      if (!target.raisedBy.includes(f.reviewer)) target.raisedBy.push(f.reviewer);
      // A merged group keeps its most severe ruling.
      if (rank[j.severity] > rank[target.severity]) target.severity = j.severity;
      rootOf.set(i, root);
      return;
    }
    const { reviewer, ...rest } = f;
    kept.set(i, { ...rest, severity: j.severity, raisedBy: [reviewer], judgeReason: j.reason });
    rootOf.set(i, i);
  });

  const confirmed = [...kept.values()];
  return {
    verdict: verdictFor(confirmed),
    confirmed,
    dropped,
    agreement: { multiReviewer: confirmed.filter((f) => f.raisedBy.length > 1).length, confirmed: confirmed.length },
  };
}
