import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { writeAppConfig } from './app-config.js';
import { boardServed, localDoctorCommand, localWorkerMemory, localWorkerState, readLocalWorker, recordBoardPickup, runLocalDoctor, setLocalWorker, sweepLocalWorkers, type LocalWorkerContext } from './local-worker.js';
import { cleanups, tmpGitRepo } from './test-kit.js';
import type { RunSession } from './run-session.js';
import type { CreateRunResult } from '../sidecar/sidecar.js';
import { BadRequestError } from '../sidecar/sidecar.js';

let cfg: string;
beforeEach(async () => { cfg = await mkdtemp(join(tmpdir(), 'localworker-')); });
afterEach(async () => { await rm(cfg, { recursive: true, force: true }); for (const d of cleanups.splice(0)) await rm(d, { recursive: true, force: true }); });

const ENV = { CLAUDE_CODE_OAUTH_TOKEN: 'x' };
const deps = (gh: (a: string[]) => Promise<string> = async () => '[]', env: NodeJS.ProcessEnv = ENV) => ({ gh, env });

async function githubRepo(extra: Record<string, unknown> = {}): Promise<string> {
  const repo = await tmpGitRepo('git@github.com:acme/widgets.git');
  await writeAppConfig(repo, { taskSource: 'github', ...extra });
  return repo;
}

/** A session that takes every run and settles it by hand. */
function fakeSession(): { session: RunSession; refs: string[]; end: (i: number, r?: CreateRunResult) => void } {
  const refs: string[] = [];
  const settle: Array<(r: CreateRunResult) => void> = [];
  const session = {
    createRun: (p: { issueRef: string }, hooks?: { onStarted?: (id: string) => void }) => {
      refs.push(p.issueRef);
      hooks?.onStarted?.(`run-${refs.length}`);
      return new Promise<CreateRunResult>((ok) => settle.push(ok));
    },
  } as unknown as RunSession;
  return { session, refs, end: (i, r = {}) => settle[i]!(r) };
}

const issues = (...n: number[]): string => JSON.stringify(n.map((number) => ({ number, labels: [{ name: 'ready for agent' }] })));
/** The author lookup (`gh api repos/…/issues/n`) answers a repo member unless `authors` says otherwise; everything else goes to `gh`. */
const withAuthors = (gh: (a: string[]) => Promise<string>, authors: Record<number, string | Error> = {}) => async (a: string[]): Promise<string> => {
  if (a[0] === 'pr' && a[1] === 'list') return '[]'; // the PR loop's lists: nothing labelled
  if (a[0] !== 'api') return gh(a);
  const assoc = authors[Number(a[1]!.split('/').at(-1))] ?? 'MEMBER';
  if (assoc instanceof Error) throw assoc;
  return JSON.stringify({ user: { login: 'someone' }, author_association: assoc });
};
const ctxOf = (repo: string, session: RunSession, gh: (a: string[]) => Promise<string>, memory = localWorkerMemory(), authors: Record<number, string | Error> = {}): LocalWorkerContext => ({
  configDir: cfg,
  runSession: session,
  allowlist: { assertAllowed: async (p: string) => p } as never,
  memory,
  deps: deps(withAuthors(gh, authors)),
});

test('off by default; the switch persists across a restart and off always works', async () => {
  const repo = await githubRepo();
  expect((await localWorkerState(cfg, repo, undefined, deps())).enabled).toBe(false);
  expect((await setLocalWorker(cfg, repo, true, undefined, deps())).enabled).toBe(true);
  expect((await readLocalWorker(cfg, repo)).enabled).toBe(true); // a fresh read = a restarted hub
  expect((await setLocalWorker(cfg, repo, false, undefined, deps())).enabled).toBe(false);
});

