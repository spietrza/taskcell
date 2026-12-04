import { z } from 'zod';
import { extractJson } from '../structured/extract.js';
import { StructuredOutputError } from '../core/errors.js';

/** Tag the tech-spec stage wraps its machine-checkable manifest in (see pipeline.ts's prompt). */
export const SPEC_MANIFEST_TAG = 'spec_manifest';

/** Machine-checkable obligations a tech spec declares, emitted as a `<spec_manifest>` JSON block. */
export const specManifestSchema = z.object({
  files: z.array(z.object({ path: z.string(), required: z.boolean().optional() })).optional(),
  tests: z.array(z.object({ id: z.string(), file: z.string(), required: z.boolean().optional() })).optional(),
  acceptance: z
    .array(
      z.object({
        id: z.string(),
        description: z.string().optional(),
        /** Set when the AC defines an artifact (e.g. a pre-change golden file) that must exist post-diff. */
        artifact: z.string().optional(),
        required: z.boolean().optional(),
      }),
    )
    .optional(),
  /** Producer/consumer pairs: if `consumer` is in the diff, `producer` must be too (dangling-consumer check). */
  dependencies: z.array(z.object({ consumer: z.string(), producer: z.string() })).optional(),
  /** Planned implementation steps: the implementer's deviation table must carry one row per step. */
  steps: z.array(z.object({ id: z.string(), description: z.string().optional() })).optional(),
  /**
   * Obligations that cannot live in the diff at all (e.g. CI workflow YAML — copy-back drops it) and so
   * must instead appear verbatim in the PR body for a human to apply by hand. `contains` is the exact
   * text the body must contain: a fenced ```yaml block or a named heading, for example.
   */
  prBody: z
    .array(
      z.object({
        id: z.string(),
        description: z.string().optional(),
        contains: z.string(),
        required: z.boolean().optional(),
      }),
    )
    .optional(),
});

export type SpecManifest = z.infer<typeof specManifestSchema>;

/** Parse the `<spec_manifest>` block from a tech spec. Returns undefined for legacy specs (no manifest) — never throws, so absence is always advisory-only, never a hard fail. */
export function parseSpecManifest(specText: string): SpecManifest | undefined {
  try {
    return extractJson(specText, SPEC_MANIFEST_TAG, specManifestSchema);
  } catch (err) {
    if (err instanceof StructuredOutputError) return undefined;
    throw err;
  }
}

/**
 * Best-effort Conventional-Commits scope for a PR title: the most common module among the manifest's
 * declared files (the segment after `src/` or `apps/`, else the file's first path segment). Undefined
 * when the manifest declares no files — the scope is optional, never a hard requirement.
 */
export function primaryModuleScope(manifest: SpecManifest | undefined): string | undefined {
  const counts = new Map<string, number>();
  for (const file of manifest?.files ?? []) {
    const parts = file.path.split('/');
    const module = (parts[0] === 'src' || parts[0] === 'apps') && parts[1] !== undefined ? parts[1] : parts[0];
    if (module === undefined || module === '') continue;
    counts.set(module, (counts.get(module) ?? 0) + 1);
  }
  // Map iteration follows insertion (first-seen) order; strict `>` keeps the first-seen module on ties.
  let best: string | undefined;
  let bestCount = 0;
  for (const [module, count] of counts) {
    if (count > bestCount) {
      best = module;
      bestCount = count;
    }
  }
  return best;
}

/** Extract every file path touched by a unified diff (both sides of renames), deduped. */
export function extractDiffFiles(diff: string): string[] {
  const files = new Set<string>();
  const re = /^diff --git a\/(.+?) b\/(.+)$/gm;
  for (const match of diff.matchAll(re)) {
    if (match[1] !== undefined) files.add(match[1]);
    if (match[2] !== undefined) files.add(match[2]);
  }
  return [...files];
}

