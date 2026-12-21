import { CLOSING_KEYWORDS } from '../pipeline/conformance-gate.js';
import { ALLOWLIST_MARKER, injectedSecretValues, redactInjectedSecrets, scanForSecrets } from '../core/secret-scan.js';
import { extractTag } from '../structured/extract.js';

const NOTES_START = '<!-- vanguard:pr-notes:start -->';
const NOTES_END = '<!-- vanguard:pr-notes:end -->';
const NOTES_HEADING = '## Notes from the run';
/** Hard cap on the agent's notes in the PR body, so a runaway message cannot flood the description. */
export const PR_NOTES_MAX_CHARS = 4000;

const CLOSING_REF_RE = new RegExp(`\\b(?:${CLOSING_KEYWORDS})\\s+[^\\s,;#]*#\\d+`, 'gi');

/** Whether agent-written `text` bound for the PR body trips the outgoing secret scan or holds an injected credential. */
export function tripsSecretScan(text: string): boolean {
  // Lines are scanned as data: the space after `+` keeps a line starting `++ b/` from reading as a file header.
  // Agent-written text gets no allowlist escape: a marker comment must not exempt a line from the scan.
  const unmarked = text.replace(new RegExp(ALLOWLIST_MARKER.source, 'gi'), '');
  const asDiff = ['+++ b/pr-notes.md', ...unmarked.split('\n').map((l) => `+ ${l}`)].join('\n');
  return scanForSecrets(asDiff).length > 0 || redactInjectedSecrets(text, injectedSecretValues()) !== text;
}

/**
 * The PR-body notes section from an agent's final message: its `<pr_notes>` block, placed between
 * markers under a heading. Marker comments are stripped, closing keywords neutralised (a model-written
 * `Closes #N` must never close an issue on merge), the text is capped, and the outgoing secret scan
 * runs over it. Notes that trip the scan are withheld: the section says so and `withheld` is set.
 * `undefined` when the message carries no (or an empty) block.
 */
export function prNotesSection(finalText: string): { block: string; withheld: boolean } | undefined {
  const raw = extractTag(finalText, 'pr_notes');
  if (raw === undefined) return undefined;
  const wrap = (body: string): string => [NOTES_START, NOTES_HEADING, '', body, NOTES_END].join('\n');
  const stripped = raw.replace(/<!--\s*vanguard:[\s\S]*?-->/gi, '').trim();
  if (tripsSecretScan(stripped)) {
    return { block: wrap('The notes the agent wrote were withheld: they matched the secret scan.'), withheld: true };
  }
  const capped = stripped.length > PR_NOTES_MAX_CHARS ? `${stripped.slice(0, PR_NOTES_MAX_CHARS)}\n\n_(notes truncated)_` : stripped;
  const body = capped.replace(CLOSING_REF_RE, (m) => `\`${m}\``);
  return body === '' ? undefined : { block: wrap(body), withheld: false };
}

/** The notes section already in a PR body (markers included), so a revise round can carry it forward. */
export function extractPrNotesBlock(body: string): string | undefined {
  const start = body.indexOf(NOTES_START);
  const end = body.indexOf(NOTES_END, start);
  if (start === -1 || end === -1) return undefined;
  return body.slice(start, end + NOTES_END.length);
}

/** Implementer/reviser rule for "passes N times in a row" criteria: a whole-suite loop outlasts the idle watchdog. */
export const REPEATED_RUNS_INSTRUCTION =
  'When an acceptance criterion asks for N repeated runs (for example "`pnpm test:desktop` passes 10 times in a row"), run only the affected test file(s) N times, for example a shell loop over `pnpm exec vitest run <file>` (for the desktop app keep its package context: `pnpm --dir apps/desktop exec vitest run <file>`; from the repo root the config excludes apps/desktop and passes with no tests), each call well under the idle window; never loop the whole suite. Record each run\'s result, including how many tests ran (a run that executed zero tests does not count), in a <pr_notes> block as the PR body\'s proof of work. If a CI repeat job would help, describe it there for a human; never edit CI config.';

/** Prompt clause for the implementer and reviser: the one channel for text that must appear in the PR body. */
export const PR_NOTES_INSTRUCTION =
  'When the spec manifest lists `steps`, also end your final message with a <deviation_table>...</deviation_table> block: one markdown row `| step id | status | justification |` per step, status being implemented, deviated, partial, missing or added (added = work not in the spec, use any short id). Every status other than implemented needs a one-line justification; the gate fails on a step with no row or an unjustified row, and the table is rendered in the PR body. ' +
  'Also, at the end of your run, write a <pr_summary>...</pr_summary> block: at most 5 plain-language bullets for a human reviewer: **What changed** (2-3 sentences, no code dumps), **Why** (one line, tied to the issue), **Risk** (what could break, where to look), **Not done / out of scope** (only if anything). On a revision round, rewrite it to describe the PR as it now stands. ' +
  'When an acceptance criterion asks for something in the PR body or description (a note, a snippet, a disclosure), write it in a <pr_notes>...</pr_notes> block in your final message; the factory puts it in the PR description under "Notes from the run". ' +
  REPEATED_RUNS_INSTRUCTION;