test('refusals: no task source, an unservable source, no credential, no GitHub origin', async () => {
  const none = await tmpGitRepo('git@github.com:acme/widgets.git');
  await expect(setLocalWorker(cfg, none, true, undefined, deps())).rejects.toThrow(/no task source/);
  const gl = await tmpGitRepo('git@github.com:acme/widgets.git');
  await writeAppConfig(gl, { taskSource: 'linear' });
  await expect(setLocalWorker(cfg, gl, true, undefined, deps())).rejects.toThrow(/GitHub Issues or the hub board/);
  const repo = await githubRepo();
  await expect(setLocalWorker(cfg, repo, true, undefined, deps(undefined, {}))).rejects.toThrow(BadRequestError);
  await expect(setLocalWorker(cfg, repo, true, undefined, deps(undefined, {}))).rejects.toThrow(/no provider credential/);
  const elsewhere = await tmpGitRepo('git@example.com:acme/widgets.git');
  await writeAppConfig(elsewhere, { taskSource: 'github' });
  await expect(setLocalWorker(cfg, elsewhere, true, undefined, deps())).rejects.toThrow(/not a github.com/);
  expect((await readLocalWorker(cfg, repo)).enabled).toBe(false); // refusals store nothing
});

test('a hub-board project can be switched on without a remote', async () => {
  const repo = await tmpGitRepo();
  await writeAppConfig(repo, { taskSource: 'hub' });
  expect(await setLocalWorker(cfg, repo, true, undefined, deps())).toMatchObject({ enabled: true, source: 'hub' });
});

test('a tick picks up labelled issues once, records the pick-up, and skips started or parked issues', async () => {
  const repo = await githubRepo({ concurrency: 2 });
  await setLocalWorker(cfg, repo, true, undefined, deps());
  const { session, refs } = fakeSession();
  const list = JSON.stringify([
    { number: 3, labels: [{ name: 'ready for agent' }, { name: 'taskcell:running' }] },
    { number: 2, labels: [{ name: 'ready for agent' }] },
  ]);
  const gh = vi.fn(async (_a: string[]) => list);
  const ctx = ctxOf(repo, session, gh);
  await sweepLocalWorkers(ctx);
  await sweepLocalWorkers(ctx);
  expect(refs).toEqual(['2']);
  expect(gh.mock.calls[0]![0]).toEqual(expect.arrayContaining(['--repo', 'acme/widgets', '--label', 'ready for agent']));
  expect(await readLocalWorker(cfg, repo)).toMatchObject({ lastPickup: '#2', enabled: true });
});

test('a picked issue walks the watch labels: trigger -> running, then needs-human-review on a PR or released without one', async () => {
  const repo = await githubRepo({ concurrency: 2 });
  await setLocalWorker(cfg, repo, true, undefined, deps());
  const { session, end } = fakeSession();
  const gh = vi.fn(async (a: string[]) => (a[0] === 'issue' && a[1] === 'list' ? issues(1, 2) : a[0] === 'label' ? JSON.stringify([{ name: 'ready for agent' }, { name: 'taskcell:running' }, { name: 'taskcell:needs-human-review' }]) : JSON.stringify({ labels: [{ name: 'ready for agent' }, { name: 'taskcell:running' }] })));
  await sweepLocalWorkers(ctxOf(repo, session, gh));
  const edits = (): string[][] => gh.mock.calls.map((c) => c[0]).filter((a) => a[0] === 'issue' && a[1] === 'edit');
  expect(edits()[0]).toEqual(expect.arrayContaining(['1', '--add-label', 'taskcell:running', '--remove-label', 'ready for agent']));
  end(0, { prUrl: 'https://github.com/acme/widgets/pull/9' } as CreateRunResult);
  end(1);
  await new Promise((r) => setTimeout(r, 10));
  const after = edits().slice(2);
  expect(after.find((a) => a[2] === '1')).toEqual(expect.arrayContaining(['--add-label', 'taskcell:needs-human-review', '--remove-label', 'taskcell:running']));
  expect(after.find((a) => a[2] === '2')).toEqual(expect.arrayContaining(['--remove-label', 'taskcell:running']));
  expect(after.find((a) => a[2] === '2')).not.toContain('--add-label');
});

