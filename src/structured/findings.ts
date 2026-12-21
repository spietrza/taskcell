import { z } from 'zod';
import { extractJson, extractTag } from './extract.js';
import { FINDING_SEVERITIES, FINDING_KINDS } from '../wire.js';

// Enum vocabularies live in src/wire.ts (the shared desktop contract — S7); zod derives from them.
const findingItemSchema = z.object({
  severity: z.enum(FINDING_SEVERITIES),
  kind: z.enum(FINDING_KINDS),
  title: z.string(),
  evidence: z.string(),
  // The reviewer's own classification, kept in the posted record: an out-of-scope answer needs an explicit `false`.
  regression: z.boolean().nullish().transform((b) => b ?? undefined),
});

/** Accepts either a bare findings array or the wrapped-object shape; normalizes to the object shape. */
export const findingsSchema = z.preprocess(
  (v) => (Array.isArray(v) ? { findings: v } : v),
  z.object({ findings: z.array(findingItemSchema) }),
);

export type Findings = z.infer<typeof findingsSchema>;
export type Finding = Findings['findings'][number];

/** Parse a <findings> JSON block emitted by an adversarial reviewer. */
export function extractFindings(text: string): Findings {
  return extractJson(text, 'findings', findingsSchema);
}

/** Some item of the <findings> block carries `"regression": true`, even when a sibling makes the block fail validation. */
export function hasRegressionFlag(text: string): boolean {
  try {
    const raw: unknown = extractJson(text, 'findings', z.unknown());
    const items: unknown = Array.isArray(raw) ? raw : (raw as { findings?: unknown } | null)?.findings;
    return Array.isArray(items) && items.some((f) => (f as { regression?: unknown } | null)?.regression === true);
  } catch {
    return false;
  }
}

/**
 * A new review's <findings> block must parse and give every finding a boolean `regression`. False when it does not;
 * true when it does or there is no block at all (the schema itself stays permissive for older reviews).
 */
export function findingsClassified(text: string): boolean {
  if (extractTag(text, 'findings') === undefined) return true;
  try {
    return extractFindings(text).findings.every((f) => typeof f.regression === 'boolean');
  } catch {
    return false;
  }
}
