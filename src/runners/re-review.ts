/**
 * Incremental re-review: when a PR already carries a factory review, the next review is told what that
 * review found and what changed since, and the host enforces the convergence rules on the reply
 * (previous-finding table, no new blocking finding on unchanged code, verdict derived from the table).
 */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { parseMarkers, writeMarker } from '../core/comment-ledger.js';
import type { FollowUpPayload, MergeOnlyPayload } from '../core/comment-ledger.js';
import { neutralizePromptTags } from '../context/escape.js';
import { extractFindings } from '../structured/findings.js';
import type { Finding } from '../structured/findings.js';
import { isBlocking, numberedFindings, RENDERED_FINDING_ID_RE } from './review-render.js';
import { DIFF_GIT_HEADER_RE, extractReviewVerdict, unwrapSummaryAlert, RISK_RE, VERDICT_RE } from './review-prompt.js';

export interface ReReviewContext {
  /** The previous factory review's body and the head SHA it was made at. */
  previousBody: string;
  previousSha: string;
  /**
   * Every earlier factory review, oldest first (the last is the previous one), with the files changed from the head it was
   * made at to the current head (absent when unknown): a non-blocking rating it recorded holds on code unchanged since.
   */
  earlier?: Array<{ body: string; changedFiles?: string[] }>;
  /** Revision Summary comments posted since that review, oldest first. */
  revisionSummaries: string[];
  /** A Revision Summary by the factory's own identity since that review names the current head in its revision marker: a same-head re-review is due. */
  revisedAtHead?: boolean;
  /** Diff from the previously reviewed head to the current one; absent when it could not be fetched (e.g. force-push). */
  sinceDiff?: string;
  /** Files touched since the last reviewed head, from the untruncated since-diff (`sinceDiff` may be cut for the prompt). */
  changedFiles?: string[];
  /** Body of the linked issue: the acceptance criteria an out-of-scope answer must quote. Absent: no such answer is accepted. */
  issueBody?: string;
  /**
   * Follow-up records the host verified (issue URL -> record): written as a hidden marker in a Revision Summary of the
   * factory's own identity since the previous review, naming exactly this PR number and the reviewed head, for an issue
   * that is open and was created by that same identity since the previous review. Only these count.
   */
  followUps?: Record<string, FollowUpPayload>;
}

const PREVIOUS_STATUSES = ['resolved', 'not resolved', 'no longer applies'] as const;
// Only the first two can block a re-review; the legacy two are still parsed (an old-style block is not malformed)
// but their findings are listed as non-blocking follow-ups.
const NEW_BASES = ['regression', 'broken-build-test-or-criterion', 'changed-since-last-review', 'missed-blocking-class'] as const;

const reReviewSchema = z.object({
  previous: z.array(
    z.object({
      id: z.union([z.string(), z.number()]).transform(String),
      title: z.string(),
      blocking: z.boolean(),
      status: z.enum(PREVIOUS_STATUSES),
      evidence: z.string(),
      // The re-reviewer's own confirmation that an out-of-scope answer holds: both must be stated for the host to accept it.
      outOfScope: z.boolean().nullish().transform((b) => b ?? undefined),
      regression: z.boolean().nullish().transform((b) => b ?? undefined),
      // 1-based position of the same finding, still reported, in the <findings> array: its identity across rounds.
      finding: z.number().int().positive().nullish().transform((n) => n ?? undefined),
    }),
  ),
  // Required, and a blocking entry must name its basis: an omission is a malformed block (verdict stays as
  // stated), never a silent "no new findings".
  new: z.array(
    z
      .object({
        title: z.string(),
        file: z.string().nullish().transform((f) => f ?? undefined),
        blocking: z.boolean(),
        basis: z.enum(NEW_BASES).nullish().transform((b) => b ?? undefined),
        // 1-based position of the same finding in the <findings> array: ties the two blocks when titles differ.
        finding: z.number().int().positive().nullish().transform((n) => n ?? undefined),
      })
      .refine((f) => !f.blocking || f.basis !== undefined, { message: 'a blocking new finding needs a basis' }),
  ),
});

// A `diff --git` header whose b side git C-quoted (a name with `"`, `\`, a control char or, with the default
// core.quotePath, a non-ASCII byte), with the a side quoted or not; and one where only the a side is quoted.
const QUOTED_B_HEADER_RE = /^diff --git (?:"(?:[^"\\]|\\.)*"|a\/.*?) "b\/((?:[^"\\]|\\.)*)"$/;
const QUOTED_A_HEADER_RE = /^diff --git "(?:[^"\\]|\\.)*" b\/(.+)$/;
const C_ESCAPES: Readonly<Record<string, number>> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 };

/** Undo git's C-style path quoting (the text inside the quotes); `\NNN` octal escapes are UTF-8 bytes. */
export function unquoteGitPath(quoted: string): string {
  // Work on the UTF-8 bytes as latin1 chars, so literal characters and octal-escaped bytes form one byte string.
  const bytes = Buffer.from(quoted, 'utf8')
    .toString('latin1')
    .replace(/\\(?:([0-3][0-7]{2})|(.))/g, (m, octal: string | undefined, ch: string | undefined) => {
      const code = octal !== undefined ? parseInt(octal, 8) : C_ESCAPES[ch ?? ''];
      return code === undefined ? m : String.fromCharCode(code);
    });
  return Buffer.from(bytes, 'latin1').toString('utf8');
}

/**
 * Paths a unified diff changed, for the unchanged-code check: changedFilesOf plus the source of each rename, which the
 * rename removed (a finding may cite the old path).
 */
export function changedPathsOf(diff: string): string[] {
  const sources = diff.split('\n').flatMap((line) => {
    const from = /^rename from (.+)$/.exec(line)?.[1];
    if (from === undefined) return [];
    return [from.startsWith('"') && from.endsWith('"') ? unquoteGitPath(from.slice(1, -1)) : from];
  });
  return [...new Set([...changedFilesOf(diff), ...sources])];
}

/** Paths touched by a unified diff (the `b/` side of each `diff --git` header, git-quoted ones unquoted). Lines split on \n only, like git. */
export function changedFilesOf(diff: string): string[] {
  return diff.split('\n').flatMap((line) => {
    const quoted = QUOTED_B_HEADER_RE.exec(line)?.[1];
    if (quoted !== undefined) return [unquoteGitPath(quoted)];
    const path = QUOTED_A_HEADER_RE.exec(line)?.[1] ?? DIFF_GIT_HEADER_RE.exec(line)?.[1];
    return path === undefined ? [] : [path];
  });
}

