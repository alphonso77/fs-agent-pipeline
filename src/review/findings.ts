import { z } from 'zod';

/** How bad a finding is. The verdict rule reads only this. */
export const SEVERITIES = ['must_fix', 'should_fix', 'nit'] as const;
export type Severity = (typeof SEVERITIES)[number];

/** The reviewers, by lens. */
export const REVIEWERS = ['correctness', 'rules', 'independent'] as const;
export type ReviewerId = (typeof REVIEWERS)[number];

/** One finding as a reviewer reports it: the same shape for every reviewer and model. */
export const findingSchema = z.strictObject({
  file: z.string().min(1),
  /** Line in the new file; 0 when the finding is about the file as a whole. */
  line: z.number().int().nonnegative(),
  problem: z.string().min(1),
  /** A concrete input or sequence that goes wrong. */
  failingCase: z.string().min(1),
  severity: z.enum(SEVERITIES),
});
export type Finding = z.infer<typeof findingSchema>;

export const reviewResponseSchema = z.strictObject({ findings: z.array(findingSchema) });

/** The judge's ruling on one finding, by its index in the list it was given. */
export const judgementSchema = z.strictObject({
  index: z.number().int().nonnegative(),
  /** True only when the judge could confirm the problem from the code it was shown. */
  confirmed: z.boolean(),
  severity: z.enum(SEVERITIES),
  /** The index of an earlier finding this one repeats, or -1. */
  duplicateOf: z.number().int(),
  reason: z.string().min(1),
});
export const judgeResponseSchema = z.strictObject({ judgements: z.array(judgementSchema) });

/**
 * JSON Schemas for structured output. Written by hand to the subset both providers accept
 * (objects with every property required and no others; enums; integers).
 */
const findingJson = {
  type: 'object',
  additionalProperties: false,
  required: ['file', 'line', 'problem', 'failingCase', 'severity'],
  properties: {
    file: { type: 'string', description: 'Path of the file, as in the diff.' },
    line: { type: 'integer', description: 'Line in the new file; 0 for the file as a whole.' },
    problem: { type: 'string', description: 'What is wrong, in one or two sentences.' },
    failingCase: { type: 'string', description: 'A concrete input or sequence of events that goes wrong.' },
    severity: { type: 'string', enum: [...SEVERITIES] },
  },
} as const;

export const REVIEW_JSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['findings'],
  properties: { findings: { type: 'array', items: findingJson } },
} as const;

export const JUDGE_JSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['judgements'],
  properties: {
    judgements: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['index', 'confirmed', 'severity', 'duplicateOf', 'reason'],
        properties: {
          index: { type: 'integer' },
          confirmed: { type: 'boolean' },
          severity: { type: 'string', enum: [...SEVERITIES] },
          duplicateOf: { type: 'integer', description: 'Index of an earlier finding this repeats, or -1.' },
          reason: { type: 'string' },
        },
      },
    },
  },
} as const;

/**
 * Parses a model's JSON answer against a schema. An answer that starts as a JSON object is parsed
 * as one (it may quote code fenced in backticks inside a string, which must not be mistaken for the
 * answer); otherwise a fenced block is unwrapped.
 */
export function parseJsonAnswer<T>(text: string, schema: z.ZodType<T>): T {
  return schema.parse(parseJsonText(text));
}

function parseJsonText(text: string): unknown {
  const trimmed = text.trim();
  if (trimmed.startsWith('{')) {
    try {
      return JSON.parse(trimmed);
    } catch (err) {
      // A JSON object followed by a stray line of prose: parse up to the last closing brace.
      const end = trimmed.lastIndexOf('}');
      if (end > 0 && end < trimmed.length - 1) return JSON.parse(trimmed.slice(0, end + 1));
      throw err;
    }
  }
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(trimmed);
  return JSON.parse((fenced ? fenced[1]! : trimmed).trim());
}

/**
 * Parses a reviewer's answer, keeping each finding that matches the schema and counting the rest.
 * Structured output holds a model to the JSON shape, but not to every rule here (a non-empty
 * string, a line that isn't negative), and one bad finding shouldn't cost the others.
 */
export function parseReviewAnswer(text: string): { findings: Finding[]; dropped: number } {
  const raw = parseJsonText(text);
  const shape = z.object({ findings: z.array(z.unknown()) }).parse(raw);
  const findings: Finding[] = [];
  for (const f of shape.findings) {
    const ok = findingSchema.safeParse(f);
    if (ok.success) findings.push(ok.data);
  }
  return { findings, dropped: shape.findings.length - findings.length };
}
