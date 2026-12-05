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

/** Prompt clause for the implementer and reviser: the one channel for text that must appear in the PR body. */
export const PR_NOTES_INSTRUCTION =
  'When the spec manifest lists `steps`, also end your final message with a <deviation_table>...</deviation_table> block: one markdown row `| step id | status | justification |` per step, status being implemented, deviated, partial, missing or added (added = work not in the spec, use any short id). Every status other than implemented needs a one-line justification; the gate fails on a step with no row or an unjustified row, and the table is rendered in the PR body. ' +
  'When an acceptance criterion asks for something in the PR body or description (a note, a snippet, a disclosure), write it in a <pr_notes>...</pr_notes> block in your final message; the factory puts it in the PR description under "Notes from the run".';

/** `body` with its notes section replaced by `block` in place (appended when it has none); the rest is untouched. */
export function withPrNotes(body: string, block: string): string {
  const old = extractPrNotesBlock(body);
  return old === undefined ? `${body}\n\n${block}` : body.replace(old, () => block);
}

const HEAD_LINE_RE = /^(?:(?:closes|part of) \S+#\d+|Automated implementation of .+ by Taskcell\.)[ \t]*$/i;

/**
 * `body` with its head (the closing or `Part of` line and the attribution line after it) replaced in
 * place by `rederived`; prepended when the body has no head. Every other section keeps its position.
 */
export function withRederivedHead(body: string, rederived: string): string {
  const lines = body.split('\n');
  const at = lines.findIndex((l) => HEAD_LINE_RE.test(l));
  if (at === -1) return rederived === '' ? body : `${rederived}\n\n${body}`;
  // The head is the first matching line plus, past blank lines, one more matching line right after it.
  let end = at + 1;
  let next = end;
  while (next < lines.length && lines[next]!.trim() === '') next++;
  if (next < lines.length && HEAD_LINE_RE.test(lines[next]!)) end = next + 1;
  const after = lines.slice(end);
  if (rederived === '') while (after.length > 0 && after[0]!.trim() === '') after.shift();
  return [...lines.slice(0, at), ...(rederived === '' ? [] : [rederived]), ...after].join('\n');
}
