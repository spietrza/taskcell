import { describe, it, expect, vi, afterEach } from 'vitest';
import { resumeRateLimited } from './resume-rate-limited.js';
import { ciLogTail } from './ci-watch.js';
import { watchCiFailures } from './ci-watch.js';
import { partitionActionableFeedback, ciFailedMarker, revisionMarker } from './pr-feedback.js';
import type { PullRequestFeedback } from './pr-feedback.js';
import type { GhRunner } from '../tasks/github.js';

interface Pr { number: number; headRefName?: string; headRefOid?: string; isDraft?: boolean; isCrossRepository?: boolean; labels?: string[]; checks?: { name: string; bucket: string; link?: string }[] | 'none'; comments?: string[]; outsider?: string[]; merge?: string[]; viewHead?: string; base?: string; labelHead?: string; labelEvents?: string; state?: string }

const FAIL = [{ name: 'test', bucket: 'fail', link: 'https://github.com/o/r/actions/runs/42/job/7' }];

function fake(prs: Pr[], login = 'alice'): { gh: GhRunner; calls: string[][] } {
  const calls: string[][] = [];
  const gh: GhRunner = async (args) => {
    calls.push(args);
    const [a, b] = args;
    const pr = prs.find((p) => String(p.number) === args[2]);
    // Label history: by default the review label was applied once (a cap marker without it is a human's removal).
    // The Slack delivery's dismissal check: no removal of the review label.
    if (a === 'api' && String(args[1]).endsWith('/events') && (args.at(-1) ?? '').includes('"unlabeled"')) return '';
    // The Slack delivery claim (a reaction on the PR): always won here.
    if (a === 'api' && args[1] === '-i') return 'HTTP/2.0 201 Created\n\n{"id":1}';
    if (a === 'api' && String(args[1]).endsWith('/reactions')) return '';
    if (a === 'api' && String(args[1]).endsWith('/events')) return prs.find((p) => String(args[1]).includes(`/issues/${p.number}/`))?.labelEvents ?? 'taskcell:needs-human-review 2030-01-01T00:00:00Z\n';
    const onPr = prs.find((p) => String(args[1]).includes(`/issues/${p.number}/`));
    const idOf = (p: Pr, i: number): number => p.number * 100 + i;
    if (a === 'api' && String(args[1]).endsWith('/comments')) {
      const trusted = (onPr?.comments ?? []).map((body, i) => ({ id: idOf(onPr!, i), body }));
      // The pending-Slack lookup: [id, body] per trusted comment that still owes a message.
      if (args.at(-1)?.includes('contains("<!-- taskcell:handoff")')) return trusted.filter((c) => c.body.includes('<!-- taskcell:handoff-slack ')).map((c) => JSON.stringify([c.id, c.body])).join('\n');
      // When a trusted cap comment (either cap) landed.
      return trusted.some((c) => c.body.includes('<!-- taskcell-ci-watch-cap: ')) ? '2025-01-01T00:00:00Z\n' : '';
    }
    if (a === 'api' && String(args[1]).endsWith('/reviews')) return '';
    if (a === 'api' && args[1] === '-X') {
      for (const p of prs) {
        const i = (p.comments ?? []).findIndex((_b, n) => String(args[3]).endsWith(`/comments/${idOf(p, n)}`));
        if (p.comments !== undefined && i >= 0) p.comments[i] = String(args[5]).slice('body='.length);
      }
      return '{}';
    }
    if (a === 'api') return `${login}\n`;
    if (b === 'list' && args.includes('--label')) return '[]';
    if (a === 'pr' && b === 'list') {
      return JSON.stringify(prs.map((p) => ({ number: p.number, headRefName: p.headRefName ?? 'chore/taskcell-1-x', headRefOid: p.headRefOid ?? 'abcdef1234', isDraft: p.isDraft ?? false, isCrossRepository: p.isCrossRepository ?? false, labels: (p.labels ?? []).map((name) => ({ name })) })));
    }
    if (a === 'pr' && b === 'checks') {
      if (pr?.checks === 'none') throw new Error('no required checks reported on the branch');
      return JSON.stringify(pr?.checks ?? FAIL);
    }
    const withComments = args.includes('comments') || args.includes('headRefOid,comments');
    if (a === 'pr' && b === 'view' && !withComments) {
      const state = pr?.merge && pr.merge.length > 1 ? pr.merge.shift() : (pr?.merge?.[0] ?? 'CLEAN');
      return JSON.stringify({ number: pr?.number, headRefOid: pr?.viewHead ?? pr?.headRefOid ?? 'abcdef1234', baseRefName: pr?.base ?? 'main', mergeStateStatus: state, state: pr?.state ?? 'OPEN', labels: (pr?.labels ?? []).map((name) => ({ name })) });
    }
    // `labelHead`: the head a concurrent revise round pushed by the time the label is written.
    if (a === 'pr' && b === 'view') return JSON.stringify({ headRefOid: pr?.labelHead ?? pr?.viewHead ?? pr?.headRefOid ?? 'abcdef1234', comments: (pr?.comments ?? []).map((body) => ({ body, author: { login: 'alice' }, authorAssociation: 'OWNER' })).concat((pr?.outsider ?? []).map((body) => ({ body, author: { login: 'eve' }, authorAssociation: 'NONE' }))) });
    if (a === 'run') return 'step failed\n<!-- x -->\n```evil```';
    // Writes land on the fake PR, so a later read in the same sweep sees them.
    if (a === 'pr' && b === 'comment' && pr !== undefined) pr.comments = [...(pr.comments ?? []), args[args.indexOf('--body') + 1] ?? ''];
    if (a === 'pr' && b === 'edit' && pr !== undefined && args.includes('--add-label')) pr.labels = [...(pr.labels ?? []), args[args.indexOf('--add-label') + 1] ?? ''];
    if (a === 'pr' && (b === 'comment' || b === 'edit')) return '';
    if (a === 'label' || a === 'api') return '[]';
    throw new Error(`unexpected gh ${args.join(' ')}`);
  };
  return { gh, calls };
}

