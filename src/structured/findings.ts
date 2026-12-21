import { z } from 'zod';
import { extractJson, extractTag, extractTagLenient } from './extract.js';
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

/** Any raw finding item (valid or not) that blocks: `"regression": true` or a high/critical severity. Reads items one by one, so a malformed sibling cannot hide one. */
export function hasRawBlockingItem(text: string): boolean {
  try {
    const raw: unknown = extractJson(text, 'findings', z.unknown());
    const items: unknown = Array.isArray(raw) ? raw : (raw as { findings?: unknown } | null)?.findings;
    return Array.isArray(items) && items.some((f) => {
      const item = f as { regression?: unknown; severity?: unknown } | null;
      return item?.regression === true || item?.severity === 'high' || item?.severity === 'critical';
    });
  } catch {
    return false;
  }
}

/**
 * A new review's <findings> block must parse and give every finding a boolean `regression`. False when it does not, or when
 * the block never closes (a truncated reply); true when it does or there is no block at all (the schema itself stays
 * permissive for older reviews).
 */
export function findingsClassified(text: string): boolean {
  if (extractTag(text, 'findings') === undefined) return !/<findings>/i.test(text);
  try {
    return extractFindings(text).findings.every((f) => typeof f.regression === 'boolean');
  } catch {
    return false;
  }
}

/**
 * Every item of the <findings> block as a valid, classified finding, for a record the host publishes: a finding with no
 * boolean `regression` is marked `true` (it may be one), and an item that fails validation keeps its readable fields, the
 * rest filled in (severity high, kind correctness). `issue` says which applied. A block with no item list to read (invalid
 * JSON, never closed) is one invalid finding carrying its raw text. Undefined when there is no block at all.
 */
export function recoverFindings(text: string): Array<{ finding: Finding; issue?: 'unclassified' | 'invalid' }> | undefined {
  let raw: unknown;
  try {
    raw = extractJson(text, 'findings', z.unknown());
  } catch {
    raw = undefined;
  }
  const items: unknown = Array.isArray(raw) ? raw : (raw as { findings?: unknown } | null)?.findings;
  if (!Array.isArray(items)) {
    if (!/<findings>/i.test(text)) return undefined;
    const evidence = (extractTagLenient(text, 'findings')?.text ?? '').slice(0, 500);
    return [{ finding: { severity: 'high', kind: 'correctness', title: 'Findings block that could not be read', evidence, regression: true }, issue: 'invalid' }];
  }
  return items.map((item: unknown) => {
    const parsed = findingItemSchema.safeParse(item);
    if (parsed.success) {
      const f = parsed.data;
      return typeof f.regression === 'boolean' ? { finding: f } : { finding: { ...f, regression: true }, issue: 'unclassified' as const };
    }
    const o = (typeof item === 'object' && item !== null ? item : {}) as Record<string, unknown>;
    const pick = <T extends string>(v: unknown, allowed: readonly T[], fallback: T): T => (allowed.includes(v as T) ? (v as T) : fallback);
    const finding: Finding = {
      severity: pick(o['severity'], FINDING_SEVERITIES, 'high'),
      kind: pick(o['kind'], FINDING_KINDS, 'correctness'),
      title: typeof o['title'] === 'string' ? o['title'] : 'Finding that failed validation',
      evidence: typeof o['evidence'] === 'string' ? o['evidence'] : JSON.stringify(item) ?? '',
      regression: typeof o['regression'] === 'boolean' ? o['regression'] : true,
    };
    return { finding, issue: 'invalid' as const };
  });
}
