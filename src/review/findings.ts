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
 * Parses a model's JSON answer against a schema. The text is tried as JSON first (it may quote
 * code with backticks inside a string); only if that fails is a fenced block unwrapped.
 */
export function parseJsonAnswer<T>(text: string, schema: z.ZodType<T>): T {
  const trimmed = text.trim();
  try {
    return schema.parse(JSON.parse(trimmed));
  } catch (first) {
    const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(trimmed);
    if (!fenced) throw first;
    return schema.parse(JSON.parse(fenced[1]!.trim()));
  }
}
