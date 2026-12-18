/**
 * Incremental re-review: when a PR already carries a factory review, the next review is told what that
 * review found and what changed since, and the host enforces the convergence rules on the reply
 * (previous-finding table, no new blocking finding on unchanged code, verdict derived from the table).
 */
import { z } from 'zod';
import { parseMarkers, writeMarker } from '../core/comment-ledger.js';
import type { MergeOnlyPayload } from '../core/comment-ledger.js';
import { neutralizePromptTags } from '../context/escape.js';
import { extractFindings } from '../structured/findings.js';
import type { Finding } from '../structured/findings.js';
import { isBlocking, numberedFindings, RENDERED_FINDING_ID_RE } from './review-render.js';
import { DIFF_GIT_HEADER_RE, extractReviewVerdict, unwrapSummaryAlert, RISK_RE, VERDICT_RE } from './review-prompt.js';

export interface ReReviewContext {
  /** The previous factory review's body and the head SHA it was made at. */
  previousBody: string;
  previousSha: string;
  /** Revision Summary comments posted since that review, oldest first. */
  revisionSummaries: string[];
  /** Diff from the previously reviewed head to the current one; absent when it could not be fetched (e.g. force-push). */
  sinceDiff?: string;
  /** Files touched since the last reviewed head, from the untruncated since-diff (`sinceDiff` may be cut for the prompt). */
  changedFiles?: string[];
  /** Body of the linked issue: the acceptance criteria an out-of-scope answer must quote. Absent: no such answer is accepted. */
  issueBody?: string;
  /**
   * Follow-up issues the host itself read from the forge (URL -> the record on the issue's first line): linked from a Revision
   * Summary of the factory's own identity, created by that same identity after the previous review, and whose record names
   * exactly this PR and the reviewed head. Only these count.
   */
  followUps?: Record<string, FollowUpRecord>;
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
    '- Start with the `Verdict:` and `Risk:` lines, then IMMEDIATELY emit ONE <rereview> block at the start of a line, not inside a quote or code fence, written `<rereview>{...}</rereview>` and closed with `</rereview>` (the host renders it as a table of every previous finding, resolved / not resolved / no longer applies, with one line of evidence each, and strips the block from the posted review): {"previous":[{"id","title","blocking":bool,"status":"resolved"|"not resolved"|"no longer applies","evidence":"one line"}],"new":[{"title","file","blocking":bool,"basis":"regression"|"broken-build-test-or-criterion","finding":n}]}, where "finding" is the 1-based position of the same finding in your <findings> array (always give it when two findings share a title). List EVERY finding of the previous review in "previous", with the blocking flag it had there; when the previous review has a findings table, reuse its ids (including `N1`-style rows) exactly, and for its rendered findings list the `F1`-style id shown on each finding. The host keeps the reviewer\'s own verdict when a blocking finding the previous review left open is missing or re-rated.',
    '- A finding the previous review rated non-blocking keeps that rating on code that did not change since. Never re-rate unchanged code.',
    '- A NEW blocking finding is allowed only as a regression the revision introduced (basis `regression`, per the repository review guidelines: it removes or weakens something that worked on the base branch, wherever the broken code lives), or as a broken build, typecheck, test or acceptance criterion (basis `broken-build-test-or-criterion`). Every other new finding, however severe, is non-blocking: list it as a follow-up, still visible in the comment. The host downgrades a new blocking finding that does not meet this.',
    '- A revision summary may answer a blocker as `disputed: OUT OF SCOPE` with a quoted criterion. Still rate that finding as the previous review did (blocking, not resolved unless the code fixes it): the host accepts the answer only when the quoted criterion is, verbatim, one acceptance-criteria line of the issue, and never for a security finding or a regression. On that finding\'s "previous" entry add "outOfScope": true only when you confirm independently that the finding does not show that criterion or any other acceptance criterion broken, and "regression": false only when you confirm it does not remove or weaken anything that worked on the base branch; otherwise omit them.',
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
 * least one when its verdict was BLOCKING.
 */
function coversPreviousBlocking(previous: ReadonlyArray<{ id: string; blocking: boolean }>, previousBody: string): boolean {
  // Distinct IDs: a row repeated for one finding must not stand in for another it omits.
  const listed = [...new Set(previous.filter((p) => p.blocking).map((p) => cell(p.id)))];
  const openIds = [...previousBody.matchAll(OPEN_BLOCKING_ROW_RE)].map((m) => m[1]!);
  if (openIds.some((id) => !listed.includes(id))) return false;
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
  const verdictBlocking = extractReviewVerdict(unwrapSummaryAlert(previousBody.replace(PREVIOUS_PREAMBLE_RE, ''))) === 'blocking';
  return listed.length >= Math.max(labelled, structuredIds.length, verdictBlocking ? 1 : 0);
}

/** A finding about security or a regression can never be scoped out, whatever the issue says. */
export const UNSCOPABLE_RE = /\b(?:security|insecure|vulnerab\w*|exploit\w*|secrets?|credentials?|tokens?|injection|xss|csrf|auth(?:entication|orization|orisation)?|leak\w*|cve-\d+|regress\w*|privat\w*|privacy|guests?|permissions?|access|expos\w*|sensitive|pii|remov\w*|breaks?|broke\w*|no longer|backwards?|compat\w*|deprecat\w*)\b/i;

/**
 * The reviser's `OUT OF SCOPE — criterion: "<quote>" — follow-up: <draft>` answer to a checklist item. The quote runs to the
 * `" — follow-up:` separator, not to its first closing quote, so a criterion that itself holds quoted text round-trips.
 */
export function parseOutOfScope(detail: string): { criterion: string; followUp: string } | undefined {
  const m = /^out of scope\b[^"“]*["“](.+?)["”]\s*[—–-]+\s*follow-up:\s*(\S.*)$/i.exec(detail.trim());
  return m?.[1] !== undefined && m[2] !== undefined ? { criterion: m[1].trim(), followUp: m[2].trim() } : undefined;
}

/** A finding as the revise checklist lists it (reviewBlockingFindings): the text a follow-up record binds to. */
export const findingItemText = (f: Pick<Finding, 'severity' | 'title' | 'evidence'>): string => `[${f.severity}] ${f.title} — ${f.evidence}`.replace(/\s+/g, ' ').trim();

/**
 * The host-written record on the first line of a follow-up issue: the PR, the head the answered review was made at, the
 * checklist finding and the quoted criterion. The re-review clears a blocker only on an exact match of every field.
 */
const followUpRecordSchema = z.object({ pr: z.string(), head: z.string(), finding: z.string(), criterion: z.string() });
export type FollowUpRecord = z.infer<typeof followUpRecordSchema>;
const FOLLOW_UP_RECORD_RE = /^<!-- taskcell-follow-up: (\{.*\}) -->$/;

/** `<`/`>` escaped, so no field can close the comment early. */
export const followUpRecord = (r: FollowUpRecord): string =>
  `<!-- taskcell-follow-up: ${JSON.stringify({ pr: r.pr, head: r.head, finding: r.finding, criterion: r.criterion }).replace(/</g, '\\u003c').replace(/>/g, '\\u003e')} -->`;

/** The record on an issue body's first line only, so text later in the body (the model's draft) can never pose as one. */
export function parseFollowUpRecord(body: string): FollowUpRecord | undefined {
  const m = FOLLOW_UP_RECORD_RE.exec((body.split('\n')[0] ?? '').trim());
  if (m?.[1] === undefined) return undefined;
  try {
    return followUpRecordSchema.parse(JSON.parse(m[1]));
  } catch {
    return undefined;
  }
}

const norm = (s: string): string => s.replace(/[*`_>]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
/** Literal comparison: only runs of whitespace are folded, so `dry_run` and `dryrun` stay distinct. */
const spaces = (s: string): string => s.replace(/\s+/g, ' ').trim();
export const FOLLOW_UP_LINK_RE = /\(follow-up issue: (https?:\/\/\S+)\)$/i;
const SUMMARY_ANSWER_RE = /^\d+\.\s+(.+?) — \*\*disputed\*\*:\s*(.+)$/gm;
const CRITERIA_HEADING_RE = /^#{1,6}\s*acceptance criteria\b/i;
const HEADING_RE = /^#{1,6}\s/;
const LIST_MARK_RE = /^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s*)?/;

/** The literal lines (list marks dropped) under the issue's "Acceptance criteria" heading; none when it has no such section. */
export function acceptanceCriteria(issueBody: string): Set<string> {
  const lines = issueBody.split(/\r?\n/);
  const start = lines.findIndex((l) => CRITERIA_HEADING_RE.test(l.trim()));
  const out = new Set<string>();
  if (start === -1) return out;
  for (const line of lines.slice(start + 1)) {
    if (HEADING_RE.test(line.trim())) break;
    const c = spaces(line.replace(LIST_MARK_RE, ''));
    if (c !== '') out.add(c);
  }
  return out;
}

/** The finding's own text, as the checklist renders it: `[severity] title — evidence`, severity and evidence dropped. */
const claimMatchesTitle = (claimText: string, title: string): boolean => {
  const item = norm(claimText).replace(/^\[(?:critical|high|medium|low)\]\s*/, '');
  const t = norm(title);
  return item === t || item.startsWith(t + ' — ');
};

/**
 * The previous blocking findings the revision answered as out of scope, keyed by id (value: the follow-up issue URL).
 * Positive eligibility only: the quote is verbatim one of the issue's acceptance criteria, the answer names exactly one open
 * blocker, that blocker is a finding the previous review recorded (by its `F` id) with a non-security kind and an explicit
 * `regression: false`, the re-reviewer confirmed it as out of scope and not a regression, and the linked follow-up issue is
 * one the host verified on the forge whose record names exactly this finding (its checklist text resolves to this id alone)
 * and this criterion.
 */
export function acceptedOutOfScope(
  previous: ReadonlyArray<{ id: string; title: string; blocking: boolean; status: string; evidence: string; outOfScope?: boolean | undefined; regression?: boolean | undefined }>,
  summaries: readonly string[],
  issueBody: string | undefined,
  previousBody = '',
  followUps: Readonly<Record<string, FollowUpRecord>> = {},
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
  const open = previous.filter((p) => p.blocking && p.status === 'not resolved');
  for (const summary of summaries) {
    for (const m of summary.matchAll(SUMMARY_ANSWER_RE)) {
      const claim = parseOutOfScope(m[2] ?? '');
      const link = FOLLOW_UP_LINK_RE.exec(claim?.followUp ?? '')?.[1];
      if (claim === undefined || link === undefined || !criteria.has(spaces(claim.criterion))) continue;
      const hits = open.filter((p) => claimMatchesTitle(m[1] ?? '', p.title));
      const p = hits[0];
      // `N1`-style rows (new blockers accepted as a regression or a broken criterion) are never recorded findings.
      const finding = p !== undefined ? recorded.get(p.id) : undefined;
      // The previous review's own regression classification must say no: a missing one never counts as non-regression.
      if (hits.length !== 1 || p === undefined || finding === undefined || finding.kind === 'security' || finding.regression !== false) continue;
      if (p.outOfScope !== true || p.regression !== false) continue;
      if (UNSCOPABLE_RE.test(`${p.title} ${p.evidence} ${finding.title} ${finding.evidence} ${m[1] ?? ''}`)) continue;
      const record = followUps[link];
      if (record === undefined || record.criterion !== claim.criterion) continue;
      const ids = [...recorded].filter(([, f]) => findingItemText(f) === record.finding).map(([id]) => id);
      if (ids.length !== 1 || ids[0] !== p.id) continue;
      accepted.set(p.id, link);
    }
  }
  return accepted;
}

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
  ctx: Pick<ReReviewContext, 'sinceDiff'> & Partial<Pick<ReReviewContext, 'previousBody' | 'changedFiles' | 'revisionSummaries' | 'issueBody' | 'followUps'>> & { prFiles?: readonly string[] },
): { text: string; downgraded: number } {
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
    };
  }

  // Only a regression or a broken build/test/criterion blocks; every other new finding is a non-blocking follow-up.
  const rejected: string[] = [];
  const followUps: string[] = [];
  const accepted: typeof parsed.new = [];
  for (const f of parsed.new) {
    if (f.blocking && (f.basis === 'regression' || f.basis === 'broken-build-test-or-criterion')) accepted.push(f);
    else {
      if (f.blocking) rejected.push(f.title);
      followUps.push(`- ${cell(f.title)}${f.file !== undefined ? ` (${cell(f.file)})` : ''}`);
    }
  }
  const scoped = acceptedOutOfScope(parsed.previous, ctx.revisionSummaries ?? [], ctx.issueBody, ctx.previousBody, ctx.followUps);
  const scopedKeys = new Set(parsed.previous.filter((p) => scoped.has(p.id)).map((p) => titleKey(p.title)));
  const unresolvedBlocking = parsed.previous.filter((p) => p.blocking && p.status === 'not resolved' && !scoped.has(p.id)).length;
  const derivedBlocking = unresolvedBlocking + accepted.length > 0;

  let findings: Finding[] | undefined;
  try {
    findings = extractFindings(peeled.rest).findings;
  } catch {
    findings = undefined;
  }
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
  const acceptedPositions = positionsOf(accepted);
  const followPositions = positionsOf(parsed.new.filter((f) => !accepted.includes(f)));
  // A clean verdict leaves no blocker; otherwise only tied follow-ups lose their blocking severity, never at a
  // position an accepted blocker holds.
  const rest = findings === undefined ? peeled.rest : downgradeFindings(peeled.rest, findings, (i) => !derivedBlocking || ((followPositions.has(i) || followOnly.has(i) || scopedKeys.has(titleKey(findings?.[i - 1]?.title ?? ''))) && !acceptedPositions.has(i)));
  const verdictLine = derivedBlocking ? 'Verdict: BLOCKING' : 'Verdict: NO BLOCKING FINDINGS';

  // Accepted new blocking findings are rows too, so the next round must track them like any previous finding.
  const rows = [
    ...parsed.previous.map((p) => scoped.has(p.id)
      ? `| ${cell(p.id)}: ${cell(p.title)} | out of scope | Answered as outside the issue's acceptance criteria${scoped.get(p.id) !== '' ? `; follow-up: ${cell(scoped.get(p.id) ?? '')}` : ''}. |`
      : `| ${cell(p.id)}: ${cell(p.title)}${p.blocking ? ' (blocking)' : ''} | ${p.status} | ${cell(p.evidence)} |`),
    ...accepted.map((f, i) => `| N${i + 1}: ${cell(f.title)} (blocking) | new | ${cell(f.file ?? f.basis ?? '')} |`),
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