/** Prompt block for a re-review. Everything quoted from the PR is untrusted content, escaped like the diff. */
export function reReviewInstructions(ctx: ReReviewContext): { rules: string[]; untrusted: string[] } {
  const rules = [
    `This is a RE-REVIEW: the PR was already reviewed at head ${ctx.previousSha.slice(0, 7)}. Reviews must converge, so:`,
    '- Start with the `Verdict:` and `Risk:` lines, then IMMEDIATELY emit ONE <rereview> block at the start of a line, not inside a quote or code fence, written `<rereview>{...}</rereview>` and closed with `</rereview>` (the host renders it as a table of every previous finding, resolved / not resolved / no longer applies, with one line of evidence each, and strips the block from the posted review): {"previous":[{"id","title","blocking":bool,"status":"resolved"|"not resolved"|"no longer applies","evidence":"one line","finding":n}],"new":[{"title","file","blocking":bool,"basis":"regression"|"broken-build-test-or-criterion","finding":n}]}, where "finding" is the 1-based position of the same finding in your <findings> array (always give it when two findings share a title). List EVERY finding of the previous review in "previous", with the blocking flag it had there; when the previous review has a findings table, reuse its ids (including `N1`-style rows) exactly, and for its rendered findings list the `F1`-style id shown on each finding. The host keeps the reviewer\'s own verdict when a blocking finding the previous review left open is missing or re-rated.',
    '- A finding the previous review rated non-blocking keeps that rating on code that did not change since. Never re-rate unchanged code.',
    '- A NEW blocking finding is allowed only as a regression the revision introduced (basis `regression`, per the repository review guidelines: it removes or weakens something that worked on the base branch, wherever the broken code lives), or as a broken build, typecheck, test or acceptance criterion (basis `broken-build-test-or-criterion`). Past the review round cap, an acceptance-criterion miss argued only from a scenario you constructed (no failing build, typecheck, lint or test on the head) is a follow-up, not a blocker; only security findings, regressions and failing CI block. Every other new finding, however severe, is non-blocking: list it as a follow-up, still visible in the comment. The host downgrades a new blocking finding that does not meet this.',
    '- A revision summary may answer a blocker as `disputed: OUT OF SCOPE` with a quoted criterion. Still rate that finding as the previous review did (blocking, not resolved unless the code fixes it): the host accepts the answer only when the quoted criterion is, verbatim, one acceptance-criteria line of the issue, and never for a security finding or a regression. On that finding\'s "previous" entry add "outOfScope": true only when you confirm independently that the finding does not show that criterion or any other acceptance criterion broken, and "regression": false only when you confirm it does not remove or weaken anything that worked on the base branch; otherwise omit them.',
    '- On a "previous" entry whose finding you still report, give "finding": its 1-based position in your <findings> array. On an `N` row whose Evidence cell names no basis (an older host wrote only a file there), add "regression": false only when you confirm it does not remove or weaken anything that worked on the base branch.',
    '- The verdict is BLOCKING only if at least one blocking finding is not resolved; the host recomputes it from the <rereview> block.',
  ];
  const tag = (name: string, body: string): string[] => ['', `<${name}>`, neutralizePromptTags(body), `</${name}>`];
  // Quoted PR content (the previous review's text, summaries and the diff are all attacker-influenced) goes
  // OUTSIDE the authoritative task_instructions block, like the diff itself.
  const untrusted = [
    ...tag('previous_review', ctx.previousBody),
    ...tag('revision_summaries', ctx.revisionSummaries.length === 0 ? '(none)' : ctx.revisionSummaries.join('\n\n---\n\n')),
    ...tag('diff_since_last_review', ctx.sinceDiff === undefined || ctx.sinceDiff.trim() === '' ? '(unavailable or empty; the full diff is all there is)' : ctx.sinceDiff),
  ];
  return { rules, untrusted };
}

/** Tags of the untrusted re-review blocks, for the input_handling note. */
export const RE_REVIEW_UNTRUSTED_TAGS = '<previous_review>, <revision_summaries>, <diff_since_last_review>';

export const REREVIEW_MALFORMED_NOTE = '_Re-review: the re-review block was missing, repeated or malformed, so previous findings were not tracked and the verdict above is the reviewer\'s own._';

const cell = (s: string): string => s.replace(/\|/g, '\\|').replace(/\s*\n\s*/g, ' ').trim();

/**
 * The reply's header: the verdict line only when it is the FIRST non-blank line, and the risk line only when it
 * is the next non-blank one (the positions extractReviewVerdict/extractReviewRisk accept). A `Verdict:`/`Risk:`
 * line anywhere else (e.g. quoted from the untrusted diff) decides nothing. `next` indexes the line after the header.
 */
function readHeader(lines: readonly string[]): { verdict?: string; risk?: string; next: number } {
  const nonBlank = (from: number): number => {
    let i = from;
    while (i < lines.length && lines[i]!.trim() === '') i++;
    return i;
  };
  const i = nonBlank(0);
  if (i >= lines.length || !VERDICT_RE.test(lines[i]!)) return { next: 0 };
  const verdict = lines[i]!;
  const j = nonBlank(i + 1);
  if (j < lines.length && RISK_RE.test(lines[j]!)) return { verdict, risk: lines[j]!, next: j + 1 };
  return { verdict, next: i + 1 };
}

/** Split a reply into its header verdict/risk lines and everything else (later verdict lines dropped, so the posted review states one). */
function peelVerdict(text: string): { verdict?: string; risk?: string; rest: string } {
  const lines = text.split('\n');
  const { next, ...header } = readHeader(lines);
  return { ...header, rest: lines.slice(next).filter((l) => !VERDICT_RE.test(l)).join('\n').trim() };
}

/**
 * The reply from its <rereview> block on, when that block sits at its fixed position: directly after the header
 * verdict/risk lines, at the start of a line. A block anywhere else (inside a quote, fence or later prose) is not
 * the reviewer's own and is never accepted.
 */
function headerBlock(text: string): string | undefined {
  const lines = text.split('\n');
  const { verdict, next } = readHeader(lines);
  if (verdict === undefined) return undefined;
  const after = lines.slice(next).join('\n').trimStart();
  return /^<rereview>/i.test(after) ? after : undefined;
}

function balancedJsonEnd(text: string, start: number): number | undefined {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const char = text[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === '{') depth++;
    else if (char === '}' && --depth === 0) return i + 1;
  }
  return undefined;
}

