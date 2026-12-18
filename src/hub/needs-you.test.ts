import { describe, it, expect, vi } from 'vitest';
import { ensureLabel, listNeedsYou, mergeNeedsYou, replyNeedsYou, NEEDS_REVISION_LABEL } from './needs-you.js';
import { DEFAULT_GITHUB_AGENT_LABEL, DEFAULT_GITHUB_NEEDS_INFO_LABEL } from '../core/labels.js';
import type { GhRunner } from '../tasks/github.js';
import { clarifyMessage } from '../runners/watch-shared.js';
import { needsYouCaption } from '../needs-you-caption.js';

interface StubComment {
  author: { login: string };
  body: string;
}

interface StubResponses {
  issueList?: unknown;
  prList?: unknown;
  issueView?: unknown;
  prView?: unknown;
  /** `gh api user` — the login the hub acts as. */
  user?: string;
  /** `<kind>#<number>` -> the comments `gh <kind> view --json comments` returns. */
  comments?: Record<string, StubComment[]>;
}

function stubGh(responses: StubResponses, calls: string[][] = []): GhRunner {
  return async (args: string[]): Promise<string> => {
    calls.push(args);
    if (args[0] === 'api' && args[1] === 'user') return `${responses.user ?? 'vanguard-bot'}\n`;
    if (args[0] === 'issue' && args[1] === 'list') return JSON.stringify(responses.issueList ?? []);
    if (args[0] === 'pr' && args[1] === 'list') return JSON.stringify(responses.prList ?? []);
    if ((args[0] === 'issue' || args[0] === 'pr') && args[1] === 'view') {
      if (args.at(-1)?.startsWith('comments')) return JSON.stringify({ comments: responses.comments?.[`${args[0]}#${args[2]}`] ?? [] });
      return JSON.stringify((args[0] === 'issue' ? responses.issueView : responses.prView) ?? {});
    }
    return '';
  };
}