test('the parallel-run limit caps pick-ups per project; a finished run frees a slot', async () => {
  const repo = await githubRepo({ concurrency: 1 });
  await setLocalWorker(cfg, repo, true, undefined, deps());
  const { session, refs, end } = fakeSession();
  const ctx = ctxOf(repo, session, async () => issues(1, 2, 3));
  await sweepLocalWorkers(ctx);
  await sweepLocalWorkers(ctx);
  expect(refs).toEqual(['1']);
  end(0);
  await new Promise((r) => setTimeout(r, 0));
  await sweepLocalWorkers(ctx);
  expect(refs).toEqual(['1', '2']);
});

test('off stops new pick-ups; projects whose switch is off are never read', async () => {
  const repo = await githubRepo();
  const { session, refs } = fakeSession();
  const gh = vi.fn(async () => issues(1));
  await sweepLocalWorkers(ctxOf(repo, session, gh));
  expect(gh).not.toHaveBeenCalled();
  await setLocalWorker(cfg, repo, true, undefined, deps());
  await setLocalWorker(cfg, repo, false, undefined, deps());
  await sweepLocalWorkers(ctxOf(repo, session, gh));
  expect(refs).toEqual([]);
});

test('a failing read is recorded as the last error and cleared by the next pick-up', async () => {
  const repo = await githubRepo();
  await setLocalWorker(cfg, repo, true, undefined, deps());
  const { session } = fakeSession();
  const memory = localWorkerMemory();
  await sweepLocalWorkers(ctxOf(repo, session, async () => { throw new Error('gh is not signed in'); }, memory));
  expect((await readLocalWorker(cfg, repo)).lastError).toMatch(/not signed in/);
  await sweepLocalWorkers(ctxOf(repo, session, async () => issues(5), memory));
  expect(await readLocalWorker(cfg, repo)).toMatchObject({ lastPickup: '#5' });
  expect((await readLocalWorker(cfg, repo)).lastError).toBeUndefined();
});

test('hub boards: served only while switched on; pick-ups are shown only while on', async () => {
  const repo = await tmpGitRepo();
  await writeAppConfig(repo, { taskSource: 'hub' });
  expect(await boardServed(cfg, repo)).toBe(false); // never switched
  await recordBoardPickup(cfg, repo, ['hub-1']);
  expect((await readLocalWorker(cfg, repo)).lastPickup).toBeUndefined();
  await setLocalWorker(cfg, repo, true, undefined, deps());
  expect(await boardServed(cfg, repo)).toBe(true);
  await recordBoardPickup(cfg, repo, ['hub-1']);
  expect((await readLocalWorker(cfg, repo)).lastPickup).toBe('hub-1');
  await setLocalWorker(cfg, repo, false, undefined, deps());
  expect(await boardServed(cfg, repo)).toBe(false);
});

test('only trusted authors are picked up; an outsider is skipped and a failed lookup fails closed', async () => {
  const repo = await githubRepo({ concurrency: 3 });
  await setLocalWorker(cfg, repo, true, undefined, deps());
  const { session, refs } = fakeSession();
  const ctx = ctxOf(repo, session, async () => issues(1, 2, 3), localWorkerMemory(), { 1: 'NONE', 2: new Error('HTTP 502') });
  await sweepLocalWorkers(ctx);
  expect(refs).toEqual(['3']);
  expect((await readLocalWorker(cfg, repo)).lastPickup).toBe('#3');
});