const BLOCK_OPEN_RE = /^<rereview>[ \t\r\n]*(?:```(?:json)?[ \t\r\n]*)?\{/i;
const BLOCK_CLOSE_RE = /^[ \t\r\n]*(?:```[ \t\r\n]*)?<\/rereview>/i;
const BLOCK_CLOSE_TAG = '</rereview>';
// Not directly after a backtick: a finding that names the tag in inline code is prose, not a block.
const BLOCK_TAG_RE = /(?<!`)<rereview>/gi;
const CONTENT_BOUNDARY_RE = /\n(?=(?:#{1,6}[ \t]+|[ \t]*(?:(?:[-*]|\d+[.)])[ \t]+)?\[(?:critical|high|medium|low)\](?:[ \t]|$)))/i;

/** Where the balanced JSON object of a block starts and ends, if it opens with one. */
function jsonSpan(block: string): { start: number; end: number } | undefined {
  const open = BLOCK_OPEN_RE.exec(block);
  if (open === null) return undefined;
  const start = open[0].length - 1;
  const end = balancedJsonEnd(block, start);
  return end === undefined ? undefined : { start, end };
}

/**
 * Length of the block that `block` opens with. A JSON object that balances before the first closing tag ends the
 * block (with the closing tag or fence directly after it), so findings written before a late closing tag are kept.
 * Any other closed block runs to its first closing tag, whatever its body. An unclosed (truncated) one runs to
 * the first heading or severity label, or to the end.
 */
function blockLength(block: string): number {
  const close = block.toLowerCase().indexOf(BLOCK_CLOSE_TAG);
  const json = jsonSpan(block);
  if (json !== undefined && (close === -1 || json.end <= close)) {
    // No closing tag: a fenced block's closing fence goes with it, or it would open a code block over the findings.
    const rest = block.slice(json.end);
    const closing = BLOCK_CLOSE_RE.exec(rest) ?? (block.slice(0, json.start).includes('```') ? /^[ \t\r\n]*```/.exec(rest) : null);
    return json.end + (closing?.[0].length ?? 0);
  }
  if (close !== -1) return close + BLOCK_CLOSE_TAG.length;
  return CONTENT_BOUNDARY_RE.exec(block)?.index ?? block.length;
}

/**
 * The JSON of a block at its fixed position. The closing tag is optional (the host strips an unclosed block just the
 * same, and the prompt used not to ask for one), as is a code fence inside the tag.
 */
function parseBlock(block: string): z.infer<typeof reReviewSchema> | undefined {
  const json = jsonSpan(block);
  if (json === undefined) return undefined;
  // A closing tag later than the JSON means findings sit inside the block: that stays malformed (verdict as stated).
  if (block.toLowerCase().includes(BLOCK_CLOSE_TAG) && !BLOCK_CLOSE_RE.test(block.slice(json.end))) return undefined;
  const result = reReviewSchema.safeParse(JSON.parse(block.slice(json.start, json.end)));
  return result.success ? result.data : undefined;
}

/** Remove every <rereview> block, wherever it sits: none may reach the posted comment. A tag named in inline code stays. */
export function stripReReviewBlocks(text: string): string {
  let out = '';
  let from = 0;
  for (const open of text.matchAll(BLOCK_TAG_RE)) {
    if (open.index < from) continue;
    out += text.slice(from, open.index);
    from = open.index + blockLength(text.slice(open.index));
  }
  return (out + text.slice(from)).replace(/^[ \t]*<\/rereview>[ \t]*$/gim, '');
}

// The previous comment opens with the review heading (and, when it ended without completion, a one-line note).
const PREVIOUS_PREAMBLE_RE = /^\s*## (?:Taskcell|Vanguard) Review[ \t]*\n(?:\s*_[^\n]*_[ \t]*\n)?/;

// An open blocking row of a previous re-review's table: `| <id>: <title> (blocking) | not resolved|new | …`.
const OPEN_BLOCKING_ROW_RE = /^\| (.+?): .*\(blocking\) \| (?:not resolved|new) \|/gm;
// A blocking finding in the reviewer's own layout: a `[high]`/`[critical]` label opening a line or list item.
const BLOCKING_LABEL_RE = /^[ \t]*(?:[-*]|\d+[.)])?[ \t]*\[(?:high|critical)\]/gim;

/**
 * Does the table account for every blocking finding the previous review left open? Its open blocking rows
 * (when it was itself a re-review) and the `F1`-style ids of the blockers in its `<findings>` JSON must reappear
 * by id as blocking, and there must be at least as many blocking rows as it had labelled blocking findings — at
 * least one when its verdict was BLOCKING, unless it recorded a round-cap follow-up it could not file: the host then
 * states BLOCKING for the filing alone (see reviewPullRequest), with no finding behind it.
 */
function coversPreviousBlocking(previous: ReadonlyArray<{ id: string; blocking: boolean }>, previousBody: string): boolean {
  // Distinct IDs: a row repeated for one finding must not stand in for another it omits.
  const listed = [...new Set(previous.filter((p) => p.blocking).map((p) => cell(p.id)))];
  const openIds = [...previousBody.matchAll(OPEN_BLOCKING_ROW_RE)].map((m) => m[1]!);
  if (openIds.some((id) => !listed.includes(id))) return false;
  // Two open rows sharing an id need two blocking rows under it: one must not stand in for both (fails closed).
  const count = (ids: string[], id: string): number => ids.filter((x) => x === id).length;
  const submitted = previous.filter((p) => p.blocking).map((p) => cell(p.id));
  if (openIds.some((id) => count(submitted, id) < count(openIds, id))) return false;
  const labelled = previousBody.match(BLOCKING_LABEL_RE)?.length ?? 0;
  // A rendered review shows its findings as `F1`-numbered marker bullets, not `[high]` labels: each blocker in its findings JSON needs its row.
  let structuredIds: string[] = [];
  try {
    structuredIds = numberedFindings(extractFindings(previousBody).findings)
      .filter(({ finding }) => isBlocking(finding))
      .map(({ id }) => id);
    // Only IDs the comment rendered as finding bullets: a legacy re-review's JSON sits beside an `N1`-style table.
    const rendered = new Set([...previousBody.matchAll(RENDERED_FINDING_ID_RE)].map((m) => m[1]!));
    structuredIds = structuredIds.filter((id) => rendered.has(id));
  } catch {
    // No parseable findings JSON: only the labels and the verdict count.
  }
  if (structuredIds.some((id) => !listed.includes(id))) return false;
  const filingOnly = parseMarkers('round-cap-pending', previousBody).length > 0;
  const verdictBlocking = !filingOnly && extractReviewVerdict(unwrapSummaryAlert(previousBody.replace(PREVIOUS_PREAMBLE_RE, ''))) === 'blocking';
  return listed.length >= Math.max(labelled, structuredIds.length, verdictBlocking ? 1 : 0);
}

/** A finding about security or a regression can never be scoped out, whatever the issue says. */
export const UNSCOPABLE_RE = /\b(?:security|insecure|vulnerab\w*|exploit\w*|secrets?|credentials?|(?:bearer|access|api|auth|session|refresh|oauth|id|jwt|github|personal)[ _-]?tokens?|bearer|jwt|passwords?|passphrases?|api[ _-]?keys?|private[ _-]?keys?|\[redacted\]|redact\w*|injection|xss|csrf|auth(?:entication|orization|orisation)?|leak\w*|cve-\d+|regress\w*|privat\w*|privacy|guests?|permissions?|access|expos\w*|sensitive|pii|remov\w*|breaks?|broke\w*|no longer|backwards?|compat\w*|deprecat\w*)\b/i;

/**
 * The reviser's `OUT OF SCOPE — criterion: <JSON string> — follow-up: <draft>` answer to a checklist item. The criterion is a
 * JSON string literal, decoded here, so any text (quotes, backslashes, the ` — follow-up:` delimiter) round-trips.
 */