const writes = (calls: string[][]): string[][] => calls.filter((c) => c[0] === 'pr' && (c[1] === 'comment' || c[1] === 'edit'));
const run = (prs: Pr[], extra: { dryRun?: boolean; ciWatch?: boolean; login?: string } = {}) => {
  const { gh, calls } = fake(prs, extra.login);
  const logs: string[] = [];
  return resumeRateLimited({ repoSlug: 'o/r', gh, log: (l) => logs.push(l), dryRun: extra.dryRun ?? false, sleep: async () => {}, ciWatch: extra.ciWatch ?? true }).then((report) => ({ report, calls, logs }));
};

describe('ci-watch conflicts', () => {
  const bodyOf = (calls: string[][]): string => { const w = writes(calls)[0]; return w?.[w.indexOf('--body') + 1] ?? ''; };
  it('DIRTY gets one conflict comment with a per-head marker and needs revision', async () => {
    const { calls, report } = await run([{ number: 5, merge: ['DIRTY'], checks: [{ name: 'a', bucket: 'pass' }] }]);
    const w = writes(calls);
    expect(w).toHaveLength(2);
    expect(bodyOf(calls)).toMatch(/^## Conflicts with main on abcdef1/);
    expect(bodyOf(calls)).toContain('<!-- taskcell-base-conflict: abcdef1234 -->');
    expect(w[1]).toEqual(['pr', 'edit', '5', '--repo', 'o/r', '--add-label', 'needs revision']);
    expect(report.conflicted).toHaveLength(1);
  });

  it.each(['CLEAN', 'BEHIND'])('%s is left alone', async (m) => {
    expect(writes((await run([{ number: 5, merge: [m], checks: [{ name: 'a', bucket: 'pass' }] }])).calls)).toEqual([]);
  });

  it('retries UNKNOWN, then acts; still UNKNOWN skips', async () => {
    expect(writes((await run([{ number: 5, merge: ['UNKNOWN', 'UNKNOWN', 'DIRTY'] }])).calls)).toHaveLength(2);
    const { calls, logs } = await run([{ number: 5, merge: ['UNKNOWN'], checks: [{ name: 'a', bucket: 'pass' }] }]);
    expect(writes(calls)).toEqual([]);
    expect(logs.some((l) => l.includes('still UNKNOWN'))).toBe(true);
  });

  it('re-adds the label on the same head without a second comment, and stops at two comments', async () => {
    const same = await run([{ number: 5, merge: ['DIRTY'], comments: ['<!-- taskcell-base-conflict: abcdef1234 -->'] }]);
    expect(writes(same.calls)).toEqual([['pr', 'edit', '5', '--repo', 'o/r', '--add-label', 'needs revision']]);
    const two = ['<!-- taskcell-base-conflict: a -->', '<!-- taskcell-base-conflict: b -->'];
    const { calls, logs } = await run([{ number: 5, merge: ['DIRTY'], comments: two, checks: [{ name: 'a', bucket: 'pass' }] }]);
    expect(writes(calls)).toHaveLength(2);
    expect(logs.some((l) => l.includes('left to a human'))).toBe(true);
  });

  it('leaves a PR the reviser handed back to a human alone', async () => {
    expect(writes((await run([{ number: 5, merge: ['DIRTY'], labels: ['taskcell:needs-human-review'], comments: ['<!-- taskcell-base-conflict: abcdef1234 -->'] }])).calls)).toEqual([]);
  });

  it('ignores conflict markers from outsiders when counting', async () => {
    const two = ['<!-- taskcell-base-conflict: a -->', '<!-- taskcell-base-conflict: b -->'];
    expect(writes((await run([{ number: 5, merge: ['DIRTY'], outsider: two, checks: [{ name: 'a', bucket: 'pass' }] }])).calls)).toHaveLength(2);
  });

  it('after the conflict cap is escalated, a red PR gets the CI-failure comment', async () => {
    const two = ['<!-- taskcell-base-conflict: a -->', '<!-- taskcell-base-conflict: b -->', '<!-- taskcell-ci-watch-cap: base -->'];
    const { calls, report } = await run([{ number: 5, merge: ['DIRTY'], comments: two }]);
    expect(bodyOf(calls)).toMatch(/^## CI failed on/);
    expect(report.ciFailed).toHaveLength(1);
  });

  it('a conflict comment that landed without its label is retried even at the cap, and a handled head is left alone', async () => {
    const two = ['<!-- taskcell-base-conflict: a -->', '<!-- taskcell-base-conflict: abcdef1234 -->'];
    expect(writes((await run([{ number: 5, merge: ['DIRTY'], comments: two }])).calls)).toEqual([['pr', 'edit', '5', '--repo', 'o/r', '--add-label', 'needs revision']]);
    // A restored, already-revised SHA that now conflicts: neither a conflict comment nor the label.
    expect(writes((await run([{ number: 5, merge: ['DIRTY'], comments: ['<!-- taskcell-ci-failed: abcdef1234 -->', revisionMarker('abcdef1234')] }])).calls)).toEqual([]);
  });

  it('no label when a revise round moved the head or handled it before the label write', async () => {
    const pending = ['<!-- taskcell-base-conflict: abcdef1234 -->'];
    expect(writes((await run([{ number: 5, merge: ['DIRTY'], comments: pending, labelHead: '9999999abc' }])).calls)).toEqual([]);
    const ci = await run([{ number: 5, comments: ['<!-- taskcell-ci-failed: abcdef1234 -->'], labelHead: '9999999abc' }]);
    expect(writes(ci.calls)).toEqual([]);
    // A fresh comment still lands; only the label waits for the head it was asked on.
    const fresh = await run([{ number: 5, labelHead: '9999999abc' }]);
    expect(writes(fresh.calls).map((c) => c[1])).toEqual(['comment']);
  });

  it('a PR still UNKNOWN gets the CI check', async () => {
    const { calls } = await run([{ number: 5, merge: ['UNKNOWN'] }]);
    expect(bodyOf(calls)).toMatch(/^## CI failed on/);
  });

  it('uses the settled head, and skips when it moved since the list', async () => {
    const moved = await run([{ number: 5, merge: ['DIRTY'], viewHead: '9999999abc' }]);
    expect(writes(moved.calls)).toEqual([]);
  });

  it('escapes the base branch name in the comment', async () => {
    const { calls } = await run([{ number: 5, merge: ['DIRTY'], base: 'x<!-- evil -->`' }]);
    expect(bodyOf(calls)).not.toContain('<!-- evil');
    expect(bodyOf(calls)).not.toContain('x<');
  });

  it('bounds the UNKNOWN re-reads across the sweep', async () => {
    const prs = [1, 2, 3, 4].map((number) => ({ number, merge: ['UNKNOWN'], checks: [{ name: 'a', bucket: 'pass' }] }));
    const { calls } = await run(prs);
    const reads = calls.filter((c) => c[0] === 'pr' && c[1] === 'view' && c.includes('headRefOid,baseRefName,mergeStateStatus'));
    expect(reads).toHaveLength(4 + 6);
  });

  it('conflicting and red gets one round: the conflict first', async () => {
    const { calls, report } = await run([{ number: 5, merge: ['DIRTY'] }]);
    expect(writes(calls)).toHaveLength(2);
    expect(bodyOf(calls)).toMatch(/^## Conflicts with/);
    expect(report.ciFailed).toEqual([]);
  });

  it('dry-run reports conflicted and writes nothing', async () => {
    const dry = await run([{ number: 5, merge: ['DIRTY'] }], { dryRun: true });
    expect(writes(dry.calls)).toEqual([]);
    expect(dry.report.conflicted).toHaveLength(1);
    const off = await run([{ number: 5, merge: ['DIRTY'] }], { ciWatch: false });
    expect(writes(off.calls)).toEqual([]);
    expect(off.report.conflicted).toEqual([]);
  });
});

describe('ci-watch cap escalation', () => {
  const two = ['<!-- taskcell-ci-failed: a -->', '<!-- taskcell-ci-failed: b -->'];
  const summary = '## Revision Summary\n\nRevision commit: abc1234def\n\n<!-- taskcell-revision: fedcba9876 -->';
  it('posts one escalation comment and the review label, never needs revision', async () => {
    const { calls, report } = await run([{ number: 5, comments: [...two, summary] }]);
    const w = writes(calls);
    expect(w).toHaveLength(2);
    const body = w[0]?.[w[0].indexOf('--body') + 1] ?? '';
    expect(body).toContain('- test: https://github.com/o/r/actions/runs/42/job/7');
    expect(body).toContain('revision commit abc1234');
    expect(body).toContain('<!-- taskcell-ci-watch-cap: ci -->');
    expect(body.toLowerCase()).not.toContain('conflict');
    expect(w[1]).toEqual(['pr', 'edit', '5', '--repo', 'o/r', '--add-label', 'taskcell:needs-human-review']);
    expect(report.escalated).toHaveLength(1);
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });
  it('pings the maintainer once and sends one Slack message; a second tick is silent', async () => {
    vi.stubEnv('TASKCELL_MAINTAINER', 'boss');
    vi.stubEnv('TASKCELL_SLACK_WEBHOOK_URL', 'https://hooks.example/x');
    const fetchMock = vi.fn(async () => new Response('ok'));
    vi.stubGlobal('fetch', fetchMock);
    const first = await run([{ number: 5, comments: [...two, summary] }]);
    const body = writes(first.calls)[0]?.[writes(first.calls)[0]!.indexOf('--body') + 1] ?? '';
    expect(body).toContain('@boss');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const sent = JSON.parse(String((fetchMock.mock.calls[0] as unknown as [string, { body: string }])[1].body)) as { text: string };
    expect(sent.text).toContain('https://github.com/o/r/pull/5');
    expect(sent.text).toContain('CI watch cap');
    // Later sweep (comment exists, label removed by a human): nothing posted, nothing sent.
    const next = await run([{ number: 5, comments: [...two, '<!-- taskcell-ci-watch-cap: ci -->'] }]);
    expect(writes(next.calls)).toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  it('a rate-limited Slack delivery is retried without a second mention', async () => {
    vi.stubEnv('TASKCELL_SLACK_WEBHOOK_URL', 'https://hooks.example/x');
    const fetchMock = vi.fn(async () => new Response('no', { status: 500 }));
    fetchMock.mockImplementationOnce(async () => new Response('rate_limited', { status: 429 }));
    fetchMock.mockImplementationOnce(async () => new Response('ok'));
    vi.stubGlobal('fetch', fetchMock);
    const { calls } = await run([{ number: 5, comments: [...two, summary] }]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(writes(calls).filter((c) => c[1] === 'comment')).toHaveLength(1);
  });
  it('a PR closed between the list and the hand-off gets no comment, label or Slack message', async () => {
    vi.stubEnv('TASKCELL_SLACK_WEBHOOK_URL', 'https://hooks.example/x');
    const fetchMock = vi.fn(async () => new Response('ok'));
    vi.stubGlobal('fetch', fetchMock);
    const { calls, report } = await run([{ number: 5, comments: [...two, summary], state: 'CLOSED' }]);
    expect(writes(calls)).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(report.escalated).toEqual([]);
  });
  it('both caps reached and the base-cap hand-off cleared by a human: no CI-cap hand-off, no ping', async () => {
    vi.stubEnv('TASKCELL_SLACK_WEBHOOK_URL', 'https://hooks.example/x');
    const fetchMock = vi.fn(async () => new Response('ok'));
    vi.stubGlobal('fetch', fetchMock);
    const both = [...two, '<!-- taskcell-base-conflict: a -->', '<!-- taskcell-base-conflict: b -->', '<!-- taskcell-ci-watch-cap: base -->'];
    const { calls, report } = await run([{ number: 5, merge: ['DIRTY'], comments: both }]);
    expect(writes(calls)).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(report.escalated).toEqual([]);
    // A later sweep after the conflict cleared (CLEAN, CI cap still reached): still no second hand-off.
    const clean = await run([{ number: 5, merge: ['CLEAN'], comments: both }]);
    expect(writes(clean.calls)).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(clean.report.escalated).toEqual([]);
  });
  it('an unreadable comment history posts no cap comment, mention or Slack message', async () => {
    vi.stubEnv('TASKCELL_SLACK_WEBHOOK_URL', 'https://hooks.example/x');
    const fetchMock = vi.fn(async () => new Response('ok'));
    vi.stubGlobal('fetch', fetchMock);
    const { gh: inner, calls } = fake([{ number: 5, comments: [...two, '<!-- taskcell-ci-watch-cap: ci -->'] }]);
    const gh: GhRunner = async (args) => {
      if (args[0] === 'api' && String(args[1]).endsWith('/issues/5/comments')) throw new Error('HTTP 502');
      return inner(args);
    };
    const report = await resumeRateLimited({ repoSlug: 'o/r', gh, log: () => {}, dryRun: false, sleep: async () => {}, ciWatch: true });
    expect(writes(calls)).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(report.failed).toEqual(['o/r#5']);
  });
  it('a Slack outage outlasting the in-run retries is delivered by a later sweep, once, without a second mention', async () => {
    vi.stubEnv('TASKCELL_SLACK_WEBHOOK_URL', 'https://hooks.example/x');
    const down = vi.fn(async (): Promise<Response> => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); });
    vi.stubGlobal('fetch', down);
    const pr: Pr = { number: 5, comments: [...two, summary] };
    const { gh, calls } = fake([pr]);
    const sweep = (): Promise<unknown> => resumeRateLimited({ repoSlug: 'o/r', gh, log: () => {}, dryRun: false, sleep: async () => {}, ciWatch: true });
    await sweep();
    expect(down).toHaveBeenCalledTimes(3);
    expect(pr.labels).toEqual(['taskcell:needs-human-review']);
    expect(pr.comments?.at(-1)).toContain('<!-- taskcell:handoff-slack ');
    // The outage ends: the next sweep (PR still handed off) sends the owed message; the one after sends nothing.
    const up = vi.fn(async () => new Response('ok'));
    vi.stubGlobal('fetch', up);
    await sweep();
    await sweep();
    expect(up).toHaveBeenCalledTimes(1);
    expect(pr.comments?.at(-1)).not.toContain('<!-- taskcell:handoff-slack ');
    expect(writes(calls).filter((c) => c[1] === 'comment')).toHaveLength(1);
  });
  /**
   * Sweeps under `alice` and, with `second`, another writer: PR reactions as on GitHub (one per user and kind, a second add
   * returns the first with 200). The first sweep's cap lookup reads, then stalls until `open()`, before it writes anything.
   */
  function lockedSweeps(second: string) {
    const pr: Pr = { number: 5, comments: [...two, summary] };
    const { gh: inner, calls } = fake([pr]);
    const reactions: { id: number; user: string; content: string; at: string }[] = [];
    let next = 1;
    let open!: () => void;
    let gate: Promise<void> | undefined = new Promise((resolve) => { open = resolve; });
    let lookups = 0;
    const as = (user: string): GhRunner => async (args) => {
      if (args[0] === 'api' && String(args[1]).endsWith('/permission')) return 'write';
      if (args[0] === 'api' && args[1] === '-i') {
        const content = String(args.at(-1)).slice('content='.length);
        const mine = reactions.find((r) => r.user === user && r.content === content);
        const r = mine ?? { id: next++, user, content, at: new Date().toISOString() };
        if (mine === undefined) reactions.push(r);
        return `HTTP/2.0 ${mine === undefined ? '201 Created' : '200 OK'}\n\n${JSON.stringify({ id: r.id, user: { login: user, type: 'User' }, created_at: r.at })}`;
      }
      if (args[0] === 'api' && String(args[1]).endsWith('/reactions')) {
        const content = /\.content == "(\w+)"/.exec(String(args.at(-1)))?.[1];
        return reactions.filter((r) => r.content === content).map((r) => JSON.stringify([r.id, r.user, 'User', r.at])).join('\n');
      }
      if (args[0] === 'api' && args[1] === '-X' && args[2] === 'DELETE') {
        const i = reactions.findIndex((r) => String(args[3]).endsWith(`/reactions/${r.id}`) && r.user === user);
        if (i >= 0) reactions.splice(i, 1);
        return '';
      }
      if (args[0] === 'api' && String(args[1]).endsWith('/issues/5/comments') && String(args.at(-1)).includes('taskcell-ci-watch-cap')) {
        lookups += 1;
        const out = await inner(args);
        const g = gate;
        gate = undefined;
        if (g !== undefined) await g;
        return out;
      }
      return inner(args);
    };
    const sweep = (user: string): Promise<unknown> => resumeRateLimited({ repoSlug: 'o/r', gh: as(user), log: () => {}, dryRun: false, sleep: async () => {}, ciWatch: true });
    return { calls, reactions, open: () => open(), lookups: () => lookups, first: () => sweep('alice'), second: () => sweep(second) };
  }
  it.each([['the same identity', 'alice'], ['two different writers', 'bob']])('two overlapping sweeps (%s) hand the PR off once: the second does not reach the cap lookup while the first holds the lock', async (_n, second) => {
    const s = lockedSweeps(second);
    const first = s.first();
    await vi.waitFor(() => expect(s.lookups()).toBe(1));
    await s.second();
    s.open();
    await first;
    expect(s.lookups()).toBe(1);
    expect(writes(s.calls).filter((c) => c[1] === 'comment')).toHaveLength(1);
    expect(s.reactions).toEqual([]);
  });
  it('a sweep whose cap lookup stalled past its lock lease posts nothing after another sweep took over', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const s = lockedSweeps('bob');
      const first = s.first();
      await vi.waitFor(() => expect(s.lookups()).toBe(1));
      // The first sweep read "no cap comment", then stalled; its lock goes stale and another sweep hands the PR off.
      vi.setSystemTime(Date.now() + 11 * 60_000);
      await s.second();
      expect(writes(s.calls).filter((c) => c[1] === 'comment')).toHaveLength(1);
      s.open();
      await first;
      expect(writes(s.calls).filter((c) => c[1] === 'comment')).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
  it('a failed review-label write after the cap comment is retried on the next tick, without a second comment', async () => {
    const { gh: inner, calls } = fake([{ number: 5, comments: [...two, summary] }]);
    const gh: GhRunner = async (args) => {
      if (args[1] === 'edit' && args.includes('taskcell:needs-human-review')) throw new Error('HTTP 502');
      return inner(args);
    };
    const report = await resumeRateLimited({ repoSlug: 'o/r', gh, log: () => {}, dryRun: false, sleep: async () => {}, ciWatch: true });
    expect(writes(calls).filter((c) => c[1] === 'comment')).toHaveLength(1);
    expect(report.failed).toHaveLength(1);
    // Next tick: the marker is there but the label was never applied (no labeled event), so only the label is written.
    const next = await run([{ number: 5, comments: [...two, '<!-- taskcell-ci-watch-cap: ci -->'], labelEvents: '' }]);
    expect(writes(next.calls)).toEqual([['pr', 'edit', '5', '--repo', 'o/r', '--add-label', 'taskcell:needs-human-review']]);
    // An earlier hand-back's add (cleared by a maintainer) predates the cap comment: it is not this hand-off's label.
    const earlier = await run([{ number: 5, comments: [...two, '<!-- taskcell-ci-watch-cap: ci -->'], labelEvents: 'taskcell:needs-human-review 2020-01-01T00:00:00Z\n' }]);
    expect(writes(earlier.calls)).toEqual([['pr', 'edit', '5', '--repo', 'o/r', '--add-label', 'taskcell:needs-human-review']]);
    // The cut-off comes from a trusted cap comment only: an outsider's later copy of the marker cannot move it.
    const query = earlier.calls.find((c) => c[0] === 'api' && String(c[1]).endsWith('/comments'))?.at(-1) ?? '';
    expect(query).toContain('author_association');
    expect(query).toContain('"OWNER", "MEMBER", "COLLABORATOR"');
  });
  it('posts nothing on a second tick, and dry-run writes nothing', async () => {
    // A cap comment whose label was applied and is now gone is a human's removal: the label is not put back.
    expect(writes((await run([{ number: 5, comments: [...two, '<!-- taskcell-ci-watch-cap: ci -->'] }])).calls)).toEqual([]);
    const dry = await run([{ number: 5, comments: two }], { dryRun: true });
    expect(dry.report.ciFailed).toEqual([]);
    expect(writes(dry.calls)).toEqual([]);
    expect(dry.report.escalated).toHaveLength(1);
  });
  it('escalates a conflict cap once', async () => {
    const c = ['<!-- taskcell-base-conflict: a -->', '<!-- taskcell-base-conflict: b -->'];
    const { calls } = await run([{ number: 5, merge: ['DIRTY'], checks: [{ name: 'a', bucket: 'pass' }], comments: c }]);
    const w = writes(calls);
    expect(w).toHaveLength(2);
    expect(w[0]?.[w[0].indexOf('--body') + 1]).toContain('<!-- taskcell-ci-watch-cap: base -->');
  });
});

describe('ci-watch', () => {
  it('comments once and adds needs revision', async () => {
    const { calls, report } = await run([{ number: 5 }]);
    const w = writes(calls);
    expect(w).toHaveLength(2);
    expect(w[0]).toContain('--body');
    const body = w[0]?.[w[0].indexOf('--body') + 1] ?? '';
    expect(body).toMatch(/^## CI failed on abcdef1/);
    expect(body).toContain('- test: https://github.com/o/r/actions/runs/42/job/7');
    expect(body).toContain('<!-- taskcell-ci-failed: abcdef1234 -->');
    expect(body).toContain('<\\!-- x -->');
    expect(w[1]).toEqual(['pr', 'edit', '5', '--repo', 'o/r', '--add-label', 'needs revision']);
    expect(report.ciFailed).toHaveLength(1);
  });

  it('a failure beside a cancelled check still comments, naming only the failure', async () => {
    const { calls } = await run([{ number: 5, checks: [...FAIL, { name: 'zz-cancelled', bucket: 'cancel' }] }]);
    const w = writes(calls);
    expect(w).toHaveLength(2);
    expect(w[0]?.[w[0].indexOf('--body') + 1]).not.toContain('zz-cancelled');
  });

  it('does not repeat on the same head, and stops at two comments', async () => {
    // The comment exists but the label does not (its write failed last tick): only the label is retried, unless the reviser handled the head.
    expect(writes((await run([{ number: 5, comments: ['<!-- taskcell-ci-failed: abcdef1234 -->'] }])).calls)).toEqual([['pr', 'edit', '5', '--repo', 'o/r', '--add-label', 'needs revision']]);
    expect(writes((await run([{ number: 5, comments: ['<!-- taskcell-ci-failed: abcdef1234 -->', revisionMarker('abcdef1234')] }])).calls)).toEqual([]);
    const two = ['<!-- taskcell-ci-failed: a -->', '<!-- taskcell-ci-failed: b -->'];
    expect(writes((await run([{ number: 5, comments: [...two, '<!-- taskcell-ci-watch-cap: ci -->'] }])).calls)).toEqual([]);
    // The second comment landed on this head but its label write failed: retried, not escalated.
    expect(writes((await run([{ number: 5, comments: ['<!-- taskcell-ci-failed: a -->', '<!-- taskcell-ci-failed: abcdef1234 -->'] }])).calls)).toEqual([['pr', 'edit', '5', '--repo', 'o/r', '--add-label', 'needs revision']]);
    expect(writes((await run([{ number: 5, comments: [two[0] ?? ''] }])).calls)).toHaveLength(2);
  });

  const quiet: [string, Pr][] = [
    ['pending checks', { number: 1, checks: [...FAIL, { name: 'b', bucket: 'pending' }] }],
    ['passing checks', { number: 1, checks: [{ name: 'a', bucket: 'pass' }] }],
    ['cancelled checks', { number: 1, checks: [{ name: 'a', bucket: 'cancel' }] }],
    ['skipped and cancelled checks', { number: 1, checks: [{ name: 'a', bucket: 'skipping' }, { name: 'b', bucket: 'cancel' }] }],
    ['no required checks', { number: 1, checks: 'none' }],
    ['a draft', { number: 1, isDraft: true }],
    ['a fork PR', { number: 1, isCrossRepository: true }],
    ['a non-factory branch', { number: 1, headRefName: 'feat/1' }],
    ...['needs revision', 'taskcell:revising', 'vanguard:reviewing', 'vanguard:running', 'Taskcell:Reviewing', 'Needs Revision', 'TASKCELL:RATE-LIMITED', 'taskcell:rate-limited'].map((l): [string, Pr] => [`label ${l}`, { number: 1, labels: [l] }]),
  ];
  it.each(quiet)('leaves %s alone', async (_n, pr) => {
    expect(writes((await run([pr])).calls)).toEqual([]);
  });

  it('skips the step with a bot token', async () => {
    const { calls, logs } = await run([{ number: 5 }], { login: 'github-actions[bot]' });
    expect(writes(calls)).toEqual([]);
    expect(calls.some((c) => c.includes('headRefOid') || c.some((a) => a.includes('headRefOid')))).toBe(false);
    expect(logs.filter((l) => l.includes('needs a user token'))).toHaveLength(1);
  });

  it('dry-run writes nothing and reports; --no-ci-watch skips', async () => {
    const dry = await run([{ number: 5 }], { dryRun: true });
    expect(writes(dry.calls)).toEqual([]);
    expect(dry.report.ciFailed).toHaveLength(1);
    const off = await run([{ number: 5 }], { ciWatch: false });
    expect(off.calls.some((c) => c[0] === 'api')).toBe(false);
    expect(off.report.ciFailed).toEqual([]);
  });

  it('escapes comment openers and fences, and caps lines and characters', () => {
    const out = ciLogTail('<!-- a -->\n```\n' + 'x\n'.repeat(200));
    expect(out).not.toContain('<!--');
    expect(out).not.toContain('```');
    expect(out.split('\n').length).toBeLessThanOrEqual(80);
    expect(ciLogTail('y'.repeat(20000)).length).toBe(8000);
  });

  it('drops a partial first line after slicing the tail', () => {
    const out = ciLogTail('```\n' + ('a'.repeat(149) + '\n').repeat(100));
    expect(out.length).toBeLessThanOrEqual(8000);
    expect(out.split('\n').filter(Boolean).every((l) => l === 'a'.repeat(149))).toBe(true);
  });
});

describe('ci-watch as the hub App', () => {
  const report = () => ({ ciFailed: [] as string[], conflicted: [] as string[], escalated: [] as string[], failed: [] as string[] });
  const watch = async (prs: Pr[], opts: { fail?: (args: string[]) => boolean } = {}) => {
    const user = fake(prs).gh;
    const app = fake(prs);
    const appGh: GhRunner = async (args) => { if (opts.fail?.(args)) throw new Error('boom'); return app.gh(args); };
    const noUser: GhRunner = async (args) => { if (args[0] === 'api') throw new Error('no token'); return user(args); };
    const r = report();
    await watchCiFailures({ repoSlug: 'o/r', dryRun: false, gh: noUser, app: { gh: appGh, login: 'hub[bot]' }, log: () => undefined, report: r, sleep: async () => {} });
    return { r, calls: app.calls };
  };

  it('runs with only the App and writes through its runner', async () => {
    const { r, calls } = await watch([{ number: 5 }]);
    expect(writes(calls)).toHaveLength(2);
    expect(r.ciFailed).toHaveLength(1);
  });

  it('the revise admits the App\'s CI note, and no other bot', () => {
    const item = (author: string, body: string, authorIsBot = true) => ({ source: 'comment' as const, author, authorIsBot, authorAssociation: 'NONE', body, createdAt: '2026-01-02T00:00:00Z', isResolved: false });
    const fb = { headRefOid: 'abcdef1234', headCommittedDate: '2026-01-01T00:00:00Z', isDraft: false, threads: [], items: [item('hub[bot]', ciFailedMarker('abcdef1234')), item('other[bot]', ciFailedMarker('abcdef1234')), item('hub[bot]', 'chatty'), item('hub', ciFailedMarker('abcdef1234'), false)] } as unknown as PullRequestFeedback;
    const { actionable } = partitionActionableFeedback(fb, { headRefOid: 'abcdef1234', ciApp: 'hub[bot]' });
    // The human `hub` (no Bot account type) is not the App, whatever its login says.
    expect(actionable.map((i) => i.author)).toEqual(['hub[bot]']);
    expect(partitionActionableFeedback(fb, { headRefOid: 'abcdef1234' }).actionable).toEqual([]);
  });

  it('reports a failed label write and a failed comment write, retried on the next tick', async () => {
    const label = await watch([{ number: 5 }], { fail: (a) => a[1] === 'edit' });
    expect(label.r.failed).toEqual(['o/r#5']);
    const comment = await watch([{ number: 5 }], { fail: (a) => a[1] === 'comment' });
    expect(comment.r.failed).toEqual(['o/r#5']);
    expect(writes(comment.calls).filter((c) => c[1] === 'edit')).toEqual([]);
  });

  it('reports unreadable PR and checks', async () => {
    expect((await watch([{ number: 5 }], { fail: (a) => a[0] === 'pr' && a[1] === 'view' && a.includes('headRefOid,baseRefName,mergeStateStatus') })).r.failed).toEqual(['o/r#5']);
    expect((await watch([{ number: 5 }], { fail: (a) => a[1] === 'checks' })).r.failed).toEqual(['o/r#5']);
  });

  it('creates needs revision when the repo lacks it', async () => {
    const { calls } = await watch([{ number: 5 }]);
    expect(calls.some((c) => c[0] === 'label' && c[1] === 'create' && c[2] === 'needs revision')).toBe(true);
  });
});
