import { expect, test } from 'vitest';
import { rateLimitedComment } from '../core/rate-limit-marker.js';
import { watchCiFailures } from '../runners/ci-watch.js';
import { ciFailedMarker, ciRequestMarker, revisionMarker } from '../runners/pr-feedback.js';
import { callerParts, sweepPullRequests, type PrJobOutcome, type PrLoopHost } from './pr-loop.js';

interface Pr { number: number; labels: string[]; headRefOid?: string; headRefName?: string; isDraft?: boolean; login?: string; cross?: boolean }
interface Opts { workflows?: string[] | Error; assoc?: string | Error; events?: string | Error; permission?: string; user?: string; actor?: string; merge?: string; checks?: string; comments?: string[] }

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 5));

/** A fake `gh`: PR lists by label, author/permission lookups, workflow listing; records every call. */
function fake(prs: Pr[], opts: Opts = {}) {
  const calls: string[][] = [];
  const added: string[] = []; // label events the fake's `pr edit --add-label` made (by `opts.actor`, else the user), as `<id> <actor>`
  const row = (p: Pr) => ({ number: p.number, isDraft: p.isDraft ?? false, headRefOid: p.headRefOid ?? 'aaa', headRefName: p.headRefName ?? 'chore/taskcell-1', isCrossRepository: p.cross ?? false, author: { login: p.login ?? 'alice' }, labels: p.labels.map((name) => ({ name })) });
  const gh = async (a: string[]): Promise<string> => {
    calls.push(a);
    const j = a.join(' ');
    if (a[0] === 'pr' && a[1] === 'list') {
      if (!a.includes('--label')) return JSON.stringify(prs.map(row)); // the CI watch lists every open PR
      const label = a[a.indexOf('--label') + 1]!;
      return JSON.stringify(prs.filter((p) => p.labels.includes(label)).map(row));
    }
    if (a[0] === 'pr' && a[1] === 'view') {
      const p = prs.find((x) => x.number === Number(a[2]))!;
      return JSON.stringify({ ...row(p), baseRefName: 'main', mergeStateStatus: opts.merge ?? 'CLEAN', comments: [] });
    }
    if (a[0] === 'pr' && a[1] === 'edit') {
      const p = prs.find((x) => x.number === Number(a[2]));
      a.forEach((v, i) => {
        if (p === undefined) return;
        if (v === '--remove-label') p.labels = p.labels.filter((l) => l !== a[i + 1]);
        if (v === '--add-label') { p.labels.push(a[i + 1]!); added.push(`${100 + added.length} ${opts.actor ?? opts.user ?? 'alice'}`); }
      });
      return '';
    }
    if (a[0] === 'pr' && a[1] === 'checks') return opts.checks ?? '[]';
    if (a[0] === 'pr' || a[0] === 'issue' && a[1] !== 'list') return '';
    if (j.includes('contents/.github/workflows')) { if (opts.workflows instanceof Error) throw opts.workflows; return (opts.workflows ?? []).join('\n'); }
    if (j.includes('/events')) { if (opts.events instanceof Error) throw opts.events; return [opts.events ?? '1 alice', ...added].join('\n'); }
    if (a[0] === 'api' && a[1]!.endsWith('/comments')) return (opts.comments ?? []).map((b) => JSON.stringify(b)).join('\n');
    if (j.includes('/permission')) return opts.permission ?? 'write';
    if (j === 'api user --jq .login') return opts.user ?? 'alice';
    if (a[0] === 'api' && /issues\/\d+$/.test(a[1]!)) {
      if (opts.assoc instanceof Error) throw opts.assoc;
      // The REST author: an App's `app/<slug>` list login is `<slug>[bot]` here.
      const login = prs.find((x) => x.number === Number(a[1]!.split('/').at(-1)))?.login ?? 'alice';
      return JSON.stringify({ user: { login: login.startsWith('app/') ? `${login.slice(4)}[bot]` : login }, author_association: opts.assoc ?? 'MEMBER' });
    }
    return '[]';
  };
  const edits = (): string[][] => calls.filter((a) => a[1] === 'edit').map((a) => a.slice(2));
  return { gh, calls, edits };
}

function host(gh: PrLoopHost['gh'], over: Partial<PrLoopHost> = {}) {
  const started: Array<{ kind: string; pr: number }> = [];
  const ends: Array<(e?: Error, outcome?: PrJobOutcome) => void> = [];
  const errors: string[] = [];
  const h: PrLoopHost = {
    gh, botLogins: ['github-actions[bot]', 'taskcell[bot]'], live: new Set(), seen: new Set(), repoPath: '/r', slug: 'acme/widgets', trigger: 'ready for agent',
    room: async () => 2 - h.live.size,
    start: async (job, done) => { started.push(job); ends.push(done); return `run-${started.length}`; },
    error: async (m) => { errors.push(m); },
    pickup: async () => undefined,
    ...over,
  };
  return { h, started, ends, errors };
}

test('review: a labelled PR is reviewed once per head SHA, with the label transitions', async () => {
  const prs: Pr[] = [{ number: 5, labels: ['ready for taskcell review'] }];
  const { gh, edits } = fake(prs);
  const { h, started, ends } = host(gh);
  await sweepPullRequests(h);
  expect(started).toEqual([{ kind: 'review', pr: 5 }]);
  expect(edits()[0]).toEqual(['5', '--repo', 'acme/widgets', '--remove-label', 'ready for taskcell review', '--add-label', 'taskcell:reviewing']);
  ends[0]!(undefined, { kind: 'reviewed' }); await tick();
  expect(edits().at(-1)).toEqual(['5', '--repo', 'acme/widgets', '--remove-label', 'taskcell:reviewing', '--add-label', 'taskcell:reviewed']);
  expect(h.live.size).toBe(0);
  prs[0]!.labels = ['ready for taskcell review'];
  await sweepPullRequests(h); // same head re-labelled in this process: not reviewed again (the review itself skips a head it already reviewed)
  expect(started).toHaveLength(1);
  prs[0]!.headRefOid = 'bbb'; // a new head is
  await sweepPullRequests(h);
  expect(started).toHaveLength(2);
});

test('review: a refused admission hands the trigger back, frees the slot and is retried', async () => {
  const prs: Pr[] = [{ number: 5, labels: ['ready for taskcell review'] }];
  const { gh, edits } = fake(prs);
  let refuse = true;
  const started: unknown[] = [];
  const { h } = host(gh, { start: async (job) => { if (refuse) return new Error('queue full'); started.push(job); return 'run'; } });
  await sweepPullRequests(h);
  expect(edits().at(-1)).toEqual(['5', '--repo', 'acme/widgets', '--remove-label', 'taskcell:reviewing', '--add-label', 'ready for taskcell review']);
  expect(h.live.size).toBe(0);
  expect(prs[0]!.labels).toEqual(['ready for taskcell review']);
  refuse = false;
  await sweepPullRequests(h);
  expect(started).toHaveLength(1);
});

