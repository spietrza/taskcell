import { stripReviewMarkers, extractReviewVerdict, hasBlockingFinding, VERDICT_RE, RISK_RE } from './review-prompt.js';
import { extractFindings, findingsClassified, hasRegressionFlag, recoverFindings, type Finding } from '../structured/findings.js';
import { redactForPublish } from '../core/secret-scan.js';

/** Model- and PR-derived text made inert in the comment: no markup that closes a `<details>`, opens an alert or forges a marker. */
export function escapeUntrusted(text: string): string {
  return stripReviewMarkers(text)
    .replace(/<(?=\/?[a-zA-Z!?])/g, '&lt;')
    .replace(/\[!/g, '\\[!');
}

/** One line of untrusted text: newlines collapse, so it can never start a line with `>` or `#`. */
const oneLine = (text: string): string => escapeUntrusted(text).replace(/\s+/g, ' ').trim();

/** Untrusted text inside inline Markdown (a bold title): its own emphasis, code and link delimiters are backslash-escaped. */
const inlineMd = (text: string): string => oneLine(text).replace(/\\\[!/g, '[!').replace(/[\\*_`[\]~|]/g, '\\$&');

const SEVERITY_ORDER = ['critical', 'high', 'medium', 'low'] as const;
const MARKER: Record<Finding['severity'], string> = { critical: '🔴', high: '🔴', medium: '🟠', low: '⚪' };
/** A finding blocks at high or critical severity, or at any severity when it is a regression (`"regression": true`). */
export const isBlocking = (f: Finding): boolean => f.severity === 'critical' || f.severity === 'high' || f.regression === true;

export interface NumberedFinding {
  id: string;
  finding: Finding;
}

/**
 * Findings in display order (by severity, stable), each with its stable ID `F1`, `F2`, …: the ID shown in the comment, which a
 * re-review's table reuses, so coversPreviousBlocking can require a row for each blocking one.
 */
export function numberedFindings(findings: readonly Finding[]): NumberedFinding[] {
  return [...findings]
    .sort((a, b) => SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity))
    .map((finding, i) => ({ id: `F${i + 1}`, finding }));
}

/** The ID of a host-rendered finding bullet (findingLine's own line start), never an ID quoted in evidence or a table. */
export const RENDERED_FINDING_ID_RE = /^- (?:🔴|🟠|⚪) `(F\d+)` \*\*/gmu;

function findingLine({ id, finding: f }: NumberedFinding): string {
  // The trailing backslash is a Markdown hard break, so the evidence renders on its own line instead of joining the title's.
  return `- ${MARKER[f.severity]} \`${id}\` **${inlineMd(f.title)}** _(${f.severity} · ${f.kind})_\\\n  ${inlineMd(f.evidence)}`;
}

function findingsSection(heading: string, findings: NumberedFinding[]): string[] {
  return findings.length === 0 ? [] : [`### ${heading}`, '', findings.map(findingLine).join('\n'), ''];
}

// A `[high]`-style severity label opening a line or list item of prose-only findings.
const PROSE_SEVERITY_RE = /^[ \t]*(?:[-*+]|\d+[.)])?[ \t]*\[(critical|high|medium|low)\]/gim;
const proseSeverities = (prose: string): Array<Finding['severity']> =>
  [...prose.matchAll(PROSE_SEVERITY_RE)].map((m) => m[1]!.toLowerCase() as Finding['severity']);

/** `3 high · 1 medium · 0 low`; a critical count shows only when there is one. */
function severityCounts(severities: ReadonlyArray<Finding['severity']>): string {
  const n = (s: Finding['severity']): number => severities.filter((x) => x === s).length;
  return [...(n('critical') > 0 ? [`${n('critical')} critical`] : []), `${n('high')} high`, `${n('medium')} medium`, `${n('low')} low`].join(' · ');
}

const CLEAN_SENTINEL_RE = /^[*_]*No blocking issues\.[*_ \t]*\r?$/m;
const DISCLAIMER_RE = /\b(?:did not|didn't|have not|haven't) run\b|\bnot (?:run|executed)\b|\bstatic review\b/i;

// A finding's own line (a list item or an indented continuation), and a heading over findings.
const LIST_OR_INDENTED_RE = /^(?:\s+\S|\s*(?:[-*+]|\d+[.)])\s)/;
const FINDINGS_HEADING_RE = /^\s*#{1,6}\s.*(?:blocking|finding|issue)/i;

/**
 * Prose without its acceptance-criteria section and its static-review disclaimer lines, which go under "Review details".
 * Only a standalone disclaimer line moves: a list item, an indented line or a bold line under a findings or blocking
 * heading stays where it is, so a finding that says "did not run" keeps its section for proseBlockingFindings.
 */
function splitSecondary(prose: string): { main: string; secondary: string[] } {
  const main: string[] = [];
  const ac: string[] = [];
  const other: string[] = [];
  let inAc = false;
  let inFindings = false;
  for (const line of prose.split('\n')) {
    if (HEADING_RE.test(line)) {
      inAc = AC_HEADING_RE.test(line);
      inFindings = FINDINGS_HEADING_RE.test(line);
    }
    if (inAc) ac.push(line);
    // Under a findings heading a bold line (`**1. Title**`) is a finding; a plain disclaimer paragraph still moves.
    else if (DISCLAIMER_RE.test(line) && !HEADING_RE.test(line) && !LIST_OR_INDENTED_RE.test(line) && !(inFindings && /^[*_]{2}/.test(line))) other.push(line);
    else main.push(line);
  }
  return { main: main.join('\n').trim(), secondary: [ac.join('\n').trim(), other.join('\n').trim()].filter((p) => p !== '') };
}

const FINDINGS_BLOCK_RE = /<findings>[\s\S]*?<\/findings>/gi;
// Headings as pr-feedback.ts reads them: indentation before the `#` run is allowed.
const HEADING_RE = /^\s*#{1,6}\s/;
const AC_HEADING_RE = /^\s*#{1,6}\s.*acceptance criteri/i;

// The status phrase, alone in its position (a table cell, or the end of a row once parenthetical explanations are gone).
const STATUS_PHRASE = String.raw`[*_\`]*(not met|partially met|met|cannot tell)(?: from the diff)?[*_\`.]*`;
const STATUS_CELL_RE = new RegExp(String.raw`^\s*${STATUS_PHRASE}(?:\s|$)`, 'i');
const STATUS_FIELD_RE = /(?:[:|—–]|\s-)[ \t]*[*_`]*[ \t]*(not met|partially met|met|cannot tell)\b/i;
// The tail status needs its own separator, so an explanation ending in `… baseline met` is not read as one.
const STATUS_TAIL_RE = new RegExp(String.raw`(?:[:|—–]|\s-)\s*${STATUS_PHRASE}\s*$`, 'i');

/**
 * A criterion row's reported status, read from one structural position (the prompt asks for `- <criterion> — <status>`,
 * any explanation in parentheses after it): a table row's first cell after the criterion that opens with a status, else
 * the status ending the row once parenthetical explanations are removed, else the first status after a separator.
 */
function criterionStatus(line: string): string | undefined {
  if (/^\s*(?:[-*+]\s*)?\|/.test(line)) {
    const cells = line.split('|').slice(2);
    return cells.map((c) => STATUS_CELL_RE.exec(c)?.[1]).find((s) => s !== undefined)?.toLowerCase();
  }
  let row = line;
  for (let prev = ''; prev !== row; ) [prev, row] = [row, row.replace(/\([^()]*\)/g, '')];
  // Fallback (an explanation not in parentheses): the first status directly after a separator, as before.
  return (STATUS_TAIL_RE.exec(row)?.[1] ?? STATUS_FIELD_RE.exec(line)?.[1])?.toLowerCase();
}

/**
 * Acceptance criteria whose reported status is `not met` (or left as an unticked box), counted inside the "Acceptance
 * criteria" section. A row gives the criterion, then its status field, then an optional explanation, so neither criterion
 * wording that says "not met" nor an explanation that says "met" decides it.
 */
function unmetCriteria(prose: string): number {
  let inSection = false;
  let count = 0;
  for (const line of prose.split('\n')) {
    if (HEADING_RE.test(line)) inSection = AC_HEADING_RE.test(line);
    else if (inSection && (criterionStatus(line) === 'not met' || /^\s*[-*]\s*\[ \]/.test(line))) count++;
  }
  return count;
}

/** Split the reply into its header verdict/risk lines and the remaining prose; text after the verdict on its line stays in the prose. */
function peelHeader(body: string): { risk: string | undefined; rest: string } {
  const lines = body.split('\n');
  let i = 0;
  while (i < lines.length && lines[i]!.trim() === '') i++;
  const m = i < lines.length ? VERDICT_RE.exec(lines[i]!) : null;
  if (m === null) return { risk: undefined, rest: body.trim() };
  const suffix = lines[i]!.slice(m[0].length).replace(/^[*_ \t]*(?:[—–:.-][ \t]*)?/, '').trim();
  i++;
  let j = i;
  while (j < lines.length && lines[j]!.trim() === '') j++;
  const riskLine = j < lines.length && RISK_RE.test(lines[j]!) ? lines[j]! : undefined;
  const rest = lines.slice(riskLine !== undefined ? j + 1 : i).join('\n').trim();
  return { risk: riskLine?.replace(/^[#*_ \t]*Risk:?[*_ \t]*/i, 'Risk: ').trim(), rest: [suffix, rest].filter((p) => p !== '').join('\n\n') };
}

const details = (summary: string, content: string): string => `<details>\n<summary>${summary}</summary>\n\n${content}\n\n</details>`;

/**
 * The review body under the heading: a summary alert (verdict, risk, finding counts), the findings by severity, a collapsed
 * "Review details" block and the findings JSON, collapsed, for the machine readers. A reply with no parseable `<findings>`
 * block keeps its cleaned prose under the same summary. `body` is the reply without markers or the completion signal.
 * The alert reads `Verdict: …` only when the reply stated one: a reply that did not (the main loop's) must stay a non-verdict
 * to extractCommentVerdict, as it was before rendering, or it would count as a PR's first pass. Model text is redacted before
 * it is escaped, since the publish-time redaction cannot match a credential that escaping has split with backslashes.
 */
export function renderReviewBody(reply: string, opts: { completed?: boolean; notes?: readonly string[] } = {}): string {
  const body = redactForPublish(reply);
  const stated = extractReviewVerdict(body);
  const { risk, rest } = peelHeader(body);
  let findings: Finding[] | undefined;
  try {
    findings = extractFindings(reply).findings.map((f) => ({ ...f, title: redactForPublish(f.title), evidence: redactForPublish(f.evidence) }));
  } catch {
    findings = undefined;
  }
  const incomplete = opts.completed === false;
  const notes = (opts.notes ?? []).filter((n) => n !== '');
  // Prose-only blocking findings (`- [high] …`) request changes through publishReviewVerdict, so they get the summary too.
  const proseBlocking = findings === undefined && hasBlockingFinding(body);
  const recovered = stated !== undefined || findings !== undefined || proseBlocking || CLEAN_SENTINEL_RE.test(body);
  // No stated verdict, findings block or blocking signal: not a review in the expected shape, so the prose stands as written.
  if (!recovered && !incomplete) return [...(body.trim() === '' ? [] : [containProse(body.trim())]), ...notes].join('\n\n');
  // The main loop's reply states no `Verdict:` line: read it from the findings, or its "No blocking issues." sentinel.
  const derivedBlocking = (findings?.some(isBlocking) ?? false) || proseBlocking;
  const verdict = stated ?? (derivedBlocking ? 'blocking' : 'clean');
  const alert = incomplete ? 'WARNING' : verdict === 'blocking' ? 'CAUTION' : 'TIP';
  const label = !recovered
    ? 'Review incomplete'
    : stated !== undefined
      ? `Verdict: ${stated === 'blocking' ? 'BLOCKING' : 'NO BLOCKING FINDINGS'}`
      : verdict === 'blocking' ? 'Blocking findings' : 'No blocking findings';
  const prose = (findings !== undefined ? rest.replace(FINDINGS_BLOCK_RE, '') : rest).trim();
  const unmet = unmetCriteria(prose);
  const unmetText = unmet > 0 ? `${unmet} acceptance criteri${unmet === 1 ? 'on' : 'a'} not met` : undefined;
  // Prose-only findings are counted by their `[high]`-style labels, when they carry any.
  const severities = findings?.map((f) => f.severity) ?? proseSeverities(prose);
  const countParts = [findings !== undefined || severities.length > 0 ? severityCounts(severities) : undefined, unmetText].filter((p) => p !== undefined);
  const countsLine = countParts.length > 0 ? countParts.join(' · ') : undefined;
  const summary = [
    `> [!${alert}]`,
    `> **${label}**`,
    ...(incomplete ? ['> The review did not complete; findings may be missing.'] : []),
    ...(risk !== undefined ? [`> ${oneLine(risk)}`] : []),
    ...(countsLine !== undefined ? [`> ${countsLine}`] : []),
  ].join('\n');
  if (findings === undefined) {
    const { main, secondary } = splitSecondary(prose);
    const extra = [...secondary.map(containProse), ...notes];
    return [summary, ...(main === '' ? [] : [containProse(main)]), ...(extra.length > 0 ? [details('Review details', extra.join('\n\n'))] : [])].join('\n\n');
  }
  const sorted = numberedFindings(findings);
  const detailParts = [...(prose === '' ? [] : [containProse(prose)]), ...notes];
  const json = JSON.stringify({ findings }).replace(/</g, '\\u003c');
  return [
    summary,
    [...findingsSection('Blocking', sorted.filter((n) => isBlocking(n.finding))), ...findingsSection('Non-blocking', sorted.filter((n) => !isBlocking(n.finding)))].join('\n').trim(),
    ...(detailParts.length > 0 ? [details('Review details', detailParts.join('\n\n'))] : []),
    details('Machine-readable findings', `<findings>${json}</findings>`),
  ].filter((p) => p !== '').join('\n\n');
}

// CommonMark fences take at most three spaces of indentation; a line indented further (or by a tab) neither opens nor closes one.
const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
// An inline code span (equal backtick runs, the opener unescaped, paired as CommonMark pairs them) is left alone; any other `<` that could open a tag or comment is escaped.
const INLINE_RE = /(?<![`\\])(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)|<(?=\/?[a-zA-Z!?])/g;

