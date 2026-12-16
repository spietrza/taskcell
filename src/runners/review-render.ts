import { stripReviewMarkers, extractReviewVerdict, hasBlockingFinding, VERDICT_RE, RISK_RE } from './review-prompt.js';
import { extractFindings, type Finding } from '../structured/findings.js';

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
const isBlocking = (f: Finding): boolean => f.severity === 'critical' || f.severity === 'high';

function findingLine(f: Finding): string {
  return `- ${MARKER[f.severity]} **${inlineMd(f.title)}** _(${f.severity} · ${f.kind})_\n  ${inlineMd(f.evidence)}`;
}

function findingsSection(heading: string, findings: Finding[]): string[] {
  return findings.length === 0 ? [] : [`### ${heading}`, '', findings.map(findingLine).join('\n'), ''];
}

/** `3 high · 1 medium · 0 low`; a critical count shows only when there is one. */
function severityCounts(findings: Finding[]): string {
  const n = (s: Finding['severity']): number => findings.filter((f) => f.severity === s).length;
  return [...(n('critical') > 0 ? [`${n('critical')} critical`] : []), `${n('high')} high`, `${n('medium')} medium`, `${n('low')} low`].join(' · ');
}

const CLEAN_SENTINEL_RE = /^[*_]*No blocking issues\.[*_ \t]*\r?$/m;
const DISCLAIMER_RE = /\b(?:did not|didn't|have not|haven't) run\b|\bnot (?:run|executed)\b|\bstatic review\b/i;

/** Prose without its acceptance-criteria section and its static-review disclaimer lines, which go under "Review details". */
function splitSecondary(prose: string): { main: string; secondary: string[] } {
  const main: string[] = [];
  const ac: string[] = [];
  const other: string[] = [];
  let inAc = false;
  for (const line of prose.split('\n')) {
    if (HEADING_RE.test(line)) inAc = AC_HEADING_RE.test(line);
    if (inAc) ac.push(line);
    else if (DISCLAIMER_RE.test(line) && !HEADING_RE.test(line)) other.push(line);
    else main.push(line);
  }
  return { main: main.join('\n').trim(), secondary: [ac.join('\n').trim(), other.join('\n').trim()].filter((p) => p !== '') };
}

const FINDINGS_BLOCK_RE = /<findings>[\s\S]*?<\/findings>/gi;
const HEADING_RE = /^#{1,6}\s/;
const AC_HEADING_RE = /^#{1,6}\s.*acceptance criteri/i;

/** Acceptance criteria the prose marks `not met` (or leaves as an unticked box), counted inside its "Acceptance criteria" section. */
function unmetCriteria(prose: string): number {
  let inSection = false;
  let count = 0;
  for (const line of prose.split('\n')) {
    if (HEADING_RE.test(line)) inSection = AC_HEADING_RE.test(line);
    else if (inSection && (/\bnot met\b/i.test(line) || /^\s*[-*]\s*\[ \]/.test(line))) count++;
  }
  return count;
}