test('a failed author lookup is recorded and nothing starts', async () => {
  const repo = await githubRepo();
  await setLocalWorker(cfg, repo, true, undefined, deps());
  const { session, refs } = fakeSession();
  await sweepLocalWorkers(ctxOf(repo, session, async () => issues(7), localWorkerMemory(), { 7: new Error('HTTP 502') }));
  expect(refs).toEqual([]);
  expect((await readLocalWorker(cfg, repo)).lastError).toMatch(/#7: author lookup failed: HTTP 502/);
});

test('hub boards: Run doctor is refused (no tracker to check) and the board stays unserved', async () => {
  const repo = await tmpGitRepo();
  await writeAppConfig(repo, { taskSource: 'hub' });
  await expect(runLocalDoctor(cfg, repo, undefined, deps())).rejects.toThrow(/hub-board project/);
  expect((await readLocalWorker(cfg, repo)).doctor).toBeUndefined();
  expect(await boardServed(cfg, repo)).toBe(false);
});

test('the doctor command targets the project: its repo, the GitHub source, the trigger label and provider', () => {
  const cmd = localDoctorCommand('/p/widgets', 'acme/widgets', 'ready for agent', 'codex') as unknown as Record<string, unknown>;
  expect(cmd).toMatchObject({ kind: 'doctor', repoPath: '/p/widgets', source: 'github', repoSlug: 'acme/widgets', label: 'ready for agent', provider: 'codex' });
});

test('a pick-up runs with the project\'s flow (--flow)', async () => {
  const repo = await githubRepo({ flow: 'my-flow' });
  await setLocalWorker(cfg, repo, true, undefined, deps());
  const params: unknown[] = [];
  const session = { createRun: (p: unknown, hooks?: { onStarted?: (id: string) => void }) => { params.push(p); hooks?.onStarted?.('run-1'); return new Promise<CreateRunResult>(() => {}); } } as unknown as RunSession;
  await sweepLocalWorkers(ctxOf(repo, session, async () => issues(5)));
  expect(params[0]).toEqual(expect.objectContaining({ issueRef: '5', flow: 'my-flow' }));
});

test('a pick-up carries the project\'s fallback chain (--fallback-provider / --fallback-model)', async () => {
  const repo = await githubRepo({ fallbackChain: [{ provider: 'codex' }, { provider: 'cursor', model: 'm1' }] });
  await setLocalWorker(cfg, repo, true, undefined, deps());
  const params: unknown[] = [];
  const session = { createRun: (p: unknown, hooks?: { onStarted?: (id: string) => void }) => { params.push(p); hooks?.onStarted?.('run-1'); return new Promise<CreateRunResult>(() => {}); } } as unknown as RunSession;
  // The hub's own keys (injected through the credential service) fund the chain.
  await sweepLocalWorkers({ ...ctxOf(repo, session, async () => issues(5)), userCredentials: { hostEnv: { CODEX_API_KEY: 'h', CURSOR_API_KEY: 'h' }, resolveForRun: async () => ({ source: 'instance', env: {} }), rotationFor: () => undefined } as never });
  expect(params[0]).toEqual(expect.objectContaining({ issueRef: '5', fallbackProvider: 'codex,cursor', fallbackModel: ',m1' }));
});

test('the PR loop runs in the same tick through the run session; callers on the default branch are skipped and shown, and off sweeps nothing', async () => {
  const repo = await githubRepo();
  await setLocalWorker(cfg, repo, true, undefined, deps());
  const params: Array<{ prJob?: unknown }> = [];
  const session = { createRun: (p: { prJob?: unknown }, hooks?: { onStarted?: (id: string) => void }) => { params.push(p); hooks?.onStarted?.('r'); return new Promise<CreateRunResult>(() => undefined); } } as unknown as RunSession;
  const pr = { number: 4, isDraft: false, headRefOid: 'a', headRefName: 'chore/taskcell-1', isCrossRepository: false, author: { login: 'github-actions[bot]' }, labels: [{ name: 'ready for taskcell review' }] };
  const gh = async (a: string[]): Promise<string> => {
    if (a[0] === 'pr' && a[1] === 'list') return a[a.indexOf('--label') + 1] === 'ready for taskcell review' ? JSON.stringify([pr]) : '[]';
    if (a[0] === 'pr') return '';
    if (a[0] === 'api' && a[1]!.includes('contents')) return 'taskcell-resume.yml';
    return '[]';
  };
  const raw = (m = localWorkerMemory()): LocalWorkerContext => ({ ...ctxOf(repo, session, gh, m), deps: deps(gh) });
  await sweepLocalWorkers(raw());
  expect(params).toMatchObject([{ prJob: { kind: 'review', pr: 4, repoSlug: 'acme/widgets' } }]);
  expect((await localWorkerState(cfg, repo, undefined, deps())).skipped).toEqual(['resume']);
  await setLocalWorker(cfg, repo, false, undefined, deps());
  await sweepLocalWorkers(raw());
  expect(params).toHaveLength(1);
});

test('an issue run that opens a PR puts the review trigger on that PR; a switch turned off during the issue pick-up starts no PR sweep; an overlapping tick skips a busy project', async () => {
  const repo = await githubRepo();
  await setLocalWorker(cfg, repo, true, undefined, deps());
  const { session, end } = fakeSession();
  const calls: string[][] = [];
  let offDuringPickup = false;
  const gh = async (a: string[]): Promise<string> => {
    calls.push(a);
    if (a[0] === 'issue' && a[1] === 'list') {
      if (offDuringPickup && a.includes('ready for agent')) await setLocalWorker(cfg, repo, false, undefined, deps());
      return a.includes('ready for agent') ? issues(1) : '[]';
    }
    if (a[0] === 'label' && a[1] === 'list') return JSON.stringify([{ name: 'ready for taskcell review' }]);
    return a[0] === 'pr' && a[1] === 'list' ? '[]' : '';
  };
  const ctx = ctxOf(repo, session, gh);
  await Promise.all([sweepLocalWorkers(ctx), sweepLocalWorkers(ctx)]);
  expect(calls.filter((a) => a[0] === 'issue' && a[1] === 'list' && a.includes('ready for agent'))).toHaveLength(1); // the second tick left the busy project alone
  end(0, { prUrl: 'https://github.com/acme/widgets/pull/9' } as CreateRunResult);
  await new Promise((r) => setTimeout(r, 20));
  expect(calls.some((a) => a[0] === 'pr' && a[1] === 'edit' && a[2] === '9' && a.includes('ready for taskcell review'))).toBe(true);
  offDuringPickup = true;
  calls.length = 0;
  await sweepLocalWorkers(ctxOf(repo, session, gh));
  expect(calls.some((a) => a[0] === 'pr' && a[1] === 'list')).toBe(false);
});

test('a failing issue pick-up does not stop the PR sweep; a failed review-trigger add on the new PR is recorded, and the next healthy tick adds it and reviews the PR', async () => {
  const repo = await githubRepo();
  await setLocalWorker(cfg, repo, true, undefined, deps());
  const params: Array<{ prJob?: unknown }> = [];
  const session = { createRun: (p: { prJob?: unknown }, hooks?: { onStarted?: (id: string) => void }) => { params.push(p); hooks?.onStarted?.('r'); return new Promise<CreateRunResult>(() => undefined); } } as unknown as RunSession;
  const pr = { number: 4, isDraft: false, headRefOid: 'a', headRefName: 'chore/taskcell-1', isCrossRepository: false, author: { login: 'app/github-actions' }, labels: [{ name: 'ready for taskcell review' }] };
  const gh = async (a: string[]): Promise<string> => {
    if (a[0] === 'issue' && a[1] === 'list' && a.includes('ready for agent')) throw new Error('HTTP 403: Resource not accessible by integration');
    if (a[0] === 'pr' && a[1] === 'list') return a[a.indexOf('--label') + 1] === 'ready for taskcell review' ? JSON.stringify([pr]) : '[]';
    if (a[0] === 'pr') return '';
    if (a[0] === 'api' && a[1]!.includes('contents')) return 'taskcell-resume.yml';
    return '[]';
  };
  await sweepLocalWorkers({ ...ctxOf(repo, session, gh), deps: deps(gh) });
  expect(params).toMatchObject([{ prJob: { kind: 'review', pr: 4 } }]);

  const issueRun = fakeSession();
  const failing = async (a: string[]): Promise<string> => {
    if (a[0] === 'issue' && a[1] === 'list') return a.includes('ready for agent') ? issues(1) : '[]';
    if (a[0] === 'pr' && a[1] === 'edit') throw new Error('HTTP 502');
    return a[0] === 'pr' && a[1] === 'list' ? '[]' : '';
  };
  const memory = localWorkerMemory();
  await sweepLocalWorkers(ctxOf(repo, issueRun.session, failing, memory));
  issueRun.end(0, { prUrl: 'https://github.com/acme/widgets/pull/9' } as CreateRunResult);
  await new Promise((r) => setTimeout(r, 20));
  expect((await readLocalWorker(cfg, repo)).lastError).toMatch(/PR #9: label write \(\+ready for taskcell review\) failed, retried next tick: HTTP 502/);

  // GitHub is back: the waiting add lands first, then the review sweep takes the PR.
  params.length = 0;
  const labels9 = new Set<string>();
  const pr9 = { ...pr, number: 9, headRefOid: 'b', headRefName: 'chore/taskcell-1' };
  const healthy = async (a: string[]): Promise<string> => {
    if (a[0] === 'pr' && a[1] === 'edit' && a[2] === '9') {
      for (let i = 0; i < a.length; i++) if (a[i] === '--add-label') labels9.add(a[i + 1]!);
      return '';
    }
    if (a[0] === 'pr' && a[1] === 'list') return a.includes('--label') && labels9.has(a[a.indexOf('--label') + 1]!) ? JSON.stringify([{ ...pr9, labels: [...labels9].map((name) => ({ name })) }]) : '[]';
    if (a[0] === 'label' && a[1] === 'list') return JSON.stringify([{ name: 'ready for taskcell review' }, { name: 'taskcell:reviewing' }]);
    if (a[0] === 'pr') return '';
    if (a[0] === 'api' && a[1]!.includes('contents')) return 'taskcell-resume.yml';
    return '[]';
  };
  await sweepLocalWorkers({ ...ctxOf(repo, session, healthy, memory), deps: deps(healthy) });
  expect(labels9.has('ready for taskcell review')).toBe(true);
  expect(params).toMatchObject([{ prJob: { kind: 'review', pr: 9 } }]);
  expect(memory.pending?.size).toBe(0);
});

test('scheduled PR runs are audited like api_create_run; a start-time refusal is audited and hands the review trigger back', async () => {
  const repo = await githubRepo();
  await setLocalWorker(cfg, repo, true, undefined, deps());
  const records: Array<{ login: string; action: string; target?: string; outcome: string; subject?: { repo?: string } }> = [];
  const audit = { record: async (r: (typeof records)[number]) => { records.push(r); } } as never;
  const session = { createRun: (_p: unknown, hooks?: { onStarted?: (id: string) => void; onQueued?: (id: string) => void }) => { hooks?.onQueued?.('run-7'); return new Promise<CreateRunResult>(() => undefined); } } as unknown as RunSession;
  const labels = ['ready for taskcell review'];
  const pr = () => ({ number: 4, isDraft: false, headRefOid: 'a', headRefName: 'chore/taskcell-1', isCrossRepository: false, author: { login: 'app/github-actions' }, labels: labels.map((name) => ({ name })) });
  const gh = async (a: string[]): Promise<string> => {
    if (a[0] === 'pr' && a[1] === 'list') return labels.includes(a[a.indexOf('--label') + 1]!) ? JSON.stringify([pr()]) : '[]';
    if (a[0] === 'pr' && a[1] === 'edit') {
      a.forEach((v, i) => { if (v === '--remove-label') labels.splice(labels.indexOf(a[i + 1]!), 1); if (v === '--add-label') labels.push(a[i + 1]!); });
      return '';
    }
    if (a[0] === 'api' && a[1]!.includes('contents')) return 'taskcell-resume.yml';
    return a[0] === 'pr' ? '' : '[]';
  };
  const refuse = async (): Promise<void> => { throw new BadRequestError('A read-only codex review keeps its model credential in the LLM proxy'); };
  await sweepLocalWorkers({ ...ctxOf(repo, session, gh), deps: deps(gh), audit, checkRun: refuse });
  expect(labels).toEqual(['ready for taskcell review']); // the claim was handed back
  expect((await readLocalWorker(cfg, repo)).lastError).toMatch(/read-only codex review/);
  expect(records).toMatchObject([{ login: 'local-worker', action: 'run-start', outcome: 'refused', subject: { repo } }]);
  records.length = 0;
  await sweepLocalWorkers({ ...ctxOf(repo, session, gh), deps: deps(gh), audit });
  expect(records).toMatchObject([{ login: 'local-worker', action: 'run-queue', target: 'run-7 PR #4 review', outcome: 'ok', subject: { repo } }]);
});

test('the hub App\'s bot login is read from GET /app when TASKCELL_APP_SLUG is unset; a failed read refuses nothing and says so', async () => {
  const { generateKeyPairSync } = await import('node:crypto');
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
  const repo = await githubRepo();
  await setLocalWorker(cfg, repo, true, undefined, deps());
  const params: Array<{ prJob?: unknown }> = [];
  const session = { createRun: (p: { prJob?: unknown }, hooks?: { onStarted?: (id: string) => void }) => { params.push(p); hooks?.onStarted?.('r'); return new Promise<CreateRunResult>(() => undefined); } } as unknown as RunSession;
  const labels = ['ready for taskcell review'];
  const pr = () => ({ number: 4, isDraft: false, headRefOid: 'a', headRefName: 'chore/taskcell-1', isCrossRepository: false, author: { login: 'app/myapp' }, labels: labels.map((name) => ({ name })) });
  const gh = async (a: string[]): Promise<string> => {
    if (a[0] === 'pr' && a[1] === 'list') return labels.includes(a[a.indexOf('--label') + 1]!) ? JSON.stringify([pr()]) : '[]';
    if (a[0] === 'pr' && a[1] === 'edit') { a.forEach((v, i) => { if (v === '--remove-label') labels.splice(labels.indexOf(a[i + 1]!), 1); if (v === '--add-label') labels.push(a[i + 1]!); }); return ''; }
    if (a[0] === 'api' && a[1]!.includes('contents')) return 'taskcell-resume.yml';
    return a[0] === 'pr' ? '' : '[]';
  };
  let down = true;
  vi.stubGlobal('fetch', async (url: string) => (down ? new Response('{"message":"Bad credentials"}', { status: 401 }) : new Response(JSON.stringify({ slug: url.endsWith('/app') ? 'myapp' : '' }), { status: 200 })));
  try {
    const env = { ...ENV, TASKCELL_APP_CLIENT_ID: 'Iv1.slugtest', TASKCELL_APP_PRIVATE_KEY: privateKey };
    const ctx = (): LocalWorkerContext => ({ ...ctxOf(repo, session, gh), deps: deps(gh, env) });
    await sweepLocalWorkers(ctx());
    expect(params).toEqual([]);
    expect(labels).toEqual(['ready for taskcell review']); // not refused: the trigger stays
    expect((await readLocalWorker(cfg, repo)).lastError).toMatch(/cannot resolve the hub App identity/);
    down = false;
    await sweepLocalWorkers(ctx());
    expect(params).toMatchObject([{ prJob: { kind: 'review', pr: 4 } }]);
  } finally {
    vi.unstubAllGlobals();
  }
});