/**
 * Model prose kept as written but contained, so the host markup after it renders as written: an opening fence that never
 * closes, or that is indented (it may sit in a list item), is escaped into plain text (as the checklist reader, stripFences, already reads it) instead of running into what
 * follows, and outside code no tag or comment opens (nothing closes the enclosing `<details>` or swallows what follows)
 * and no line forges an alert.
 */
function containProse(prose: string): string {
  const lines = prose.split('\n');
  const closers = lines.map((line) => FENCE_CLOSE_RE.exec(line)?.[1]);
  // Longest closing fence of each kind from line i on, so an opener that never closes is known without scanning ahead.
  const longestFrom = (ch: string): number[] => {
    const out = new Array<number>(lines.length + 1).fill(0);
    for (let i = lines.length - 1; i >= 0; i--) out[i] = Math.max(out[i + 1]!, closers[i]?.[0] === ch ? closers[i]!.length : 0);
    return out;
  };
  const longest: Record<string, number[]> = { '`': longestFrom('`'), '~': longestFrom('~') };
  let open: { ch: string; len: number } | undefined;
  return lines
    .map((line, i) => {
      if (open !== undefined) {
        const close = closers[i];
        if (close !== undefined && close[0] === open.ch && close.length >= open.len) open = undefined;
        return line;
      }
      const fence = FENCE_OPEN_RE.exec(line);
      if (fence !== null && !(fence[1]![0] === '`' && fence[2]!.includes('`'))) {
        const ch = fence[1]![0]!;
        // Only a fence at column 0 is kept: an indented one may open inside a list item and end with it, so a later fence
        // this scan pairs it with would instead open a top-level block over the host sections.
        if (!line.startsWith(' ') && longest[ch]![i + 1]! >= fence[1]!.length) {
          open = { ch, len: fence[1]!.length };
          return line;
        }
        line = line.replace(/^(\s*)([`~]+)/, (_m, ws: string, run: string) => `${ws}${run.replace(/./g, '\\$&')}`);
      }
      return line.replace(INLINE_RE, (m) => (m.startsWith('`') ? m : '&lt;')).replace(/^(\s*)> \[!/, '$1\\> [!');
    })
    .join('\n');
}

/** Rewrites a NO BLOCKING FINDINGS verdict line to BLOCKING. */
export function withBlockingVerdict(text: string): string {
  return text.trimStart().replace(VERDICT_RE, (m) => m.replace(/NO BLOCKING FINDINGS/i, 'BLOCKING'));
}

/**
 * A finding with `"regression": true` always blocks: a reply that states NO BLOCKING FINDINGS is rewritten to BLOCKING and
 * a line names the first such finding (by its rendered `F` id). A finding with no boolean flag forces it too: new output must
 * classify every finding (the schema still reads older reviews without one). So does a findings item that fails validation:
 * it may be a regression the schema cannot read. Such a block is replaced, whatever the verdict, by the validated record
 * recoverFindings builds (each such finding marked `"regression": true`), so the rendered comment keeps every finding and
 * the approver reads its flag; a block that cannot be read at all (invalid JSON, never closed) becomes one such finding. No block, or fully classified non-regression findings, leave the text as is.
 */
export function forceRegressionVerdict(text: string): string {
  if (findingsClassified(text) && !hasRegressionFlag(text)) return text;
  const recovered = findingsClassified(text) ? undefined : recoverFindings(text);
  const body = recovered === undefined
    ? text
    : `${text.replace(FINDINGS_BLOCK_RE, '').replace(/<findings>[\s\S]*$/i, '').trimEnd()}\n\n<findings>${JSON.stringify({ findings: recovered.map((r) => r.finding) }).replace(/</g, '\\u003c')}</findings>`;
  if (extractReviewVerdict(body) !== 'clean') return body;
  let reason: string;
  try {
    const numbered = numberedFindings(recovered?.map((r) => r.finding) ?? extractFindings(body).findings);
    const issueOf = (n: NumberedFinding): 'unclassified' | 'invalid' | undefined => recovered?.find((r) => r.finding === n.finding)?.issue;
    // The model's own `true` first, else the first finding the record marks a regression because it could not be read as classified.
    const hit = numbered.find((n) => n.finding.regression === true && issueOf(n) === undefined) ?? numbered.find((n) => issueOf(n) !== undefined)!;
    const why = { invalid: 'failed validation, so it may be a regression', unclassified: 'has no regression classification (`"regression": true` or `false`), so it may be a regression' };
    const issue = issueOf(hit);
    reason = `finding ${hit.id} (${oneLine(hit.finding.title)}) ${issue === undefined ? 'is a regression, and a regression always blocks' : `${why[issue]}; the record marks it \`"regression": true\``}`;
  } catch {
    reason = hasRegressionFlag(body)
      ? 'the findings block flags a regression (`"regression": true`), and a regression always blocks'
      : 'the findings block failed validation, so a finding in it may be an unclassified regression';
  }
  return `${withBlockingVerdict(body)}\n\nVerdict forced to BLOCKING: ${reason}.`;
}