test('review: skips drafts, untrusted authors, name look-alike bots, and stays within the project limit (slot held before admission)', async () => {
  const many = [1, 2, 3].map((number) => ({ number, labels: ['ready for taskcell review'], headRefName: `feat/${number}` }));
  const { gh } = fake([...many, { number: 9, labels: ['ready for taskcell review'], isDraft: true }]);
  const rooms: number[] = [];
  const x = host(gh);
  x.h.room = async () => { rooms.push(2 - x.h.live.size); return 2 - x.h.live.size; };
  x.h.start = async (job) => { expect(x.h.live.size).toBeGreaterThan(0); x.started.push(job); return 'run'; };
  await sweepPullRequests(x.h);
  expect(x.started.map((s) => s.pr)).toEqual([1, 2]);
  const outsider = host(fake([{ number: 4, labels: ['ready for taskcell review'] }], { assoc: 'NONE' }).gh);
  await sweepPullRequests(outsider.h);
  expect(outsider.started).toEqual([]);
  // `vanguard-fan` looks like a bot to the exclusion heuristic, but is not a trusted factory identity.
  const lookalike = host(fake([{ number: 6, labels: ['ready for taskcell review'], login: 'vanguard-fan' }], { assoc: 'NONE' }).gh);
  await sweepPullRequests(lookalike.h);
  expect(lookalike.started).toEqual([]);
  const appBot = host(fake([{ number: 7, labels: ['ready for taskcell review'], login: 'taskcell[bot]' }], { assoc: 'NONE' }).gh);
  await sweepPullRequests(appBot.h);
  expect(appBot.started).toEqual([{ kind: 'review', pr: 7 }]);
});

test('revise: once per head and label request; a re-applied label is judged again; a failed lookup is retried', async () => {
  const prs: Pr[] = [{ number: 7, labels: ['needs revision'] }, { number: 8, labels: ['needs revision'], headRefName: 'feature/x' }];
  const opts: Opts = { events: '1 alice' };
  const { gh } = fake(prs, opts);
  const { h, started, ends } = host(gh);
  await sweepPullRequests(h);
  expect(started).toEqual([{ kind: 'revise', pr: 7 }]); // #8 is not a factory branch
  ends[0]!(); await tick();
  await sweepPullRequests(h); // same head, same request, run finished: not again
  expect(started).toHaveLength(1);
  opts.events = '1 alice\n2 mallory';
  opts.permission = 'read';
  await sweepPullRequests(h); // re-applied by a reader: refused
  expect(started).toHaveLength(1);
  opts.events = '1 alice\n2 mallory\n3 alice';
  opts.permission = 'write';
  await sweepPullRequests(h); // re-applied by a writer on the same head: a new request
  expect(started).toHaveLength(2);
  ends[1]!(); await tick();
  opts.events = new Error('HTTP 502');
  const errs = host(gh);
  await sweepPullRequests(errs.h);
  expect(errs.started).toEqual([]);
  expect(errs.errors.some((e) => /revise request lookup failed/.test(e))).toBe(true);
  opts.events = '4 alice';
  await sweepPullRequests(errs.h); // not remembered as refused
  expect(errs.started).toEqual([{ kind: 'revise', pr: 7 }]);
});

/** A PR whose head a revise round pushes during the CI watch's label edit; comments and label events are kept like GitHub's. */
function racing(user: boolean) {
  const pr = { head: 'abc1111', labels: [] as string[] };
  const bodies: string[] = [];
  const events: string[] = [];
  const edits: string[][] = [];
  const gh = async (a: string[]): Promise<string> => {
    const [x, y] = a;
    const j = a.join(' ');
    if (x === 'api' && a[1] === 'user') return user ? 'alice\n' : 'hub[bot]\n';
    if (j.includes('/permission')) return 'write';
    if (x === 'api' && a[1]!.endsWith('/events')) return j.includes('| .id') ? events.map((e) => e.split(' ')[0]).join('\n') : events.join('\n');
    if (x === 'api' && a[1]!.endsWith('/comments')) return bodies.map((b) => JSON.stringify(b)).join('\n');
    if (x === 'api' && /issues\/\d+$/.test(a[1]!)) return JSON.stringify({ user: { login: 'alice' }, author_association: 'MEMBER' });
    if (x === 'api' || x === 'label') return '[]';
    const row = { number: 7, isDraft: false, headRefOid: pr.head, headRefName: 'chore/taskcell-1', isCrossRepository: false, author: { login: user ? 'alice' : 'app/hub' }, labels: pr.labels.map((name) => ({ name })) };
    if (x === 'pr' && y === 'list') return a.includes('--label') ? (pr.labels.includes(a[a.indexOf('--label') + 1]!) ? JSON.stringify([row]) : '[]') : JSON.stringify([row]);
    if (x === 'pr' && y === 'checks') return JSON.stringify([{ name: 'test', bucket: 'fail' }]);
    if (x === 'pr' && y === 'view') return JSON.stringify({ ...row, baseRefName: 'main', mergeStateStatus: 'CLEAN', comments: [] });
    if (x === 'run') return '';
    if (x === 'pr' && y === 'comment') { bodies.push(a[a.indexOf('--body') + 1]!); return ''; }
    if (x === 'pr' && y === 'edit') {
      edits.push(a);
      a.forEach((v, i) => {
        if (v === '--add-label') { pr.labels.push(a[i + 1]!); events.push(`${70 + events.length} ${user ? 'alice' : 'hub[bot]'}`); pr.head = 'def2222'; } // a revise round pushes during the edit
        if (v === '--remove-label') pr.labels = pr.labels.filter((l) => l !== a[i + 1]);
      });
      return '';
    }
    if (j.includes('/permission')) return 'write';
    throw new Error(`unexpected gh ${j}`);
  };
  return { pr, bodies, edits, gh };
}

test.each([[true], [false]])('a head pushed during the CI watch label edit starts no second run (user token: %s)', async (user) => {
  const w = racing(user);
  const report = { ciFailed: [] as string[], conflicted: [] as string[], escalated: [] as string[], failed: [] as string[] };
  await watchCiFailures({ repoSlug: 'acme/widgets', dryRun: false, gh: w.gh, ...(user ? {} : { app: { gh: w.gh, login: 'hub[bot]' } }), log: () => undefined, report, sleep: async () => {} });
  expect(w.pr.labels).toContain('needs revision');
  expect(w.bodies).toHaveLength(2); // the note for abc1111 and the request marker bound to label event 70
  const x = host(w.gh, { botLogins: ['github-actions[bot]', 'hub[bot]'] });
  await sweepPullRequests(x.h);
  expect(x.started).toEqual([]);
  expect(w.edits.some((e) => e.includes('--remove-label') && e.includes('needs revision'))).toBe(true); // the stale label comes off, so the watch looks at the new head
});

