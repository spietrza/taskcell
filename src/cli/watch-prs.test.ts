import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { eventPullRequestHint, watchPrsCommand } from './watch-prs.js';
import { recordPrimaryFailure } from './review-fallback.js';
import { AgentError, ProviderLimitError } from '../core/errors.js';
import { writeMarker } from '../core/comment-ledger.js';
import { PullRequestReviewIncompleteError } from '../runners/pr-review.js';
import { UsageCapError } from '../core/usage-cap.js';
import type { Command } from './args.js';
import type { ReviewPrCommandRunner } from './watch-prs.js';
import type { PullRequestWatchItem, PullRequestWatchPrimitives, WatchPullRequestsLoopOptions } from '../runners/pr-watch.js';

describe('watchPrsCommand', () => {
  // On Actions the suite itself runs under a pull_request event (e.g. `opened`), which the hint now trusts.
  beforeEach(() => vi.stubEnv('GITHUB_EVENT_PATH', ''));
  afterEach(() => vi.unstubAllEnvs());

  it('wires GitHub PR primitives to review-pr with operator logs', async () => {
    const logs: string[] = [];
    let capturedPrimitives: PullRequestWatchPrimitives | undefined;
    let capturedOptions: WatchPullRequestsLoopOptions | undefined;
    const reviewPr: ReviewPrCommandRunner = vi.fn(async () => {});
    const watchPullRequests = vi.fn(async (primitives: PullRequestWatchPrimitives, opts: WatchPullRequestsLoopOptions) => {
      capturedPrimitives = primitives;
      capturedOptions = opts;
      opts.log?.('watch-prs: poll -> 0 ready');
      return { reviewed: [], failed: [], skipped: [], paused: [] };
    });
    const cmd: Extract<Command, { kind: 'watch-prs' }> = {
      kind: 'watch-prs',
      repoSlug: 'o/r',
      repoPath: '/repo',
      label: 'ready for taskcell review',
      reviewingLabel: 'taskcell:reviewing',
      reviewedLabel: 'taskcell:reviewed',
      concurrency: 1,
      intervalMs: 1000,
      once: true,
      egress: true,
      llmProxy: true,
      provider: 'codex',
      reviewModel: 'gpt-5',
      maxTurns: 48,
      feedbackAuthors: ['trusted-dev'],
    };

    await watchPrsCommand(cmd, {
      reviewPr,
      watchPullRequests,
      log: (line) => logs.push(line),
    });

    expect(watchPullRequests).toHaveBeenCalledOnce();
    expect(capturedOptions).toEqual(
      expect.objectContaining({
        concurrency: 1,
        intervalMs: 1000,
        once: true,
        log: expect.any(Function),
        signal: expect.any(AbortSignal),
      }),
    );
    const item: PullRequestWatchItem = {
      repoSlug: 'o/r',
      number: 12,
      title: 'Fix auth',
      isDraft: false,
      author: 'alice',
      headRefOid: 'aaa',
      labels: ['ready for taskcell review'],
    };
    await capturedPrimitives?.review(item);

    expect(reviewPr).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'review-pr',
        force: true,
        prRef: '12',
        repoSlug: 'o/r',
        repoPath: '/repo',
        egress: true,
        llmProxy: true,
        provider: 'codex',
        reviewModel: 'gpt-5',
        maxTurns: 48,
        feedbackAuthors: ['trusted-dev'],
      }),
    );
    expect(logs).toEqual([
      'watch-prs[github]: polling every 1s for PRs labeled "ready for taskcell review". Ctrl-C to stop.',
      'watch-prs: poll -> 0 ready',
    ]);
  });

  it('pins --pr, logs it, and fails the process when a --once review failed', async () => {
    const previousExitCode = process.exitCode;
    const logs: string[] = [];
    const watchPullRequests = vi.fn(async () => ({ reviewed: [], failed: ['o/r#316'], skipped: [], paused: [] }));
    const cmd: Extract<Command, { kind: 'watch-prs' }> = {
      kind: 'watch-prs',
      repoSlug: 'o/r',
      repoPath: '/repo',
      label: 'ready for taskcell review',
      reviewingLabel: 'taskcell:reviewing',
      reviewedLabel: 'taskcell:reviewed',
      pr: 316,
      concurrency: 1,
      intervalMs: 1000,
      once: true,
      egress: true,
    };

    try {
      await watchPrsCommand(cmd, { reviewPr: vi.fn(async () => {}), watchPullRequests, log: (line) => logs.push(line) });
      expect(logs).toContain('watch-prs[github]: o/r#316 pinned from --pr — reviewed even if the label scan misses it.');
      expect(process.exitCode).toBe(1);
      expect(watchPullRequests).toHaveBeenCalledOnce(); // without --pinned-only the next sweep retries
    } finally {
      process.exitCode = previousExitCode;
    }
  });

  it('with --pinned-only retries a failed pin in the same run, up to 3 passes', async () => {
    const previousExitCode = process.exitCode;
    const base: Extract<Command, { kind: 'watch-prs' }> = {
      kind: 'watch-prs', repoSlug: 'o/r', repoPath: '/repo', label: 'ready for taskcell review',
      reviewingLabel: 'taskcell:reviewing', reviewedLabel: 'taskcell:reviewed', pr: 316, pinnedOnly: true,
      concurrency: 1, intervalMs: 1000, once: true, egress: true,
    };
    try {
      const alwaysFails = vi.fn(async () => ({ reviewed: [], failed: ['o/r#316'], skipped: [], paused: [] }));
      await watchPrsCommand(base, { reviewPr: vi.fn(async () => {}), watchPullRequests: alwaysFails, log: () => {} });
      expect(alwaysFails).toHaveBeenCalledTimes(3);
      expect(process.exitCode).toBe(1);

      process.exitCode = undefined;
      const secondWorks = vi.fn()
        .mockResolvedValueOnce({ reviewed: [], failed: ['o/r#316'], skipped: [], paused: [] })
        .mockResolvedValueOnce({ reviewed: ['o/r#316'], failed: [], skipped: [], paused: [] });
      await watchPrsCommand(base, { reviewPr: vi.fn(async () => {}), watchPullRequests: secondWorks, log: () => {} });
      expect(secondWorks).toHaveBeenCalledTimes(2);
      expect(process.exitCode).toBeUndefined();

      // Label not restored after the failure: the retry finds nothing, and the job must stay red.
      const secondEmpty = vi.fn()
        .mockResolvedValueOnce({ reviewed: [], failed: ['o/r#316'], skipped: [], paused: [] })
        .mockResolvedValueOnce({ reviewed: [], failed: [], skipped: [], paused: [] });
      await watchPrsCommand(base, { reviewPr: vi.fn(async () => {}), watchPullRequests: secondEmpty, log: () => {} });
      expect(secondEmpty).toHaveBeenCalledTimes(2);
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = previousExitCode;
    }
  });
});