/** `body` with its notes section replaced by `block` in place (appended when it has none); the rest is untouched. */
export function withPrNotes(body: string, block: string): string {
  const old = extractPrNotesBlock(body);
  return old === undefined ? `${body}\n\n${block}` : body.replace(old, () => block);
}

const HEAD_LINE_RE = /^(?:(?:closes|part of) \S+#\d+|Automated implementation of .+ by Taskcell\.)[ \t]*$/i;

const SUMMARY_START = '<!-- vanguard:pr-summary:start -->';
const SUMMARY_END = '<!-- vanguard:pr-summary:end -->';
/** At most this many bullets in the PR-body summary. */
export const PR_SUMMARY_MAX_BULLETS = 5;
const PR_SUMMARY_MAX_CHARS = 1500;
const SUMMARY_PLACEHOLDER = '_No summary was provided for this run._';

const wrapSummary = (body: string): string => [SUMMARY_START, '## Summary', '', body, SUMMARY_END].join('\n');

/**
 * The `## Summary` section from an agent's final message (`<pr_summary>` block): at most 5 bullets,
 * marker comments stripped, closing keywords neutralised, secret-scanned. Never undefined and never
 * throws: a missing, empty or secret-tripping summary yields a one-line placeholder.
 */
export function prSummarySection(finalText: string): string {
  const { text, note } = summaryParts(finalText);
  return wrapSummary(text ?? note);
}

/** The summary bullets alone (what the run record keeps); undefined when the agent wrote none or it was withheld. */
export function prSummaryText(finalText: string): string | undefined {
  return summaryParts(finalText).text;
}

function summaryParts(finalText: string): { text?: string; note: string } {
  const raw = extractTag(finalText, 'pr_summary');
  const stripped = (raw ?? '').replace(/<!--\s*vanguard:[\s\S]*?-->/gi, '').trim();
  if (stripped === '') return { note: SUMMARY_PLACEHOLDER };
  if (tripsSecretScan(stripped)) return { note: '_The summary the agent wrote was withheld: it matched the secret scan._' };
  const lines = stripped.split('\n').map((l) => l.trim()).filter((l) => l !== '');
  const bullets = lines.filter((l) => /^[-*] /.test(l));
  const picked = (bullets.length > 0 ? bullets : lines.map((l) => `- ${l}`)).slice(0, PR_SUMMARY_MAX_BULLETS);
  const text = picked.join('\n').replace(CLOSING_REF_RE, (m) => `\`${m}\``);
  return { text: text.length > PR_SUMMARY_MAX_CHARS ? `${text.slice(0, PR_SUMMARY_MAX_CHARS)}…` : text, note: '' };
}

/** Where the head (closing or `Part of` line plus the attribution line after it) sits: `at` is -1 when the body has none. */
function headEnd(lines: string[]): { at: number; end: number } {
  const at = lines.findIndex((l) => HEAD_LINE_RE.test(l));
  if (at === -1) return { at, end: 0 };
  // The head is the first matching line plus, past blank lines, one more matching line right after it.
  let end = at + 1;
  let next = end;
  while (next < lines.length && lines[next]!.trim() === '') next++;
  if (next < lines.length && HEAD_LINE_RE.test(lines[next]!)) end = next + 1;
  return { at, end };
}

/** The summary section already in a PR body (markers included), so a revise round can leave it out of its keyword scan. */
export function extractPrSummaryBlock(body: string): string | undefined {
  const start = body.indexOf(SUMMARY_START);
  const end = body.indexOf(SUMMARY_END, start);
  if (start === -1 || end === -1) return undefined;
  return body.slice(start, end + SUMMARY_END.length);
}

/** `body` with its summary section replaced by `block` in place; inserted right below the head when it has none. */
export function withPrSummary(body: string, block: string): string {
  const start = body.indexOf(SUMMARY_START);
  const stop = body.indexOf(SUMMARY_END, start);
  if (start !== -1 && stop !== -1) return body.slice(0, start) + block + body.slice(stop + SUMMARY_END.length);
  const lines = body.split('\n');
  const { at, end } = headEnd(lines);
  if (at === -1) return body === '' ? block : `${block}\n\n${body}`;
  const rest = lines.slice(end);
  while (rest.length > 0 && rest[0]!.trim() === '') rest.shift();
  return [...lines.slice(0, end), '', block, ...(rest.length > 0 ? ['', ...rest] : [])].join('\n');
}

/**
 * `body` with its head (the closing or `Part of` line and the attribution line after it) replaced in
 * place by `rederived`; prepended when the body has no head. Every other section keeps its position.
 */
export function withRederivedHead(body: string, rederived: string): string {
  const lines = body.split('\n');
  const { at, end } = headEnd(lines);
  if (at === -1) return rederived === '' ? body : `${rederived}\n\n${body}`;
  const after = lines.slice(end);
  if (rederived === '') while (after.length > 0 && after[0]!.trim() === '') after.shift();
  return [...lines.slice(0, at), ...(rederived === '' ? [] : [rederived]), ...after].join('\n');
}