test('revise: a request without a CI-watch binding (a person, a resume re-apply) is not judged by an older note', async () => {
  const note = ciFailedMarker('abc1111');
  const resumed = host(fake([{ number: 7, labels: ['needs revision'], headRefOid: 'def2222' }], { events: '9 taskcell[bot]', comments: [note] }).gh);
  await sweepPullRequests(resumed.h);
  expect(resumed.started).toEqual([{ kind: 'revise', pr: 7 }]);
  // A bound request on its own head is admitted; once a revise round ran on that head it is not.
  const bound = ciRequestMarker('9', 'abc1111');
  const same = host(fake([{ number: 7, labels: ['needs revision'], headRefOid: 'abc1111' }], { events: '9 taskcell[bot]', comments: [note, bound] }).gh);
  await sweepPullRequests(same.h);
  expect(same.started).toEqual([{ kind: 'revise', pr: 7 }]);
  const done = host(fake([{ number: 7, labels: ['needs revision'], headRefOid: 'abc1111' }], { events: '9 taskcell[bot]', comments: [note, bound, revisionMarker('abc1111')] }).gh);
  await sweepPullRequests(done.h);
  expect(done.started).toEqual([]);
});

test('callers: parts whose workflow exists are skipped and reported; a 404 is no callers; another failure fails closed', async () => {
  const both = fake([{ number: 5, labels: ['ready for taskcell review'] }, { number: 7, labels: ['needs revision'] }], { workflows: ['taskcell-pr-review.yml', 'vanguard-revise.yml', 'taskcell-resume.yml'] });
  expect(await callerParts('acme/widgets', both.gh)).toEqual(['review', 'revise', 'resume']);
  const all = host(both.gh);
  expect(await sweepPullRequests(all.h)).toEqual(['review', 'revise', 'resume']);
  expect(all.started).toEqual([]);
  expect(both.calls.some((a) => a[0] === 'issue' && a[1] === 'list')).toBe(false); // no resume sweep either
  const partial = host(fake([{ number: 7, labels: ['needs revision'] }], { workflows: ['taskcell-pr-review.yml'] }).gh);
  expect(await sweepPullRequests(partial.h)).toEqual(['review']);
  expect(partial.started).toHaveLength(1);
  expect(await callerParts('acme/widgets', fake([], { workflows: new Error('HTTP 404: Not Found') }).gh)).toEqual([]);
  const down = host(fake([{ number: 5, labels: ['ready for taskcell review'] }], { workflows: new Error('HTTP 502') }).gh);
  await expect(sweepPullRequests(down.h)).rejects.toThrow(/502/);
  expect(down.started).toEqual([]);
});

test('resume: an item past its marker time gets its trigger back and the hold dropped; the dedupe forgets it', async () => {
  const marker = rateLimitedComment(new Date(Date.now() - 60_000), 'ready for agent');
  const calls: string[][] = [];
  const gh = async (a: string[]): Promise<string> => {
    calls.push(a);
    if (a[0] === 'api' && a[1]!.includes('contents')) return '';
    if (a[0] === 'issue' && a[1] === 'list') return a.includes('taskcell:rate-limited') ? JSON.stringify([{ number: 3 }]) : '[]';
    if (a[0] === 'issue' && a[1] === 'view') return JSON.stringify({ labels: [{ name: 'taskcell:rate-limited' }], comments: [{ body: marker, author: { login: 'github-actions' }, authorAssociation: 'NONE' }] });
    if (a[0] === 'api' && a[1] === 'user') return 'github-actions[bot]';
    return a[1] === 'edit' ? '' : '[]';
  };
  const { h } = host(gh);
  h.seen.add('/r\n#3');
  await sweepPullRequests(h);
  const edits = calls.filter((a) => a[0] === 'issue' && a[1] === 'edit').map((a) => a.slice(5).join(' '));
  expect(edits).toEqual(expect.arrayContaining([expect.stringContaining('--remove-label taskcell:rate-limited'), '--add-label ready for agent']));
  expect(h.seen.has('/r\n#3')).toBe(false);
});