/** Split a unified diff into per-file sections, keyed by the (post-image) path. */
export function diffSections(diff: string): Map<string, string> {
  const sections = new Map<string, string>();
  const parts = diff.split(/^diff --git /m).slice(1);
  for (const part of parts) {
    const header = part.slice(0, part.indexOf('\n'));
    const match = /^a\/(.+?) b\/(.+)$/.exec(header);
    const path = match?.[2] ?? match?.[1];
    if (path !== undefined) sections.set(path, part);
  }
  return sections;
}

/** Language-agnostic signals that an added diff line introduces test content (not just a modified assertion). */
const TEST_LINE_PATTERNS = [
  /\b(?:it|describe|test)\s*\(/, // JS/TS
  /\bdef\s+test_\w+/, // Python
  /\bfunc\s+Test\w+/, // Go
  /#\[test\]/, // Rust
];

function sectionAddsTestContent(section: string | undefined): boolean {
  if (section === undefined) return false;
  return section
    .split('\n')
    .some((line) => line.startsWith('+') && !line.startsWith('+++') && TEST_LINE_PATTERNS.some((re) => re.test(line)));
}

/** Whether the diff adds new test content to `file` — a new file or new test blocks in an existing one. */
export function diffAddsTestContent(diff: string, file: string): boolean {
  return sectionAddsTestContent(diffSections(diff).get(file));
}

/** Status of one deviation-table row; every status but `implemented` needs a one-line justification. */
export const DEVIATION_STATUSES = ['implemented', 'deviated', 'partial', 'missing', 'added'] as const;
export type DeviationStatus = (typeof DEVIATION_STATUSES)[number];

/** Tag the implementer wraps its per-step deviation table in. */
export const DEVIATION_TABLE_TAG = 'deviation_table';

export interface DeviationRow {
  step: string;
  status: DeviationStatus;
  justification: string;
}

/** Parse `| step | status | justification |` markdown rows (header, separator and unknown-status rows are skipped). */
export function parseDeviationTable(text: string): DeviationRow[] {
  const rows: DeviationRow[] = [];
  for (const line of text.replace(/\r\n/g, '\n').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('|')) continue;
    const cells = trimmed.replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
    const step = (cells[0] ?? '').replace(/[`*]/g, '');
    const status = (cells[1] ?? '').replace(/[`*_]/g, '').toLowerCase();
    if (step === '' || !(DEVIATION_STATUSES as readonly string[]).includes(status)) continue;
    rows.push({ step, status: status as DeviationStatus, justification: cells.slice(2).join('|').trim() });
  }
  return rows;
}

export interface DeviationGap {
  step: string;
  problem: string;
}

/**
 * Deterministic table-vs-manifest check: every spec step needs exactly one row, every non-`implemented`
 * row (duplicates and `added` rows included) a justification.
 */
export function checkDeviationTable(steps: { id: string }[], tableText: string): DeviationGap[] {
  const rows = parseDeviationTable(tableText);
  const gaps: DeviationGap[] = [];
  for (const { id } of steps) {
    const count = rows.filter((r) => r.step === id).length;
    if (count === 0) gaps.push({ step: id, problem: 'no row in the deviation table' });
    else if (count > 1) gaps.push({ step: id, problem: `${count} rows in the deviation table (one per step)` });
  }
  for (const r of rows) {
    if (r.status !== 'implemented' && r.justification === '') gaps.push({ step: r.step, problem: `${r.status} without a justification` });
  }
  return gaps;
}

/** The deviation table as a PR-body section, from the rows parsed out of `tableText`; empty when it has none. */
export function renderDeviationTable(tableText: string): string {
  const rows = parseDeviationTable(tableText);
  if (rows.length === 0) return '';
  // Agent-written text: a `Closes #N` in a cell must never close an issue on merge (a partial PR says `Part of`).
  const closingRef = new RegExp(`\\b(?:${CLOSING_KEYWORDS})\\s+[^\\s,;#|]*#\\d+`, 'gi');
  const cell = (t: string): string => t.replace(/\|/g, '\\|').replace(/\n/g, ' ').replace(closingRef, (m) => `\`${m}\``);
  return [
    '## Deviation table',
    '',
    '| Step | Status | Justification |',
    '| --- | --- | --- |',
    ...rows.map((r) => `| ${cell(r.step)} | ${r.status} | ${cell(r.justification)} |`),
  ].join('\n');
}