describe('listNeedsYou', () => {
  it('lists an issue at needs info with its last factory comment redacted, verbatim otherwise', async () => {
    const calls: string[][] = [];
    const gh = stubGh(
      {
        issueList: [
          {
            number: 7,
            title: 'Vague ask',
            url: 'https://github.com/o/r/issues/7',
            labels: [{ name: DEFAULT_GITHUB_NEEDS_INFO_LABEL }],
          },
        ],
        prList: [],
        user: 'vanguard-bot',
        comments: {
          'issue#7': [
            { author: { login: 'alice' }, body: 'please help' },
            { author: { login: 'vanguard-bot' }, body: 'What repo does <this> affect? sk-ANTHROPIC1234567890ABCDEFGHIJKLMNOPQR' },
          ],
        },
      },
      calls,
    );
    const items = await listNeedsYou('o/r', gh);
    expect(items).toHaveLength(1);
    expect(items[0]?.id).toBe('o/r#7');
    expect(items[0]?.kind).toBe('issue');
    expect(items[0]?.reason).toBe(DEFAULT_GITHUB_NEEDS_INFO_LABEL);
    expect(items[0]?.url).toBe('https://github.com/o/r/issues/7');
    expect(items[0]?.lastComment?.author).toBe('vanguard-bot');
    // Verbatim: the UI renders it as text, so no HTML-escaping here…
    expect(items[0]?.lastComment?.body).toContain('<this>');
    // …and a secret-shaped token redacted.
    expect(items[0]?.lastComment?.body).not.toContain('sk-ANTHROPIC1234567890ABCDEFGHIJKLMNOPQR');
    // Both lists carry an explicit `-L`, and neither asks for comments.
    for (const list of calls.filter((c) => c[1] === 'list')) {
      expect(list).toContain('-L');
      expect(list.at(-1)).not.toContain('comments');
    }
  });

  it('reports the target branch: a PR\'s base, an issue\'s taskcell:base= label', async () => {
    const gh = stubGh({
      issueList: [{ number: 1, title: 'I', url: 'u1', labels: [{ name: 'needs info' }, { name: 'taskcell:base=uat' }] }],
      prList: [{ number: 2, title: 'P', url: 'u2', labels: [{ name: 'taskcell:needs-human-review' }], baseRefName: 'dev' }],
    });
    const items = await listNeedsYou('o/r', gh);
    expect(items.map((i) => [i.number, i.baseBranch])).toEqual([[1, 'uat'], [2, 'dev']]);
  });

  it('lists a PR at taskcell:needs-human-review, taskcell:verify-failed, or with changes requested', async () => {
    const gh = stubGh({
      issueList: [],
      prList: [
        { number: 1, title: 'A', url: 'u1', labels: [{ name: 'taskcell:needs-human-review' }] },
        { number: 2, title: 'B', url: 'u2', labels: [{ name: 'taskcell:verify-failed' }] },
        { number: 3, title: 'C', url: 'u3', labels: [], reviewDecision: 'CHANGES_REQUESTED' },
        { number: 4, title: 'D', url: 'u4', labels: [], reviewDecision: 'APPROVED' },
        // Already handed back to the factory (a reply added `needs revision`): not waiting on a human.
        { number: 5, title: 'E', url: 'u5', labels: [{ name: 'taskcell:needs-human-review' }, { name: NEEDS_REVISION_LABEL }] },
      ],
    });
    const items = await listNeedsYou('o/r', gh);
    expect(items.map((i) => i.number)).toEqual([1, 2, 3]);
    expect(items.map((i) => i.reason)).toEqual(['taskcell:needs-human-review', 'taskcell:verify-failed', 'changes requested']);
    expect(items.every((i) => i.kind === 'pr')).toBe(true);
  });

  it('passes on only an https url (else empty, so the UI renders no link)', async () => {
    const gh = stubGh({
      issueList: [],
      prList: [
        { number: 1, title: 'A', url: 'https://github.com/o/r/pull/1', labels: [{ name: 'taskcell:needs-human-review' }] },
        { number: 2, title: 'B', url: 'javascript:alert(1)', labels: [{ name: 'taskcell:needs-human-review' }] },
      ],
    });
    const items = await listNeedsYou('o/r', gh);
    expect(items.map((i) => i.url)).toEqual(['https://github.com/o/r/pull/1', '']);
  });

  it('fetches comments for the waiting items only', async () => {
    const calls: string[][] = [];
    const gh = stubGh(
      {
        issueList: [],
        prList: [
          { number: 3, title: 'C', url: 'u3', labels: [], reviewDecision: 'CHANGES_REQUESTED' },
          { number: 4, title: 'D', url: 'u4', labels: [], reviewDecision: 'APPROVED' },
        ],
      },
      calls,
    );
    await listNeedsYou('o/r', gh);
    const commentFetches = calls.filter((c) => c[1] === 'view' && c.at(-1)?.startsWith('comments'));
    expect(commentFetches.map((c) => c[2])).toEqual(['3']);
  });

  it('makes no gh call beyond the lists when nothing waits, and filters every list server-side', async () => {
    const calls: string[][] = [];
    await listNeedsYou('o/r', stubGh({ issueList: [], prList: [] }, calls));
    expect(calls.map((c) => c.slice(0, 2))).toEqual([
      ['issue', 'list'],
      ['issue', 'list'],
      ['issue', 'list'],
      ['pr', 'list'],
      ['pr', 'list'],
      ['pr', 'list'],
      ['pr', 'list'],
    ]);
    // `-L` must cap waiting items only: no list may fetch unrelated open PRs.
    for (const list of calls) expect(list.some((arg) => arg === '--label' || arg === '--search')).toBe(true);
  });

  it('bounds the concurrent and the total comment fetches', async () => {
    let fetches = 0;
    let inFlight = 0;
    let peak = 0;
    const base = stubGh({
      issueList: [],
      prList: Array.from({ length: 35 }, (_, i) => ({ number: i + 1, title: 't', url: 'u', labels: [], reviewDecision: 'CHANGES_REQUESTED' })),
    });
    const gh: GhRunner = async (args) => {
      if (args[1] !== 'view') return base(args);
      fetches += 1;
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 1));
      inFlight -= 1;
      return base(args);
    };
    expect(await listNeedsYou('o/r', gh)).toHaveLength(35);
    expect(peak).toBeLessThanOrEqual(4);
    expect(fetches).toBe(30);
  });

  it("marks an issue too vague when the factory's last comment is triage's notice, a question otherwise", async () => {
    const issue = (number: number): unknown => ({ number, title: 'A', url: 'u', labels: [{ name: DEFAULT_GITHUB_NEEDS_INFO_LABEL }] });
    const gh = stubGh({
      issueList: [issue(1), issue(2), issue(3), issue(4)],
      prList: [],
      comments: {
        'issue#1': [{ author: { login: 'vanguard-bot' }, body: clarifyMessage('spec') }],
        'issue#2': [{ author: { login: 'vanguard-bot' }, body: clarifyMessage('agent') }],
        'issue#3': [{ author: { login: 'vanguard-bot' }, body: 'Which endpoint should this call?' }],
        'issue#4': [{ author: { login: 'alice' }, body: clarifyMessage('spec') }], // not the factory: no record
      },
    });
    expect((await listNeedsYou('o/r', gh)).map((i) => i.ask)).toEqual(['too-vague', 'too-vague', 'question', 'question']);
  });

  it('omits lastComment when the factory never commented', async () => {
    const gh = stubGh({
      issueList: [{ number: 1, title: 'A', url: 'u', labels: [{ name: DEFAULT_GITHUB_NEEDS_INFO_LABEL }] }],
      prList: [],
      comments: { 'issue#1': [{ author: { login: 'alice' }, body: 'hi' }] },
    });
    const items = await listNeedsYou('o/r', gh);
    expect(items[0]?.lastComment).toBeUndefined();
  });

  it('treats another bot as a stranger, not as the factory asking (Dependabot/Renovate)', async () => {
    const gh = stubGh({
      issueList: [{ number: 1, title: 'A', url: 'u', labels: [{ name: DEFAULT_GITHUB_NEEDS_INFO_LABEL }] }],
      prList: [],
      user: 'octo-maintainer',
      comments: { 'issue#1': [{ author: { login: 'dependabot[bot]' }, body: 'bumping a dep' }] },
    });
    expect((await listNeedsYou('o/r', gh))[0]?.lastComment).toBeUndefined();
  });

  it('recognizes the gh user, the CI identity and a configured bot login as the factory', async () => {
    const responses: StubResponses = {
      issueList: [
        { number: 1, title: 'A', url: 'u', labels: [{ name: DEFAULT_GITHUB_NEEDS_INFO_LABEL }] },
        { number: 2, title: 'B', url: 'u', labels: [{ name: DEFAULT_GITHUB_NEEDS_INFO_LABEL }] },
        { number: 3, title: 'C', url: 'u', labels: [{ name: DEFAULT_GITHUB_NEEDS_INFO_LABEL }] },
      ],
      prList: [],
      user: 'octo-maintainer',
      comments: {
        'issue#1': [{ author: { login: 'octo-maintainer' }, body: 'which browser?' }],
        'issue#2': [{ author: { login: 'github-actions[bot]' }, body: 'which browser?' }],
        'issue#3': [{ author: { login: 'acme-vanguard[bot]' }, body: 'which browser?' }],
      },
    };
    const items = await listNeedsYou('o/r', stubGh(responses), { botLogins: ['acme-vanguard[bot]'] });
    expect(items.map((i) => i.lastComment?.author)).toEqual(['octo-maintainer', 'github-actions[bot]', 'acme-vanguard[bot]']);
  });

  it('rejects a slug that is not owner/repo', async () => {
    await expect(listNeedsYou('--repo=evil', stubGh({}))).rejects.toThrow(/Invalid repo slug/);
    await expect(listNeedsYou('-L/x', stubGh({}))).rejects.toThrow(/Invalid repo slug/);
  });

  it('keeps an item whose comment fetch fails, without its lastComment', async () => {
    const base = stubGh({
      issueList: [],
      prList: [
        { number: 1, title: 'A', url: 'u1', labels: [], reviewDecision: 'CHANGES_REQUESTED' },
        { number: 2, title: 'B', url: 'u2', labels: [], reviewDecision: 'CHANGES_REQUESTED' },
      ],
      comments: { 'pr#2': [{ author: { login: 'vanguard-bot' }, body: 'why?' }] },
    });
    const gh: GhRunner = async (args) => {
      if (args[1] === 'view' && args[2] === '1') throw new Error('HTTP 502');
      return base(args);
    };
    const items = await listNeedsYou('o/r', gh);
    expect(items.map((i) => i.number)).toEqual([1, 2]);
    expect(items[0]?.lastComment).toBeUndefined();
    expect(items[1]?.lastComment?.body).toBe('why?');
  });
});

