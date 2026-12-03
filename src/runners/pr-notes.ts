import { CLOSING_KEYWORDS } from '../pipeline/conformance-gate.js';
import { injectedSecretValues, redactInjectedSecrets, scanForSecrets } from '../core/secret-scan.js';
import { extractTag } from '../structured/extract.js';

const NOTES_START = '<!-- vanguard:pr-notes:start -->';
const NOTES_END = '<!-- vanguard:pr-notes:end -->';
const NOTES_HEADING = '## Notes from the run';
/** Hard cap on the agent's notes in the PR body, so a runaway message cannot flood the description. */
export const PR_NOTES_MAX_CHARS = 4000;

const CLOSING_REF_RE = new RegExp(`\\b(?:${CLOSING_KEYWORDS})\\s+[^\\s,;#]*#\\d+`, 'gi');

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
  const asDiff = ['+++ b/pr-notes.md', ...stripped.split('\n').map((l) => `+${l}`)].join('\n');
  const values = injectedSecretValues();
  if (scanForSecrets(asDiff).length > 0 || redactInjectedSecrets(stripped, values) !== stripped) {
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
  'When an acceptance criterion asks for something in the PR body or description (a note, a snippet, a disclosure), write it in a <pr_notes>...</pr_notes> block in your final message; the factory puts it in the PR description under "Notes from the run".';

/** `body` with its notes section replaced by `block` in place (appended when it has none); the rest is untouched. */
export function withPrNotes(body: string, block: string): string {
  const old = extractPrNotesBlock(body);
  return old === undefined ? `${body}\n\n${block}` : body.replace(old, () => block);
}

/**
 * What a revise round must leave alone: `body` minus the sections it regenerates (the closing line, the
 * attribution line, and the gate-config, PR-body-item and notes blocks, each carried forward separately).
 */
export function preservedBodyRest(body: string, regenerated: readonly (string | undefined)[]): string {
  const stripped = regenerated.reduce<string>((acc, part) => (part === undefined || part === '' ? acc : acc.replace(part, () => '')), body)
    .replace(/^(?:closes|part of) \S+#\d+[ \t]*$/gim, '')
    .replace(/^Automated implementation of .+ by Taskcell\.[ \t]*$/gm, '');
  return stripped.replace(/\n{3,}/g, '\n\n').trim();
}