export interface ConformanceGap {
  /** Spec steps with no deviation-table row, or a non-`implemented` row lacking a justification. */
  deviationGaps: DeviationGap[];
  missingFiles: string[];
  missingTests: { id: string; file: string }[];
  missingArtifacts: { id: string; artifact: string }[];
  danglingConsumers: { consumer: string; producer: string }[];
  /** Required `prBody` entries absent from the PR body text passed to `checkConformance`. */
  missingPrBody: { id: string; contains: string }[];
}

export interface ConformanceResult extends ConformanceGap {
  /** False when there is no manifest to check against (legacy spec / no spec) — always advisory-only then. */
  checked: boolean;
  pass: boolean;
  /** Optional (required:false) manifest entries absent from the diff — for checklist annotation only; never cause a FAIL. */
  optionalMissingFiles: string[];
  optionalMissingTests: { id: string; file: string }[];
  optionalMissingArtifacts: { id: string; artifact: string }[];
  optionalMissingPrBody: { id: string; contains: string }[];
}

/** Result for a spec with no manifest to check against — advisory-only, always passing. */
export const PASSING_RESULT: ConformanceResult = {
  checked: false,
  pass: true,
  missingFiles: [],
  missingTests: [],
  missingArtifacts: [],
  danglingConsumers: [],
  missingPrBody: [],
  deviationGaps: [],
  optionalMissingFiles: [],
  optionalMissingTests: [],
  optionalMissingArtifacts: [],
  optionalMissingPrBody: [],
};

/**
 * Deterministic spec-manifest vs diff conformance check. Host-side, no LLM call: a required file
 * never touched by the diff, a required test whose file has no new test content, a required
 * acceptance artifact absent from the diff, or a consumer wired to a producer that isn't in the
 * diff are all unambiguous, hard-fail signals. Everything fuzzier is out of scope here — the
 * declared-phasing PR body (`Part of #N` + deferred checklist) is the escape hatch for the rest.
 */
/** Splits `items` on their `required` flag (default true) among those failing `isSatisfied`. */
function partitionByRequired<T extends { required?: boolean | undefined }>(
  items: T[],
  isSatisfied: (item: T) => boolean,
): { missing: T[]; optionalMissing: T[] } {
  const missing: T[] = [];
  const optionalMissing: T[] = [];
  for (const item of items) {
    if (isSatisfied(item)) continue;
    (item.required === false ? optionalMissing : missing).push(item);
  }
  return { missing, optionalMissing };
}

/**
 * `prBody` is the human-authored PR-body text to check `prBody` items against — never the composed
 * body, whose machine-generated parts (boilerplate, diff excerpts, the checklist itself) would satisfy
 * them. Omit it (the default) to skip the
 * `prBody` manifest check entirely — a caller that has no body yet (e.g. the implement-loop repair
 * gate, which runs before the PR is composed) is not penalized for an obligation it cannot see.
 */