describe('replyNeedsYou', () => {
  it('on a needs-info issue: posts the comment and swaps the label to ready for agent', async () => {
    const calls: string[][] = [];
    const gh = stubGh({ issueView: { state: 'OPEN', labels: [{ name: DEFAULT_GITHUB_NEEDS_INFO_LABEL }] } }, calls);
    await replyNeedsYou('o/r', 'o/r#7', 'issue', 'here is the missing context', gh);

    const comment = calls.find((c) => c[0] === 'issue' && c[1] === 'comment');
    expect(comment).toBeDefined();
    expect(comment).toEqual(['issue', 'comment', '7', '--repo', 'o/r', '--body', 'here is the missing context']);

    const edit = calls.find((c) => c[0] === 'issue' && c[1] === 'edit');
    expect(edit).toEqual([
      'issue',
      'edit',
      '7',
      '--repo',
      'o/r',
      '--remove-label',
      DEFAULT_GITHUB_NEEDS_INFO_LABEL,
      '--add-label',
      DEFAULT_GITHUB_AGENT_LABEL,
    ]);

    // The comment must be posted before the label swap (the ticket's own ordering).
    expect(calls.indexOf(comment!)).toBeLessThan(calls.indexOf(edit!));
  });

  it('on a waiting PR: posts the comment and adds needs revision', async () => {
    const calls: string[][] = [];
    const gh = stubGh({ prView: { state: 'OPEN', labels: [{ name: 'taskcell:needs-human-review' }] } }, calls);
    await replyNeedsYou('o/r', 'o/r#9', 'pr', 'pushed a fix', gh);

    const comment = calls.find((c) => c[0] === 'pr' && c[1] === 'comment');
    expect(comment).toEqual(['pr', 'comment', '9', '--repo', 'o/r', '--body', 'pushed a fix']);

    const edit = calls.find((c) => c[0] === 'pr' && c[1] === 'edit');
    expect(edit).toEqual(['pr', 'edit', '9', '--repo', 'o/r', '--add-label', NEEDS_REVISION_LABEL]);
  });

  it('on an item in no actionable state: makes no label change and throws', async () => {
    const calls: string[][] = [];
    const gh = stubGh(
      { issueView: { state: 'OPEN', labels: [] } }, // no longer "needs info"
      calls,
    );
    await expect(replyNeedsYou('o/r', 'o/r#7', 'issue', 'too late', gh)).rejects.toThrow(/not waiting/);
    expect(calls.some((c) => c[0] === 'issue' && c[1] === 'comment')).toBe(false);
    expect(calls.some((c) => c[0] === 'issue' && c[1] === 'edit')).toBe(false);
  });

  it('on a closed issue: makes no label change and throws', async () => {
    const calls: string[][] = [];
    const gh = stubGh({ issueView: { state: 'CLOSED', labels: [{ name: DEFAULT_GITHUB_NEEDS_INFO_LABEL }] } }, calls);
    await expect(replyNeedsYou('o/r', 'o/r#7', 'issue', 'too late', gh)).rejects.toThrow(/not waiting/);
    expect(calls.some((c) => c[0] === 'issue' && (c[1] === 'comment' || c[1] === 'edit'))).toBe(false);
  });

  it('on a needs-info issue: moves it to the repo\'s configured trigger label', async () => {
    const calls: string[][] = [];
    const gh = stubGh({ issueView: { state: 'OPEN', labels: [{ name: DEFAULT_GITHUB_NEEDS_INFO_LABEL }] } }, calls);
    await replyNeedsYou('o/r', 'o/r#7', 'issue', 'context', gh, 'vanguard:go');
    const edit = calls.find((c) => c[0] === 'issue' && c[1] === 'edit');
    expect(edit?.slice(-2)).toEqual(['--add-label', 'vanguard:go']);
  });

  it('on a PR already at needs revision: refuses a second reply', async () => {
    const calls: string[][] = [];
    const gh = stubGh(
      { prView: { state: 'OPEN', labels: [{ name: 'taskcell:needs-human-review' }, { name: NEEDS_REVISION_LABEL }] } },
      calls,
    );
    await expect(replyNeedsYou('o/r', 'o/r#9', 'pr', 'again', gh)).rejects.toThrow(/not waiting/);
    expect(calls.some((c) => c[0] === 'pr' && (c[1] === 'comment' || c[1] === 'edit'))).toBe(false);
  });

  it('on a PR with no waiting signal: makes no label change and throws', async () => {
    const calls: string[][] = [];
    const gh = stubGh({ prView: { state: 'OPEN', labels: [], reviewDecision: 'APPROVED' } }, calls);
    await expect(replyNeedsYou('o/r', 'o/r#9', 'pr', 'too late', gh)).rejects.toThrow(/not waiting/);
    expect(calls.some((c) => c[0] === 'pr' && (c[1] === 'comment' || c[1] === 'edit'))).toBe(false);
  });

  it('rejects a malformed id', async () => {
    await expect(replyNeedsYou('o/r', 'not-an-id', 'issue', 'x', stubGh({}))).rejects.toThrow(/Invalid item id/);
  });

  it('refuses an id naming another repo, touching no repo at all', async () => {
    const calls: string[][] = [];
    const gh = stubGh({ issueView: { state: 'OPEN', labels: [{ name: DEFAULT_GITHUB_NEEDS_INFO_LABEL }] } }, calls);
    await expect(replyNeedsYou('o/r', 'other/repo#1', 'issue', 'x', gh)).rejects.toThrow(/not an item of o\/r/);
    expect(calls).toEqual([]);
  });
});