export function parseOutOfScope(detail: string): { criterion: string; followUp: string } | undefined {
  const m = /^out of scope\s*[—–-]+\s*criterion:\s*("(?:[^"\\]|\\.)*")\s*[—–-]+\s*follow-up:\s*(\S.*)$/i.exec(detail.trim());
  if (m?.[1] === undefined || m[2] === undefined) return undefined;
  try {
    const criterion = JSON.parse(m[1]) as unknown;
    return typeof criterion === 'string' && criterion.trim() !== '' ? { criterion, followUp: m[2].trim() } : undefined;
  } catch {
    return undefined;
  }
}

/** A finding as the revise checklist lists it (reviewBlockingFindings). */
export const findingItemText = (f: Pick<Finding, 'severity' | 'title' | 'evidence'>): string => `[${f.severity}] ${f.title} — ${f.evidence}`.replace(/\s+/g, ' ').trim();

/** The host's follow-up record for its Revision Summary: one hidden line per follow-up issue it created. */
export const followUpMarker = (p: FollowUpPayload): string => writeMarker('follow-up', p);

/** The follow-up records in one (already author-vetted) Revision Summary. */
export const parseFollowUpMarkers = (body: string): FollowUpPayload[] => parseMarkers<FollowUpPayload>('follow-up', body);

/** The identity of the review whose structured findings an `F` id numbers: a digest of its findings JSON ('' when it has none). */
export function findingsDigest(reviewBody: string): string {
  try {
    const findings = extractFindings(reviewBody).findings;
    return findings.length > 0 ? createHash('sha256').update(JSON.stringify(findings)).digest('hex') : '';
  } catch {
    return '';
  }
}
const CRITERIA_HEADING_RE = /^#{1,6}\s*acceptance criteria\s*:?\s*#*\s*$/i;
const HEADING_RE = /^#{1,6}\s/;
const LIST_MARK_RE = /^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s*)?/;

/** The verbatim lines (list marks and surrounding whitespace dropped) under the issue's "Acceptance criteria" heading; none when it has no such section. */
export function acceptanceCriteria(issueBody: string): Set<string> {
  const out = new Set<string>();
  // Fences are tracked from the top of the issue: a heading or bullet inside an example is never the real section.
  // The open fence's delimiter closes only on a run of the same character at least as long (CommonMark).
  let fence = '';
  let inSection = false;
  for (const line of issueBody.split(/\r?\n/)) {
    const mark = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    // A backtick opener whose info string holds a backtick is ordinary text (CommonMark), not a fence.
    if (fence === '' && mark !== null && !(mark[1]![0] === '`' && mark[2]!.includes('`'))) {
      fence = mark[1]!;
      continue;
    }
    if (fence !== '') {
      if (mark !== null && mark[1]![0] === fence[0] && mark[1]!.length >= fence.length && mark[2]!.trim() === '') fence = '';
      continue;
    }
    if (!inSection) {
      inSection = CRITERIA_HEADING_RE.test(line.trim());
      continue;
    }
    if (HEADING_RE.test(line.trim())) break;
    // Only list items are criteria: prose and fenced examples under the heading cannot be quoted to scope a blocker out.
    if (!LIST_MARK_RE.test(line)) continue;
    const c = line.replace(LIST_MARK_RE, '').trim();
    if (c !== '') out.add(c);
  }
  return out;
}

/**
 * The previous blocking findings answered as out of scope, keyed by id (value: the follow-up issue URL). Positive
 * eligibility only: a host-verified follow-up record (see `ReReviewContext.followUps`) names this finding's exact ID in this
 * previous review (by its findings digest) and quotes, verbatim, one of the issue's acceptance criteria; the finding is an open blocker the previous review recorded
 * (by its `F` id) with a non-security kind and an explicit `regression: false`; and the re-reviewer confirmed it as out of
 * scope and not a regression.
 */
export function acceptedOutOfScope(
  previous: ReadonlyArray<{ id: string; title: string; blocking: boolean; status: string; evidence: string; outOfScope?: boolean | undefined; regression?: boolean | undefined }>,
  issueBody: string | undefined,
  previousBody = '',
  followUps: Readonly<Record<string, FollowUpPayload>> = {},
): Map<string, string> {
  const accepted = new Map<string, string>();
  if (issueBody === undefined) return accepted;
  const criteria = acceptanceCriteria(issueBody);
  // What the previous review recorded about each finding, by rendered id: no record, no dismissal.
  const recorded = new Map<string, Finding>();
  try {
    for (const { id, finding } of numberedFindings(extractFindings(previousBody).findings)) recorded.set(id, finding);
  } catch {
    return accepted;
  }
  // The record's `F` id counts only against the review that issued it.
  const review = findingsDigest(previousBody);
  for (const [url, record] of Object.entries(followUps)) {
    if (review === '' || record.review !== review || !criteria.has(record.criterion)) continue;
    const hits = previous.filter((p) => p.id === record.finding && p.blocking && p.status === 'not resolved');
    const p = hits[0];
    // `N1`-style rows (new blockers accepted as a regression or a broken criterion) are never recorded findings.
    const finding = recorded.get(record.finding);
    // The previous review's own regression classification must say no: a missing one never counts as non-regression.
    if (hits.length !== 1 || p === undefined || finding === undefined || finding.kind === 'security' || finding.regression !== false) continue;
    if (p.outOfScope !== true || p.regression !== false) continue;
    if (UNSCOPABLE_RE.test(`${p.title} ${p.evidence} ${finding.title} ${finding.evidence}`)) continue;
    accepted.set(p.id, url);
  }
  return accepted;
}

/** A finding the round cap downgraded, with the other wordings (`aliases`) earlier reviews recorded it under. */
export type CappedFinding = Pick<Finding, 'title' | 'evidence'> & { aliases?: Array<Pick<Finding, 'title' | 'evidence'>> };

/** Review rounds after which only security findings, regressions and failing CI still block (the default `reviewRoundCap`). */
export const DEFAULT_ROUND_CAP = 3;

/** Past the round cap these still block: a security finding or a regression, also under another kind or title (UNSCOPABLE_RE). */
const exemptFromCap = (f: { title: string; evidence?: string; kind?: string; regression?: boolean | undefined }): boolean =>
  f.kind === 'security' || f.regression === true || UNSCOPABLE_RE.test(`${f.title} ${f.evidence ?? ''}`);

const BASIS_CELL_RE = new RegExp(` \\| (?:new \\| (${NEW_BASES.join('|')})(?: — | \\|)|[a-z ]+ \\| basis: (${NEW_BASES.join('|')});)`);

/** The basis of an `N` row an older host accepted without recording it (only a file in its `new` cell). */
const UNKNOWN_BASIS = 'unknown';

/**
 * The basis of a previous review's `N` row: the `| new | <basis> — <file> |` cell it was accepted with, or the
 * `basis: <basis>;` prefix the host keeps on the row while it stays unresolved. Rows sharing its id (an older host
 * numbered new rows from `N1` again) are told apart by title; when still more than one, the rows that accepted it decide.
 * A row an older host wrote (a file in its `new` cell, never a finding's metadata, which the basis it was accepted on did not
 * depend on) is `regression` when its own words say so (UNSCOPABLE_RE), else UNKNOWN_BASIS: it keeps blocking past the cap
 * until a re-reviewer confirms it is no regression (see applyReReviewRules). Undefined when no review accepted it.
 */