export function checkConformance(
  manifest: SpecManifest | undefined,
  diff: string,
  prBody?: string,
  deviationTable?: string,
): ConformanceResult {
  if (manifest === undefined) return PASSING_RESULT;

  const touched = new Set(extractDiffFiles(diff));
  const sections = diffSections(diff);

  const files = partitionByRequired(manifest.files ?? [], (f) => touched.has(f.path));
  const missingFiles = files.missing.map((f) => f.path);
  const optionalMissingFiles = files.optionalMissing.map((f) => f.path);

  const tests = partitionByRequired(manifest.tests ?? [], (t) => touched.has(t.file) && sectionAddsTestContent(sections.get(t.file)));
  const missingTests = tests.missing.map((t) => ({ id: t.id, file: t.file }));
  const optionalMissingTests = tests.optionalMissing.map((t) => ({ id: t.id, file: t.file }));

  const acceptanceWithArtifact = (manifest.acceptance ?? []).filter(
    (a): a is typeof a & { artifact: string } => a.artifact !== undefined,
  );
  const artifacts = partitionByRequired(acceptanceWithArtifact, (a) => touched.has(a.artifact));
  const missingArtifacts = artifacts.missing.map((a) => ({ id: a.id, artifact: a.artifact }));
  const optionalMissingArtifacts = artifacts.optionalMissing.map((a) => ({ id: a.id, artifact: a.artifact }));

  const danglingConsumers = (manifest.dependencies ?? []).filter((d) => touched.has(d.consumer) && !touched.has(d.producer));

  // prBody is undefined for callers with no PR body yet (the pre-delivery repair loop): skip the check
  // entirely rather than fail every such call just because nothing has been composed to check against.
  const prBodyItems = prBody === undefined
    ? { missing: [], optionalMissing: [] }
    // A blank `contains` is unsatisfiable rather than trivially true (`''.includes('')`).
    : partitionByRequired(manifest.prBody ?? [], (p) => p.contains.trim() !== '' && prBody.includes(p.contains));
  const missingPrBody = prBodyItems.missing.map((p) => ({ id: p.id, contains: p.contains }));
  const optionalMissingPrBody = prBodyItems.optionalMissing.map((p) => ({ id: p.id, contains: p.contains }));

  // Like prBody: only checked when the caller has the table (the implementer's final text) and the spec lists steps.
  const deviationGaps = deviationTable === undefined ? [] : checkDeviationTable(manifest.steps ?? [], deviationTable);

  const pass =
    deviationGaps.length === 0 &&
    missingFiles.length === 0 &&
    missingTests.length === 0 &&
    missingArtifacts.length === 0 &&
    danglingConsumers.length === 0 &&
    missingPrBody.length === 0;
  return {
    checked: true,
    pass,
    missingFiles,
    missingTests,
    missingArtifacts,
    danglingConsumers,
    missingPrBody,
    deviationGaps,
    optionalMissingFiles,
    optionalMissingTests,
    optionalMissingArtifacts,
    optionalMissingPrBody,
  };
}

/**
 * Minimal failing-witness feedback for the implement-loop repair loop (CEGIS-style): only the unmet
 * obligations, not the full conformance prose or diff, so the repair context stays small and targeted.
 */
export function renderConformanceFeedback(gap: ConformanceGap): string {
  const lines: string[] = ['Conformance check failed against the spec manifest. Address these gaps specifically:'];
  if (gap.missingFiles.length > 0) lines.push(`- Untouched required files: ${gap.missingFiles.join(', ')}`);
  if (gap.missingTests.length > 0) {
    lines.push(`- Missing or incomplete required tests: ${gap.missingTests.map((t) => `${t.id} (${t.file})`).join(', ')}`);
  }
  if (gap.missingArtifacts.length > 0) {
    lines.push(`- Missing acceptance artifacts: ${gap.missingArtifacts.map((a) => `${a.id} (${a.artifact})`).join(', ')}`);
  }
  if (gap.danglingConsumers.length > 0) {
    lines.push(
      `- Dangling consumers (wired to a producer never implemented): ${gap.danglingConsumers
        .map((d) => `${d.consumer} depends on ${d.producer}`)
        .join(', ')}`,
    );
  }
  if (gap.deviationGaps.length > 0) {
    lines.push(
      `- Deviation table (end your final message with <${DEVIATION_TABLE_TAG}> rows \`| step id | implemented/deviated/partial/missing/added | one-line justification |\`</${DEVIATION_TABLE_TAG}>): ${gap.deviationGaps
        .map((d) => `step ${d.step}: ${d.problem}`)
        .join('; ')}`,
    );
  }
  if (gap.missingPrBody.length > 0) {
    lines.push(
      `- Missing PR-body items (cannot live in the diff — must appear verbatim in the PR description instead): ${gap.missingPrBody
        .map((p) => p.id)
        .join(', ')}`,
    );
  }
  return lines.join('\n');
}