describe('listNeedsYou base branch', () => {
  it('lists a PR with its base branch', async () => {
    const gh = stubGh({ prList: [{ number: 5, title: 't', url: 'u', labels: [{ name: 'taskcell:needs-human-review' }], baseRefName: 'develop' }] });
    expect((await listNeedsYou('o/r', gh)).find((i) => i.kind === 'pr')?.baseRef).toBe('develop');
  });
});

describe('mergeNeedsYou', () => {
  const waitingPr = { state: 'OPEN', labels: [{ name: 'taskcell:needs-human-review' }], reviewDecision: null, headRefOid: 'abc123' };
  const allMethods = { squashMergeAllowed: true, mergeCommitAllowed: true, rebaseMergeAllowed: true };

  function mergeGh(opts: { pr?: unknown; checks?: string | Error; methods?: Record<string, boolean> }, calls: string[][]): GhRunner {
    const base = stubGh({ prView: opts.pr ?? waitingPr }, calls);
    return async (args) => {
      if (args[0] === 'pr' && args[1] === 'checks') {
        calls.push(args);
        if (opts.checks instanceof Error) throw opts.checks;
        return opts.checks ?? '[{"bucket":"pass"}]';
      }
      if (args[0] === 'repo') {
        calls.push(args);
        return JSON.stringify(opts.methods ?? allMethods);
      }
      return base(args);
    };
  }
  const merged = (calls: string[][]): boolean => calls.some((c) => c[1] === 'merge');

  it('merges a waiting PR, preferring squash and pinning the checked head commit', async () => {
    const calls: string[][] = [];
    await mergeNeedsYou('o/r', 'o/r#5', mergeGh({}, calls));
    expect(calls.at(-1)).toEqual(['pr', 'merge', '5', '--repo', 'o/r', '--squash', '--match-head-commit', 'abc123']);
  });

  it('refuses a verify-failed PR even when its required checks are green', async () => {
    const calls: string[][] = [];
    const pr = { ...waitingPr, labels: [{ name: 'taskcell:verify-failed' }] };
    await expect(mergeNeedsYou('o/r', 'o/r#5', mergeGh({ pr }, calls))).rejects.toThrow('Verify failed');
    expect(merged(calls)).toBe(false);
  });

  it('refuses a mixed-case Taskcell:Verify-Failed PR that also carries a review label', async () => {
    const calls: string[][] = [];
    const pr = { ...waitingPr, labels: [{ name: 'Taskcell:Needs-Human-Review' }, { name: 'Taskcell:Verify-Failed' }] };
    await expect(mergeNeedsYou('o/r', 'o/r#5', mergeGh({ pr }, calls))).rejects.toThrow('Verify failed');
    expect(merged(calls)).toBe(false);
  });

  it('uses the next allowed method, and refuses when none is allowed', async () => {
    const calls: string[][] = [];
    await mergeNeedsYou('o/r', 'o/r#5', mergeGh({ methods: { squashMergeAllowed: false, mergeCommitAllowed: false, rebaseMergeAllowed: true } }, calls));
    expect(calls.at(-1)).toContain('--rebase');
    const none: string[][] = [];
    await expect(mergeNeedsYou('o/r', 'o/r#5', mergeGh({ methods: {} }, none))).rejects.toThrow('allows no merge method');
    expect(merged(none)).toBe(false);
  });

  it('refuses a PR outside the Needs you list', async () => {
    const calls: string[][] = [];
    await expect(mergeNeedsYou('o/r', 'o/r#5', mergeGh({ pr: { state: 'OPEN', labels: [] } }, calls))).rejects.toThrow('not waiting');
    expect(merged(calls)).toBe(false);
  });

  it('refuses a failing or pending required check', async () => {
    for (const checks of ['[{"bucket":"fail"}]', '[{"bucket":"pending"}]', '[{"bucket":"pass"},{"bucket":"cancel"}]']) {
      const calls: string[][] = [];
      await expect(mergeNeedsYou('o/r', 'o/r#5', mergeGh({ checks }, calls))).rejects.toThrow('failing or pending required checks');
      expect(merged(calls)).toBe(false);
    }
  });

  it('merges when checks are skipped or none are reported', async () => {
    for (const checks of ['[{"bucket":"skipping"},{"bucket":"pass"}]', new Error("no checks reported on the 'x' branch"), new Error('no required checks reported on the x branch')]) {
      const calls: string[][] = [];
      await mergeNeedsYou('o/r', 'o/r#5', mergeGh({ checks }, calls));
      expect(merged(calls)).toBe(true);
    }
  });

  it('surfaces other gh errors as themselves, not as failing checks', async () => {
    const calls: string[][] = [];
    await expect(mergeNeedsYou('o/r', 'o/r#5', mergeGh({ checks: new Error('HTTP 401: bad credentials') }, calls))).rejects.toThrow('bad credentials');
    expect(merged(calls)).toBe(false);
  });
});