describe('watchPrsCommand on a provider limit', () => {
  beforeEach(() => {
    vi.stubEnv('GITHUB_EVENT_PATH', '');
    vi.stubEnv('IN_FALLBACK_PROVIDER', 'claude');
    vi.stubEnv('IN_FALLBACK_MODEL', '');
    vi.stubEnv('IN_FALLBACK_OK', 'true');
  });
  afterEach(() => vi.unstubAllEnvs());

  /** One `--once` pass over PR 12 whose review hits `error`; returns the exit code and the gh writes. */
  async function limited(provider: 'codex' | 'claude', error: Error = new ProviderLimitError('API Error: 429 rate_limit_error')): Promise<{ exitCode: unknown; writes: string }> {
    const writes: string[] = [];
    const gh = async (args: string[]): Promise<string> => {
      if (args[1] === 'list') return JSON.stringify([{ number: 12, headRefOid: 'abc', author: { login: 'dev' }, labels: ['ready for taskcell review'] }]);
      if (args[0] === 'api') return JSON.stringify({ user: { login: 'dev' }, author_association: 'OWNER' });
      if (args[1] === 'view') return JSON.stringify({ comments: [], reviews: [], labels: [] });
      writes.push(args.join(' '));
      return '';
    };
    const previous = process.exitCode;
    process.exitCode = undefined;
    try {
      await watchPrsCommand(
        {
          kind: 'watch-prs', repoSlug: 'o/r', repoPath: '/repo', label: 'ready for taskcell review',
          reviewingLabel: 'taskcell:reviewing', reviewedLabel: 'taskcell:reviewed',
          concurrency: 1, intervalMs: 1000, once: true, egress: false, provider,
        },
        { gh, reviewPr: async () => { throw error; }, log: () => {} },
      );
      return { exitCode: process.exitCode, writes: writes.join('\n') };
    } finally {
      process.exitCode = previous;
    }
  }

  it('fails with the trigger label restored when a fallback follows', async () => {
    for (const error of [new ProviderLimitError('API Error: 429 rate_limit_error'), new UsageCapError('codex', 95, 90, new Date(Date.now() + 60_000))]) {
      const { exitCode, writes } = await limited('codex', error);
      expect(exitCode).toBe(1);
      expect(writes).toContain('--add-label ready for taskcell review');
      expect(writes).not.toContain('taskcell:rate-limited');
    }
  });

  it('defers when the fallback is limited too', async () => {
    const { exitCode, writes } = await limited('claude');
    expect(writes).toContain('--add-label taskcell:rate-limited');
    expect(exitCode).toBe(1);
  });

  it('parks a session-limit failure on a primary run with no fallback', async () => {
    vi.stubEnv('IN_FALLBACK_OK', 'false');
    const { exitCode, writes } = await limited('codex', new ProviderLimitError('session limit reached'));
    expect(exitCode).toBe(1);
    expect(writes).toContain('--add-label taskcell:rate-limited');
    expect(writes).toContain('taskcell-rate-limited until=');
    expect(writes).not.toContain('--add-label ready for taskcell review');
  });

  const pinned: Extract<Command, { kind: 'watch-prs' }> = {
    kind: 'watch-prs', repoSlug: 'o/r', repoPath: '/repo', label: 'ready for taskcell review',
    reviewingLabel: 'taskcell:reviewing', reviewedLabel: 'taskcell:reviewed', pr: 12, pinnedOnly: true,
    concurrency: 1, intervalMs: 1000, once: true, egress: false,
  };

  /** A pinned-only `--once` run over PR 12, with real labels so a retry sees what the last pass left. */
  async function pinnedRun(provider: 'codex' | 'claude', reviewPr: () => Promise<void>, seeded: string[] = [], failing?: string): Promise<{ exitCode: unknown; labels: string[]; comments: string[] }> {
    let labels = ['ready for taskcell review'];
    const comments: string[] = [];
    const gh = async (args: string[]): Promise<string> => {
      if (failing === 'hint fetch' && args.includes('number,title,isDraft,author,headRefOid,labels,state')) throw new Error('gh down');
      if (failing === 'author lookup' && args[0] === 'api') throw new Error('gh down');
      if (args[0] === 'api') return JSON.stringify({ user: { login: 'dev' }, author_association: 'OWNER' });
      if (args[0] === 'label') return '[]';
      if (args[1] === 'view') return JSON.stringify({ number: 12, state: 'OPEN', headRefOid: 'abc', author: { login: 'dev' }, labels, comments: seeded.map((body) => ({ body, authorAssociation: 'OWNER', author: { login: 'dev' } })), reviews: [] });
      if (args[1] === 'comment') comments.push(args.join(' '));
      for (let i = 0; i < args.length; i++) {
        if (args[i] === '--remove-label') labels = labels.filter((label) => label !== args[i + 1]);
        if (args[i] === '--add-label') labels.push(args[i + 1]!);
      }
      return '';
    };
    const previous = process.exitCode;
    process.exitCode = undefined;
    try {
      await watchPrsCommand({ ...pinned, provider }, { gh, reviewPr, log: () => {} });
      return { exitCode: process.exitCode, labels, comments };
    } finally {
      process.exitCode = previous;
    }
  }

  it('does not retry a pinned review on a limit when a fallback follows', async () => {
    const reviewPr = vi.fn(async () => { throw new ProviderLimitError('API Error: 429 rate_limit_error'); });
    const { exitCode, labels } = await pinnedRun('codex', reviewPr);
    expect(reviewPr).toHaveBeenCalledTimes(1);
    expect(exitCode).toBe(1);
    expect(labels).toEqual(['ready for taskcell review']);
  });

  it('parks the PR when the fallback fails for another reason after a primary limit', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'watch-prs-'));
    vi.stubEnv('RUNNER_TEMP', dir);
    vi.stubEnv('GITHUB_RUN_ID', '1');
    try {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2030-01-01T12:00:00.000Z'));
      for (const [primary, until] of [
        [new ProviderLimitError('API Error: 429 rate_limit_error'), '2030-01-01T13:00:00.000Z'],
        [new UsageCapError('codex', 95, 90, new Date('2030-01-01T12:01:00.000Z')), '2030-01-01T12:01:00.000Z'],
      ] as const) {
        recordPrimaryFailure('o/r', '12', 'codex', primary);
        const reviewPr = vi.fn(async () => {
          recordPrimaryFailure('o/r', '12', 'claude', new Error('crash'));
          throw new Error('crash');
        });
        const { exitCode, labels, comments } = await pinnedRun('claude', reviewPr);
        expect(reviewPr).toHaveBeenCalledTimes(3);
        expect(exitCode).toBe(1);
        expect(labels).toEqual(['taskcell:rate-limited']);
        expect(comments).toHaveLength(1);
        expect(comments[0]).toContain(`taskcell-rate-limited until=${until} `);
        expect(comments[0]).toContain('the fallback reviewer then failed for a reason that is not a limit');
      }
      recordPrimaryFailure('o/r', '12', 'codex', new Error('crash'));
      expect((await pinnedRun('claude', async () => { throw new Error('crash'); })).labels).toEqual(['ready for taskcell review']);
    } finally {
      vi.useRealTimers();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(['hint fetch', 'author lookup'])('parks the PR when the fallback fails at the %s, before its review starts', async (failing) => {
    const dir = mkdtempSync(join(tmpdir(), 'watch-prs-'));
    vi.stubEnv('RUNNER_TEMP', dir);
    vi.stubEnv('GITHUB_RUN_ID', '1');
    try {
      recordPrimaryFailure('o/r', '12', 'codex', new ProviderLimitError('API Error: 429 rate_limit_error'));
      const reviewPr = vi.fn(async () => {});
      const { exitCode, labels, comments } = await pinnedRun('claude', reviewPr, [], failing);
      expect(reviewPr).not.toHaveBeenCalled();
      expect(exitCode).toBe(1);
      expect(labels).toEqual(['taskcell:rate-limited']);
      expect(comments).toHaveLength(1);
      expect(comments[0]).toContain('the fallback reviewer then failed for a reason that is not a limit');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not retry a session limit, and parks without blaming a non-limit failure', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'watch-prs-'));
    vi.stubEnv('RUNNER_TEMP', dir);
    vi.stubEnv('GITHUB_RUN_ID', '1');
    try {
      recordPrimaryFailure('o/r', '12', 'codex', new ProviderLimitError('API Error: 429 rate_limit_error'));
      const reviewPr = vi.fn(async () => { throw new ProviderLimitError('session limit reached'); });
      const { exitCode, labels, comments } = await pinnedRun('claude', reviewPr);
      expect(reviewPr).toHaveBeenCalledTimes(1);
      expect(exitCode).toBe(1);
      expect(labels).toEqual(['taskcell:rate-limited']);
      expect(comments[0]).not.toContain('not a limit (see the run log)');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    { name: 'a primary with a fallback', fallbackOk: 'true', primary: undefined },
    { name: 'a run with no fallback configured', fallbackOk: 'false', primary: undefined },
    { name: 'a fallback after a non-limit primary failure', fallbackOk: 'false', primary: new Error('crash') },
  ])('does not park $name on its own limit record', async ({ fallbackOk, primary }) => {
    vi.stubEnv('IN_FALLBACK_OK', fallbackOk);
    const dir = mkdtempSync(join(tmpdir(), 'watch-prs-'));
    vi.stubEnv('RUNNER_TEMP', dir);
    vi.stubEnv('GITHUB_RUN_ID', '1');
    try {
      if (primary !== undefined) recordPrimaryFailure('o/r', '12', 'claude', primary);
      // This process records a limit, then fails otherwise, so the pin is retried.
      const reviewPr = vi.fn(async () => {
        recordPrimaryFailure('o/r', '12', 'codex', new ProviderLimitError('session limit reached'));
        throw new Error('crash');
      });
      const { exitCode, labels, comments } = await pinnedRun('codex', reviewPr);
      expect(reviewPr).toHaveBeenCalledTimes(3);
      expect(exitCode).toBe(1);
      expect(labels).toEqual(['ready for taskcell review']);
      expect(comments).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps the retries of a crash that quotes limit wording', async () => {
    const reviewPr = vi.fn(async () => { throw new AgentError('crash: the notes say "usage limit reached" and "session limit reached"'); });
    const { exitCode, labels, comments } = await pinnedRun('codex', reviewPr);
    expect(reviewPr).toHaveBeenCalledTimes(3);
    expect(exitCode).toBe(1);
    expect(labels).toEqual(['ready for taskcell review']);
    expect(comments).toEqual([]);
  });

  it('leaves a PR at the incomplete-review cap unparked', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'watch-prs-'));
    vi.stubEnv('RUNNER_TEMP', dir);
    vi.stubEnv('GITHUB_RUN_ID', '1');
    try {
      recordPrimaryFailure('o/r', '12', 'codex', new ProviderLimitError('API Error: 429 rate_limit_error'));
      const incomplete = async (): Promise<void> => {
        throw new PullRequestReviewIncompleteError({ repoSlug: 'o/r', number: 12, headRefOid: 'abc' } as never, 'incomplete');
      };
      const { exitCode, labels } = await pinnedRun('claude', incomplete, [writeMarker('pr-review-incomplete-cap', 'abc')]);
      expect(exitCode).toBe(1);
      expect(labels).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('defers when no fallback is configured', async () => {
    vi.stubEnv('IN_FALLBACK_OK', 'false');
    expect((await limited('codex')).writes).toContain('--add-label taskcell:rate-limited');
  });
});

describe('eventPullRequestHint', () => {
  it('returns the PR number when the event label matches the trigger label', () => {
    const read = (): string => JSON.stringify({ label: { name: 'ready for taskcell review' }, pull_request: { number: 316 } });
    expect(eventPullRequestHint('ready for taskcell review', '/event.json', read)).toBe(316);
  });

  it('matches the event label across the legacy and current spellings', () => {
    const read = (): string => JSON.stringify({ label: { name: 'vanguard:needs-human-review' }, pull_request: { number: 7 } });
    expect(eventPullRequestHint('taskcell:needs-human-review', '/event.json', read)).toBe(7);
    // The review trigger: a caller gate that fired on the old name, a workflow passing the new one (and back).
    const trigger = (name: string) => (): string => JSON.stringify({ label: { name }, pull_request: { number: 8 } });
    expect(eventPullRequestHint('ready for taskcell review', '/event.json', trigger('ready for vanguard review'))).toBe(8);
    expect(eventPullRequestHint('ready for vanguard review', '/event.json', trigger('ready for taskcell review'))).toBe(8);
  });

  it('returns the PR number for a just-opened or just-readied PR (labelled by an earlier job)', () => {
    for (const action of ['opened', 'ready_for_review']) {
      const read = (): string => JSON.stringify({ action, pull_request: { number: 548 } });
      expect(eventPullRequestHint('ready for taskcell review', '/event.json', read)).toBe(548);
    }
    const synchronize = (): string => JSON.stringify({ action: 'synchronize', pull_request: { number: 548 } });
    expect(eventPullRequestHint('ready for taskcell review', '/event.json', synchronize)).toBeUndefined();
  });

  it('ignores other labels, missing paths, junk payloads, and non-PR events', () => {
    expect(
      eventPullRequestHint('ready for taskcell review', '/event.json', () =>
        JSON.stringify({ label: { name: 'bug' }, pull_request: { number: 316 } }),
      ),
    ).toBeUndefined();
    expect(eventPullRequestHint('ready for taskcell review', undefined)).toBeUndefined();
    expect(eventPullRequestHint('ready for taskcell review', '')).toBeUndefined();
    expect(eventPullRequestHint('ready for taskcell review', '/event.json', () => 'not json')).toBeUndefined();
    expect(
      eventPullRequestHint('ready for taskcell review', '/event.json', () =>
        JSON.stringify({ label: { name: 'ready for taskcell review' } }),
      ),
    ).toBeUndefined();
    expect(
      eventPullRequestHint('ready for taskcell review', '/event.json', () => {
        throw new Error('ENOENT');
      }),
    ).toBeUndefined();
  });
});