/** Annotation appended to an optional obligation absent from the diff (unchecked, non-FAIL). */
const OPTIONAL_NOT_DELIVERED = ' (optional — not delivered)';

/** Renders one checklist line's checkbox + annotation state given required/optional-missing membership. */
function renderItem(label: string, requiredMissing: boolean, optionalMissing: boolean): string {
  if (optionalMissing) return `- [ ] ${label}${OPTIONAL_NOT_DELIVERED}`;
  if (requiredMissing) return `- [ ] ${label}`;
  return `- [x] ${label}`;
}

/** GFM task-list checklist of every spec-manifest obligation, checked when satisfied per `result`. */
export function renderScopeChecklist(manifest: SpecManifest, result: ConformanceResult): string {
  const missingFilePaths = new Set(result.missingFiles);
  const optionalMissingFilePaths = new Set(result.optionalMissingFiles);
  const missingTestIds = new Set(result.missingTests.map((t) => t.id));
  const optionalMissingTestIds = new Set(result.optionalMissingTests.map((t) => t.id));
  const missingArtifactIds = new Set(result.missingArtifacts.map((a) => a.id));
  const optionalMissingArtifactIds = new Set(result.optionalMissingArtifacts.map((a) => a.id));
  const missingPrBodyIds = new Set(result.missingPrBody.map((p) => p.id));
  const optionalMissingPrBodyIds = new Set(result.optionalMissingPrBody.map((p) => p.id));
  const lines: string[] = [];

  const files = manifest.files ?? [];
  if (files.length > 0) {
    lines.push('**Spec files:**');
    for (const f of files) lines.push(renderItem(`\`${f.path}\``, missingFilePaths.has(f.path), optionalMissingFilePaths.has(f.path)));
  }
  const tests = manifest.tests ?? [];
  if (tests.length > 0) {
    lines.push('', '**Tests:**');
    for (const t of tests) {
      lines.push(renderItem(`${t.id} (\`${t.file}\`)`, missingTestIds.has(t.id), optionalMissingTestIds.has(t.id)));
    }
  }
  const acceptance = manifest.acceptance ?? [];
  if (acceptance.length > 0) {
    lines.push('', '**Acceptance criteria:**');
    for (const a of acceptance) {
      const label = `${a.id}${a.description !== undefined && a.description !== '' ? `: ${a.description}` : ''}`;
      const requiredMissing = a.artifact !== undefined && missingArtifactIds.has(a.id);
      const optionalMissing = a.artifact !== undefined && optionalMissingArtifactIds.has(a.id);
      lines.push(renderItem(label, requiredMissing, optionalMissing));
    }
  }
  const steps = manifest.steps ?? [];
  if (steps.length > 0) {
    const gapSteps = new Set(result.deviationGaps.map((d) => d.step));
    lines.push('', '**Steps:**');
    for (const st of steps) {
      const label = `${st.id}${st.description !== undefined && st.description !== '' ? `: ${st.description}` : ''}`;
      lines.push(renderItem(label, gapSteps.has(st.id), false));
    }
  }
  const prBody = manifest.prBody ?? [];
  if (prBody.length > 0) {
    lines.push('', '**PR body:**');
    for (const p of prBody) {
      const label = `${p.id}${p.description !== undefined && p.description !== '' ? `: ${p.description}` : ''}`;
      lines.push(renderItem(label, missingPrBodyIds.has(p.id), optionalMissingPrBodyIds.has(p.id)));
    }
  }
  return lines.join('\n');
}

/** Keywords GitHub/GitLab treat as auto-closing on merge — deliberately excludes `part of`. */
export const CLOSING_KEYWORDS = 'closes|close|closed|fix|fixes|fixed|resolve|resolves|resolved';

const TASK_REF_RE = new RegExp(`\\b(?:${CLOSING_KEYWORDS}|part of)\\s+([^\\s,;]+#\\d+)`, 'i');

