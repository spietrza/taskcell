import { changedFilesOf } from '../runners/re-review.js';

/** Max characters of diff `review-pr` inlines; whole files past it are listed by path and read from the repo instead. */
export const MAX_INLINE_DIFF_CHARS = 100_000;

/** A unified diff as one chunk per file (each starting at its `diff --git` header). */
function fileSections(diff: string): { file: string; text: string }[] {
  return diff
    .split(/^(?=diff --git )/m)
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

/**
 * At most `cap` characters of whole-file diff sections, in order, plus a note listing every omitted file by
 * path (read them from the repository). A diff within the cap comes back unchanged.
 */
export function capDiff(diff: string, cap: number = MAX_INLINE_DIFF_CHARS): string {
  if (diff.length <= cap) return diff;
  let inlined = '';
  const omitted: string[] = [];
  for (const { file, text } of fileSections(diff)) {
    if (omitted.length === 0 && inlined.length + text.length <= cap) inlined += text;
    else omitted.push(file);
  }
  if (omitted.length === 0) return diff;
  return `${inlined}\n(diff truncated at ${cap} characters; ${omitted.length} file(s) omitted, Read them from the repository:\n${omitted.map((f) => `- ${f}`).join('\n')}\n)\n`;
}