const rowBasis = (bodies: readonly string[], id: string, title: string): string | undefined => {
  const lines = bodies.at(-1)?.split('\n').filter((l) => l.startsWith(`| ${id}: `)) ?? [];
  const own = lines.length > 1 ? lines.filter((l) => l.startsWith(`| ${id}: ${cell(title)} `)) : lines;
  const m = own.length === 1 ? BASIS_CELL_RE.exec(own[0]!) : null;
  if (m !== null) return m[1] ?? m[2];
  for (const body of [...bodies].reverse()) {
    const accepted = body.split('\n').filter((l) => l.startsWith(`| ${id}: ${cell(title)} (blocking) | new | `));
    if (accepted.length === 0) continue;
    const bases = new Set(accepted.map((l) => BASIS_CELL_RE.exec(l)?.[1]));
    const [basis] = bases;
    if (bases.size === 1 && basis !== undefined) return basis;
    return bases.has('regression') || accepted.some((l) => exemptFromCap({ title, evidence: l })) ? 'regression' : UNKNOWN_BASIS;
  }
  return undefined;
};

const titleKey = (title: string): string => title.trim().toLowerCase();

/**
 * The reply with each high/critical `<findings>` entry that `follow` picks rated medium, so the rendered comment
 * (renderReviewBody) and the revision checklist (reviewBlockingFindings) list it as non-blocking, as the verdict does.
 */
function downgradeFindings(rest: string, findings: readonly Finding[], follow: (position: number) => boolean): string {
  // `<` escaped as renderReviewBody does, so a decoded `</findings>` in a string cannot end the block early.
  const json = JSON.stringify({ findings: findings.map((f, i) => (isBlocking(f) && follow(i + 1) ?{ ...f, severity: 'medium' as const } : f)) }).replace(/</g, '\\u003c');
  return rest.replace(/<findings>[\s\S]*?<\/findings>/gi, () => `<findings>${json}</findings>`);
}

/**
 * Enforce the re-review rules on the reviewer's reply. A missing, repeated, misplaced or malformed <rereview>
 * block (exactly one is valid, directly after the header verdict/risk lines, so a quoted one can neither stand in
 * for nor override the real one) leaves the reviewer's stated
 * verdict untouched — a formatting slip never flips it — and is noted; so does a block that drops or re-rates
 * a blocking finding the previous review (`previousBody`) left open (coversPreviousBlocking). `downgraded`
 * counts new blocking findings downgraded to non-blocking follow-ups (any basis other than a regression or a broken
 * build/test/criterion). New non-blocking findings are rendered as follow-ups too.
 */