/** Split the reply into its header verdict/risk lines and the remaining prose. */
function peelHeader(body: string): { risk: string | undefined; rest: string } {
  const lines = body.split('\n');
  let i = 0;
  while (i < lines.length && lines[i]!.trim() === '') i++;
  if (i >= lines.length || !VERDICT_RE.test(lines[i]!)) return { risk: undefined, rest: body.trim() };
  i++;
  let j = i;
  while (j < lines.length && lines[j]!.trim() === '') j++;
  const riskLine = j < lines.length && RISK_RE.test(lines[j]!) ? lines[j]! : undefined;
  return { risk: riskLine?.replace(/^[#*_ \t]*Risk:?[*_ \t]*/i, 'Risk: ').trim(), rest: lines.slice(riskLine !== undefined ? j + 1 : i).join('\n').trim() };
}

const details = (summary: string, content: string): string => `<details>\n<summary>${summary}</summary>\n\n${content}\n\n</details>`;

/**
 * The review body under the heading: a summary alert (verdict, risk, finding counts), the findings by severity, a collapsed
 * "Review details" block and the findings JSON, collapsed, for the machine readers. A reply with no parseable `<findings>`
 * block keeps its cleaned prose under the same summary. `body` is the reply without markers or the completion signal.
 */
export function renderReviewBody(body: string, opts: { completed?: boolean; notes?: readonly string[] } = {}): string {
  const stated = extractReviewVerdict(body);
  const { risk, rest } = peelHeader(body);
  let findings: Finding[] | undefined;
  try {
    findings = extractFindings(body).findings;
  } catch {
    findings = undefined;
  }
  // Neither a stated verdict nor a findings block: not a review in the expected shape, so the prose stands as written.
  if (stated === undefined && findings === undefined && !CLEAN_SENTINEL_RE.test(body)) return [body, ...(opts.notes ?? []).filter((n) => n !== '')].join('\n\n');
  // The main loop's reply states no `Verdict:` line: read it from the findings, or its "No blocking issues." sentinel.
  const blocking = stated === 'blocking' || (findings?.some(isBlocking) ?? false) || (findings === undefined && hasBlockingFinding(body));
  const verdict = stated ?? (blocking ? 'blocking' : 'clean');
  const incomplete = opts.completed === false;
  const alert = incomplete ? 'WARNING' : blocking ? 'CAUTION' : 'TIP';
  const prose = (findings !== undefined ? rest.replace(FINDINGS_BLOCK_RE, '') : rest).trim();
  const unmet = unmetCriteria(prose);
  const verdictText = verdict === 'blocking' ? 'Verdict: BLOCKING' : 'Verdict: NO BLOCKING FINDINGS';
  const unmetText = unmet > 0 ? `${unmet} acceptance criteri${unmet === 1 ? 'on' : 'a'} not met` : undefined;
  const countsLine = findings !== undefined ? [severityCounts(findings), ...(unmetText !== undefined ? [unmetText] : [])].join(' · ') : unmetText;
  const summary = [
    `> [!${alert}]`,
    `> **${verdictText}**`,
    ...(opts.completed === false ? ['> The review did not complete; findings may be missing.'] : []),
    ...(risk !== undefined ? [`> ${oneLine(risk)}`] : []),
    ...(countsLine !== undefined ? [`> ${countsLine}`] : []),
  ].join('\n');
  const notes = (opts.notes ?? []).filter((n) => n !== '');
  if (findings === undefined) {
    const { main, secondary } = splitSecondary(prose);
    const extra = [...secondary, ...notes];
    return [summary, ...(main === '' ? [] : [escapeDetails(main)]), ...(extra.length > 0 ? [details('Review details', escapeDetails(extra.join('\n\n')))] : [])].join('\n\n');
  }
  const sorted = [...findings].sort((a, b) => SEVERITY_ORDER.indexOf(a.severity) - SEVERITY_ORDER.indexOf(b.severity));
  const detailParts = [...(prose === '' ? [] : [escapeDetails(prose)]), ...notes];
  const json = JSON.stringify({ findings }).replace(/</g, '\\u003c');
  return [
    summary,
    [...findingsSection('Blocking', sorted.filter(isBlocking)), ...findingsSection('Non-blocking', sorted.filter((f) => !isBlocking(f)))].join('\n').trim(),
    ...(detailParts.length > 0 ? [details('Review details', detailParts.join('\n\n'))] : []),
    details('Machine-readable findings', `<findings>${json}</findings>`),
  ].filter((p) => p !== '').join('\n\n');
}

/** Prose kept as written, minus anything that could close the enclosing `<details>` or forge an alert. */
function escapeDetails(prose: string): string {
  return prose.replace(/<(?=\/?(?:details|summary)\b)/gi, '&lt;').replace(/^(\s*)> \[!/gm, '$1\\> [!');
}
