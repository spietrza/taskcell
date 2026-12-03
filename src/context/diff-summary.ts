import { changedFilesOf } from '../runners/re-review.js';

/** Max characters of diff `review-pr` inlines; whole files past it are listed by path and their diff is seeded at OMITTED_DIFF_PATH. */
export const MAX_INLINE_DIFF_CHARS = 100_000;

/**
 * Worktree path (relative) the reviewer can Read the omitted files' diff from: the reviewer's checkout is the
 * base branch and it has no shell, so the PR's own hunks are not otherwise reachable.
 */
export const OMITTED_DIFF_PATH = '.taskcell-review/omitted.diff';

/**
 * A unified diff as one chunk per file (each starting at its `diff --git` header). Only `\n` ends a line, as in
 * changedFilesOf: a multiline `^` would also match after a `\r` inside a hunk and forge a file boundary.
 */
function fileSections(diff: string): { file: string; text: string }[] {
  return diff
    .split(/(?<=\n)(?=diff --git )/)
    .filter((text) => text.startsWith('diff --git '))
    .map((text) => ({ file: changedFilesOf(text)[0] ?? '(unknown file)', text }));
}

/** A `git diff --stat`-like summary: one `path | +added -removed` line per file. */
export function diffStat(diff: string): string {
  return fileSections(diff)
    .map(({ file, text }) => {
      const lines = text.split('\n');
      const added = lines.filter((l) => l.startsWith('+') && !l.startsWith('+++')).length;
      const removed = lines.filter((l) => l.startsWith('-') && !l.startsWith('---')).length;
      return `${file} | +${added} -${removed}`;
    })
    .join('\n');
}

/**
 * The diff stat and changed-file list for a stage that has a shell, in place of the whole diff; `fetchCmd`
 * is the command prefix that prints one file's diff. An empty diff stays empty.
 */
export function diffSummary(diff: string, fetchCmd: string): string {
  const files = changedFilesOf(diff);
  if (files.length === 0) return '';
  return [
    'Diff stat (paths and counts only; the diff itself is not inlined):',
    diffStat(diff),
    '',
    `${files.length} changed file(s):`,
    ...files.map((f) => `- ${f}`),
    '',
    `Fetch a file's diff on demand with \`${fetchCmd} -- path/to/file\`.`,
  ].join('\n');
}

/** Whole-file diff sections split at `cap` characters: the leading sections that fit, and the rest. */
function splitAtCap(diff: string, cap: number): { inlined: string; omitted: { file: string; text: string }[] } {
  let inlined = '';
  const omitted: { file: string; text: string }[] = [];
  for (const section of fileSections(diff)) {
    if (omitted.length === 0 && inlined.length + section.text.length <= cap) inlined += section.text;
    else omitted.push(section);
  }
  return { inlined, omitted };
}

/**
 * At most `cap` characters of whole-file diff sections, in order, plus a note listing every omitted file by
 * path and pointing at OMITTED_DIFF_PATH for their diff. A diff within the cap comes back unchanged.
 */
export function capDiff(diff: string, cap: number = MAX_INLINE_DIFF_CHARS): string {
  if (diff.length <= cap) return diff;
  const { inlined, omitted } = splitAtCap(diff, cap);
  if (omitted.length === 0) return diff;
  return `${inlined}\n(diff truncated at ${cap} characters; ${omitted.length} file(s) omitted, Read their diff from \`${OMITTED_DIFF_PATH}\` in the repository:\n${omitted.map(({ file }) => `- ${file}`).join('\n')}\n)\n`;
}

/** The diff sections capDiff omits, concatenated (empty when nothing is omitted): the content for OMITTED_DIFF_PATH. */
export function omittedDiff(diff: string, cap: number = MAX_INLINE_DIFF_CHARS): string {
  if (diff.length <= cap) return '';
  return splitAtCap(diff, cap).omitted.map(({ text }) => text).join('');
}