describe('ensureLabel', () => {
  it('passes the label after --', async () => {
    const calls: string[][] = [];
    await ensureLabel('o/r', '--force', (async (a: string[]) => { calls.push(a); return ''; }) as GhRunner);
    expect(calls[0]).toEqual(['label', 'create', '--repo', 'o/r', '--', '--force']);
  });
});

describe('listNeedsYou stop reasons', () => {
  const NOW = Date.parse('2026-12-16T12:00:00Z');
  const ago = (ms: number): string => new Date(NOW - ms).toISOString();
  const H = 3_600_000;
  type Row = { number: number; title: string; url: string; labels: { name: string }[]; updatedAt: string; reviewDecision?: string };
  const row = (number: number, labels: string[], updatedAt: string, reviewDecision?: string): Row => ({ number, title: `t${number}`, url: `https://github.com/o/r/issues/${number}`, labels: labels.map((name) => ({ name })), updatedAt, ...(reviewDecision !== undefined ? { reviewDecision } : {}) });
  /** Answers each list only with the rows its own query selects (labels in `--label`/`--search`, or a changes-requested search, an `updated:<` filter), in order, capped at `-L`. */
  const matching = (rows: Row[], args: string[]): Row[] => {
    const q = args[args.indexOf('--label') + 1] === undefined || !args.includes('--label') ? (args[args.indexOf('--search') + 1] ?? '') : `"${args[args.indexOf('--label') + 1]}"`;
    const names = [...q.matchAll(/"([^"]+)"/g)].map((m) => m[1]?.toLowerCase());
    const before = /updated:<(\S+)/.exec(q)?.[1];
    return rows
      .filter((r) => r.labels.some((l) => names.includes(l.name.toLowerCase())) || (q.includes('review:changes_requested') && r.reviewDecision === 'CHANGES_REQUESTED'))
      .filter((r) => before === undefined || Date.parse(r.updatedAt) < Date.parse(before))
      .slice(0, Number(args[args.indexOf('-L') + 1]));
  };
  const stub = (rows: { issues?: Row[]; prs?: Row[]; runs?: Record<string, string | Error>; comments?: Record<string, unknown> }, calls: string[][] = []): GhRunner => async (args) => {
    calls.push(args);
    if (args[0] === 'api') return 'bot\n';
    if (args[0] === 'issue' && args[1] === 'list') return JSON.stringify(matching(rows.issues ?? [], args));
    if (args[0] === 'pr' && args[1] === 'list') return JSON.stringify(matching(rows.prs ?? [], args));
    if (args[0] === 'run') {
      const out = rows.runs?.[args[args.indexOf('--status') + 1] ?? ''] ?? '[]';
      if (out instanceof Error) throw out;
      return out;
    }
    return JSON.stringify(rows.comments?.[`${args[0]}#${args[2]}`] ?? {});
  };
  const runCalls = (calls: string[][]): string[] => calls.filter((c) => c[0] === 'run').map((c) => c[c.indexOf('--status') + 1] ?? '');

  it('searches both spellings of the held labels, holds and old claims apart; lists a secret hold and a stale claim (with its failure comment), never a fresh claim', async () => {
    const calls: string[][] = [];
    const gh = stub({
      issues: [row(1, ['vanguard:secret-blocked'], ago(H)), row(2, ['taskcell:running'], ago(5 * H)), row(3, ['taskcell:running'], ago(H)), row(4, ['needs info', 'taskcell:running'], ago(H))],
      comments: { 'issue#2': { comments: [{ author: { login: 'bot' }, body: 'Taskcell run failed: x', createdAt: 'a' }] } },
    }, calls);
    const items = await listNeedsYou('o/r', gh, { now: NOW });
    expect(items.map((i) => [i.number, i.stop?.code, i.ask])).toEqual([[1, 'secret-blocked', undefined], [2, 'run-failed', undefined]]);
    const [secret, claims] = calls.filter((c) => c[0] === 'issue' && c.includes('--search')).map((c) => c.at(-3) ?? '');
    expect(secret).toBe('label:"taskcell:secret-blocked","vanguard:secret-blocked"');
    // Claims only once old enough to be stale, so fresh ones never fill the cap and hide older ones.
    expect(claims).toContain('"vanguard:running"');
    expect(claims).toContain('updated:<2026-12-16T08:00:00Z');
    expect(claims).not.toContain('secret-blocked');
    await listNeedsYou('o/r', gh, { now: NOW, inCi: true });
    const ciClaims = calls.filter((c) => c[0] === 'pr' && c.includes('--search')).slice(-2).map((c) => c.at(-3));
    expect(ciClaims[0]).toContain('updated:<2026-12-16T11:45:00Z');
    expect(ciClaims[1]).toContain('updated:<2026-12-16T08:00:00Z');
    expect(calls.some((c) => c[0] === 'issue' && c.includes('--label') && c.includes('needs info'))).toBe(true);
  });

  it('a fresh in-flight item is never listed, even with a question or a changes-requested review; a stale one keeps the long-standing caption and gets its stop', async () => {
    const items = await listNeedsYou('o/r', stub({
      issues: [row(1, ['needs info', 'taskcell:running'], ago(H)), row(2, ['needs info', 'taskcell:running'], ago(5 * H))],
      prs: [row(3, ['taskcell:revising'], ago(H), 'CHANGES_REQUESTED'), row(4, ['taskcell:revising'], ago(5 * H), 'CHANGES_REQUESTED')],
    }), { now: NOW });
    expect(items.map((i) => [i.number, i.reason, i.stop?.code, i.ask, needsYouCaption(i)])).toEqual([[2, 'needs info', 'stale-run', 'question', 'Question'], [4, 'changes requested', 'stale-run', undefined, 'Changes requested']]);
  });

  it('a legacy reason never hides the stop: a failed revising PR with changes requested, a secret-held question', async () => {
    const items = await listNeedsYou('o/r', stub({
      issues: [row(1, ['needs info', 'taskcell:secret-blocked'], ago(H))],
      prs: [row(2, ['taskcell:revising'], ago(5 * H), 'CHANGES_REQUESTED')],
      comments: { 'pr#2': { comments: [{ author: { login: 'bot' }, body: 'Taskcell run failed: x', createdAt: 'a' }] } },
    }), { now: NOW });
    expect(items.map((i) => [i.number, i.reason, i.stop?.code, i.ask, needsYouCaption(i)])).toEqual([
      [1, 'needs info', 'secret-blocked', 'question', 'Question'],
      [2, 'changes requested', 'run-failed', undefined, 'Changes requested'],
    ]);
  });

  it('lists a stale in-flight PR, with a stop reason', async () => {
    const items = await listNeedsYou('o/r', stub({ prs: [row(9, ['taskcell:reviewing'], ago(6 * H)), row(10, ['taskcell:reviewing'], ago(H))] }), { now: NOW });
    expect(items.map((i) => [i.number, i.kind, i.stop?.code])).toEqual([[9, 'pr', 'stale-run']]);
  });

  it('stale rule: 15 min with no Actions run in CI only; asks in_progress and queued once each per read', async () => {
    const issues = [row(1, ['taskcell:running'], ago(30 * 60_000)), row(2, ['taskcell:revising'], ago(H)), row(3, ['taskcell:running'], ago(10 * 60_000))];
    const ci: string[][] = [];
    expect((await listNeedsYou('o/r', stub({ issues }, ci), { now: NOW, inCi: true })).map((i) => i.number)).toEqual([1, 2]);
    expect(runCalls(ci)).toEqual(['in_progress', 'queued']);
    for (const busy of ['in_progress', 'queued']) {
      expect(await listNeedsYou('o/r', stub({ issues, runs: { [busy]: '[{"databaseId":1}]' } }), { now: NOW, inCi: true })).toEqual([]);
    }
    const local: string[][] = [];
    expect(await listNeedsYou('o/r', stub({ issues }, local), { now: NOW })).toEqual([]);
    expect(runCalls(local)).toEqual([]);
    const fresh: string[][] = [];
    await listNeedsYou('o/r', stub({ issues: [row(1, ['taskcell:running'], ago(5 * 60_000))] }, fresh), { now: NOW, inCi: true });
    expect(runCalls(fresh)).toEqual([]);
  });

  it('a failed run check falls back to the 4 h rule', async () => {
    const issues = [row(1, ['taskcell:running'], ago(30 * 60_000)), row(2, ['taskcell:running'], ago(5 * H))];
    const items = await listNeedsYou('o/r', stub({ issues, runs: { queued: new Error('no') } }), { now: NOW, inCi: true });
    expect(items.map((i) => i.number)).toEqual([2]);
  });

  it('a claim past 4 h is found by its own search when the 15-minute one is full and Actions is busy or unreachable', async () => {
    const issues = [...Array.from({ length: 100 }, (_, i) => row(i + 1, ['taskcell:running'], ago(30 * 60_000))), row(200, ['taskcell:running'], ago(5 * H))];
    for (const runs of [{ in_progress: '[{"databaseId":1}]' }, { queued: new Error('no') }]) {
      expect((await listNeedsYou('o/r', stub({ issues, runs }), { now: NOW, inCi: true })).map((i) => i.number)).toEqual([200]);
    }
  });

  it('matches labels in any case, as GitHub does: a Needs Info question shows, a fresh Taskcell:Running claim stays hidden', async () => {
    const gh = stub({ issues: [row(1, ['Needs Info'], ago(H)), row(3, ['Needs Info', 'Taskcell:Running'], ago(H))] });
    expect((await listNeedsYou('o/r', gh, { now: NOW })).map((i) => i.number)).toEqual([1]);
  });

  it('classifies mixed-case labels as GitHub matches them: a Taskcell:Secret-Blocked hold and a stale Taskcell:Running claim carry their stop', async () => {
    const items = await listNeedsYou('o/r', stub({ issues: [row(1, ['Taskcell:Secret-Blocked'], ago(H))], prs: [row(2, ['Taskcell:Running'], ago(5 * H))] }), { now: NOW });
    expect(items.map((i) => [i.number, i.stop?.code])).toEqual([[1, 'secret-blocked'], [2, 'stale-run']]);
  });

  it('admits mixed-case Taskcell:Needs-Human-Review and Taskcell:Verify-Failed PRs, and skips a Needs Revision one', async () => {
    const prs = [row(1, ['Taskcell:Needs-Human-Review'], ago(H)), row(2, ['Taskcell:Verify-Failed'], ago(H)), row(3, ['Taskcell:Needs-Human-Review', 'Needs Revision'], ago(H))];
    const items = await listNeedsYou('o/r', stub({ prs }), { now: NOW });
    expect(items.map((i) => [i.number, i.reason])).toEqual([[1, 'taskcell:needs-human-review'], [2, 'taskcell:verify-failed']]);
  });

  it('keeps a review-labelled PR merge-blocked when it is also at verify-failed, in any case', async () => {
    const items = await listNeedsYou('o/r', stub({ prs: [row(1, ['Taskcell:Needs-Human-Review', 'Taskcell:Verify-Failed'], ago(H))] }), { now: NOW });
    expect(items.map((i) => [i.reason, i.mergeBlocked !== undefined])).toEqual([['taskcell:needs-human-review', true]]);
  });

  it('each soft search failing alone drops only its own rows, marks the list incomplete, and warns once naming the search', async () => {
    const issues = [row(1, ['needs info'], ago(H)), row(3, ['taskcell:secret-blocked'], ago(H)), row(5, ['taskcell:running'], ago(5 * H))];
    const prs = [row(2, ['taskcell:needs-human-review'], ago(H)), row(4, ['taskcell:secret-blocked'], ago(H)), row(6, ['taskcell:running'], ago(5 * H))];
    const base = stub({ issues, prs });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const idle = `updated:<${new Date(NOW - 15 * 60_000).toISOString().replace(/\.\d{3}Z$/, 'Z')}`;
    try {
      const cutoff = (ms: number): string => `updated:<${new Date(NOW - ms).toISOString().replace(/\.\d{3}Z$/, 'Z')}`;
      // One exact search fails per case: [resource, query needle, inCi, expected warning name, expected numbers].
      const cases: [string, string, boolean, string, number[]][] = [
        ['issue', 'secret-blocked', false, 'issue secret-hold', [1, 2, 4, 5, 6]],
        ['pr', 'secret-blocked', false, 'PR secret-hold', [1, 2, 3, 5, 6]],
        ['issue', cutoff(4 * H), false, 'issue stale-claim', [1, 2, 3, 4, 6]],
        ['pr', cutoff(4 * H), false, 'PR stale-claim', [1, 2, 3, 4, 5]],
        ['issue', idle, true, 'issue stale-claim', [1, 2, 3, 4, 5, 6]], // the 15-minute CI search alone: the 4 h row stays
        ['pr', idle, true, 'PR stale-claim', [1, 2, 3, 4, 5, 6]],
      ];
      for (const [kind, needle, inCi, named, expected] of cases) {
        warn.mockClear();
        let rejected = 0;
        const gh: GhRunner = async (args) => {
          const search = args[args.indexOf('--search') + 1] ?? '';
          if (args[0] === kind && args.includes('--search') && search.includes(needle)) { rejected += 1; throw new Error('search failed'); }
          return base(args);
        };
        const list = await listNeedsYou('o/r', gh, { now: NOW, inCi });
        expect(rejected).toBe(1);
        expect(list.map((i) => i.number).sort()).toEqual(expected);
        expect(list.incomplete).toBe(true);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(String(warn.mock.calls[0]?.[0])).toContain(named);
        expect(String(warn.mock.calls[0]?.[0])).toContain('search failed');
      }
      expect((await listNeedsYou('o/r', base, { now: NOW, inCi: true })).incomplete).toBeUndefined();
    } finally {
      warn.mockRestore();
    }
  });

  it('a PR at human review is revise-cap from a factory review carrying the marker, review-loop from three review comments', async () => {
    const pr = (n: number): Row => row(n, ['taskcell:needs-human-review'], ago(H));
    const heading = '## Taskcell Review';
    const review = (body: string, at: string) => ({ author: { login: 'bot' }, body, submittedAt: at });
    const items = await listNeedsYou('o/r', stub({
      prs: [pr(5), pr(6), pr(7)],
      comments: {
        'pr#5': { comments: [], reviews: [review(`${heading}\nx`, '1'), review('Revision cap reached (3/3 rounds).\n\n<!-- taskcell-revision-cap -->', '2')] },
        'pr#6': { comments: [{ author: { login: 'bot' }, body: `${heading}\n1`, createdAt: '1' }, { author: { login: 'bot' }, body: `${heading}\n2`, createdAt: '2' }], reviews: [review(`${heading}\n3`, '3'), { author: { login: 'eve' }, body: `${heading}\n4`, submittedAt: '4' }] },
        'pr#7': { comments: [{ author: { login: 'eve' }, body: '<!-- taskcell-revision-cap -->', createdAt: '1' }], reviews: [] },
      },
    }), { now: NOW });
    expect(items.map((i) => i.stop?.code)).toEqual(['revise-cap', 'review-loop', 'human-review']);
  });

  it('a trusted human comment after the cap notice resets the budget, so the PR no longer needs a note; an outsider does not', async () => {
    const pr = (n: number): Row => row(n, ['taskcell:needs-human-review'], ago(H));
    const cap = { author: { login: 'bot' }, body: '<!-- taskcell-revision-cap -->', submittedAt: '1' };
    const after = (authorAssociation: string) => ({ author: { login: 'alice' }, authorAssociation, body: 'go on', createdAt: '2' });
    const items = await listNeedsYou('o/r', stub({
      prs: [pr(5), pr(6)],
      comments: { 'pr#5': { comments: [after('MEMBER')], reviews: [cap] }, 'pr#6': { comments: [after('NONE')], reviews: [cap] } },
    }), { now: NOW });
    expect(items.map((i) => [i.stop?.code, i.stop?.noteRequired])).toEqual([['human-review', undefined], ['revise-cap', true]]);
  });

  it('a trusted account\'s CI-failure notice after the cap notice does not reset the budget (revise\'s own rule)', async () => {
    const cap = { author: { login: 'bot' }, body: '<!-- taskcell-revision-cap -->', submittedAt: '1' };
    const notice = { author: { login: 'alice' }, authorAssociation: 'MEMBER', body: '<!-- taskcell-ci-failed: abc123 -->\nCI failed', createdAt: '2' };
    const items = await listNeedsYou('o/r', stub({
      prs: [row(5, ['taskcell:needs-human-review'], ago(H))],
      comments: { 'pr#5': { comments: [notice], reviews: [cap] } },
    }), { now: NOW });
    expect(items.map((i) => [i.stop?.code, i.stop?.noteRequired])).toEqual([['revise-cap', true]]);
  });
});
