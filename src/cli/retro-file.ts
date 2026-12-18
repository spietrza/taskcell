import { mkdir, open, readFile, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { REPO_RE, RETRO_PATTERNS, RETRO_WINDOW_DEFAULT, detectRetro } from '../core/retro.js';
import { defaultGhRunner, type GhRunner } from '../tasks/github.js';
import type { RetroFinding, RetroInput, RetroPriority } from '../core/retro.js';

/** The labels a retro issue carries: a constant, never routing (a test proves it shares nothing with the routing labels). */
export const RETRO_TRIAGE_LABEL = 'needs triage';
export const RETRO_PRIORITY_LABELS: Record<RetroPriority, string> = { P1: 'P1', P2: 'P2', P3: 'P3' };
export const RETRO_LABELS: readonly string[] = [RETRO_TRIAGE_LABEL, ...Object.values(RETRO_PRIORITY_LABELS)];
export const RETRO_MAX_NEW_DEFAULT = 3;

export const RETRO_TITLE_PREFIX = 'Factory retro: ';
const EVIDENCE_START = '<!-- taskcell-retro:evidence:start -->';
const EVIDENCE_END = '<!-- taskcell-retro:evidence:end -->';
const marker = (key: string): string => `<!-- taskcell-retro: ${key} -->`;

/** The signal of each pattern, fixed text (the same as docs/autonomous-loop.md). */
const SIGNALS = {
  'implement-turn-cap': 'an `implementer` line where `exitReason`, `firstExitReason` or any `exitReasons` entry is `maxTurns`',
  'implement-ended-incomplete': 'an `implementer` line whose final `exitReason` is present and not `completed`, with no `stoppedBy`',
  'review-no-verdict': 'a `reviewer` line with `verdict` `incomplete` or an `exitReason` present and not `completed`, with no `stoppedBy`',
  'review-verdict-flip': 'decisions with the same `prNumber` and `patchId` whose non-null `review.verdict` values include both `blocking` and `clean`',
  'pr-review-missing': 'a `prNumber` + `headSha` whose every decision in the window has `review.sha` null',
} as const satisfies Record<keyof typeof RETRO_PATTERNS, string>;
const UNITS: Record<keyof typeof RETRO_PATTERNS, string> = {
  'implement-turn-cap': 'tasks',
  'implement-ended-incomplete': 'tasks',
  'review-no-verdict': 'tasks',
  'review-verdict-flip': 'PRs',
  'pr-review-missing': 'PRs',
};

const FOOTER = 'A maintainer decides whether the factory fixes this. Closing the issue as "not planned" mutes the pattern.';
const WINDOW_RE = /^\d+[dh]$/;

const escRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The body of a retro issue: only the validated key, numbers, ISO timestamps, fixed strings and same-repo URLs.
 * No text of a run, review, comment or model reaches it (a retro issue may later become an agent prompt).
 */
export function buildRetroBody(f: RetroFinding, repo: string, since: string, followsUp?: number): string {
  if (!REPO_RE.test(repo) || !(f.key in RETRO_PATTERNS)) throw new Error('retro: refusing to build a body from unvalidated input.');
  const key = f.key as keyof typeof RETRO_PATTERNS;
  const prRe = new RegExp(`^https://github\\.com/${escRe(repo)}/pull/\\d+$`, 'i');
  const ciRe = new RegExp(`^https://github\\.com/${escRe(repo)}/actions/runs/\\d+$`, 'i');
  const win = WINDOW_RE.test(since) ? since : RETRO_WINDOW_DEFAULT;
  const iso = (s: string): string => new Date(s).toISOString();
  const rows = f.evidence.map((e) => {
    const issue = e.issue !== undefined && Number.isInteger(e.issue) && e.issue > 0 ? `https://github.com/${repo}/issues/${e.issue}` : '-';
    const pr = e.prUrl !== undefined && prRe.test(e.prUrl) ? e.prUrl : '-';
    const ci = e.ciUrl !== undefined && ciRe.test(e.ciUrl) ? e.ciUrl : '-';
    return `| ${iso(e.ts)} | ${issue} | ${pr} | ${ci} |`;
  });
  return [
    marker(key),
    '',
    `**Problem.** The factory shows a recurring failure pattern: ${RETRO_PATTERNS[key].title.toLowerCase()}.`,
    '',
    `**Signal.** ${SIGNALS[key]}. **Threshold.** ${f.threshold} ${UNITS[key]} in the last ${win}.`,
    ...(followsUp !== undefined ? ['', `Follows up #${followsUp}, which was closed as completed.`] : []),
    '',
    renderEvidence(f, rows),
    '',
    FOOTER,
    '',
  ].join('\n');
}

function renderEvidence(f: RetroFinding, rows: string[]): string {
  return [
    EVIDENCE_START,
    `Count: ${f.count}`,
    `First seen: ${f.firstSeen === '' ? '' : new Date(f.firstSeen).toISOString()}`,
    `Last seen: ${f.lastSeen === '' ? '' : new Date(f.lastSeen).toISOString()}`,
    '',
    '| Seen | Issue | PR | CI run |',
    '| --- | --- | --- | --- |',
    ...rows,
    EVIDENCE_END,
  ].join('\n');
}

/** `body` with only the text between the evidence markers replaced by `block`'s; undefined when `body` has no such block. */
export function replaceEvidence(body: string, newBody: string): string | undefined {
  const [s, e] = [body.indexOf(EVIDENCE_START), body.indexOf(EVIDENCE_END)];
  const [ns, ne] = [newBody.indexOf(EVIDENCE_START), newBody.indexOf(EVIDENCE_END)];
  if (s < 0 || e < s || ns < 0 || ne < ns) return undefined;
  return body.slice(0, s) + newBody.slice(ns, ne + EVIDENCE_END.length) + body.slice(e + EVIDENCE_END.length);
}

interface GhIssue {
  number: number;
  title: string;
  body: string;
  state: string;
  stateReason?: string | null;
  closedAt?: string | null;
  author?: { login?: string; is_bot?: boolean } | null;
}

/** A principal: a user `x` and an app `x` (shown as `app/x` or `x[bot]`) are different identities. */
interface Principal {
  name: string;
  bot: boolean;
}
const principal = (login: string, isBot?: boolean): Principal => ({
  name: login.toLowerCase().replace(/^app\//, '').replace(/\[bot\]$/, ''),
  bot: isBot === true || /^app\//i.test(login) || /\[bot\]$/i.test(login),
});
const samePrincipal = (a: Principal, b: Principal): boolean => a.name === b.name && a.bot === b.bot;
const FOLLOWS_RE = /^Follows up #(\d+), which was closed as completed\.$/m;
const isCompleted = (i: GhIssue): boolean => i.state.toUpperCase() === 'CLOSED' && i.stateReason?.toUpperCase().replace(/ /g, '_') === 'COMPLETED';

export interface RetroFileDeps {
  gh?: GhRunner;
  /** The login the command runs as; default the GraphQL viewer of gh's credential. */
  login?: string;
  warn?: (line: string) => void;
  /** Where the per-repo lock file lives; default the OS temp dir. */
  lockDir?: string;
}

export type RetroFileAction =
  | { key: string; action: 'created'; url: string }
  | { key: string; action: 'updated' | 'unchanged'; issue: number }
  | { key: string; action: 'muted'; issue: number }
  | { key: string; action: 'skipped' };

async function identityOf(gh: GhRunner): Promise<Principal> {
  // GraphQL `viewer` names the owner of whatever credential gh writes with, a user or any App's token (the job token is
  // `github-actions[bot]`). No guess from the environment: an unknown identity files and edits nothing.
  try {
    const out = (await gh(['api', 'graphql', '-f', 'query={viewer{login __typename}}', '--jq', '.data.viewer.login + " " + .data.viewer.__typename'])).trim();
    const [login, type] = out.split(' ');
    if (login !== undefined && login !== '') return principal(login, type === 'Bot');
  } catch {
    // fall through
  }
  throw new Error('retro: cannot tell which identity the command runs as (the GraphQL viewer query failed).');
}

const LOCK_WAIT_MS = 120_000;
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
};

const deadHolder = (text: string): boolean => {
  const pid = Number(text.trim());
  return Number.isInteger(pid) && pid > 0 && !alive(pid);
};

/**
 * Remove an abandoned lock `file` only while holding `file.reclaim` and only if it still names a dead holder:
 * a contender that read the same dead pid earlier must not delete a lock another contender has since taken.
 */
export async function reclaim(file: string): Promise<boolean> {
  const guard = `${file}.reclaim`;
  let fh;
  try {
    fh = await open(guard, 'wx');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false; // another contender is reclaiming; wait
    throw e;
  }
  try {
    if (!deadHolder(await readFile(file, 'utf8').catch(() => ''))) return false;
    await unlink(file).catch(() => {});
    return true;
  } finally {
    await fh.close();
    await unlink(guard).catch(() => {});
  }
}

/** The user's own lock directory (`~/.taskcell/locks`, mode 0700): never the shared temp dir, where another user could plant the file. */
async function privateLockDir(): Promise<string> {
  const dir = join(homedir(), '.taskcell', 'locks');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/**
 * Run `fn` holding this machine's retro lock for `repo`, so two `--file` runs never interleave a read and a create.
 * Runs on different machines are serialized by the workflow's `concurrency` group (docs/onboarding-another-repo.md).
 */
async function withRepoLock<T>(repo: string, dir: string, fn: () => Promise<T>): Promise<T> {
  const file = join(dir, `taskcell-retro-${repo.toLowerCase().replace(/[^a-z0-9_.-]/g, '_')}.lock`);
  for (const start = Date.now(); ; ) {
    try {
      const fh = await open(file, 'wx');
      await fh.writeFile(String(process.pid));
      await fh.close();
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      // A holder that died left its file behind; one still writing its pid reads as empty and is waited for.
      // reclaim re-reads the holder under its own guard, so there is no separate check here to go stale.
      if (await reclaim(file)) continue;
      else if (Date.now() - start > LOCK_WAIT_MS) throw new Error(`retro: another retro --file for ${repo} holds ${file}; try again later (delete it and any .reclaim file next to it if no such run is alive).`);
      else await new Promise((r) => setTimeout(r, 100));
    }
  }
  try {
    return await fn();
  } finally {
    await unlink(file).catch(() => {});
  }
}

/**
 * File and keep current one issue per finding. The only writes: `gh issue create`, `gh issue edit` on this
 * identity's own retro issues, and `gh label create` for `needs triage`. Never a comment, a git write or a label on another item.
 */
export async function fileRetro(
  input: RetroInput,
  opts: { githubRepo: string; maxNew: number },
  deps: RetroFileDeps = {},
): Promise<RetroFileAction[]> {
  const gh = deps.gh ?? defaultGhRunner;
  const warn = deps.warn ?? ((l: string): void => console.error(l));
  const repo = opts.githubRepo;
  const since = input.since ?? RETRO_WINDOW_DEFAULT;
  const full = detectRetro(input);
  const me = deps.login !== undefined ? principal(deps.login) : await identityOf(gh);

  const list = async (): Promise<GhIssue[]> =>
    (JSON.parse(
      await gh(['issue', 'list', '--repo', repo, '--state', 'all', '--search', `"${RETRO_TITLE_PREFIX.trim()}" in:title`, '--limit', '1000', '--json', 'number,title,body,state,stateReason,closedAt,author']),
    ) as GhIssue[]).filter((i) => typeof i.title === 'string' && i.title.startsWith(RETRO_TITLE_PREFIX) && typeof i.body === 'string' && i.author?.login !== undefined && samePrincipal(principal(i.author.login, i.author.is_bot), me));
  const closedAt = (i: GhIssue): Date => new Date(i.closedAt!);
  const completed = (issues: GhIssue[]): GhIssue[] => issues.filter((i) => isCompleted(i) && Number.isFinite(Date.parse(i.closedAt ?? '')));

  type Plan =
    | { kind: 'open'; issue: GhIssue; current: RetroFinding; followsUp?: number }
    | { kind: 'muted'; issue: number }
    | { kind: 'create'; f: RetroFinding; followsUp?: number }
    | undefined;
  /** What `key` needs given `mine`: every pattern is judged with its own cutoff, not only the full-window findings. */
  const plan = (key: string, mine: GhIssue[]): Plan => {
    const matches = mine.filter((i) => i.body.includes(marker(key)));
    const open = matches.filter((i) => i.state.toUpperCase() === 'OPEN').sort((a, b) => a.number - b.number)[0];
    if (open !== undefined) {
      // A follow-up keeps the cutoff of the issue it follows up: only occurrences after that close count.
      // Its evidence is current at any count: an open issue below the threshold still shows what is left.
      const followed = FOLLOWS_RE.exec(open.body);
      const prior = followed === null ? undefined : completed(mine).find((i) => i.number === Number(followed[1]));
      const current = detectRetro({ ...input, anyCount: true, ...(prior !== undefined ? { after: closedAt(prior) } : {}) }).find((x) => x.key === key)!;
      return { kind: 'open', issue: open, current, ...(prior !== undefined ? { followsUp: prior.number } : {}) };
    }
    const muted = matches.find((i) => i.stateReason?.toUpperCase().replace(/ /g, '_') === 'NOT_PLANNED');
    if (muted !== undefined) return { kind: 'muted', issue: muted.number };
    const closed = completed(matches).sort((a, b) => Date.parse(b.closedAt!) - Date.parse(a.closedAt!))[0];
    // Closed as completed: only what happened after the close counts.
    const f = closed === undefined ? full.find((x) => x.key === key) : detectRetro({ ...input, after: closedAt(closed) }).find((x) => x.key === key);
    return f === undefined ? undefined : { kind: 'create', f, ...(closed !== undefined ? { followsUp: closed.number } : {}) };
  };

  return withRepoLock(repo, deps.lockDir ?? (await privateLockDir()), async () => {
    const mine = await list();
    const actions: RetroFileAction[] = [];
    const toCreate: { f: RetroFinding; followsUp?: number }[] = [];
    for (const key of Object.keys(RETRO_PATTERNS)) {
      const p = plan(key, mine);
      if (p === undefined) continue;
      if (p.kind === 'muted') actions.push({ key, action: 'muted', issue: p.issue });
      else if (p.kind === 'create') toCreate.push(p);
      else {
        const { issue: open, current } = p;
        const next = replaceEvidence(open.body, buildRetroBody(current, repo, since, p.followsUp));
        if (next === undefined) {
          warn(`retro: #${open.number} has no evidence block; left untouched.`);
          actions.push({ key, action: 'unchanged', issue: open.number });
        } else if (next === open.body) actions.push({ key, action: 'unchanged', issue: open.number });
        else {
          // Re-read just before writing: a maintainer's edit since the list keeps its text and waits for the next run.
          // shortcut: a save landing between this read and the edit can still be overwritten (GitHub has no conditional issue edit).
          const latest = (JSON.parse(await gh(['issue', 'view', String(open.number), '--repo', repo, '--json', 'body'])) as { body?: string }).body;
          if (latest !== open.body) {
            warn(`retro: #${open.number} changed since it was read; its evidence is refreshed on the next run.`);
            actions.push({ key, action: 'unchanged', issue: open.number });
          } else {
            await gh(['issue', 'edit', String(open.number), '--repo', repo, '--body', next]);
            actions.push({ key, action: 'updated', issue: open.number });
          }
        }
      }
    }

    const rank = (a: { f: RetroFinding }, b: { f: RetroFinding }): number => a.f.priority.localeCompare(b.f.priority) || a.f.key.localeCompare(b.f.key);
    let pending = toCreate.sort(rank).map(({ f }) => f.key);
    if (opts.maxNew > 0 && pending.length > 0) {
      const have = (JSON.parse(await gh(['label', 'list', '--repo', repo, '--limit', '1000', '--json', 'name'])) as { name: string }[]).map((l) => l.name.toLowerCase());
      if (!have.includes(RETRO_TRIAGE_LABEL)) await gh(['label', 'create', RETRO_TRIAGE_LABEL, '--repo', repo]);
      for (let slots = opts.maxNew; slots > 0 && pending.length > 0; slots--) {
        // Re-read and re-decide every pending pattern before spending a slot: a maintainer may have muted or closed
        // a pattern meanwhile (which can also lower its priority), or a run elsewhere filed it.
        const mine = await list();
        const creates: { f: RetroFinding; followsUp?: number }[] = [];
        for (const key of pending) {
          const p = plan(key, mine);
          if (p?.kind === 'open') actions.push({ key, action: 'unchanged', issue: p.issue.number });
          else if (p?.kind === 'muted') actions.push({ key, action: 'muted', issue: p.issue });
          else if (p?.kind === 'create') creates.push(p);
        }
        creates.sort(rank);
        pending = creates.slice(1).map(({ f }) => f.key);
        const next = creates[0];
        if (next === undefined) break;
        const prio = RETRO_PRIORITY_LABELS[next.f.priority];
        if (!have.includes(prio.toLowerCase())) throw new Error(`retro: label ${prio} does not exist in ${repo}; create it so every retro issue carries its priority.`);
        const labels = [RETRO_TRIAGE_LABEL, prio];
        const url = (
          await gh(['issue', 'create', '--repo', repo, '--title', `${RETRO_TITLE_PREFIX}${next.f.title}`, '--body', buildRetroBody(next.f, repo, since, next.followsUp), ...labels.flatMap((l) => ['--label', l])])
        ).trim();
        actions.push({ key: next.f.key, action: 'created', url });
      }
    }
    for (const key of pending) actions.push({ key, action: 'skipped' });
    return actions;
  });
}

export function formatRetroActions(actions: readonly RetroFileAction[]): string {
  if (actions.length === 0) return 'No recurring factory failures found.';
  return actions
    .map((a) =>
      a.action === 'created' ? `created ${a.key}: ${a.url}`
      : a.action === 'skipped' ? `skipped ${a.key}: over --max-new`
      : `${a.action} ${a.key}: #${a.issue}`)
    .join('\n');
}