test('ci watch: a factory PR that conflicts gets a comment and `needs revision`; without a user token it is skipped and said', async () => {
  const prs: Pr[] = [{ number: 11, labels: [] }];
  const { gh, calls } = fake(prs, { merge: 'DIRTY' });
  const { h } = host(gh);
  expect(await sweepPullRequests(h)).toEqual([]);
  expect(calls.some((a) => a[0] === 'pr' && a[1] === 'edit' && a.includes('needs revision'))).toBe(true);
  expect(calls.some((a) => (a[0] === 'pr' && a[1] === 'comment') || (a[0] === 'api' && a.join(' ').includes('issues/11/comments') && a.includes('POST')))).toBe(true);
  const bot = fake(prs, { merge: 'DIRTY', user: 'taskcell[bot]' });
  const b = host(bot.gh);
  expect((await sweepPullRequests(b.h)).join()).toMatch(/ci-watch \(needs a user token/);
  expect(bot.calls.some((a) => a[1] === 'edit')).toBe(false);
});

test('ci watch: failed required checks ask for a revision', async () => {
  const { gh, calls } = fake([{ number: 12, labels: [] }], { checks: JSON.stringify([{ name: 'test', bucket: 'fail', link: 'https://github.com/acme/widgets/actions/runs/1/job/2' }]) });
  await sweepPullRequests(host(gh).h);
  expect(calls.some((a) => a[0] === 'pr' && a[1] === 'edit' && a.includes('needs revision'))).toBe(true);
});

test('review: an unrelated App is never trusted through the issue-author classifier, in either login form; the factory bot only on a same-repo factory branch', async () => {
  for (const login of ['someapp[bot]', 'app/someapp']) {
    const fork = host(fake([{ number: 4, labels: ['ready for taskcell review'], login, cross: true }], { assoc: 'NONE' }).gh);
    await sweepPullRequests(fork.h);
    expect(fork.started).toEqual([]);
    const same = host(fake([{ number: 4, labels: ['ready for taskcell review'], login }], { assoc: 'NONE' }).gh);
    await sweepPullRequests(same.h);
    expect(same.started).toEqual([]);
  }
  const factoryFork = host(fake([{ number: 5, labels: ['ready for taskcell review'], login: 'app/taskcell', cross: true }]).gh);
  await sweepPullRequests(factoryFork.h);
  expect(factoryFork.started).toEqual([]);
  const factory = host(fake([{ number: 5, labels: ['ready for taskcell review'], login: 'app/taskcell' }]).gh);
  await sweepPullRequests(factory.h);
  expect(factory.started).toEqual([{ kind: 'review', pr: 5 }]);
});

test('review and revise: a failed author lookup is not a denial; the same head is taken once the lookup works', async () => {
  const opts: Opts = { assoc: new Error('HTTP 502') };
  const prs: Pr[] = [{ number: 5, labels: ['ready for taskcell review'], headRefName: 'feat/x' }, { number: 7, labels: ['needs revision'] }];
  const { gh, edits } = fake(prs, opts);
  const { h, started, errors } = host(gh);
  await sweepPullRequests(h);
  expect(started).toEqual([]);
  expect(edits()).toEqual([]); // nothing claimed
  expect(errors.filter((e) => /author lookup failed/.test(e))).toHaveLength(2);
  opts.assoc = 'MEMBER';
  await sweepPullRequests(h);
  expect(started).toEqual([{ kind: 'review', pr: 5 }, { kind: 'revise', pr: 7 }]);
});

test('review: a review parked on a provider limit is taken again on the same head once anyone (here a resume workflow) restores the trigger', async () => {
  const prs: Pr[] = [{ number: 5, labels: ['ready for taskcell review'] }];
  const { gh } = fake(prs, { workflows: ['taskcell-resume.yml'] });
  const { h, started, ends } = host(gh);
  await sweepPullRequests(h);
  expect(started).toHaveLength(1);
  prs[0]!.labels = ['taskcell:rate-limited']; // the job parked itself, and says so
  ends[0]!(undefined, { kind: 'parked' }); await tick();
  await sweepPullRequests(h);
  expect(started).toHaveLength(1);
  prs[0]!.labels = ['ready for taskcell review']; // the repository's resume workflow, not this hub, gave the trigger back
  await sweepPullRequests(h);
  expect(started).toHaveLength(2);
});

test('switch: turned off after the sweep began, nothing is claimed or started and the later passes do not run', async () => {
  const prs: Pr[] = [{ number: 5, labels: ['ready for taskcell review'] }, { number: 7, labels: ['needs revision'] }];
  const { gh: base, calls } = fake(prs);
  let on = true;
  // The switch goes off while the review list is being read: after the sweep's first check.
  const gh: PrLoopHost['gh'] = async (a) => { if (a[1] === 'list' && a.includes('ready for taskcell review')) on = false; return base(a); };
  const { h, started } = host(gh, { active: async () => on });
  await sweepPullRequests(h);
  expect(started).toEqual([]);
  expect(calls.filter((a) => a[1] === 'edit')).toEqual([]);
  expect(calls.some((a) => a[1] === 'list' && a.includes('needs revision'))).toBe(false); // no revise pass
  expect(calls.some((a) => a[0] === 'issue' && a[1] === 'list')).toBe(false); // no resume pass
  expect(calls.some((a) => a[0] === 'pr' && a[1] === 'list' && !a.includes('--label'))).toBe(false); // no CI watch
});

test('review: a parked review is never marked reviewed, even when the PR cannot be read at its end; an unconfirmed end is not a review', async () => {
  const prs: Pr[] = [{ number: 5, labels: ['ready for taskcell review'] }];
  const { gh: base, edits } = fake(prs);
  let viewDown = false;
  const gh: PrLoopHost['gh'] = async (a) => { if (viewDown && a[1] === 'view') throw new Error('HTTP 502'); return base(a); };
  const { h, started, ends } = host(gh);
  await sweepPullRequests(h);
  viewDown = true;
  prs[0]!.labels = ['taskcell:rate-limited'];
  ends[0]!(undefined, { kind: 'parked' }); await tick();
  expect(edits().some((e) => e.includes('taskcell:reviewed'))).toBe(false);
  viewDown = false;
  prs[0]!.labels = ['ready for taskcell review']; // an external resume gave the trigger back
  await sweepPullRequests(h);
  expect(started).toHaveLength(2);
  ends[1]!(); await tick(); // ended without the runner confirming a review
  expect(edits().some((e) => e.includes('taskcell:reviewed'))).toBe(false);
  prs[0]!.labels = ['ready for taskcell review'];
  await sweepPullRequests(h);
  expect(started).toHaveLength(3);
});

test('resume: without an ambient login the issue side fails alone; parked PRs are resumed on the PR credential', async () => {
  const marker = rateLimitedComment(new Date(Date.now() - 60_000), 'ready for taskcell review');
  const calls: string[][] = [];
  const prGh = async (a: string[]): Promise<string> => {
    calls.push(a);
    if (a[0] === 'api' && a[1]!.includes('contents')) return '';
    if (a[0] === 'pr' && a[1] === 'list') return a.includes('taskcell:rate-limited') ? JSON.stringify([{ number: 8 }]) : '[]';
    if (a[0] === 'pr' && a[1] === 'view') return JSON.stringify({ labels: [{ name: 'taskcell:rate-limited' }], comments: [{ body: marker, author: { login: 'github-actions' }, authorAssociation: 'NONE' }], reviews: [] });
    if (a[0] === 'issue') throw new Error('issue call on the PR credential');
    return a[1] === 'edit' ? '' : '[]';
  };
  const noLogin = async (): Promise<string> => { throw new Error('gh: not logged in'); };
  const { h, errors } = host(prGh, { issueGh: noLogin, ciGh: noLogin });
  await sweepPullRequests(h);
  const edits = calls.filter((a) => a[0] === 'pr' && a[1] === 'edit').map((a) => a.slice(5).join(' '));
  expect(edits).toEqual(expect.arrayContaining([expect.stringContaining('--remove-label taskcell:rate-limited'), '--add-label ready for taskcell review']));
  expect(errors).toEqual([expect.stringMatching(/^resume sweep: .*issues unlistable -> .*not logged in/)]); // the issue side only, said on the card
});


test('review: the head the review actually read is the one remembered; a head it never read stays eligible', async () => {
  const prs: Pr[] = [{ number: 5, labels: ['ready for taskcell review'], headRefOid: 'aaa' }];
  const { gh } = fake(prs);
  const { h, started, ends } = host(gh);
  await sweepPullRequests(h);
  ends[0]!(undefined, { kind: 'reviewed', headSha: 'bbb' }); await tick(); // pushed between listing and the run
  prs[0]!.labels = ['ready for taskcell review'];
  await sweepPullRequests(h); // still listed at aaa, never reviewed
  expect(started).toHaveLength(2);
  ends[1]!(undefined, { kind: 'reviewed', headSha: 'aaa' }); await tick();
  prs[0]!.headRefOid = 'bbb';
  prs[0]!.labels = ['ready for taskcell review'];
  await sweepPullRequests(h); // bbb was reviewed by the first run
  expect(started).toHaveLength(2);
});

test('resume: a failed issue list reaches the project card while parked PRs are still resumed', async () => {
  const marker = rateLimitedComment(new Date(Date.now() - 60_000), 'ready for taskcell review');
  const calls: string[][] = [];
  const prGh = async (a: string[]): Promise<string> => {
    calls.push(a);
    if (a[0] === 'api' && a[1]!.includes('contents')) return '';
    if (a[0] === 'pr' && a[1] === 'list') return a.includes('taskcell:rate-limited') ? JSON.stringify([{ number: 8 }]) : '[]';
    if (a[0] === 'pr' && a[1] === 'view') return JSON.stringify({ labels: [{ name: 'taskcell:rate-limited' }], comments: [{ body: marker, author: { login: 'github-actions' }, authorAssociation: 'NONE' }], reviews: [] });
    return a[1] === 'edit' ? '' : '[]';
  };
  const denied = async (): Promise<string> => { throw new Error('HTTP 403: Resource not accessible by integration'); };
  const { h, errors } = host(prGh, { issueGh: denied, ciGh: prGh });
  await sweepPullRequests(h);
  expect(calls.some((a) => a[0] === 'pr' && a[1] === 'edit' && a.includes('--add-label'))).toBe(true);
  expect(errors).toEqual([expect.stringMatching(/^resume sweep: .*parked issues unlistable -> .*403/)]);
});


test('ci watch: per-PR failures reach the project card', async () => {
  const prs: Pr[] = [{ number: 11, labels: [] }];
  const user = fake(prs, { merge: 'DIRTY' });
  const refused: PrLoopHost['gh'] = async (a) => {
    if ((a[0] === 'pr' && (a[1] === 'comment' || a[1] === 'edit')) || (a[0] === 'api' && a.includes('POST'))) throw new Error('HTTP 403: Resource not accessible by personal access token');
    return user.gh(a);
  };
  const { h, errors } = host(user.gh, { ciGh: refused });
  await sweepPullRequests(h);
  expect(errors).toEqual([expect.stringMatching(/^ci watch: .*#11: ci-watch failed -> .*403/)]);
});


test('review: a denied author is not remembered; the trigger comes off, and a re-apply once the author is a collaborator reviews the same head', async () => {
  const prs: Pr[] = [{ number: 4, labels: ['ready for taskcell review'], headRefName: 'feat/x' }];
  const opts: Opts = { assoc: 'NONE' };
  const { gh, edits } = fake(prs, opts);
  const { h, started } = host(gh);
  await sweepPullRequests(h);
  expect(started).toEqual([]);
  expect(edits()).toEqual([['4', '--repo', 'acme/widgets', '--remove-label', 'ready for taskcell review']]);
  expect(prs[0]!.labels).toEqual([]);
  expect(h.seen.size).toBe(0);
  opts.assoc = 'COLLABORATOR';
  prs[0]!.labels = ['ready for taskcell review']; // a maintainer re-applies the trigger on the same head
  await sweepPullRequests(h);
  expect(started).toEqual([{ kind: 'review', pr: 4 }]);
});

test('ci watch: `needs revision` is created once per project and process, before the watch runs; an existing label is fine', async () => {
  const { gh, calls } = fake([{ number: 11, labels: [] }], { merge: 'DIRTY' });
  const labelled = new Set<string>();
  const { h } = host(gh, { labelled });
  await sweepPullRequests(h);
  await sweepPullRequests(h);
  // The watch's own label add also ensures the label (`resolveAdds`), so only the hub's pre-create before the first watch is counted.
  const creates = calls.filter((a) => a[0] === 'label' && a[1] === 'create');
  expect(creates[0]).toEqual(['label', 'create', 'needs revision', '--repo', 'acme/widgets']);
  const create = calls.indexOf(creates[0]!);
  expect(calls.findIndex((a, i) => i > create && a[0] === 'pr' && a[1] === 'list' && !a.includes('--label'))).toBeGreaterThan(create);
  const exists = host(async (a) => { if (a[0] === 'label') throw new Error('HTTP 422: already exists'); return gh(a); }, { labelled: new Set() });
  await sweepPullRequests(exists.h);
  expect(exists.errors).toEqual([]);
  expect(exists.h.labelled?.has('/r')).toBe(true);
});

test('review: while the hub App identity is unknown, another bot\'s PR is neither refused nor stripped', async () => {
  const prs: Pr[] = [{ number: 7, labels: ['ready for taskcell review'], login: 'app/myapp' }];
  const { gh, edits } = fake(prs);
  const { h, started } = host(gh, { botLogins: ['github-actions[bot]'], identityUnknown: true });
  await sweepPullRequests(h);
  expect(started).toEqual([]);
  expect(edits()).toEqual([]);
  expect(prs[0]!.labels).toEqual(['ready for taskcell review']);
});

test('switch: turned off while the label is being created, the CI watch does not run', async () => {
  const { gh: base, calls } = fake([{ number: 11, labels: [] }], { merge: 'DIRTY' });
  let on = true;
  const gh: PrLoopHost['gh'] = async (a) => { if (a[0] === 'label' && a[1] === 'create') on = false; return base(a); };
  const { h } = host(gh, { labelled: new Set(), active: async () => on });
  await sweepPullRequests(h);
  expect(calls.some((a) => a[0] === 'label' && a[1] === 'create')).toBe(true);
  expect(calls.some((a) => a[0] === 'pr' && a[1] === 'list' && !a.includes('--label'))).toBe(false);
  expect(calls.some((a) => a.join(' ') === 'api user --jq .login')).toBe(false);
});

test('review: a review whose publication failed hands the trigger back and leaves `taskcell:reviewing`; the next sweep reviews it again', async () => {
  const prs: Pr[] = [{ number: 5, labels: ['ready for taskcell review'] }];
  const { gh, edits } = fake(prs);
  const { h, started, ends } = host(gh, { pending: new Map() });
  await sweepPullRequests(h);
  ends[0]!(new Error('posting the review failed: HTTP 502')); await tick();
  expect(edits().at(-1)).toEqual(['5', '--repo', 'acme/widgets', '--remove-label', 'taskcell:reviewing', '--add-label', 'ready for taskcell review']);
  expect(prs[0]!.labels).toEqual(['ready for taskcell review']);
  await sweepPullRequests(h);
  expect(started).toHaveLength(2);
});

test('review: a published review whose final label edit failed is replayed next sweep, without a second review', async () => {
  const prs: Pr[] = [{ number: 5, labels: ['ready for taskcell review'] }];
  const { gh: base, edits } = fake(prs);
  let editDown = false;
  const gh: PrLoopHost['gh'] = async (a) => { if (editDown && a[1] === 'edit') throw new Error('HTTP 502'); return base(a); };
  const { h, started, ends, errors } = host(gh, { pending: new Map() });
  await sweepPullRequests(h);
  editDown = true;
  ends[0]!(undefined, { kind: 'reviewed', headSha: 'aaa' }); await tick();
  expect(prs[0]!.labels).toEqual(['taskcell:reviewing']);
  expect(errors.some((e) => /PR #5: label write .* failed, retried next tick: HTTP 502/.test(e))).toBe(true);
  editDown = false;
  await sweepPullRequests(h);
  expect(prs[0]!.labels).toEqual(['taskcell:reviewed']);
  expect(h.pending?.size).toBe(0);
  expect(started).toHaveLength(1);
  expect(edits().filter((e) => e.includes('taskcell:reviewed'))).toHaveLength(1); // the replay (the failed write never reached the fake)
});

test('review: two failed runs on one head go to a person instead of the trigger; a re-apply is one more try; a new head runs again', async () => {
  const prs: Pr[] = [{ number: 5, labels: ['ready for taskcell review'], headRefOid: 'abcdef1234' }];
  const { gh } = fake(prs);
  const { h, started, ends, errors } = host(gh, { pending: new Map(), failures: new Map() });
  await sweepPullRequests(h);
  ends[0]!(new Error('HTTP 502')); await tick();
  expect(prs[0]!.labels).toEqual(['ready for taskcell review']);
  await sweepPullRequests(h);
  ends[1]!(new Error('HTTP 502')); await tick();
  expect(prs[0]!.labels).toEqual(['taskcell:needs-human-review']);
  expect(errors).toContain('PR #5: review failed twice on abcdef1, needs a person');
  await sweepPullRequests(h);
  expect(started).toHaveLength(2);
  prs[0]!.labels.push('ready for taskcell review'); // a person re-applies the trigger: one more try
  await sweepPullRequests(h);
  ends[2]!(new Error('HTTP 502')); await tick();
  expect(prs[0]!.labels).not.toContain('ready for taskcell review');
  prs[0]!.headRefOid = 'fedcba9876';
  prs[0]!.labels = ['ready for taskcell review'];
  await sweepPullRequests(h);
  ends[3]!(new Error('HTTP 502')); await tick();
  expect(started).toHaveLength(4);
  expect(prs[0]!.labels).toEqual(['ready for taskcell review']); // the new head's first failure hands the trigger back
});

test('review: a push during the second failed run is not escalated; the new head gets the trigger back and is reviewed', async () => {
  const prs: Pr[] = [{ number: 5, labels: ['ready for taskcell review'], headRefOid: 'aaaaaaa111' }];
  const { gh } = fake(prs);
  const { h, started, ends, errors } = host(gh, { pending: new Map(), failures: new Map() });
  await sweepPullRequests(h);
  ends[0]!(new Error('HTTP 502')); await tick();
  await sweepPullRequests(h);
  prs[0]!.headRefOid = 'bbbbbbb222'; // pushed while the second attempt ran
  ends[1]!(new Error('HTTP 502')); await tick();
  expect(prs[0]!.labels).toEqual(['ready for taskcell review']);
  expect(errors.some((e) => e.includes('needs a person'))).toBe(false);
  expect([...h.failures!.keys()]).toEqual([]);
  await sweepPullRequests(h);
  expect(started).toHaveLength(3);
  ends[2]!(undefined, { kind: 'reviewed', headSha: 'bbbbbbb222' }); await tick();
  expect(prs[0]!.labels).toEqual(['taskcell:reviewed']);
});

test('review: a second failure whose PR head cannot be read is neither escalated nor retried; the next sweep reads it and gives a new head the trigger', async () => {
  const prs: Pr[] = [{ number: 5, labels: ['ready for taskcell review'], headRefOid: 'aaaaaaa111' }];
  const { gh: base } = fake(prs);
  let viewDown = false;
  const gh: PrLoopHost['gh'] = async (a) => { if (viewDown && a[1] === 'view') throw new Error('HTTP 502'); return base(a); };
  const { h, started, ends, errors } = host(gh, { pending: new Map(), failures: new Map(), deferred: new Map() });
  await sweepPullRequests(h);
  ends[0]!(new Error('HTTP 502')); await tick();
  await sweepPullRequests(h);
  prs[0]!.headRefOid = 'bbbbbbb222'; // pushed while the second attempt ran
  viewDown = true;
  ends[1]!(new Error('HTTP 502')); await tick();
  expect(prs[0]!.labels).toEqual(['taskcell:reviewing']);
  expect(errors.some((e) => e.includes('needs a person'))).toBe(false);
  expect(errors.some((e) => /PR #5: review failed twice on aaaaaaa; its head could not be read, decided next tick/.test(e))).toBe(true);
  await sweepPullRequests(h); // still unreadable: kept, nothing started
  expect(started).toHaveLength(2);
  expect(h.deferred?.size).toBe(1);
  viewDown = false;
  await sweepPullRequests(h);
  expect(h.deferred?.size).toBe(0);
  expect(started).toHaveLength(3);
  ends[2]!(undefined, { kind: 'reviewed', headSha: 'bbbbbbb222' }); await tick();
  expect(prs[0]!.labels).toEqual(['taskcell:reviewed']);
});

test('review: a failed escalation write is not replayed blindly; a push before the next sweep gives the new head the trigger', async () => {
  const prs: Pr[] = [{ number: 5, labels: ['ready for taskcell review'], headRefOid: 'aaaaaaa111' }];
  const { gh: base } = fake(prs);
  let escalationDown = false;
  const gh: PrLoopHost['gh'] = async (a) => { if (escalationDown && a[1] === 'edit' && a.includes('taskcell:needs-human-review')) throw new Error('HTTP 502'); return base(a); };
  let release: () => void = () => undefined;
  const held = new Promise<void>((r) => { release = r; });
  const calls: string[][] = [];
  const { h, started, ends, errors } = host(async (a) => { calls.push(a); return gh(a); }, { pending: new Map(), failures: new Map(), deferred: new Map(), settling: new Map() });
  const record = h.error;
  // The card write for the failed escalation stays open while the next sweep runs.
  h.error = async (m) => { await record(m); if (m.includes('taskcell:needs-human-review')) await held; };
  await sweepPullRequests(h);
  ends[0]!(new Error('HTTP 502')); await tick();
  await sweepPullRequests(h);
  escalationDown = true;
  ends[1]!(new Error('HTTP 502')); await tick();
  expect(errors.some((e) => e.includes('taskcell:needs-human-review'))).toBe(true);
  expect(prs[0]!.labels).toEqual(['taskcell:reviewing']);
  expect(h.pending?.size).toBe(0);
  expect(h.deferred?.get('acme/widgets#5')).toEqual({ head: 'aaaaaaa111' });
  expect(errors.some((e) => e.includes('needs a person'))).toBe(false);
  escalationDown = false; // GitHub is back: a blind replay would now land the escalation
  prs[0]!.headRefOid = 'bbbbbbb222';
  // While the card report is held the PR is still being settled: this sweep leaves it alone.
  const before = calls.length;
  await sweepPullRequests(h);
  expect(calls.slice(before).filter((a) => a[0] === 'pr' && a[2] === '5' && (a[1] === 'edit' || a.join(' ').endsWith('--json headRefOid')))).toEqual([]);
  expect(started).toHaveLength(2);
  release();
  await tick();
  expect(h.settling?.size).toBe(0);
  // The first sweep after the release decides from the head: B gets the trigger and is reviewed.
  await sweepPullRequests(h);
  expect(prs[0]!.labels).not.toContain('taskcell:needs-human-review');
  expect(h.deferred?.size).toBe(0);
  expect(started).toHaveLength(3);
  ends[2]!(undefined, { kind: 'reviewed', headSha: 'bbbbbbb222' }); await tick();
  expect(prs[0]!.labels).toEqual(['taskcell:reviewed']);
});

test('review: a PR whose label settlement is in flight is skipped by the next sweep; once the escalation edit fails, a pushed head gets the trigger, never a stale escalation', async () => {
  const prs: Pr[] = [{ number: 5, labels: ['ready for taskcell review'], headRefOid: 'aaaaaaa111' }];
  const { gh: base, calls } = fake(prs);
  let fail: (e: Error) => void = () => undefined;
  let holdEscalation = false;
  const gh: PrLoopHost['gh'] = async (a) => {
    if (holdEscalation && a[1] === 'edit' && a.includes('taskcell:needs-human-review')) {
      calls.push(a);
      return new Promise<string>((_, reject) => { fail = reject; });
    }
    return base(a);
  };
  const { h, started, ends } = host(gh, { pending: new Map(), failures: new Map(), deferred: new Map(), settling: new Map() });
  await sweepPullRequests(h);
  ends[0]!(new Error('HTTP 502')); await tick();
  await sweepPullRequests(h);
  holdEscalation = true;
  ends[1]!(new Error('HTTP 502')); await tick(); // the escalation edit is now open on GitHub
  expect(h.settling?.has('acme/widgets#5')).toBe(true);
  prs[0]!.headRefOid = 'bbbbbbb222';
  prs[0]!.labels = ['ready for taskcell review']; // even a re-applied trigger waits while the PR is being settled
  const before = calls.length;
  await sweepPullRequests(h);
  // No claim, no head re-read, no label write for #5 (the CI watch's own read of the PR is not the loop's settlement).
  expect(calls.slice(before).filter((a) => a[0] === 'pr' && a[2] === '5' && (a[1] === 'edit' || a.join(' ').endsWith('--json headRefOid')))).toEqual([]);
  expect(started).toHaveLength(2);
  expect(h.deferred?.size).toBe(0); // set only once the edit has failed
  prs[0]!.labels = ['taskcell:reviewing'];
  holdEscalation = false;
  fail(new Error('HTTP 502')); await tick();
  expect(h.deferred?.get('acme/widgets#5')).toEqual({ head: 'aaaaaaa111' });
  expect(h.settling?.size).toBe(0);
  await sweepPullRequests(h);
  expect(prs[0]!.labels).not.toContain('taskcell:needs-human-review');
  expect(h.deferred?.size).toBe(0);
  expect(started).toHaveLength(3);
  ends[2]!(undefined, { kind: 'reviewed', headSha: 'bbbbbbb222' }); await tick();
  expect(prs[0]!.labels).toEqual(['taskcell:reviewed']);
});

test('review: a push while a successful escalation edit was in flight undoes it; the new head gets the trigger', async () => {
  const prs: Pr[] = [{ number: 5, labels: ['ready for taskcell review'], headRefOid: 'aaaaaaa111' }];
  const { gh: base } = fake(prs);
  let pushDuringEscalation = false;
  const gh: PrLoopHost['gh'] = async (a) => {
    const out = await base(a);
    if (pushDuringEscalation && a[1] === 'edit' && a.includes('taskcell:needs-human-review')) prs[0]!.headRefOid = 'bbbbbbb222';
    return out;
  };
  const { h, started, ends, errors } = host(gh, { pending: new Map(), failures: new Map(), deferred: new Map(), settling: new Map() });
  await sweepPullRequests(h);
  ends[0]!(new Error('HTTP 502')); await tick();
  await sweepPullRequests(h);
  pushDuringEscalation = true;
  ends[1]!(new Error('HTTP 502')); await tick();
  expect(prs[0]!.labels).toEqual(['ready for taskcell review']);
  expect(errors.some((e) => e.includes('needs a person'))).toBe(false);
  expect(h.failures?.size).toBe(0);
  await sweepPullRequests(h);
  expect(started).toHaveLength(3);
});

test('review: a successful escalation whose confirming head read fails is checked next sweep; a push meanwhile gives the new head the trigger', async () => {
  const prs: Pr[] = [{ number: 5, labels: ['ready for taskcell review'], headRefOid: 'aaaaaaa111' }];
  const { gh: base } = fake(prs);
  let pushDuringEscalation = false;
  let viewDown = false;
  const gh: PrLoopHost['gh'] = async (a) => {
    if (viewDown && a[1] === 'view') throw new Error('HTTP 502');
    const out = await base(a);
    if (pushDuringEscalation && a[1] === 'edit' && a.includes('taskcell:needs-human-review')) { prs[0]!.headRefOid = 'bbbbbbb222'; viewDown = true; }
    return out;
  };
  const { h, started, ends, errors } = host(gh, { pending: new Map(), failures: new Map(), deferred: new Map(), settling: new Map() });
  await sweepPullRequests(h);
  ends[0]!(new Error('HTTP 502')); await tick();
  await sweepPullRequests(h);
  pushDuringEscalation = true;
  ends[1]!(new Error('HTTP 502')); await tick();
  expect(prs[0]!.labels).toEqual(['taskcell:needs-human-review']);
  expect(errors.some((e) => e.includes('needs a person'))).toBe(false);
  expect(h.deferred?.get('acme/widgets#5')).toEqual({ head: 'aaaaaaa111', escalated: true });
  viewDown = false;
  pushDuringEscalation = false;
  await sweepPullRequests(h); // the check undoes the escalation, and the same sweep takes the new head
  expect(prs[0]!.labels).toEqual(['taskcell:reviewing']);
  expect(h.deferred?.size).toBe(0);
  expect(errors.some((e) => e.includes('needs a person'))).toBe(false);
  expect(started).toHaveLength(3);
});

test('review: a head pushed after the reviewer read the PR gets the trigger back and is reviewed next sweep, also when the check read fails once', async () => {
  const prs: Pr[] = [{ number: 5, labels: ['ready for taskcell review'], headRefOid: 'aaaaaaa111' }];
  const { gh: base } = fake(prs);
  let viewDown = false;
  const gh: PrLoopHost['gh'] = async (a) => { if (viewDown && a[1] === 'view') throw new Error('HTTP 502'); return base(a); };
  const { h, started, ends, errors } = host(gh, { pending: new Map(), failures: new Map(), deferred: new Map(), settling: new Map() });
  await sweepPullRequests(h);
  prs[0]!.headRefOid = 'bbbbbbb222'; // pushed after the reviewer read A
  ends[0]!(undefined, { kind: 'reviewed', headSha: 'aaaaaaa111' }); await tick();
  expect(prs[0]!.labels).toEqual(['taskcell:reviewed', 'ready for taskcell review']);
  await sweepPullRequests(h);
  expect(started).toEqual([{ kind: 'review', pr: 5 }, { kind: 'review', pr: 5 }]);
  viewDown = true;
  prs[0]!.headRefOid = 'ccccccc333';
  ends[1]!(undefined, { kind: 'reviewed', headSha: 'bbbbbbb222' }); await tick();
  expect(prs[0]!.labels).not.toContain('ready for taskcell review');
  expect(h.deferred?.get('acme/widgets#5')).toEqual({ head: 'bbbbbbb222', reviewed: true });
  expect(errors.some((e) => e.includes('checked next tick'))).toBe(true);
  viewDown = false;
  await sweepPullRequests(h); // the check lands first, then the same sweep takes C
  expect(h.deferred?.size).toBe(0);
  expect(started).toHaveLength(3);
});

test('review: neither 100 drafts nor 100 already-reviewed PRs hide a ready PR (drafts left out by the search, a listing limit past 100)', async () => {
  const prs: Pr[] = [...Array.from({ length: 100 }, (_, i) => ({ number: i + 1, labels: ['ready for taskcell review'], isDraft: true })), { number: 200, labels: ['ready for taskcell review'] }];
  const { gh: base } = fake(prs);
  const lists: string[][] = [];
  const gh: PrLoopHost['gh'] = async (a) => {
    if (a[0] === 'pr' && a[1] === 'list' && a.includes('--label')) {
      lists.push(a);
      // As GitHub: the search filter first, then the limit.
      const rows = (JSON.parse(await base(a)) as Array<{ isDraft: boolean }>).filter((r) => !(a.includes('--search') && a[a.indexOf('--search') + 1] === 'draft:false' && r.isDraft));
      return JSON.stringify(rows.slice(0, Number(a[a.indexOf('--limit') + 1])));
    }
    return base(a);
  };
  const { h, started } = host(gh);
  await sweepPullRequests(h);
  expect(lists.find((a) => a.includes('ready for taskcell review'))).toEqual(expect.arrayContaining(['--search', 'draft:false']));
  expect(started).toEqual([{ kind: 'review', pr: 200 }]);

  // 100 ready PRs whose heads were already reviewed by this process do not hide a waiting one either.
  const seenPrs: Pr[] = [...Array.from({ length: 100 }, (_, i) => ({ number: i + 1, labels: ['ready for taskcell review'] })), { number: 200, labels: ['ready for taskcell review'] }];
  const second = fake(seenPrs);
  const limited: PrLoopHost['gh'] = async (a) => {
    const out = await second.gh(a);
    return a[0] === 'pr' && a[1] === 'list' && a.includes('--label') ? JSON.stringify((JSON.parse(out) as unknown[]).slice(0, Number(a[a.indexOf('--limit') + 1]))) : out;
  };
  const busy = host(limited, { seen: new Set(Array.from({ length: 100 }, (_, i) => `/r\n#${i + 1}:review@aaa`)) });
  await sweepPullRequests(busy.h);
  expect(busy.started).toEqual([{ kind: 'review', pr: 200 }]);
});

test('resume: an expired marker behind 100 still-waiting parked PRs is resumed (the listing goes past 100)', async () => {
  const waiting = rateLimitedComment(new Date(Date.now() + 3_600_000), 'ready for taskcell review');
  const expired = rateLimitedComment(new Date(Date.now() - 60_000), 'ready for taskcell review');
  const parked = [...Array.from({ length: 100 }, (_, i) => i + 1), 200];
  const calls: string[][] = [];
  const gh = async (a: string[]): Promise<string> => {
    calls.push(a);
    if (a[0] === 'api' && a[1]!.includes('contents')) return '';
    if (a[0] === 'pr' && a[1] === 'list' && a.includes('taskcell:rate-limited')) return JSON.stringify(parked.slice(0, Number(a[a.indexOf('--limit') + 1])).map((number) => ({ number })));
    if (a[0] === 'pr' && a[1] === 'view') {
      const body = a[2] === '200' ? expired : waiting;
      return JSON.stringify({ labels: [{ name: 'taskcell:rate-limited' }], comments: [{ body, author: { login: 'github-actions' }, authorAssociation: 'NONE' }], reviews: [] });
    }
    if (a[0] === 'api' && a[1] === 'user') return 'github-actions[bot]';
    return a[1] === 'edit' ? '' : '[]';
  };
  const { h } = host(gh);
  await sweepPullRequests(h);
  const edits = calls.filter((a) => a[0] === 'pr' && a[1] === 'edit');
  expect(edits.length).toBeGreaterThan(0);
  expect(new Set(edits.map((a) => a[2]))).toEqual(new Set(['200'])); // only the expired one, none of the waiting
  expect(edits.some((a) => a.includes('--add-label') && a.includes('ready for taskcell review'))).toBe(true);
});

test('review: a stale claim left by a failed hand-back (no run, no pending write) gets its trigger back and is then reviewed; a fresh claim is left alone', async () => {
  const old = '2020-01-01T00:00:00Z';
  const prs: Pr[] = [{ number: 5, labels: ['taskcell:reviewing'] }];
  const first = fake(prs, { events: `taskcell:reviewing ${new Date().toISOString()}` });
  const { h, started } = host(first.gh);
  await sweepPullRequests(h);
  expect(started).toEqual([]);
  expect(prs[0]!.labels).toEqual(['taskcell:reviewing']);
  const stale = fake(prs, { events: `taskcell:reviewing ${old}` });
  const second = host(stale.gh);
  await sweepPullRequests(second.h);
  // The trigger went back, and the review sweep of the same pass claims it.
  expect(second.started).toEqual([{ kind: 'review', pr: 5 }]);
  expect(stale.edits()[0]).toEqual(['5', '--repo', 'acme/widgets', '--remove-label', 'taskcell:reviewing', '--add-label', 'ready for taskcell review']);
});

test('review: a stale claim whose escalation decision is still deferred keeps the claim, so no third review starts', async () => {
  const prs: Pr[] = [{ number: 5, labels: ['taskcell:reviewing'] }];
  const stale = fake(prs, { events: 'taskcell:reviewing 2020-01-01T00:00:00Z' });
  // The head lookup keeps failing, so the deferred decision cannot resolve on this tick.
  const gh: PrLoopHost['gh'] = async (a) => { if (a[0] === 'pr' && a[1] === 'view') throw new Error('HTTP 502'); return stale.gh(a); };
  const { h, started } = host(gh, { pending: new Map(), failures: new Map(), deferred: new Map([['acme/widgets#5', { head: 'abc', escalated: true }]]) });
  await sweepPullRequests(h);
  expect(started).toEqual([]);
  expect(stale.edits().some((e) => e.includes('ready for taskcell review'))).toBe(false);
  expect(h.deferred?.has('acme/widgets#5')).toBe(true);
});

test('review: a park whose hand-back writes all failed is reviewed again on the first tick after a hub restart', async () => {
  const prs: Pr[] = [{ number: 5, labels: ['ready for taskcell review'] }];
  const before = new Date(Date.now() - 60_000).toISOString();
  const first = fake(prs, { events: `taskcell:reviewing ${before}` });
  let down = false;
  const gh: PrLoopHost['gh'] = async (a) => { if (down && a[1] === 'edit') throw new Error('HTTP 502'); return first.gh(a); };
  const { h, ends } = host(gh, { pending: new Map(), startedAt: Date.now() - 120_000 });
  await sweepPullRequests(h);
  down = true;
  ends[0]!(new Error('parking PR #5 on the provider limit failed; restoring the review trigger failed too')); await tick();
  expect(prs[0]!.labels).toEqual(['taskcell:reviewing']);
  expect(h.pending?.size).toBe(1);
  // The restart loses the pending replay; the claim predates the new process, so it is recovered at once.
  down = false;
  const second = host(gh, { pending: new Map(), startedAt: Date.now() });
  await sweepPullRequests(second.h);
  expect(second.started).toEqual([{ kind: 'review', pr: 5 }]);
});

test('ci watch: with no user token the hub App runner (appGh) does the watch and writes', async () => {
  const prs: Pr[] = [{ number: 11, labels: [] }];
  const app = fake(prs, { merge: 'DIRTY', actor: 'hub[bot]' });
  const noUser: PrLoopHost['gh'] = async () => { throw new Error('gh: not logged in'); };
  const { h, errors } = host(app.gh, { ciGh: noUser, appLogin: 'hub[bot]', appGh: app.gh });
  await sweepPullRequests(h);
  expect(errors).toEqual([]);
  expect(app.calls.some((a) => a[0] === 'pr' && a[1] === 'comment')).toBe(true);
  expect(app.edits().some((e) => e.includes('needs revision'))).toBe(true);
});