export function applyReReviewRules(
  text: string,
  ctx: Pick<ReReviewContext, 'sinceDiff'> & Partial<Pick<ReReviewContext, 'previousBody' | 'earlier' | 'changedFiles' | 'issueBody' | 'followUps'>> & { prFiles?: readonly string[]; round?: number; roundCap?: number; ciFailures?: readonly string[] },
): { text: string; downgraded: number; capped: CappedFinding[] } {
  const peeled = peelVerdict(stripReReviewBlocks(text));
  let parsed: z.infer<typeof reReviewSchema> | undefined;
  try {
    const block = headerBlock(text);
    if (block !== undefined && (text.match(BLOCK_TAG_RE) ?? []).length === 1) parsed = parseBlock(block);
  } catch {
    parsed = undefined;
  }
  // Deriving the verdict from the table must never turn BLOCKING into clean by omission or re-rating (fail-open
  // past the approver): a table that does not account for the previous review's open blocking findings is malformed.
  if (parsed !== undefined && ctx.previousBody !== undefined && !coversPreviousBlocking(parsed.previous, ctx.previousBody)) parsed = undefined;
  if (parsed === undefined) {
    return {
      text: [...(peeled.verdict !== undefined ? [peeled.verdict] : []), ...(peeled.risk !== undefined ? [peeled.risk] : []), '', peeled.rest, '', REREVIEW_MALFORMED_NOTE].join('\n').trim(),
      downgraded: 0,
      capped: [],
    };
  }

  // Only a regression or a broken build/test/criterion blocks; every other new finding is a non-blocking follow-up.
  const rejected: string[] = [];
  const followUps: string[] = [];
  const accepted: typeof parsed.new = [];
  // New criterion rows the reviewer already rated non-blocking: past the cap they are still filed as follow-ups.
  const softCriterion = parsed.new.filter((f) => !f.blocking && f.basis === 'broken-build-test-or-criterion');
  for (const f of parsed.new) {
    if (f.blocking && (f.basis === 'regression' || f.basis === 'broken-build-test-or-criterion')) accepted.push(f);
    else {
      if (f.blocking) rejected.push(f.title);
      followUps.push(`- ${cell(f.title)}${f.file !== undefined ? ` (${cell(f.file)})` : ''}`);
    }
  }
  let findings: Finding[] | undefined;
  try {
    findings = extractFindings(peeled.rest).findings;
  } catch {
    findings = undefined;
  }
  // Any security or regression finding in the current review, or findings that cannot be read, suspends every
  // dispute this round: a reclassified blocker cannot slip through under another title. Verdict, severity and rows
  // all read the same `scoped`.
  const veto = findings === undefined || findings.some((g) => g.kind === 'security' || g.regression === true);
  const scoped = veto ? new Map<string, string>() : acceptedOutOfScope(parsed.previous, ctx.issueBody, ctx.previousBody, ctx.followUps);
  // A scoped finding is downgraded only in a current entry bound to it: the same title and evidence as the previous
  // review recorded under the verified ID, unique among the current findings, and never a security finding or a regression.
  const recordedById = new Map<string, Finding>();
  if (scoped.size > 0) {
    // Non-empty `scoped` means acceptedOutOfScope already parsed these findings.
    for (const { id, finding } of numberedFindings(extractFindings(ctx.previousBody ?? '').findings)) recordedById.set(id, finding);
  }
  const scopedSigs = new Set(
    [...scoped.keys()].flatMap((id) => {
      const f = recordedById.get(id);
      return f !== undefined ? [`${titleKey(f.title)}\0${f.evidence}`] : [];
    }),
  );
  const sig = (f: { title: string; evidence: string }): string => `${titleKey(f.title)}\0${f.evidence}`;
  const boundToScoped = (i: number): boolean => {
    const f = findings?.[i - 1];
    if (f === undefined || f.kind === 'security' || f.regression === true || !scopedSigs.has(sig(f))) return false;
    return (findings ?? []).filter((g) => sig(g) === sig(f)).length === 1;
  };
  // Past the round cap only a security finding or a regression still blocks (see exemptFromCap).
  const roundPast = ctx.round !== undefined && ctx.round > (ctx.roundCap ?? DEFAULT_ROUND_CAP) && findings !== undefined;
  const recorded = new Map<string, Finding>();
  if (roundPast) {
    try {
      for (const { id, finding } of numberedFindings(extractFindings(ctx.previousBody ?? '').findings)) recorded.set(id, finding);
    } catch {
      // No readable record of the previous findings: nothing can be tied to one.
    }
  }
  // A finding an earlier review recorded as non-blocking stays non-blocking on unchanged code, whatever the current review
  // says. Same finding means the same title and evidence: a distinct finding that shares only the title is not suppressed.
  // Each rating is tied to the head its review was made at: it holds only when the code stayed unchanged from that head.
  const sinceUnchanged = ctx.sinceDiff !== undefined && ctx.sinceDiff.trim() === '';
  const previousChanged = sinceUnchanged ? [] : ctx.changedFiles;
  const earlier = ctx.earlier ?? [{ body: ctx.previousBody ?? '', ...(previousChanged !== undefined ? { changedFiles: previousChanged } : {}) }];
  const ratings: Array<{ nonBlocking: Set<string>; changedFiles?: string[] | undefined }> = [];
  if (roundPast) {
    for (const { body, changedFiles } of earlier) {
      try {
        ratings.push({ nonBlocking: new Set(extractFindings(body).findings.filter((f) => !isBlocking(f)).map(sig)), changedFiles });
      } catch {
        // No readable findings in that review: it records no rating.
      }
    }
  }
  const unchangedSince = (changed: string[] | undefined, file?: string): boolean =>
    changed !== undefined && (changed.length === 0 || (file !== undefined && !changed.some((c) => file.includes(c))));
  // A finding flagged as a regression is never downgraded by an earlier rating: a regression always blocks.
  const promoted = (f: Finding | undefined, file?: string): boolean => f !== undefined && f.regression !== true && ratings.some((r) => r.nonBlocking.has(sig(f)) && unchangedSince(r.changedFiles, file));
  // Each current blocking security finding or regression (also under another kind or title) still blocks; the cap applies to the rest.
  const exempt = roundPast ? (findings ?? []).filter((f) => isBlocking(f) && exemptFromCap(f) && !promoted(f)) : [];
  const exemptBlocking = exempt.length > 0;
  // The current finding a previous row names by position; an out-of-range position names none (the row is unpositioned).
  const posOf = (p: { finding?: number | undefined }): number | undefined => (p.finding !== undefined && p.finding <= (findings?.length ?? 0) ? p.finding : undefined);
  // A row's stable identity is the finding the previous review recorded under it: when the current review still reports that
  // finding exactly, the row is that finding's, never another same-title one's.
  const sameFinding = (a: { title: string; evidence: string }, b: { title: string; evidence: string }): boolean => titleKey(a.title) === titleKey(b.title) && a.evidence.trim() === b.evidence.trim();
  const reportedElsewhere = (p: { id: string }, f: Finding): boolean => {
    const r = recorded.get(p.id);
    return r !== undefined && (findings ?? []).some((g) => g !== f && sameFinding(g, r));
  };
  // The rows each exempt finding holds open (it may be one of them, reclassified), resolved once per finding: the rows that
  // name it by position; else, when no row (previous or new) names it, the unpositioned same-title rows whose recorded
  // finding it is exactly. A title alone never transfers the exemption (none when no recorded finding matches).
  // A row tied to a different finding is judged on its own.
  const exemptOwners = new Set<(typeof parsed.previous)[number]>();
  for (const [j, g] of (findings ?? []).entries()) {
    if (!exempt.includes(g)) continue;
    const sameTitle = parsed.previous.filter((p) => titleKey(p.title) === titleKey(g.title));
    const named = sameTitle.filter((p) => posOf(p) === j + 1);
    const unpositioned = [...parsed.previous, ...parsed.new].some((p) => posOf(p) === j + 1) ? [] : sameTitle.filter((p) => posOf(p) === undefined);
    const exact = unpositioned.filter((p) => { const r = recorded.get(p.id); return r !== undefined && sameFinding(r, g); });
    for (const p of [...named, ...exact]) exemptOwners.add(p);
  }
  const capActive = roundPast;
  const reviewBodies = [...(ctx.earlier ?? []).map((e) => e.body), ctx.previousBody ?? ''];
  const capCleared = new Set<string>();
  // What each cleared row stands for (a recorded finding, or the row itself): the identity its follow-up is filed and deduped
  // under. One entry per row, so two rows sharing a title each keep their own.
  const cleared: Array<{ id: string; rowTitle: string; pos: number | undefined; info: { title: string; evidence: string } }> = [];
  if (capActive) {
    for (const p of parsed.previous) {
      // A row whose title a current exempt finding carries may be that finding, reclassified: it stays open. So does a row
      // whose id another row shares: what clears one by id would clear both.
      if (!p.blocking || p.status !== 'not resolved' || p.regression === true || exemptFromCap(p) || exemptOwners.has(p)) continue;
      if (parsed.previous.filter((q) => q.id === p.id).length > 1) continue;
      const rec = recorded.get(p.id);
      // An `N` row (a new blocker accepted earlier) is judged by the basis the host wrote in its own row; one an older host
      // accepted without recording it, by the re-reviewer's explicit confirmation that it is no regression.
      const own = rec !== undefined ? undefined : rowBasis(reviewBodies, p.id, p.title);
      const ordinary = own === 'broken-build-test-or-criterion' || (own === UNKNOWN_BASIS && p.regression === false);
      if (rec === undefined ? !ordinary : exemptFromCap(rec)) continue;
      capCleared.add(p.id);
      const info = rec !== undefined ? { title: rec.title, evidence: rec.evidence } : { title: p.title, evidence: p.evidence };
      cleared.push({ id: p.id, rowTitle: p.title, pos: posOf(p), info });
    }
  }
  const unresolvedBlocking = parsed.previous.filter((p) => p.blocking && p.status === 'not resolved' && !scoped.has(p.id) && !capCleared.has(p.id)).length;

  // Tie each entry to its <findings> position. A given position is authoritative; an entry without one is tied by
  // title only when it is the single such entry and one unclaimed finding has that title. Never by order: swapped
  // entries would downgrade a regression. When no accepted entry has the title, all its findings are follow-ups.
  // Only a title shared by a regression and a follow-up without positions is ambiguous: both stay as rated (the
  // follow-up stays in the checklist; a regression is never dropped), and the reply says so.
  const positionOf = new Map<(typeof parsed.new)[number], number>();
  const ambiguous: string[] = [];
  const followOnly = new Set<number>();
  // A title an open previous blocker still carries is never all follow-ups: its finding may be that blocker.
  const openTitles = new Set(parsed.previous.filter((p) => p.blocking && p.status === 'not resolved').map((p) => titleKey(p.title)));
  if (findings !== undefined) {
    const claimed = new Set(parsed.new.flatMap((f) => (f.finding !== undefined ? [f.finding] : [])));
    for (const f of parsed.new) if (f.finding !== undefined) positionOf.set(f, f.finding);
    const unpositioned = parsed.new.filter((f) => f.finding === undefined);
    for (const key of new Set(unpositioned.map((f) => titleKey(f.title)))) {
      const entries = unpositioned.filter((f) => titleKey(f.title) === key);
      const slots = findings.flatMap((g, i) => (titleKey(g.title) === key && !claimed.has(i + 1) ? [i + 1] : []));
      if (entries.length === 1 && slots.length === 1) positionOf.set(entries[0] as (typeof parsed.new)[number], slots[0] as number);
      // No accepted entry has this title: every unclaimed finding with it is a follow-up, whichever is which.
      else if (slots.length > 0 && !openTitles.has(key) && !entries.some((f) => accepted.includes(f))) slots.forEach((i) => followOnly.add(i));
      else if (slots.length > 0) ambiguous.push(entries[0]?.title ?? key);
    }
  }
  const positionsOf = (fs: typeof parsed.new): Set<number> => new Set(fs.flatMap((f) => { const p = positionOf.get(f); return p !== undefined ? [p] : []; }));
  // Past the cap a new blocker survives only as a regression, or when it cannot be tied to a non-exempt finding.
  // A finding is backed by CI when its row or finding explicitly references one of the head's failed build, typecheck,
  // lint or test checks: the name in backticks, or as a whole word beside "check", "job" or "CI". Prose that merely
  // contains the name ("rebuilding" for `build`) is not a reference.
  const citesFailedCheck = (f: { title: string }, g: Finding | undefined): boolean => {
    const text = `${f.title} ${g?.title ?? ''} ${g?.evidence ?? ''}`;
    return (ctx.ciFailures ?? []).some((name) => {
      const n = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const word = `(?<![\\w/-])${n}(?![\\w/-])`;
      return new RegExp(`\`${n}\`|${word}\\s+(?:check|job|ci)\\b|\\b(?:check|job|ci)\\s+${word}`, 'i').test(text);
    });
  };
  const capDropped = capActive
    ? accepted.filter((f) => {
        const pos = positionOf.get(f);
        const g = pos !== undefined ? findings?.[pos - 1] : undefined;
        const cappable = !exemptFromCap(f) && (g === undefined || !exemptFromCap(g));
        // A criterion miss past the cap blocks only when it cites a failed CI check of the head; a constructed scenario is a follow-up.
        const cited = f.basis === 'broken-build-test-or-criterion' && citesFailedCheck(f, g);
        if (f.basis === 'broken-build-test-or-criterion' && !cited && cappable) return true;
        return promoted(g, f.file) || (f.basis !== 'regression' && !cited && g !== undefined && cappable);
      })
    : [];
  const softCapped = capActive
    ? softCriterion.filter((f) => { const g = f.finding !== undefined ? findings?.[f.finding - 1] : undefined; return !citesFailedCheck(f, g) && !exemptFromCap(f) && (g === undefined || !exemptFromCap(g)); })
    : [];
  const kept = accepted.filter((f) => !capDropped.includes(f));
  for (const f of capDropped) followUps.push(`- ${cell(f.title)}${f.file !== undefined ? ` (${cell(f.file)})` : ''}`);
  const derivedBlocking = unresolvedBlocking + kept.length > 0 || exemptBlocking;
  const acceptedPositions = positionsOf(kept);
  const followPositions = positionsOf(parsed.new.filter((f) => !kept.includes(f)));
  // Titles of previous blockers that still block: a differently worded current finding may be one of them.
  const openRows = parsed.previous.filter((p) => p.blocking && p.status === 'not resolved' && !capCleared.has(p.id));
  // An open row blocks the findings with its title, except one the re-reviewer tied by position to a different finding; an
  // unpositioned row never blocks a finding a row (previous or new) names by position.
  const namedAt = (i: number): boolean => [...parsed.previous, ...parsed.new].some((p) => posOf(p) === i);
  const stillBlockingAt = (f: { title: string }, i: number): boolean => openRows.some((p) => titleKey(p.title) === titleKey(f.title) && (posOf(p) === undefined ? !namedAt(i) : posOf(p) === i));
  const cappedAt = (i: number): boolean => {
    const f = findings?.[i - 1];
    return capActive && f !== undefined && isBlocking(f) && !exemptFromCap(f) && !stillBlockingAt(f, i) && !acceptedPositions.has(i);
  };
  // Everything the cap downgraded, once each: current findings (under the identity of the row they continue) and cleared rows no current finding matches.
  const cappedByKey = new Map<string, CappedFinding>();
  const identity = (f: { title: string; evidence: string }): string => `${titleKey(f.title)}\0${f.evidence.trim()}`;
  // A current finding continues the cleared row it matches exactly, else the first unclaimed one with its title.
  const unclaimed = [...cleared];
  const priorClaimed = new Set<string>();
  // Exact matches are reserved first, with the same precedence as the pass below (position, then identity): a title
  // fallback never takes the row that is a sibling's exact match.
  const reserved = new Set<(typeof cleared)[number]>();
  const pool = [...cleared];
  for (const [i, f] of (findings ?? []).entries()) {
    if (!cappedAt(i + 1)) continue;
    const linkedIds = parsed.previous.filter((p) => p.finding === i + 1).map((p) => p.id);
    const tied = pool.findIndex((c) => linkedIds.includes(c.id));
    const hit = tied >= 0 ? tied : pool.findIndex((c) => identity(c.info) === identity(f));
    if (hit >= 0) reserved.add(pool.splice(hit, 1)[0]!);
  }
  for (const [i, f] of (findings ?? []).entries()) {
    if (!cappedAt(i + 1)) continue;
    // The rows the re-reviewer tied to this finding by its position ("finding"): its identity across rounds.
    const linked = parsed.previous.filter((p) => p.finding === i + 1);
    const tied = unclaimed.findIndex((c) => linked.some((p) => p.id === c.id));
    const exact = tied >= 0 ? tied : unclaimed.findIndex((c) => identity(c.info) === identity(f));
    // By title only when one row has it: with same-title siblings a reworded finding is not tied to an already-filed one.
    // A row named by position to another finding is that finding's: never a title match.
    // Reserved rows still count as siblings, so a title shared with an exact match stays ambiguous in either order.
    const titled = (c: (typeof cleared)[number]): boolean => c.pos === undefined && [c.rowTitle, c.info.title].some((t) => titleKey(t) === titleKey(f.title));
    const siblings = cleared.filter((c) => titled(c) && (reserved.has(c) || unclaimed.includes(c))).length;
    const sameTitle = unclaimed.flatMap((c, j) => (titled(c) && !reserved.has(c) ? [j] : []));
    // A finding a row (previous or new) names by position is that row's: never tied to another by title.
    const named = linked.length > 0 || parsed.new.some((n) => n.finding === i + 1);
    const at = exact >= 0 ? exact : !named && siblings === 1 && sameTitle.length === 1 ? sameTitle[0]! : -1;
    const info = at >= 0 ? unclaimed.splice(at, 1)[0]!.info : { title: f.title, evidence: f.evidence };
    // Its stable identity: the finding the previous review recorded under the row tied to it, else under the one open row
    // with its title (the reviewer reuses row ids) whose recorded finding is not still reported as-is. Its follow-up is
    // looked up by that wording too, so reworded evidence finds its own issue, never a sibling's.
    const candidates = (rs: typeof parsed.previous): typeof parsed.previous => rs.filter((p) => recorded.has(p.id) && !priorClaimed.has(p.id));
    const tiedRows = at >= 0 ? [] : candidates(linked);
    // A finding a row names by position inherits a recorded identity only through an explicit previous-row link.
    const rows = at >= 0 ? [] : tiedRows.length === 1 ? tiedRows : named ? [] : candidates(parsed.previous.filter((p) => p.status === 'not resolved' && posOf(p) === undefined && titleKey(p.title) === titleKey(f.title) && !reportedElsewhere(p, f)));
    const prior = rows.length === 1 ? recorded.get(rows[0]!.id) : undefined;
    if (prior !== undefined) priorClaimed.add(rows[0]!.id);
    const aliases = [...(identity(info) !== identity(f) ? [f] : []), ...(prior !== undefined && identity(prior) !== identity(info) ? [prior] : [])].map((a) => ({ title: a.title, evidence: a.evidence }));
    cappedByKey.set(identity(info), { ...info, ...(aliases.length > 0 ? { aliases } : {}) });
  }
  for (const { info } of unclaimed) cappedByKey.set(identity(info), info);
  // A capped new finding the loop above did not queue (untied, or tied to an already non-blocking finding) still gets its follow-up.
  for (const f of [...capDropped, ...softCapped]) {
    const pos = softCapped.includes(f) ? f.finding : positionOf.get(f);
    const g = pos !== undefined ? findings?.[pos - 1] : undefined;
    if (pos === undefined || g === undefined || softCapped.includes(f) || !cappedAt(pos)) {
      const info = { title: f.title, evidence: g?.evidence ?? f.title };
      cappedByKey.set(identity(info), info);
    }
  }
  const capped = [...cappedByKey.values()];
  // A clean verdict leaves no blocker; otherwise only tied follow-ups lose their blocking severity, never at a
  // position an accepted blocker holds.
  const rest = findings === undefined ? peeled.rest : downgradeFindings(peeled.rest, findings, (i) => !derivedBlocking || cappedAt(i) || ((followPositions.has(i) || followOnly.has(i) || boundToScoped(i)) && !acceptedPositions.has(i)));
  const verdictLine = derivedBlocking ? 'Verdict: BLOCKING' : 'Verdict: NO BLOCKING FINDINGS';

  // Accepted new blocking findings are rows too, so the next round must track them like any previous finding. A carried
  // `N` row keeps the basis it was accepted with, so the round cap can still tell a regression from the rest.
  const carriedBasis = (id: string, title: string): string => {
    const basis = /^N\d+$/.test(id) ? rowBasis(reviewBodies, id, title) : undefined;
    return basis !== undefined && basis !== UNKNOWN_BASIS ? `basis: ${basis}; ` : '';
  };
  // New rows are numbered past every `N` id a review used so far: a reused one would share its basis and clearing.
  const lastN = Math.max(0, ...[...parsed.previous.map((p) => p.id), ...reviewBodies.flatMap((b) => b.split('\n').map((l) => /^\| (N\d+): /.exec(l)?.[1] ?? ''))].map((id) => Number(/^N(\d+)$/.exec(id)?.[1] ?? 0)));
  const rows = [
    ...parsed.previous.map((p) => scoped.has(p.id)
      ? `| ${cell(p.id)}: ${cell(p.title)} | out of scope | Answered as outside the issue's acceptance criteria${scoped.get(p.id) !== '' ? `; follow-up: ${cell(scoped.get(p.id) ?? '')}` : ''}. |`
      : capCleared.has(p.id)
        ? `| ${cell(p.id)}: ${cell(p.title)} | ${p.status} | Past the review round cap: no longer blocking (see the round cap note). ${cell(p.evidence)} |`
        : `| ${cell(p.id)}: ${cell(p.title)}${p.blocking ? ' (blocking)' : ''} | ${p.status} | ${carriedBasis(p.id, p.title)}${cell(p.evidence)} |`),
    ...kept.map((f, i) => `| N${lastN + i + 1}: ${cell(f.title)} (blocking) | new | ${cell(f.basis ?? '')}${f.file !== undefined ? ` — ${cell(f.file)}` : ''} |`),
  ];
  const table = [
    '| Previous finding | Status | Evidence |',
    '| --- | --- | --- |',
    ...(rows.length === 0 ? ['| (none) | - | The previous review had no findings. |'] : rows),
  ];
  const notes = rejected.map((t) => `- Not blocking: "${cell(t)}" — a new blocking finding must be a regression the revision introduced or a broken build, test or acceptance criterion.`);
  return {
    text: [
      ...(verdictLine !== undefined ? [verdictLine] : []),
      ...(peeled.risk !== undefined ? [peeled.risk] : []),
      '',
      table.join('\n'),
      ...(notes.length > 0 ? ['', 'Downgraded by the re-review rules:', ...notes] : []),
      ...(followUps.length > 0 ? ['', 'Non-blocking follow-ups:', ...followUps] : []),
      ...(derivedBlocking && ambiguous.length > 0
        ? ['', 'Not tied to a single finding (several share the title; give each its "finding" position), so left as rated:', ...ambiguous.map((t) => `- "${cell(t)}"`)]
        : []),
      '',
      rest,
    ].join('\n').trim(),
    downgraded: rejected.length,
    capped,
  };
}