/** Extract the taskId (e.g. `owner/repo#900`) a PR body references via a closing keyword or `Part of`. */
export function extractTaskIdFromPrBody(body: string): string | undefined {
  return TASK_REF_RE.exec(body)?.[1];
}

/** Close-only subset of TASK_REF_RE — deliberately excludes `part of`, which never auto-closes on merge. */
const CLOSE_KEYWORD_RE = new RegExp(`\\b(${CLOSING_KEYWORDS})\\s+([^\\s,;#]*#\\d+)`, 'gi');

/** Trailing `#N` issue number off a bare or `owner/repo#N` ref. */
function issueNumberOf(ref: string): string | undefined {
  return /#(\d+)$/.exec(ref)?.[1];
}

export interface CommitClosingLeak {
  keyword: string;
  ref: string;
}

/**
 * Scan branch commit messages for closing keywords that would auto-close an issue on a rebase
 * merge, regardless of the PR body. Matches Closes/Close/Closed/Fix/Fixes/Fixed/Resolve/Resolves/
 * Resolved #N (bare or owner/repo#N) whose issue number equals `taskId`'s. `Part of` is not a
 * closing keyword and is never matched. Pure and git-free: the caller supplies the messages.
 */
export function scanCommitClosingKeywords(messages: string[], taskId: string): CommitClosingLeak[] {
  const issueNumber = issueNumberOf(taskId);
  if (issueNumber === undefined) return [];

  const leaks: CommitClosingLeak[] = [];
  for (const message of messages) {
    for (const match of message.matchAll(CLOSE_KEYWORD_RE)) {
      const keyword = match[1];
      const ref = match[2];
      if (keyword === undefined || ref === undefined) continue;
      if (issueNumberOf(ref) === issueNumber) leaks.push({ keyword, ref });
    }
  }
  return leaks;
}

/** Blocking-warning markdown block surfaced in the PR body when a commit-level close leak is found. */
export function commitLeakWarningBlock(leaks: CommitClosingLeak[]): string {
  if (leaks.length === 0) return '';
  return [
    '## ⚠️ Commit message closes the issue on rebase merge',
    '',
    'A rebase merge closes the linked issue per-commit regardless of this PR body. The following branch commit message(s) contain a closing keyword, but this PR is only a partial delivery:',
    '',
    ...leaks.map((l) => `- \`${l.keyword} ${l.ref}\``),
    '',
    'Reword the offending commit(s), or squash-merge instead of rebase-merging.',
  ].join('\n');
}

const PR_BODY_ITEMS_START = '<!-- vanguard:pr-body-items:start -->';
const PR_BODY_ITEMS_END = '<!-- vanguard:pr-body-items:end -->';
const PR_BODY_ITEMS_HEADING = '## ⚠️ Required PR-body item missing';
const PR_BODY_ITEMS_DISCHARGED_HEADING = '## ✅ Required PR-body item discharged';
/** Last line of the generated preamble: everything after it, up to the end marker, is human-pasted. */
const PR_BODY_ITEMS_PASTE_LINE = 'Apply the change by hand and paste the content below, above the closing marker; it is kept across revise rounds.';

/**
 * Blocking-warning markdown block surfaced when a required `prBody` manifest item is missing (e.g. CI
 * workflow YAML the diff cannot carry — copy-back drops it). Delimited like the gate-config block so
 * revise-pr carries it — and whatever a human pastes inside it — forward verbatim. Empty for no gaps,
 * so wiring this in is a no-op for a manifest that declares no `prBody` entries.
 */
export function prBodyGapWarningBlock(missing: { id: string; contains: string }[]): string {
  return renderPrBodyItemsBlock(missing.map((m) => encodeId(m.id)));
}

/** Percent-encode an id; a lone surrogate is replaced with U+FFFD first so this never throws. */
function encodeId(id: string): string {
  return encodeURIComponent(id.replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, '\ufffd'));
}