/** Machine-readable record of a merge-only round for the incremental re-review: the head it started from, the commit it pushed and the conflicted files it resolved. */
export const mergeOnlyMarker = (round: { from: string; to: string; files: readonly string[] }): string =>
  writeMarker('merge-only', { from: round.from, to: round.to, files: [...round.files] });

/**
 * The files resolved by merge-only rounds, when the Revision Summaries (oldest first) are all merge-only and
 * their commits chain exactly from `from` (the last reviewed head) to `to` (the current head). Undefined
 * otherwise: any other push in that range (a human commit, an ordinary round) is reviewed in full.
 */
export function mergeOnlyResolvedFiles(summaries: readonly string[], from: string, to: string): string[] | undefined {
  if (summaries.length === 0) return undefined;
  const files = new Set<string>();
  let at = from;
  for (const body of summaries) {
    const round = parseMarkers<MergeOnlyPayload>('merge-only', body)[0];
    if (round === undefined) return undefined;
    if (round.from !== at) return undefined;
    at = round.to;
    for (const f of round.files) files.add(f);
  }
  return at === to ? [...files] : undefined;
}

/** Keep only the `diff --git` blocks of `files` (a block starts at a line-initial header, split on \n only). */
export function restrictDiffToFiles(diff: string, files: readonly string[]): string {
  const keep = new Set(files);
  return diff.split(/(?<=\n)(?=diff --git )/).filter((block) => changedFilesOf(block).some((f) => keep.has(f))).join('');
}