function renderPrBodyItemsBlock(lines: string[]): string {
  if (lines.length === 0) return '';
  return [
    PR_BODY_ITEMS_START,
    PR_BODY_ITEMS_HEADING,
    '',
    'The spec manifest requires the following in this PR description (they cannot live in the diff, and the factory cannot write them), so this PR is a partial delivery:',
    '',
    // prBodyGapWarningBlock percent-encodes each id (reporter-controllable at implement time) so it stays one
    // inert line: no newline, backtick or forged paste line can move where the human-pasted region starts.
    ...lines.map((l) => `- \`${l}\``),
    '',
    PR_BODY_ITEMS_PASTE_LINE,
    '',
    PR_BODY_ITEMS_END,
  ].join('\n');
}

/** The delimited `prBodyGapWarningBlock` (markers included) from an existing PR body, or undefined. */
export function extractPrBodyItemsBlock(body: string): string | undefined {
  const start = body.indexOf(PR_BODY_ITEMS_START);
  const end = body.indexOf(PR_BODY_ITEMS_END, start);
  if (start === -1 || end === -1) return undefined;
  return body.slice(start, end + PR_BODY_ITEMS_END.length);
}

/**
 * Discharge a `prBodyGapWarningBlock` once a human has pasted every item it records. Only the ids the
 * block itself lists can be discharged (a manifest with `prBody: []` or other ids discharges nothing),
 * and only the human-pasted region after the generated preamble is searched for `contains`: the
 * preamble must be byte-identical to the one rendered for the listed lines, so an edited or forged
 * preamble discharges nothing, and neither does a block whose pasted region holds a second paste line. Line endings are normalised to `\n` first (GitHub's
 * web editor saves CRLF), so a multi-line `contains` matches a hand-edited body. The block and its
 * pasted content are kept; just the heading is rewritten to a discharged marker. Returns the block
 * unchanged when anything is still outstanding, or when it is not an undischarged block.
 * `manifest` must exclude the issue reporter's comments — the caller's job.
 */
export function dischargePrBodyItemsBlock(block: string, manifest: SpecManifest | undefined): string {
  if (manifest === undefined) return block;
  const text = block.replace(/\r\n/g, '\n');
  const pasteAt = text.indexOf(`\n${PR_BODY_ITEMS_PASTE_LINE}\n`);
  if (pasteAt === -1 || !text.endsWith(PR_BODY_ITEMS_END)) return block;
  // Listed lines are matched verbatim: blocks written before ids were percent-encoded carry raw ids.
  const recorded = [...text.slice(0, pasteAt).matchAll(/^- `([^`\n]+)`$/gm)].map((m) => m[1] ?? '');
  if (recorded.length === 0) return block;
  const generated = renderPrBodyItemsBlock(recorded);
  const preamble = generated.slice(0, generated.lastIndexOf(PR_BODY_ITEMS_PASTE_LINE) + PR_BODY_ITEMS_PASTE_LINE.length);
  if (!text.startsWith(preamble)) return block;
  const pasted = text.slice(preamble.length, text.length - PR_BODY_ITEMS_END.length);
  // A second paste line is a block written before ids were percent-encoded whose id forged one: the text
  // after it came from the id (reporter-controllable), not from a human paste.
  if (`\n${pasted}`.includes(`\n${PR_BODY_ITEMS_PASTE_LINE}\n`)) return block;
  const items = manifest.prBody ?? [];
  const done = recorded.every((id) => {
    // A listed line can name several items (a raw id equal to another's encoded form, or two ids that encode
    // alike): every one of them must be pasted, so one item's content never discharges another.
    const named = items.filter((p) => p.id === id || encodeId(p.id) === id);
    return named.length > 0 && named.every((item) => item.contains.trim() !== '' && pasted.includes(item.contains.replace(/\r\n/g, '\n')));
  });
  return done ? text.replace(PR_BODY_ITEMS_HEADING, PR_BODY_ITEMS_DISCHARGED_HEADING) : block;
}
