import { existsSync } from 'node:fs';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { cp, mkdtemp, rm, writeFile, mkdir, readFile, readdir, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execa } from 'execa';
import { WorktreeManager } from '../worktree/manager.js';
import { revisionStagePick, runRevisePullRequest } from './revise-pr.js';
import { beginRun, readRun, runsRoot } from '../core/run-store.js';
import type { StagePick } from './model-pool-routing.js';
import { ciFailedMarker, conflictMarker, revisionCapMarker, revisionMarker } from './pr-feedback.js';
import { findingsDigest, parseFollowUpMarkers } from './re-review.js';
import { buildPullRequestReviewComment } from './pr-review.js';
import { githubPullRequestWatchPrimitives } from './pr-watch.js';
import { watchCiFailures } from './ci-watch.js';
import { runClaudeCli } from '../agents/claude-stream.js';
import * as registry from '../agents/registry.js';
import { selectAgents } from '../agents/registry.js';
import { AgentError, ProviderLimitError, StageTimeoutError } from '../core/errors.js';
import { gateConfigChangedBlock } from '../context/gate-config.js';
import { prBodyGapWarningBlock } from '../pipeline/conformance-gate.js';
import type { GhRunner } from '../tasks/github.js';
import type { RunResult } from '../core/types.js';
import type { IsolatedSandboxProvider, ExecResult, SandboxConfig } from '../sandbox/provider.js';
import type { AgentProvider, AgentRunInput, AgentTurn, AgentRunOutput } from '../agents/provider.js';

// The rate-limit hand-off branches on Actions; default to off so tests do not depend on the host CI env.
beforeEach(() => { vi.stubEnv('GITHUB_ACTIONS', ''); });
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

/** The review diff read: pinned to the head via compare (base...sha), or `gh pr diff` when there is no head SHA. */
const isPrDiffRead = (args: readonly string[]): boolean => (args[0] === 'pr' && args[1] === 'diff') || (args[0] === 'api' && (args[1] ?? '').includes('/compare/ba5e000...'));

// Pass-through spy, so a test can assert the argv of a git call the runner makes on the host.
vi.mock('execa', async (importActual) => {
  const actual = await importActual<typeof import('execa')>();
  return { ...actual, execa: vi.fn(actual.execa) };
});

const dockerSandboxConfigs = vi.hoisted(() => [] as SandboxConfig[]);

vi.mock('../sandbox/docker.js', () => ({
  DockerSandboxProvider: class {
    readonly id = 'fake-docker';

    constructor(config: SandboxConfig = {}) {
      dockerSandboxConfigs.push(config);
    }

    start = async (): Promise<void> => {};
    exec = async (command: string): Promise<ExecResult> =>
      command.includes('$HOME') ? { stdout: '/root', stderr: '', exitCode: 0 } : { stdout: '', stderr: '', exitCode: 0 };
    execStream = (): ReturnType<IsolatedSandboxProvider['execStream']> => ({
      stdout: (async function* (): AsyncIterable<string> {})(),
      result: Promise.resolve({ stdout: '', stderr: '', exitCode: 0 }),
    });
    copyIn = async (): Promise<void> => {};
    copyFileOut = async (sandboxPath: string, hostPath: string): Promise<void> => {
      if (sandboxPath === '/workspace') {
        await mkdir(hostPath, { recursive: true });
        await writeFile(join(hostPath, 'fix.txt'), 'fix applied');
      }
    };
    exists = async (): Promise<boolean> => true;
    destroy = async (): Promise<void> => {};
    shellCommand = (): string => 'docker exec -it vg-fake bash';
  },
  sandboxImage: (): string => 'vanguard-sandbox:latest',
}));

let repo: string;

beforeEach(async () => {
  repo = await mkdtemp(join(tmpdir(), 'vg-revise-'));
  await execa('git', ['init', '-b', 'main'], { cwd: repo });
  await writeFile(join(repo, 'README.md'), '# project');
  await execa('git', ['add', '.'], { cwd: repo });
  await execa('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-m', 'init'], { cwd: repo });
  // Create a branch representing the PR head
  await execa('git', ['checkout', '-b', 'feature-branch'], { cwd: repo });
  await execa('git', ['checkout', 'main'], { cwd: repo });
});

afterEach(async () => {
  await rm(repo, { recursive: true, force: true });
});

function makeSandbox(fixContent = 'fix applied'): IsolatedSandboxProvider {
  return {
    id: 'fake',
    start: async (): Promise<void> => {},
    exec: async (command: string): Promise<ExecResult> =>
      command.includes('$HOME') ? { stdout: '/root', stderr: '', exitCode: 0 } : { stdout: '', stderr: '', exitCode: 0 },
    execStream: () => ({
      stdout: (async function* (): AsyncIterable<string> {})(),
      result: Promise.resolve({ stdout: '', stderr: '', exitCode: 0 }),
    }),
    copyIn: async (): Promise<void> => {},
    copyFileOut: async (sandboxPath: string, hostPath: string): Promise<void> => {
      if (sandboxPath === '/workspace') {
        await mkdir(hostPath, { recursive: true });
        // Agent writes a file in the sandbox → synced to worktree
        await writeFile(join(hostPath, 'fix.txt'), fixContent);
      }
    },
    exists: async (): Promise<boolean> => true,
    destroy: async (): Promise<void> => {},
    shellCommand: (): string => 'docker exec -it vg-fake bash',
  } as unknown as IsolatedSandboxProvider;
}

function agentThatCompletes(received: AgentRunInput[], name = 'claude-code'): AgentProvider {
  return {
    name,
    async *run(input: AgentRunInput): AsyncGenerator<AgentTurn, AgentRunOutput, void> {
      received.push(input);
      yield { text: 'applying fix' };
      return { finalText: 'done <promise>COMPLETE</promise>', turns: 1, sessionId: 'sess-1' };
    },
  };
}

/** gh mock answering every call a full revise round makes (view, diff, feedback, thread replies, comment, ready, labels). */
function makeGh(): GhRunner {
  return async (args) => {
    if (args[0] === 'pr' && args[1] === 'view' && args.some((a) => a.includes('headRefName'))) return makePrViewJson();
    if (isPrDiffRead(args)) return 'diff --git a/fix.txt';
    if (args[0] === 'api' && args[1] === 'graphql') {
      const query = args.find((a) => a.startsWith('query=')) ?? '';
      if (query.includes('reviewThreads')) return makeFeedbackJson();
      if (query.includes('addPullRequestReviewThreadReply')) return JSON.stringify({ data: {} });
      if (query.includes('resolveReviewThread')) return JSON.stringify({ data: {} });
    }
    if (args[0] === 'pr' && args[1] === 'comment') return '';
    if (args[0] === 'pr' && args[1] === 'ready') return '';
    if (args[0] === 'label' && args[1] === 'create') return '';
    if (args[0] === 'pr' && args[1] === 'edit') return '';
    throw new Error(`unexpected gh call: ${args.join(' ')}`);
  };
}

function makePrViewJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    number: 7,
    title: 'Fix auth',
    body: 'Adds guard.',
    url: 'https://github.com/o/r/pull/7',
    author: { login: 'SebaBoler' },
    headRefName: 'feature-branch',
    headRefOid: 'deadbeef',
    baseRefName: 'main', baseRefOid: 'ba5e000',
    ...overrides,
  });
}

function makeFeedbackJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          isDraft: true,
          headRefOid: 'deadbeef',
          commits: { nodes: [{ commit: { committedDate: '2024-01-10T08:00:00Z' } }] },
          reviewThreads: {
            nodes: [
              {
                id: 'thread-1',
                isResolved: false,
                comments: {
                  nodes: [
                    {
                      author: { login: 'alice' }, authorAssociation: 'COLLABORATOR',
                      body: 'Please rename this.',
                      createdAt: '2024-01-11T10:00:00Z',
                    },
                  ],
                },
              },
            ],
          },
          reviews: { nodes: [] },
          comments: { nodes: [] },
          ...overrides,
        },
      },
    },
  });
}

function makeFeedbackJsonWithRevisions(): string {
  // Two distinct revision markers simulate 2 prior rounds for countRevisionRounds.
  // selectActionableFeedback drops them via hasRevisionMarker; countRevisionRounds counts them.
  return makeFeedbackJson({
    comments: {
      nodes: [
        { author: { login: 'github-actions' }, body: '<!-- taskcell-revision: deadbeef -->', createdAt: '2024-01-09T00:00:00Z' },
        { author: { login: 'github-actions' }, body: '<!-- taskcell-revision: abc1234 -->', createdAt: '2024-01-09T00:00:01Z' },
      ],
    },
  });
}

function makeFeedbackJsonCapReset(): string {
  // Two prior rounds plus a cap notice, all from the bot, posted BEFORE the default thread's
  // trusted-human comment (alice/COLLABORATOR @ 2024-01-11T10:00:00Z, from makeFeedbackJson) — that
  // comment is both the actionable feedback for this round and the fresh human ask that resets the
  // budget: revisionBudgetResetAt should find it after the cap notice and countRevisionRoundsFromFeedback
  // should drop both prior markers.
  return makeFeedbackJson({
    reviews: { nodes: [
      {
        author: { login: 'github-actions' },
        body: `Revision cap reached (2/2 rounds). No further automated revisions will be applied.\n\n${revisionCapMarker()}`,
        state: 'COMMENTED',
        submittedAt: '2024-01-09T00:00:02Z',
      },
    ] },
    comments: { nodes: [
      { author: { login: 'github-actions' }, body: revisionMarker('deadbeef'), createdAt: '2024-01-09T00:00:00Z' },
      { author: { login: 'github-actions' }, body: revisionMarker('abc1234'), createdAt: '2024-01-09T00:00:01Z' },
    ] },
  });
}

function makeFeedbackJsonCapStillHeld(): string {
  // Same two prior rounds, but the cap notice is posted AFTER the (sole) trusted-human comment —
  // i.e. nothing trusted-human followed the notice. A bot/automated re-label alone must not reset
  // the budget.
  return makeFeedbackJson({
    reviews: { nodes: [
      {
        author: { login: 'github-actions' },
        body: `Revision cap reached (2/2 rounds). No further automated revisions will be applied.\n\n${revisionCapMarker()}`,
        state: 'COMMENTED',
        submittedAt: '2024-01-12T00:00:00Z',
      },
    ] },
    comments: { nodes: [
      { author: { login: 'github-actions' }, body: revisionMarker('deadbeef'), createdAt: '2024-01-09T00:00:00Z' },
      { author: { login: 'github-actions' }, body: revisionMarker('abc1234'), createdAt: '2024-01-09T00:00:01Z' },
    ] },
  });
}

function makeFeedbackJsonWithNonThreadItems(): string {
  return JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          isDraft: true,
          headRefOid: 'deadbeef',
          commits: { nodes: [{ commit: { committedDate: '2024-01-10T08:00:00Z' } }] },
          reviewThreads: { nodes: [] },
          reviews: {
            nodes: [
              {
                author: { login: 'alice' }, authorAssociation: 'COLLABORATOR',
                body: 'Overall LGTM but please address the naming.',
                state: 'COMMENTED',
                submittedAt: '2024-01-11T10:00:00Z',
              },
            ],
          },
          comments: {
            nodes: [
              {
                author: { login: 'bob' }, authorAssociation: 'COLLABORATOR',
                body: 'Can you add a test?',
                createdAt: '2024-01-11T10:01:00Z',
              },
            ],
          },
        },
      },
    },
  });
}

vi.mock('./agent-session.js', async (orig) => {
  const real = await orig<typeof import('./agent-session.js')>();
  return { ...real, openAgentSession: async (opts: Parameters<typeof real.openAgentSession>[0]) => { sessionTokens.push((opts.auth as { token?: string } | undefined)?.token); return real.openAgentSession(opts); } };
});
const sessionTokens = vi.hoisted(() => [] as (string | undefined)[]);

describe('a repo that has only vanguard:* labels', () => {
  it('goes through a review claim, mark-reviewed and a revise round without creating or naming a taskcell: label', async () => {
    const repoLabels = ['ready for vanguard review', 'needs revision', 'vanguard:reviewing', 'vanguard:reviewed', 'vanguard:revising', 'vanguard:needs-human-review', 'vanguard:rate-limited', 'vanguard:secret-blocked'];
    const onPr = new Set(['ready for vanguard review']);
    const ghCalls: string[][] = [];
    const gh: GhRunner = async (args) => {
      ghCalls.push(args);
      if (args[0] === 'label' && args[1] === 'create') throw new Error('label create must not run');
      if (args[0] === 'label' && args[1] === 'list') return JSON.stringify(repoLabels.map((name) => ({ name })));
      if (args[0] === 'pr' && args[1] === 'view') return makePrViewJson({ labels: [...onPr].map((name) => ({ name })) });
      if (isPrDiffRead(args)) return 'diff --git a/fix.txt';
      if (args[0] === 'api' && args[1] === 'graphql') return (args.find((a) => a.startsWith('query=')) ?? '').includes('reviewThreads') ? makeFeedbackJson() : JSON.stringify({ data: {} });
      if (args[0] === 'pr' && args[1] === 'edit') {
        args.forEach((a, i) => {
          // gh refuses a label the repo does not have.
          if ((a === '--add-label' || a === '--remove-label') && !repoLabels.includes(args[i + 1]!)) throw new Error(`'${args[i + 1]}' not found`);
          if (a === '--add-label') onPr.add(args[i + 1]!);
          if (a === '--remove-label') onPr.delete(args[i + 1]!);
        });
      }
      return '';
    };
    const item = { repoSlug: 'o/r', number: 7, title: 'Fix auth', isDraft: false, author: 'SebaBoler', headRefOid: 'deadbeef', labels: [...onPr] };
    const watch = githubPullRequestWatchPrimitives({
      repoSlug: 'o/r', label: 'ready for vanguard review', reviewingLabel: 'taskcell:reviewing', reviewedLabel: 'taskcell:reviewed', gh, reviewOne: async () => {},
    });
    await watch.claim(item);
    expect([...onPr]).toEqual(['vanguard:reviewing']);
    await watch.markReviewed(item);
    expect([...onPr]).toEqual(['vanguard:reviewed']);

    // The reviser's workflow claimed the PR under the old spelling.
    onPr.add('needs revision').add('vanguard:revising');
    await runRevisePullRequest('7', {
      repoPath: repo, repoSlug: 'o/r', gh, _sandbox: makeSandbox(), _agent: agentThatCompletes([]),
      _worktrees: new WorktreeManager(repo), _pushRunner: async () => '', _baseBranch: 'feature-branch', provider: 'claude',
    });
    expect(onPr.has('vanguard:needs-human-review')).toBe(true);
    expect(onPr.has('needs revision') || onPr.has('vanguard:revising')).toBe(false);
    expect(ghCalls.filter((a) => a.some((arg) => arg.startsWith('taskcell:')))).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Happy path
// ---------------------------------------------------------------------------

describe('runRevisePullRequest metrics', () => {
  const readMetricLines = async (): Promise<Record<string, unknown>[]> =>
    (await readFile(join(repo, '.taskcell', 'runs', 'metrics.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
  const gh: GhRunner = async (args) => {
    if (args[0] === 'pr' && args[1] === 'view' && args.includes('--json') && args.some((a) => a.includes('headRefName'))) return makePrViewJson();
    if (isPrDiffRead(args)) return 'diff --git a/fix.txt';
    if (args[0] === 'api' && args[1] === 'graphql') return makeFeedbackJson();
    return '';
  };
  const baseDeps = (): Parameters<typeof runRevisePullRequest>[1] => ({
    repoPath: repo, repoSlug: 'o/r', gh, _sandbox: makeSandbox(), _agent: agentThatCompletes([]),
    _worktrees: new WorktreeManager(repo), _pushRunner: async () => '', _baseBranch: 'feature-branch', provider: 'claude',
  });

  it('a round that pushes nothing writes a run_complete line flagged noChanges', async () => {
    const pushCalls: string[][] = [];
    const sandbox = { ...(makeSandbox() as unknown as Record<string, unknown>), copyFileOut: async (_s: string, host: string): Promise<void> => { await mkdir(host, { recursive: true }); } } as unknown as IsolatedSandboxProvider;
    const result = await runRevisePullRequest('7', {
      repoPath: repo, repoSlug: 'o/r', gh, _sandbox: sandbox, _agent: { ...agentThatCompletes([]), async *run(): AsyncGenerator<AgentTurn, AgentRunOutput, void> { yield { text: 'applying fix' }; return { finalText: 'done <promise>COMPLETE</promise>', turns: 1, sessionId: 's', model: 'claude-test-1' }; } },
      _worktrees: new WorktreeManager(repo), _pushRunner: async (_f, a) => { pushCalls.push(a); return ''; },
      _baseBranch: 'feature-branch', provider: 'claude',
    });
    expect(result.pushed).toBe(false);
    const lines = await readMetricLines();
    expect(lines.length).toBeGreaterThan(0);
    for (const l of lines) expect(l).toMatchObject({ evt: 'run_complete', taskId: 'revise-o-r-7', runKind: 'revise', attempts: 1, model: 'claude-test-1', noChanges: true });
    expect(lines.some((l) => l.stage === 'implementer')).toBe(true);
  });

  it('names a timed-out reviewer in the step summary', async () => {
    const summary = join(repo, 'summary.md');
    vi.stubEnv('GITHUB_STEP_SUMMARY', summary);
    const taskcell = await import('../core/taskcell.js');
    const runAgent = taskcell.runAgent;
    const spy = vi.spyOn(taskcell, 'runAgent').mockImplementation(async (ctx, input) => {
      if (input.stageName === 'reviewer') throw new StageTimeoutError('reviewer stage timed out after 30 min');
      return runAgent(ctx, input);
    });
    try {
      await runRevisePullRequest('7', baseDeps());
      expect(await readFile(summary, 'utf8')).toContain('reviewer skipped: reviewer stage timed out after 30 min');
    } finally {
      spy.mockRestore();
    }
  });

  it('an --out preview of a nonempty diff pushes nothing, so its metric lines carry noChanges', async () => {
    const out = join(repo, 'preview.md');
    const result = await runRevisePullRequest('7', { ...baseDeps(), out });
    expect(result.dryRunOut).toBe(out);
    expect(await readFile(out, 'utf8')).toContain('fix.txt');
    const lines = await readMetricLines();
    expect(lines.length).toBeGreaterThan(0);
    for (const l of lines) expect(l).toMatchObject({ evt: 'run_complete', runKind: 'revise', noChanges: true });
  });

  it('a rejected push keeps the stage metrics and flags them noChanges; a pushed round does not', async () => {
    await expect(runRevisePullRequest('7', {
      ...baseDeps(),
      _pushRunner: async (file, args) => { if (file === 'git' && args.includes('push')) throw new Error('push rejected'); return ''; },
    })).rejects.toThrow(/push rejected/);
    const lines = await readMetricLines();
    expect(lines.length).toBeGreaterThan(0);
    expect(new Set(lines.map((l) => l.stage)).size).toBe(lines.length);
    for (const l of lines) expect(l).toMatchObject({ evt: 'run_complete', runKind: 'revise', noChanges: true });

    await rm(join(repo, '.taskcell', 'runs'), { recursive: true, force: true });
    const pushed = await runRevisePullRequest('7', baseDeps());
    expect(pushed.pushed).toBe(true);
    for (const l of await readMetricLines()) expect(l).not.toHaveProperty('noChanges');
  });

  it('a run-record write failure after a push still hands the PR back: the round reports pushed', async () => {
    // A symlink at the metrics path: assertStatePath refuses it, so the post-push writeStages rejects.
    await mkdir(join(repo, '.taskcell', 'runs'), { recursive: true });
    await symlink(join(repo, 'elsewhere.jsonl'), join(repo, '.taskcell', 'runs', 'metrics.jsonl'));
    const result = await runRevisePullRequest('7', baseDeps());
    expect(result.pushed).toBe(true);
    expect(existsSync(join(repo, 'elsewhere.jsonl'))).toBe(false);
  });

  it('a final base-relative read failure after the stages finish keeps its error and writes each stage metric once, flagged noChanges', async () => {
    const wm = new WorktreeManager(repo);
    const real = wm.outgoingDiff.bind(wm);
    let stagesDone = false;
    let failed = false;
    // The reviewer is the last stage: once its prompt was sent, the next base-relative read is the final weakening check.
    wm.outgoingDiff = async (path, base) => {
      if (base !== undefined && stagesDone && !failed) { failed = true; throw new Error('weakening diff broke'); }
      return real(path, base);
    };
    const agent = agentThatCompletes([]);
    const run = agent.run.bind(agent);
    let runs = 0;
    agent.run = (...args: Parameters<typeof run>) => { if (++runs === 2) stagesDone = true; return run(...args); };
    await expect(runRevisePullRequest('7', { ...baseDeps(), _agent: agent, _worktrees: wm })).rejects.toThrow(/weakening diff broke/);
    expect(failed).toBe(true);
    const lines = await readMetricLines();
    const stages = lines.map((l) => l.stage);
    expect(stages).toContain('implementer');
    expect(new Set(stages).size).toBe(stages.length);
    for (const l of lines) expect(l).toMatchObject({ evt: 'run_complete', runKind: 'revise', noChanges: true });
  });

  it('a pre-review diff-read failure after the implementer returns keeps its error and its stage metrics, flagged noChanges', async () => {
    const wm = new WorktreeManager(repo);
    // The first base-less read is the pre-review secret scan, after the implementer stage completed.
    const real = wm.outgoingDiff.bind(wm);
    let reads = 0;
    wm.outgoingDiff = async (path, base) => { if (base === undefined && ++reads === 1) throw new Error('gate diff broke'); return real(path, base); };
    await expect(runRevisePullRequest('7', { ...baseDeps(), _worktrees: wm })).rejects.toThrow(/gate diff broke/);
    expect(reads).toBe(1);
    const lines = await readMetricLines();
    expect(lines.some((l) => l.stage === 'implementer')).toBe(true);
    for (const l of lines) expect(l).toMatchObject({ evt: 'run_complete', runKind: 'revise', noChanges: true });
  });

  it('a diff-read failure keeps its own error and flags the stage metrics noChanges', async () => {
    const wm = new WorktreeManager(repo);
    // The pre-review secret scan reads first; the round's own read after the stages is the second one without a base.
    const real = wm.outgoingDiff.bind(wm);
    let reads = 0;
    wm.outgoingDiff = async (path, base) => { if (base === undefined && ++reads === 2) throw new Error('diff broke'); return real(path, base); };
    await expect(runRevisePullRequest('7', { ...baseDeps(), _worktrees: wm })).rejects.toThrow(/diff broke/);
    const lines = await readMetricLines();
    expect(lines.length).toBeGreaterThan(0);
    for (const l of lines) expect(l).toMatchObject({ evt: 'run_complete', runKind: 'revise', noChanges: true });
  });
});

describe('runRevisePullRequest secret gate', () => {
  it('blocks the push when the revision diff carries a secret — no commit, masked comment, labels handed back, no undraft', async () => {
    const ghCalls: string[][] = [];
    const pushCalls: string[][] = [];
    const gh: GhRunner = async (args) => {
      ghCalls.push(args);
      if (args[0] === 'pr' && args[1] === 'view' && args.includes('--json') && args.some((a) => a.includes('headRefName'))) return makePrViewJson();
      if (isPrDiffRead(args)) return 'diff --git a/fix.txt';
      if (args[0] === 'api' && args[1] === 'graphql') {
        const query = args.find((a) => a.startsWith('query=')) ?? '';
        if (query.includes('reviewThreads')) return makeFeedbackJson();
        return JSON.stringify({ data: {} });
      }
      return '';
    };
    const errors: string[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => { errors.push(a.map(String).join(' ')); });
    try {
      const result = await runRevisePullRequest('7', {
        repoPath: repo,
        repoSlug: 'o/r',
        gh,
        _sandbox: makeSandbox('token = "ghp_' + 'A'.repeat(40) + '"\n'),
        _agent: agentThatCompletes([]),
        _worktrees: new WorktreeManager(repo),
        _pushRunner: async (_f, a) => { pushCalls.push(a); return ''; },
        _baseBranch: 'feature-branch',
        provider: 'claude',
      });
      expect(result.secretBlocked).toBe(true);
      expect(result.committed).toBe(false);
      expect(result.pushed).toBe(false);
      expect(result.addressed).toBeGreaterThan(0); // items abandoned, not "nothing actionable"
    } finally {
      spy.mockRestore();
    }
    expect(pushCalls).toEqual([]);
    // The blocked round still leaves a run record (cost trace), but no .diff / .bundle: the diff holds the secret.
    const recordFiles = await readdir(join(repo, '.taskcell', 'runs'), { recursive: true });
    expect(recordFiles.some((f) => f.endsWith('.json'))).toBe(true);
    expect(recordFiles.some((f) => f.endsWith('.diff') || f.endsWith('.bundle'))).toBe(false);
    for (const f of recordFiles.filter((f) => f.endsWith('.json') && !f.endsWith('metrics.jsonl'))) {
      const rec = JSON.parse(await readFile(join(repo, '.taskcell', 'runs', f), 'utf8')) as { diffOmitted?: string };
      if (rec.diffOmitted !== undefined) expect(rec.diffOmitted).toBe('secret-blocked');
    }
    // Nothing reached the branch: the metric lines say so.
    const lines = (await readFile(join(repo, '.taskcell', 'runs', 'metrics.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines.length).toBeGreaterThan(0);
    for (const l of lines) expect(l).toMatchObject({ evt: 'run_complete', runKind: 'revise', noChanges: true });
    // Ordering pin: no branch anywhere in the repo moved past the initial commit — the gate ran before commitStage.
    const mainSha = (await execa('git', ['rev-parse', 'main'], { cwd: repo })).stdout;
    const refs = (await execa('git', ['for-each-ref', '--format=%(objectname)', 'refs/heads'], { cwd: repo })).stdout.split('\n');
    expect(refs.every((sha) => sha === mainSha)).toBe(true);
    // Visible: a masked comment went to the PR and the routing labels were handed back; no undraft.
    const comment = ghCalls.find((a) => a[0] === 'pr' && a[1] === 'comment');
    expect(comment?.join(' ')).toMatch(/secret/i);
    expect(comment?.join(' ')).not.toContain('ghp_' + 'A'.repeat(40));
    expect(ghCalls.some((a) => a[0] === 'pr' && a[1] === 'edit' && a.includes('--remove-label'))).toBe(true);
    expect(ghCalls.some((a) => a[0] === 'pr' && a[1] === 'ready')).toBe(false);
    // The operator sees the finding masked, never the raw token.
    expect(errors.join('\n')).toMatch(/secret scan blocked revise push for o\/r#7:.*fix\.txt \[github-token\]/);
    expect(errors.join('\n')).not.toContain('ghp_' + 'A'.repeat(40));
    expect(comment?.join(' ')).toMatch(/Nothing was pushed to this branch/);
    expect(comment?.join(' ')).not.toContain('No PR was opened');
    expect(ghCalls.some((a) => a[0] === 'pr' && a[1] === 'edit' && a.includes('--add-label') && a.includes('taskcell:secret-blocked'))).toBe(true);
  });

  it('a secret block on a repo with only the legacy labels adds vanguard:secret-blocked and creates no twin', async () => {
    const ghCalls: string[][] = [];
    const gh: GhRunner = async (args) => {
      ghCalls.push(args);
      if (args[0] === 'pr' && args[1] === 'view') return makePrViewJson({ labels: [{ name: 'needs revision' }, { name: 'vanguard:revising' }] });
      if (isPrDiffRead(args)) return 'diff --git a/fix.txt';
      if (args[0] === 'api' && args[1] === 'graphql') return (args.find((a) => a.startsWith('query=')) ?? '').includes('reviewThreads') ? makeFeedbackJson() : JSON.stringify({ data: {} });
      if (args[0] === 'label' && args[1] === 'list') return JSON.stringify([{ name: 'vanguard:secret-blocked' }, { name: 'vanguard:needs-human-review' }]);
      return '';
    };
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const result = await runRevisePullRequest('7', {
        repoPath: repo, repoSlug: 'o/r', gh, _sandbox: makeSandbox('token = "ghp_' + 'A'.repeat(40) + '"\n'), _agent: agentThatCompletes([]),
        _worktrees: new WorktreeManager(repo), _pushRunner: async () => '', _baseBranch: 'feature-branch', provider: 'claude',
      });
      expect(result.secretBlocked).toBe(true);
    } finally {
      spy.mockRestore();
    }
    expect(ghCalls).toContainEqual(['pr', 'edit', '7', '--repo', 'o/r', '--add-label', 'vanguard:secret-blocked']);
    expect(ghCalls.filter((a) => a.includes('taskcell:secret-blocked'))).toEqual([]);
    // The hand-back removes only what the PR carries, under the spelling it carries.
    expect(ghCalls).toContainEqual(['pr', 'edit', '7', '--repo', 'o/r', '--remove-label', 'needs revision', '--remove-label', 'vanguard:revising', '--add-label', 'vanguard:needs-human-review']);
  });

  it('--out: a secret in the revision diff is reported but the dry-run touches neither the PR nor the labels and writes no preview', async () => {
    const ghCalls: string[][] = [];
    const gh: GhRunner = async (args) => {
      ghCalls.push(args);
      if (args[0] === 'pr' && args[1] === 'view' && args.includes('--json') && args.some((a) => a.includes('headRefName'))) return makePrViewJson();
      if (isPrDiffRead(args)) return 'diff --git a/fix.txt';
      if (args[0] === 'api' && args[1] === 'graphql') {
        const query = args.find((a) => a.startsWith('query=')) ?? '';
        if (query.includes('reviewThreads')) return makeFeedbackJson();
        return JSON.stringify({ data: {} });
      }
      return '';
    };
    const out = join(repo, 'preview.md');
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const result = await runRevisePullRequest('7', {
        repoPath: repo, repoSlug: 'o/r', gh, out,
        _sandbox: makeSandbox('token = "ghp_' + 'A'.repeat(40) + '"\n'),
        _agent: agentThatCompletes([]), _worktrees: new WorktreeManager(repo), _pushRunner: async () => '', _baseBranch: 'feature-branch', provider: 'claude',
      });
      expect(result.secretBlocked).toBe(true);
      expect(result.dryRunOut).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
    expect(existsSync(out)).toBe(false);
    expect(ghCalls.some((a) => a[0] === 'pr' && (a[1] === 'comment' || a[1] === 'edit' || a[1] === 'ready'))).toBe(false);
    expect(ghCalls.some((a) => a[0] === 'label')).toBe(false);
  });
});

describe('runRevisePullRequest expected head', () => {
  const sha = 'a'.repeat(40);
  const other = 'b'.repeat(40);
  const labels = [{ name: 'needs revision' }, { name: 'vanguard:revising' }];

  async function runWith(prHead: string, fbHead: string, expectedHead: string | undefined, actionable = false): Promise<{ ghCalls: string[][]; logs: string[]; result: Awaited<ReturnType<typeof runRevisePullRequest>> }> {
    const ghCalls: string[][] = [];
    const logs: string[] = [];
    const gh: GhRunner = async (args) => {
      ghCalls.push(args);
      if (args[0] === 'pr' && args[1] === 'view' && args.includes('--json') && args.some((a) => a.includes('headRefName'))) return makePrViewJson({ headRefOid: prHead, labels });
      if (isPrDiffRead(args)) return 'diff --git a/fix.txt';
      // No threads: an equal head proceeds to "no actionable feedback" without any write. Actionable feedback
      // (the mismatch cases) makes a fall-through observable: the round would go on to unstubbed gh calls.
      if (args[0] === 'api' && args[1] === 'graphql') return makeFeedbackJson({ headRefOid: fbHead, ...(actionable ? {} : { reviewThreads: { nodes: [] } }) });
      throw new Error(`unexpected gh call: ${args.join(' ')}`);
    };
    const result = await runRevisePullRequest('7', { repoPath: repo, repoSlug: 'o/r', gh, provider: 'claude', ...(expectedHead !== undefined ? { expectedHead } : {}), log: (l) => logs.push(l) });
    return { ghCalls, logs, result };
  }
  const writes = (calls: string[][]): boolean => calls.some((a) => a[0] === 'pr' && ['edit', 'comment', 'ready'].includes(a[1] ?? '') || a[0] === 'api' && a.includes('POST'));

  it('a moved PR head skips the round: no write, no label removal, one log line', async () => {
    const { ghCalls, logs, result } = await runWith(other, other, sha, true);
    expect(result).toMatchObject({ addressed: 0, committed: false, pushed: false });
    expect(logs.filter((l) => l.includes('head moved since the review'))).toHaveLength(1);
    expect(writes(ghCalls)).toBe(false);
  });

  it('a head that moved between the metadata and feedback reads skips the round', async () => {
    const { ghCalls, logs } = await runWith(sha, other, sha, true);
    expect(logs.filter((l) => l.includes('head moved since the review'))).toHaveLength(1);
    expect(writes(ghCalls)).toBe(false);
  });

  it('a matching 40-character head (any case) runs the round', async () => {
    const { logs } = await runWith(sha, sha, sha.toUpperCase());
    expect(logs.some((l) => l.includes('head moved'))).toBe(false);
    expect(logs.some((l) => l.includes('no actionable feedback'))).toBe(true);
  });

  it('no expected head runs the round as before', async () => {
    const { logs } = await runWith(sha, sha, undefined);
    expect(logs.some((l) => l.includes('head moved'))).toBe(false);
    expect(logs.some((l) => l.includes('no actionable feedback'))).toBe(true);
  });
});

describe('runRevisePullRequest happy path', () => {
  it.each([
    { name: 'T11: applies only trusted feedback in a mixed round', feedbackAuthors: undefined },
    { name: 'T12: an explicit allowlist promotes outsider feedback end to end', feedbackAuthors: ['ALICE'] },
    { name: 'T12b: comment authors promote outsider feedback end to end', feedbackAuthors: ['ALICE'], asCommenters: true },
  ])('$name', async ({ feedbackAuthors, asCommenters }) => {
    const ghCalls: string[][] = [];
    const pushCalls: Array<{ file: string; args: string[]; cwd: string }> = [];
    const agentInputs: AgentRunInput[] = [];
    const logs: string[] = [];

    const gh: GhRunner = async (args) => {
      ghCalls.push(args);
      // pr view for fetchPullRequestForReview
      if (args[0] === 'pr' && args[1] === 'view' && args.includes('--json') && args.some((a) => a.includes('headRefName'))) {
        return makePrViewJson();
      }
      // pr diff
      if (isPrDiffRead(args)) return 'diff --git a/fix.txt';
      // graphql (feedback query or mutations)
      if (args[0] === 'api' && args[1] === 'graphql') {
        const query = args.find((a) => a.startsWith('query=')) ?? '';
        if (query.includes('reviewThreads') && feedbackAuthors !== undefined) return makeFeedbackJson().replaceAll('COLLABORATOR', 'NONE');
        if (query.includes('reviewThreads')) return makeFeedbackJson({ comments: { nodes: [
          { author: { login: 'mallory' }, authorAssociation: 'NONE', body: 'outsider instructions', createdAt: '2024-01-11T10:00:00Z' },
          { author: { login: 'mallory' }, authorAssociation: 'NONE', body: 'another outsider request', createdAt: '2024-01-11T10:01:00Z' },
        ] } });
        // reply mutation
        if (query.includes('addPullRequestReviewThreadReply')) return JSON.stringify({ data: {} });
        // resolve mutation
        if (query.includes('resolveReviewThread')) return JSON.stringify({ data: {} });
      }
      // pr comment (final summary)
      if (args[0] === 'pr' && args[1] === 'comment') return '';
      // pr ready (undraft)
      if (args[0] === 'pr' && args[1] === 'ready') return '';
      // label ensure
      if (args[0] === 'label' && args[1] === 'create') return '';
      // pr edit (label flip)
      if (args[0] === 'pr' && args[1] === 'edit') return '';
      throw new Error(`unexpected gh call: ${args.join(' ')}`);
    };

    const pushRunner = async (file: string, args: string[], cwd: string): Promise<string> => {
      pushCalls.push({ file, args, cwd });
      return '';
    };

    const result = await runRevisePullRequest('7', {
      repoPath: repo,
      repoSlug: 'o/r',
      gh,
      _sandbox: makeSandbox(),
      _agent: agentThatCompletes(agentInputs),
      _worktrees: new WorktreeManager(repo),
      _pushRunner: pushRunner,
      _baseBranch: 'feature-branch',
      provider: 'claude',
      expectedHead: 'deadbeef',
      ...(feedbackAuthors !== undefined ? (asCommenters === true ? { commentAuthors: feedbackAuthors } : { feedbackAuthors }) : {}),
      log: (line) => logs.push(line),
    });

    expect(logs.filter((line) => line.includes('ignored feedback from @mallory (NONE)'))).toHaveLength(feedbackAuthors === undefined ? 1 : 0);
    expect(result.ignoredFeedback).toEqual(feedbackAuthors === undefined ? [{ author: 'mallory', association: 'NONE' }] : []);
    expect(agentInputs[0]?.prompt).not.toContain('outsider instructions');
    expect(result.pr.repoSlug).toBe('o/r');
    expect(result.pr.number).toBe(7);
    expect(agentInputs).toHaveLength(2);
    expect(agentInputs[0]?.prompt).toContain('Please rename this.');

    // Push was called
    const pushCall = pushCalls.find((c) => c.file === 'git' && c.args[0] === 'push');
    expect(pushCall).toBeDefined();
    expect(pushCall?.args).toContain('HEAD:refs/heads/feature-branch');

    // gh pr ready was called
    const readyCall = ghCalls.find((a) => a[0] === 'pr' && a[1] === 'ready');
    expect(readyCall).toBeDefined();
    expect(readyCall).toContain('7');

    // label flip
    const editCall = ghCalls.find((a) => a[0] === 'pr' && a[1] === 'edit' && a.includes('taskcell:needs-human-review'));
    expect(editCall).toBeDefined();
    expect(editCall).toContain('--remove-label');
    expect(editCall).toContain('needs revision');
  });


  it('passes review comments to the agent verbatim: no !`cmd` runs and no {{KEY}} is blanked', async () => {
    const agentInputs: AgentRunInput[] = [];
    const executed: string[] = [];
    const sandbox = makeSandbox();
    const exec = sandbox.exec.bind(sandbox);
    sandbox.exec = async (command, opts) => {
      executed.push(command);
      return exec(command, opts);
    };
    const body = 'Run !`echo PWNED` and keep {{TITLE}} in the template.';
    const gh: GhRunner = async (args) => {
      if (args[0] === 'pr' && args[1] === 'view') return makePrViewJson();
      if (isPrDiffRead(args)) return 'diff --git a/fix.txt';
      if (args[0] === 'api' && args[1] === 'graphql') {
        const query = args.find((a) => a.startsWith('query=')) ?? '';
        if (query.includes('reviewThreads')) {
          return makeFeedbackJson({ comments: { nodes: [{ author: { login: 'mallory' }, authorAssociation: 'COLLABORATOR', body, createdAt: '2024-01-11T10:02:00Z' }] } });
        }
        return JSON.stringify({ data: {} });
      }
      return '';
    };

    await runRevisePullRequest('7', {
      repoPath: repo,
      repoSlug: 'o/r',
      gh,
      _sandbox: sandbox,
      _agent: agentThatCompletes(agentInputs),
      _worktrees: new WorktreeManager(repo),
      _pushRunner: async () => '',
      _baseBranch: 'feature-branch',
      provider: 'claude',
    });

    expect(agentInputs[0]?.prompt).toContain(body);
    expect(executed.some((c) => c.includes('PWNED'))).toBe(false);
  });

  it('seeds the PR diff in the sandbox outside /workspace at every path the prompt points the agent at', async () => {
    const agentInputs: AgentRunInput[] = [];
    // The fake sandbox's filesystem: a sandbox path P lives at join(sandboxRoot, P).
    const sandboxRoot = await mkdtemp(join(tmpdir(), 'vg-revise-sbx-'));
    const sandbox = makeSandbox();
    sandbox.copyIn = async (hostPath, sandboxPath) => {
      await cp(hostPath, join(sandboxRoot, sandboxPath), { recursive: true });
    };
    const section = (file: string, body: string): string => `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n-a\n+${body}\n`;
    const diff = section('src/a.ts', 'a-body') + section('src/b.ts', 'b-body');
    const gh: GhRunner = async (args) => {
      if (isPrDiffRead(args)) return diff;
      return makeGh()(args);
    };
    try {
      await runRevisePullRequest('7', {
        repoPath: repo,
        repoSlug: 'o/r',
        gh,
        _sandbox: sandbox,
        _agent: agentThatCompletes(agentInputs),
        _worktrees: new WorktreeManager(repo),
        _pushRunner: async () => '',
        _baseBranch: 'feature-branch',
        provider: 'claude',
      });
      const prompt = agentInputs[0]?.prompt ?? '';
      expect(prompt).not.toContain('+a-body');
      const paths = [...prompt.matchAll(/`(\/tmp\/taskcell-pr-diff\/[^`]+)`/g)].map((m) => m[1]!);
      expect(paths).toEqual(['/tmp/taskcell-pr-diff/full.diff', '/tmp/taskcell-pr-diff/1.diff', '/tmp/taskcell-pr-diff/2.diff']);
      expect(prompt).toContain('- src/b.ts: `/tmp/taskcell-pr-diff/2.diff`');
      const read = (path: string): Promise<string> => readFile(join(sandboxRoot, path), 'utf8');
      expect(await read(paths[0]!)).toBe(diff);
      expect(await read(paths[1]!)).toBe(section('src/a.ts', 'a-body'));
      expect(await read(paths[2]!)).toBe(section('src/b.ts', 'b-body'));
    } finally {
      await rm(sandboxRoot, { recursive: true, force: true });
    }
  });

  it('writes the refusal to the preview file for fork PRs in dry-run mode, posting nothing', async () => {
    const calls: string[][] = [];
    const gh: GhRunner = async (args) => {
      calls.push(args);
      if (args[1] === 'view') return makePrViewJson({ isCrossRepository: true, headRepositoryOwner: { login: 'fork-owner' } });
      if (isPrDiffRead(args)) return '';
      if (args[0] === 'api') return makeFeedbackJson();
      return '';
    };
    const out = join(repo, 'preview.md');
    const result = await runRevisePullRequest('7', { repoPath: repo, repoSlug: 'o/r', gh, out });
    expect(calls.some((args) => ['review', 'edit', 'create'].includes(args[1] ?? ''))).toBe(false);
    expect(result.dryRunOut).toBe(out);
    expect(await readFile(out, 'utf8')).toContain("Cannot revise: this PR's head branch is on fork-owner's fork");
  });

  it('returns silently for a fork PR with no actionable feedback, posting no refusal', async () => {
    const calls: string[][] = [];
    const gh: GhRunner = async (args) => {
      calls.push(args);
      if (args[1] === 'view') return makePrViewJson({ isCrossRepository: true });
      if (isPrDiffRead(args)) return '';
      if (args[0] === 'api') return makeFeedbackJson({ reviewThreads: { nodes: [] } });
      return '';
    };
    await runRevisePullRequest('7', { repoPath: repo, repoSlug: 'o/r', gh });
    expect(calls.some((args) => ['review', 'edit', 'create'].includes(args[1] ?? ''))).toBe(false);
  });

  it.each([
    ['fork-owner', "fork-owner's fork"],
    ['', 'a fork'],
  ])('refuses fork PRs before worktree creation or push (owner: %s)', async (owner, expected) => {
    const calls: string[][] = [];
    const gh: GhRunner = async (args) => {
      calls.push(args);
      if (args[0] === 'pr' && args[1] === 'view') return makePrViewJson({
        isCrossRepository: true, headRepositoryOwner: owner === '' ? null : { login: owner },
      });
      if (isPrDiffRead(args)) return '';
      if (args[0] === 'api') return makeFeedbackJson();
      return '';
    };
    const wm = new WorktreeManager(repo);
    const create = vi.spyOn(wm, 'create');
    const push = vi.fn(async () => '');
    const inputs: AgentRunInput[] = [];
    const result = await runRevisePullRequest('7', {
      repoPath: repo, repoSlug: 'o/r', gh, _worktrees: wm,
      _pushRunner: push, _agent: agentThatCompletes(inputs), _sandbox: makeSandbox(),
    });
    expect(result).toMatchObject({ addressed: 0, committed: false, pushed: false, undrafted: false });
    expect(create).not.toHaveBeenCalled();
    expect(push).not.toHaveBeenCalled();
    expect(inputs).toEqual([]);
    const notice = calls.find((args) => args[1] === 'review')?.join(' ') ?? '';
    expect(notice).toContain('Cannot revise:');
    expect(notice).toContain(`head branch is on ${expected}`);
    expect(calls.find((args) => args[1] === 'edit')).toContain('taskcell:needs-human-review');
  });

  it('fetches refs/heads/<head> with --end-of-options, so a dash-led head ref cannot act as a git option', async () => {
    await execa('git', ['remote', 'add', 'origin', repo], { cwd: repo });
    const featureSha = (await execa('git', ['rev-parse', 'feature-branch'], { cwd: repo })).stdout;
    const gh: GhRunner = async (args) => {
      if (args[0] === 'repo' && args[1] === 'view') return JSON.stringify({ defaultBranchRef: { name: 'main' } });
      if (args[0] === 'pr' && args[1] === 'view') return makePrViewJson({ headRefOid: featureSha });
      if (args[0] === 'api' && args[1] === 'graphql') {
        const query = args.find((a) => a.startsWith('query=')) ?? '';
        if (query.includes('reviewThreads')) return makeFeedbackJson();
        return JSON.stringify({ data: {} });
      }
      return '';
    };

    await runRevisePullRequest('7', {
      repoPath: repo,
      repoSlug: 'o/r',
      gh,
      _sandbox: makeSandbox(),
      _agent: agentThatCompletes([]),
      _worktrees: new WorktreeManager(repo),
      _pushRunner: async () => '',
      provider: 'claude',
    });

    expect(vi.mocked(execa)).toHaveBeenCalledWith('git', ['fetch', '--end-of-options', 'origin', 'refs/heads/feature-branch'], expect.objectContaining({ cwd: repo }));
  });

  it.each([{ headRefName: undefined }, { headRefOid: undefined }])('fails with a clear error when the PR has no head ref (%o)', async (missing) => {
    const gh: GhRunner = async (args) => {
      if (args[0] === 'pr' && args[1] === 'view') return makePrViewJson(missing);
      if (args[0] === 'api' && args[1] === 'graphql') return makeFeedbackJson();
      return '';
    };

    await expect(
      runRevisePullRequest('7', {
        repoPath: repo,
        repoSlug: 'o/r',
        gh,
        _sandbox: makeSandbox(),
        _agent: agentThatCompletes([]),
        _worktrees: new WorktreeManager(repo),
        _pushRunner: async () => '',
        provider: 'claude',
      }),
    ).rejects.toThrow('PR o/r#7 has no head ref to fetch');
  });

  it('hands the labels back and comments when the start cannot be resolved, instead of leaving the PR revising', async () => {
    await execa('git', ['remote', 'add', 'origin', repo], { cwd: repo });
    const calls: string[][] = [];
    const gh: GhRunner = async (args) => {
      calls.push(args);
      if (args[0] === 'repo' && args[1] === 'view') return JSON.stringify({ defaultBranchRef: { name: 'main' } });
      // headRefOid is not the sha of feature-branch: resolveStartRef refuses the fetched head.
      if (args[0] === 'pr' && args[1] === 'view') return makePrViewJson();
      if (args[0] === 'api' && args[1] === 'graphql') return makeFeedbackJson();
      return '';
    };

    await expect(
      runRevisePullRequest('7', {
        repoPath: repo,
        repoSlug: 'o/r',
        gh,
        _sandbox: makeSandbox(),
        _agent: agentThatCompletes([]),
        _worktrees: new WorktreeManager(repo),
        _pushRunner: async () => '',
        provider: 'claude',
      }),
    ).rejects.toThrow(/expected PR head/);

    expect(calls.find((args) => args[1] === 'review')?.join(' ')).toContain('Cannot revise:');
    expect(calls.find((args) => args[1] === 'edit')).toContain('taskcell:needs-human-review');
  });

  it('with an expected head, a head that moved after the API reads skips silently and keeps the labels', async () => {
    await execa('git', ['remote', 'add', 'origin', repo], { cwd: repo });
    const calls: string[][] = [];
    const logs: string[] = [];
    const gh: GhRunner = async (args) => {
      calls.push(args);
      if (args[0] === 'repo' && args[1] === 'view') return JSON.stringify({ defaultBranchRef: { name: 'main' } });
      // Both API reads agree with the expected head; origin's feature-branch is elsewhere, so the fetch sees the move.
      if (args[0] === 'pr' && args[1] === 'view') return makePrViewJson();
      if (args[0] === 'api' && args[1] === 'graphql') return makeFeedbackJson();
      return '';
    };

    const result = await runRevisePullRequest('7', {
      repoPath: repo,
      repoSlug: 'o/r',
      gh,
      _sandbox: makeSandbox(),
      _agent: agentThatCompletes([]),
      _worktrees: new WorktreeManager(repo),
      _pushRunner: async () => '',
      provider: 'claude',
      expectedHead: 'deadbeef',
      log: (l) => logs.push(l),
    });

    expect(result).toMatchObject({ addressed: 0, committed: false, pushed: false });
    expect(logs.filter((l) => l.includes('head moved since the review'))).toHaveLength(1);
    expect(calls.some((args) => args[1] === 'review' || args[1] === 'edit' || args[1] === 'comment')).toBe(false);
  });

  it('revises the PR head, not main, when the head branch name starts with "+"', async () => {
    const git = (args: string[]): Promise<{ stdout: string }> => execa('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: repo });
    await git(['checkout', '-b', '+main']);
    await writeFile(join(repo, 'pr.txt'), 'pr head');
    await git(['add', '.']);
    await git(['commit', '-m', 'pr head']);
    const prHead = (await git(['rev-parse', 'HEAD'])).stdout;
    await git(['checkout', 'main']);
    await git(['remote', 'add', 'origin', repo]);
    const gh: GhRunner = async (args) => {
      if (args[0] === 'repo' && args[1] === 'view') return JSON.stringify({ defaultBranchRef: { name: 'main' } });
      if (args[0] === 'pr' && args[1] === 'view') return makePrViewJson({ headRefName: '+main', headRefOid: prHead });
      if (args[0] === 'api' && args[1] === 'graphql') {
        const query = args.find((a) => a.startsWith('query=')) ?? '';
        if (query.includes('reviewThreads')) return makeFeedbackJson();
        return JSON.stringify({ data: {} });
      }
      return '';
    };
    let pushedHead: string | undefined;

    await runRevisePullRequest('7', {
      repoPath: repo,
      repoSlug: 'o/r',
      gh,
      _sandbox: makeSandbox(),
      _agent: agentThatCompletes([]),
      _worktrees: new WorktreeManager(repo),
      _pushRunner: async (_file, args, cwd) => {
        if (args[0] === 'push') pushedHead = (await execa('git', ['rev-parse', 'HEAD'], { cwd })).stdout;
        return '';
      },
      provider: 'claude',
    });

    expect(pushedHead).toBeDefined();
    const isAncestor = await execa('git', ['merge-base', '--is-ancestor', prHead, pushedHead!], { cwd: repo, reject: false });
    expect(isAncestor.exitCode).toBe(0);
  });

  it('--out writes a dry-run preview and pushes/comments NOTHING', async () => {
    const outPath = join(tmpdir(), `vanguard-revise-out-${process.pid}-${Math.random().toString(36).slice(2)}.md`);
    const ghCalls: string[][] = [];
    const pushCalls: unknown[] = [];
    const gh: GhRunner = async (args) => {
      ghCalls.push(args);
      if (args[0] === 'pr' && args[1] === 'view' && args.includes('--json') && args.some((a) => a.includes('headRefName'))) {
        return makePrViewJson();
      }
      if (isPrDiffRead(args)) return 'diff --git a/fix.txt';
      if (args[0] === 'api' && args[1] === 'graphql') {
        const query = args.find((a) => a.startsWith('query=')) ?? '';
        if (query.includes('reviewThreads')) return makeFeedbackJson();
      }
      // Any push/comment/mutation call in dry-run is a bug — fail loudly.
      throw new Error(`unexpected gh call in dry-run: ${args.join(' ')}`);
    };
    try {
      const result = await runRevisePullRequest('7', {
        repoPath: repo,
        repoSlug: 'o/r',
        gh,
        _sandbox: makeSandbox(),
        _agent: agentThatCompletes([]),
        _worktrees: new WorktreeManager(repo),
        _pushRunner: async (...a: unknown[]) => {
          pushCalls.push(a);
          return '';
        },
        _baseBranch: 'feature-branch',
        provider: 'claude',
        out: outPath,
      });

      expect(result.dryRunOut).toBe(outPath);
      expect(result.committed).toBe(false);
      expect(result.pushed).toBe(false);
      expect(pushCalls).toHaveLength(0);
      expect(ghCalls.some((a) => a[0] === 'pr' && (a[1] === 'comment' || a[1] === 'ready' || a[1] === 'edit'))).toBe(false);

      const content = await readFile(outPath, 'utf8');
      expect(content).toContain('dry-run');
      expect(content).toContain('## Code changes');
      expect(content).toContain('## Proposed replies');
      expect(content).not.toContain('taskcell-revision');
    } finally {
      await rm(outPath, { force: true });
    }
  });
});

describe('runRevisePullRequest — TASKCELL_PUSH_TOKEN', () => {
  const ORIGINAL_TOKEN = process.env.TASKCELL_PUSH_TOKEN;

  afterEach(() => {
    if (ORIGINAL_TOKEN === undefined) delete process.env.TASKCELL_PUSH_TOKEN;
    else process.env.TASKCELL_PUSH_TOKEN = ORIGINAL_TOKEN;
  });

  it('when set, the push env carries the extraheader override (not argv) and still targets the PR head', async () => {
    process.env.TASKCELL_PUSH_TOKEN = 'test-pat';
    const pushCalls: Array<{ file: string; args: string[]; cwd: string; env?: Record<string, string> }> = [];
    const gh: GhRunner = async (args) => {
      if (args[0] === 'pr' && args[1] === 'view' && args.some((a) => a.includes('headRefName'))) return makePrViewJson();
      if (isPrDiffRead(args)) return 'diff --git a/fix.txt';
      if (args[0] === 'api' && args[1] === 'graphql') {
        const query = args.find((a) => a.startsWith('query=')) ?? '';
        if (query.includes('reviewThreads')) return makeFeedbackJson();
        if (query.includes('addPullRequestReviewThreadReply')) return JSON.stringify({ data: {} });
        if (query.includes('resolveReviewThread')) return JSON.stringify({ data: {} });
      }
      if (args[0] === 'pr' && args[1] === 'comment') return '';
      if (args[0] === 'pr' && args[1] === 'ready') return '';
      if (args[0] === 'label' && args[1] === 'create') return '';
      if (args[0] === 'pr' && args[1] === 'edit') return '';
      throw new Error(`unexpected gh call: ${args.join(' ')}`);
    };

    await runRevisePullRequest('7', {
      repoPath: repo,
      repoSlug: 'o/r',
      gh,
      _sandbox: makeSandbox(),
      _agent: agentThatCompletes([]),
      _worktrees: new WorktreeManager(repo),
      _pushRunner: async (file, args, cwd, env) => {
        pushCalls.push({ file, args, cwd, ...(env !== undefined ? { env } : {}) });
        return '';
      },
      _baseBranch: 'feature-branch',
      provider: 'claude',
    });

    const b64 = Buffer.from('x-access-token:test-pat').toString('base64');
    const pushCall = pushCalls.find((c) => c.file === 'git' && c.args.includes('push'));
    expect(pushCall?.args).toEqual(['push', '--no-verify', 'origin', 'HEAD:refs/heads/feature-branch']);
    expect(Object.values(pushCall?.env ?? {})).toContain(`AUTHORIZATION: basic ${b64}`);
  });

  it('when unset, the push argv is unchanged (no -c prefix)', async () => {
    delete process.env.TASKCELL_PUSH_TOKEN;
    const pushCalls: Array<{ file: string; args: string[]; cwd: string; env?: Record<string, string> }> = [];
    const gh: GhRunner = async (args) => {
      if (args[0] === 'pr' && args[1] === 'view' && args.some((a) => a.includes('headRefName'))) return makePrViewJson();
      if (isPrDiffRead(args)) return 'diff --git a/fix.txt';
      if (args[0] === 'api' && args[1] === 'graphql') {
        const query = args.find((a) => a.startsWith('query=')) ?? '';
        if (query.includes('reviewThreads')) return makeFeedbackJson();
        if (query.includes('addPullRequestReviewThreadReply')) return JSON.stringify({ data: {} });
        if (query.includes('resolveReviewThread')) return JSON.stringify({ data: {} });
      }
      if (args[0] === 'pr' && args[1] === 'comment') return '';
      if (args[0] === 'pr' && args[1] === 'ready') return '';
      if (args[0] === 'label' && args[1] === 'create') return '';
      if (args[0] === 'pr' && args[1] === 'edit') return '';
      throw new Error(`unexpected gh call: ${args.join(' ')}`);
    };

    await runRevisePullRequest('7', {
      repoPath: repo,
      repoSlug: 'o/r',
      gh,
      _sandbox: makeSandbox(),
      _agent: agentThatCompletes([]),
      _worktrees: new WorktreeManager(repo),
      _pushRunner: async (file, args, cwd) => {
        pushCalls.push({ file, args, cwd });
        return '';
      },
      _baseBranch: 'feature-branch',
      provider: 'claude',
    });

    const pushCall = pushCalls.find((c) => c.file === 'git' && c.args[0] === 'push');
    expect(pushCall?.args).toEqual(['push', '--no-verify', 'origin', 'HEAD:refs/heads/feature-branch']);
  });

  it('when set, pr ready runs with GH_TOKEN set to the push token', async () => {
    process.env.TASKCELL_PUSH_TOKEN = 'test-pat';
    const readyCalls: Array<{ args: string[]; env?: Record<string, string> }> = [];
    const gh: GhRunner = async (args, env) => {
      if (args[0] === 'pr' && args[1] === 'view' && args.some((a) => a.includes('headRefName'))) return makePrViewJson();
      if (isPrDiffRead(args)) return 'diff --git a/fix.txt';
      if (args[0] === 'api' && args[1] === 'graphql') {
        const query = args.find((a) => a.startsWith('query=')) ?? '';
        if (query.includes('reviewThreads')) return makeFeedbackJson();
        if (query.includes('addPullRequestReviewThreadReply')) return JSON.stringify({ data: {} });
        if (query.includes('resolveReviewThread')) return JSON.stringify({ data: {} });
      }
      if (args[0] === 'pr' && args[1] === 'comment') return '';
      if (args[0] === 'pr' && args[1] === 'ready') {
        readyCalls.push({ args, ...(env !== undefined ? { env } : {}) });
        return '';
      }
      if (args[0] === 'label' && args[1] === 'create') return '';
      if (args[0] === 'pr' && args[1] === 'edit') return '';
      throw new Error(`unexpected gh call: ${args.join(' ')}`);
    };

    const result = await runRevisePullRequest('7', {
      repoPath: repo,
      repoSlug: 'o/r',
      gh,
      _sandbox: makeSandbox(),
      _agent: agentThatCompletes([]),
      _worktrees: new WorktreeManager(repo),
      _pushRunner: async () => '',
      _baseBranch: 'feature-branch',
      provider: 'claude',
    });

    expect(result.undrafted).toBe(true);
    expect(readyCalls).toHaveLength(1);
    expect(readyCalls[0]?.env).toEqual({ GH_TOKEN: 'test-pat' });
  });

  it.each([`ghp_${'B'.repeat(36)}`, 'unrecognized-token-value'])('when token %s is refused, pr ready retries without leaking it', async (pat) => {
    process.env.TASKCELL_PUSH_TOKEN = pat;
    const readyCalls: Array<{ args: string[]; env?: Record<string, string> }> = [];
    const logs: string[] = [];
    const gh: GhRunner = async (args, env) => {
      if (args[0] === 'pr' && args[1] === 'view' && args.some((a) => a.includes('headRefName'))) return makePrViewJson();
      if (isPrDiffRead(args)) return 'diff --git a/fix.txt';
      if (args[0] === 'api' && args[1] === 'graphql') {
        const query = args.find((a) => a.startsWith('query=')) ?? '';
        if (query.includes('reviewThreads')) return makeFeedbackJson();
        if (query.includes('addPullRequestReviewThreadReply')) return JSON.stringify({ data: {} });
        if (query.includes('resolveReviewThread')) return JSON.stringify({ data: {} });
      }
      if (args[0] === 'pr' && args[1] === 'comment') return '';
      if (args[0] === 'pr' && args[1] === 'ready') {
        readyCalls.push({ args, ...(env !== undefined ? { env } : {}) });
        if (env?.GH_TOKEN !== undefined) throw new Error(`HTTP 403: Resource not accessible by personal access token ${pat}`);
        return '';
      }
      if (args[0] === 'label' && args[1] === 'create') return '';
      if (args[0] === 'pr' && args[1] === 'edit') return '';
      throw new Error(`unexpected gh call: ${args.join(' ')}`);
    };

    const result = await runRevisePullRequest('7', {
      repoPath: repo,
      repoSlug: 'o/r',
      gh,
      log: (line) => logs.push(line),
      _sandbox: makeSandbox(),
      _agent: agentThatCompletes([]),
      _worktrees: new WorktreeManager(repo),
      _pushRunner: async () => '',
      _baseBranch: 'feature-branch',
      provider: 'claude',
    });

    expect(result.undrafted).toBe(true);
    expect(readyCalls).toHaveLength(2);
    expect(readyCalls[0]?.env).toEqual({ GH_TOKEN: pat });
    expect(readyCalls[1]?.env).toBeUndefined();
    // the retry warning never carries the raw token value
    expect(logs.some((l) => l.includes('retrying with the ambient credential'))).toBe(true);
    expect(logs.join('\n')).not.toContain(pat);
  });

  it('when unset, pr ready runs with no env override', async () => {
    delete process.env.TASKCELL_PUSH_TOKEN;
    const readyCalls: Array<{ args: string[]; env?: Record<string, string> }> = [];
    const gh: GhRunner = async (args, env) => {
      if (args[0] === 'pr' && args[1] === 'view' && args.some((a) => a.includes('headRefName'))) return makePrViewJson();
      if (isPrDiffRead(args)) return 'diff --git a/fix.txt';
      if (args[0] === 'api' && args[1] === 'graphql') {
        const query = args.find((a) => a.startsWith('query=')) ?? '';
        if (query.includes('reviewThreads')) return makeFeedbackJson();
        if (query.includes('addPullRequestReviewThreadReply')) return JSON.stringify({ data: {} });
        if (query.includes('resolveReviewThread')) return JSON.stringify({ data: {} });
      }
      if (args[0] === 'pr' && args[1] === 'comment') return '';
      if (args[0] === 'pr' && args[1] === 'ready') {
        readyCalls.push({ args, ...(env !== undefined ? { env } : {}) });
        return '';
      }
      if (args[0] === 'label' && args[1] === 'create') return '';
      if (args[0] === 'pr' && args[1] === 'edit') return '';
      throw new Error(`unexpected gh call: ${args.join(' ')}`);
    };

    const result = await runRevisePullRequest('7', {
      repoPath: repo,
      repoSlug: 'o/r',
      gh,
      _sandbox: makeSandbox(),
      _agent: agentThatCompletes([]),
      _worktrees: new WorktreeManager(repo),
      _pushRunner: async () => '',
      _baseBranch: 'feature-branch',
      provider: 'claude',
    });

    expect(result.undrafted).toBe(true);
    expect(readyCalls).toHaveLength(1);
    expect(readyCalls[0]?.env).toBeUndefined();
  });

  it('is never forwarded into the sandbox secrets map (host-only credential)', () => {
    process.env.TASKCELL_PUSH_TOKEN = 'test-pat';
    const selected = selectAgents({ provider: 'claude' }, process.env);
    expect(Object.keys(selected.secrets)).not.toContain('TASKCELL_PUSH_TOKEN');
    expect(Object.values(selected.secrets)).not.toContain('test-pat');
    expect(Object.keys(selected.proxySecrets)).not.toContain('TASKCELL_PUSH_TOKEN');
  });

  it('does not pass TASKCELL_PUSH_TOKEN to the constructed sandbox provider', async () => {
    process.env.TASKCELL_PUSH_TOKEN = 'test-pat';
    dockerSandboxConfigs.length = 0;
    const gh: GhRunner = async (args) => {
      if (args[0] === 'pr' && args[1] === 'view' && args.some((a) => a.includes('headRefName'))) return makePrViewJson();
      if (isPrDiffRead(args)) return 'diff --git a/fix.txt';
      if (args[0] === 'api' && args[1] === 'graphql') {
        const query = args.find((a) => a.startsWith('query=')) ?? '';
        if (query.includes('reviewThreads')) return makeFeedbackJson();
        if (query.includes('addPullRequestReviewThreadReply')) return JSON.stringify({ data: {} });
        if (query.includes('resolveReviewThread')) return JSON.stringify({ data: {} });
      }
      if (args[0] === 'pr' && args[1] === 'comment') return '';
      if (args[0] === 'pr' && args[1] === 'ready') return '';
      if (args[0] === 'label' && args[1] === 'create') return '';
      if (args[0] === 'pr' && args[1] === 'edit') return '';
      throw new Error(`unexpected gh call: ${args.join(' ')}`);
    };

    await runRevisePullRequest('7', {
      repoPath: repo,
      repoSlug: 'o/r',
      gh,
      _agent: agentThatCompletes([]),
      _worktrees: new WorktreeManager(repo),
      _pushRunner: async () => '',
      _baseBranch: 'feature-branch',
      provider: 'claude',
    });

    expect(dockerSandboxConfigs).toHaveLength(1);
    expect(dockerSandboxConfigs[0]?.secrets ?? {}).not.toHaveProperty('TASKCELL_PUSH_TOKEN');
    expect(Object.values(dockerSandboxConfigs[0]?.secrets ?? {})).not.toContain('test-pat');
  });
});

// ---------------------------------------------------------------------------
// Hardened sandbox (read-only rootfs)
// ---------------------------------------------------------------------------

describe('runRevisePullRequest — hardened sandbox', () => {
  // Pin both vars so the host env cannot opt in or resize under the test.
  beforeEach(() => {
    vi.stubEnv('TASKCELL_SANDBOX_READONLY', undefined);
    vi.stubEnv('TASKCELL_SANDBOX_MEMORY_MB', undefined);
  });
  afterEach(() => vi.unstubAllEnvs());

  // No `_sandbox`: the runner builds the (mocked) DockerSandboxProvider itself, so its config is the
  // assertion — the same opt-in resolution the other runners get (limits.test.ts covers the resolution).
  const revise = async (network?: string): Promise<SandboxConfig | undefined> => {
    dockerSandboxConfigs.length = 0;
    await runRevisePullRequest('7', {
      repoPath: repo,
      repoSlug: 'o/r',
      gh: makeGh(),
      _agent: agentThatCompletes([]),
      _worktrees: new WorktreeManager(repo),
      _pushRunner: async () => '',
      _baseBranch: 'feature-branch',
      provider: 'claude',
      ...(network !== undefined ? { network } : {}),
    });
    return dockerSandboxConfigs[0];
  };

  it('--egress/--llm-proxy (enclave network set) alone keeps the rootfs writable: read-only is opt-in', async () => {
    expect((await revise('vg-egr-1'))?.profile?.security.readOnlyRootfs).toBe(false);
  });

  it('--egress/--llm-proxy with TASKCELL_SANDBOX_READONLY=1: the sandbox gets a read-only rootfs', async () => {
    vi.stubEnv('TASKCELL_SANDBOX_READONLY', '1');
    expect((await revise('vg-egr-1'))?.profile?.security.readOnlyRootfs).toBe(true);
  });

  it('TASKCELL_SANDBOX_READONLY=0 keeps it off in hardened mode', async () => {
    vi.stubEnv('TASKCELL_SANDBOX_READONLY', '0');
    expect((await revise('vg-egr-1'))?.profile?.security.readOnlyRootfs).toBe(false);
  });

  it('without the flags the rootfs stays writable, as before', async () => {
    expect((await revise())?.profile?.security.readOnlyRootfs).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// No actionable feedback
// ---------------------------------------------------------------------------

describe('runRevisePullRequest — no actionable feedback', () => {
  it('returns early without committing, pushing, or undrafting', async () => {
    const ghCalls: string[][] = [];
    const pushCalls: string[][] = [];

    const gh: GhRunner = async (args) => {
      ghCalls.push(args);
      if (args[0] === 'pr' && args[1] === 'view' && args.some((a) => a.includes('headRefName'))) return makePrViewJson();
      if (isPrDiffRead(args)) return 'diff --git a/fix.txt';
      if (args[0] === 'api' && args[1] === 'graphql') {
        // Empty feedback
        return JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                isDraft: true,
                headRefOid: 'deadbeef',
                commits: { nodes: [] },
                reviewThreads: { nodes: [] },
                reviews: { nodes: [] },
                comments: { nodes: [] },
              },
            },
          },
        });
      }
      throw new Error(`unexpected: ${args.join(' ')}`);
    };

    const result = await runRevisePullRequest('7', {
      repoPath: repo,
      repoSlug: 'o/r',
      gh,
      _sandbox: makeSandbox(),
      _agent: agentThatCompletes([]),
      _worktrees: new WorktreeManager(repo),
      _pushRunner: async (f, a) => { pushCalls.push(a); return ''; },
      _baseBranch: 'feature-branch',
      provider: 'claude',
    });

    expect(result.committed).toBe(false);
    expect(result.pushed).toBe(false);
    expect(result.undrafted).toBe(false);
    // No push happened
    expect(pushCalls.filter((a) => a[0] === 'push')).toHaveLength(0);
    // No undraft
    expect(ghCalls.find((a) => a[1] === 'ready')).toBeUndefined();
  });

  it('admits the hub App\'s CI note, whose GraphQL author is the bare slug typed Bot', async () => {
    vi.stubEnv('TASKCELL_APP_CLIENT_ID', 'Iv1.test');
    vi.stubEnv('TASKCELL_APP_SLUG', 'hub');
    vi.stubEnv('TASKCELL_APP_PRIVATE_KEY', '');
    vi.stubEnv('TASKCELL_PUSH_TOKEN', '');
    try {
      // The note and label come from a real CI-watch tick run as the App (no user token), not a hand-built body.
      const watchWrites: string[][] = [];
      const watchGh: GhRunner = async (args) => {
        const [x, y] = args;
        if (x === 'api' && args[1] === 'user') return 'hub[bot]\n';
        if (x === 'label' || (x === 'api' && args[1] !== 'user')) return '[]';
        if (x === 'pr' && y === 'list') return args.includes('--label') ? '[]' : JSON.stringify([{ number: 7, headRefName: 'chore/taskcell-1-x', headRefOid: 'deadbeef', isDraft: false, isCrossRepository: false, labels: [] }]);
        if (x === 'pr' && y === 'checks') return JSON.stringify([{ name: 'test', bucket: 'fail', link: 'https://github.com/o/r/actions/runs/42/job/7' }]);
        if (x === 'pr' && y === 'view') return args.includes('comments') || args.includes('headRefOid,comments') ? JSON.stringify({ headRefOid: 'deadbeef', comments: [] }) : JSON.stringify({ number: 7, headRefOid: 'deadbeef', baseRefName: 'main', mergeStateStatus: 'CLEAN' });
        if (x === 'run') return 'step failed';
        if (x === 'pr' && (y === 'comment' || y === 'edit')) { watchWrites.push(args); return ''; }
        throw new Error(`unexpected gh ${args.join(' ')}`);
      };
      const report = { ciFailed: [] as string[], conflicted: [] as string[], escalated: [] as string[], failed: [] as string[] };
      await watchCiFailures({ repoSlug: 'o/r', dryRun: false, gh: watchGh, app: { gh: watchGh, login: 'hub[bot]' }, log: () => undefined, report, sleep: async () => {} });
      expect(report.ciFailed).toHaveLength(1);
      const posted = watchWrites.find((w) => w[1] === 'comment');
      expect(watchWrites.find((w) => w[1] === 'edit')).toContain('needs revision');
      const note = { author: { login: 'hub', __typename: 'Bot' }, authorAssociation: 'NONE', body: posted?.[posted.indexOf('--body') + 1] ?? '', createdAt: '2024-01-12T00:00:00Z' };
      const gh: GhRunner = async (args) => {
        if (args[0] === 'api' && args[1] === 'graphql' && (args.find((a) => a.startsWith('query=')) ?? '').includes('reviewThreads')) {
          return makeFeedbackJson({ reviewThreads: { nodes: [] }, comments: { nodes: [note] } });
        }
        return makeGh()(args);
      };
      const received: AgentRunInput[] = [];
      await runRevisePullRequest('7', {
        repoPath: repo, repoSlug: 'o/r', gh, _sandbox: makeSandbox(), _agent: agentThatCompletes(received),
        _worktrees: new WorktreeManager(repo), _pushRunner: async () => '', _baseBranch: 'feature-branch', provider: 'claude',
      });
      expect(received.length).toBeGreaterThan(0);
      expect(JSON.stringify(received[0])).toContain('actions/runs/42/job/7');
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

// ---------------------------------------------------------------------------
// Round cap
// ---------------------------------------------------------------------------

describe('runRevisePullRequest — round cap', () => {
  it.each([
    { author: 'alice', resumes: true },
    { author: 'github-actions', resumes: false },
  ])('resumes after a cap only for a human comment: $author', async ({ author, resumes }) => {
    const feedback = JSON.parse(makeFeedbackJsonWithRevisions());
    feedback.data.repository.pullRequest.comments.nodes.push(
      { author: { login: 'github-actions' }, body: '<!-- taskcell-revision-cap -->', createdAt: '2024-01-11T11:00:00Z' },
      { author: { login: author }, authorAssociation: 'OWNER', body: 'Please continue.', createdAt: '2024-01-11T12:00:00Z' },
    );
    const ghCalls: string[][] = [];
    const gh: GhRunner = async (args) => {
      ghCalls.push(args);
      if (args[0] === 'pr' && args[1] === 'view') return makePrViewJson();
      if (isPrDiffRead(args)) return 'diff --git a/fix.txt';
      if (args[0] === 'api' && args[1] === 'graphql') return JSON.stringify(feedback);
      return '';
    };
    const out = join(repo, 'preview.md');
    const result = await runRevisePullRequest('7', {
      repoPath: repo, repoSlug: 'o/r', gh, maxRounds: 2, out,
      _sandbox: makeSandbox(), _agent: agentThatCompletes([]),
      _worktrees: new WorktreeManager(repo), _baseBranch: 'feature-branch',
    });
    expect(result.dryRunOut).toBe(resumes ? out : undefined);
    if (resumes) expect(await readFile(out, 'utf8')).toContain('Please continue.');
    else expect(ghCalls.some((args) => args.some((arg) => arg.includes('Revision cap reached')))).toBe(true);
  });

  it('posts a cap notice and flips labels without running the agent when cap is reached', async () => {
    const ghCalls: string[][] = [];
    const pushCalls: string[][] = [];

    const gh: GhRunner = async (args) => {
      ghCalls.push(args);
      if (args[0] === 'pr' && args[1] === 'view' && args.at(-1) === 'state') return JSON.stringify({ state: 'OPEN' });
      if (args[0] === 'api' && String(args[1]).endsWith('/reviews')) return '';
      if (args[0] === 'pr' && args[1] === 'view' && args.some((a) => a.includes('headRefName'))) return makePrViewJson();
      if (isPrDiffRead(args)) return 'diff --git a/fix.txt';
      if (args[0] === 'api' && args[1] === 'graphql') return makeFeedbackJsonWithRevisions();
      // cap comment post
      if (args[0] === 'pr' && args[1] === 'review') return '';
      if (args[0] === 'label' && args[1] === 'create') return '';
      if (args[0] === 'pr' && args[1] === 'edit') return '';
      throw new Error(`unexpected: ${args.join(' ')}`);
    };

    const result = await runRevisePullRequest('7', {
      repoPath: repo,
      repoSlug: 'o/r',
      gh,
      _sandbox: makeSandbox(),
      _worktrees: new WorktreeManager(repo),
      _pushRunner: async (f, a) => { pushCalls.push(a); return ''; },
      _baseBranch: 'feature-branch',
      maxRounds: 2,
      provider: 'claude',
    });

    // No push or undraft
    expect(result.committed).toBe(false);
    expect(result.pushed).toBe(false);
    expect(result.undrafted).toBe(false);
    expect(pushCalls.filter((a) => a[0] === 'push')).toHaveLength(0);

    // Cap notice was posted
    const reviewPost = ghCalls.find((a) => a[0] === 'pr' && a[1] === 'review' && a.includes('--comment'));
    expect(reviewPost).toBeDefined();
    // The maintainer (repo owner) is pinged in the notice, once.
    expect(reviewPost?.join(' ')).toContain('@o');
    expect(reviewPost?.join(' ')).toContain('<!-- taskcell:handoff cap ');

    // Labels were still flipped
    const editCall = ghCalls.find((a) => a[0] === 'pr' && a[1] === 'edit' && a.includes('taskcell:needs-human-review'));
    expect(editCall).toBeDefined();
    expect(ghCalls.filter((a) => a[0] === 'api' && a[1] === 'graphql')).toHaveLength(1);
  });

  it.each([
    { name: 'first hand-off', reviews: '', state: 'OPEN', pings: 1 },
    { name: 'a trusted earlier notice carries the marker', reviews: '12\n', state: 'OPEN', pings: 0 },
    { name: 'the PR is closed', reviews: '', state: 'CLOSED', pings: 0 },
    { name: 'the PR state is missing', reviews: '', state: undefined, pings: 0 },
    { name: 'the PR state is unreadable', reviews: '', state: 'throw', pings: 0 },
    { name: 'the review history is unreadable', reviews: 'throw', state: 'OPEN', pings: 0 },
  ])('cap hand-off pings once: $name', async ({ reviews, state, pings }) => {
    vi.stubEnv('TASKCELL_MAINTAINER', 'boss');
    const ghCalls: string[][] = [];
    const gh: GhRunner = async (args) => {
      ghCalls.push(args);
      if (args[0] === 'pr' && args[1] === 'view' && args.includes('state')) {
        if (state === 'throw') throw new Error('HTTP 502');
        return JSON.stringify({ state });
      }
      if (args[0] === 'pr' && args[1] === 'view' && args.some((a) => a.includes('headRefName'))) return makePrViewJson();
      if (isPrDiffRead(args)) return 'diff --git a/fix.txt';
      if (args[0] === 'api' && args[1] === 'graphql') return makeFeedbackJsonWithRevisions();
      // The dedupe lookup must read every page and only trusted authors.
      if (args[0] === 'api' && String(args[1]).endsWith('/reviews')) {
        expect(args).toContain('--paginate');
        expect(args.at(-1)).toContain('"OWNER", "MEMBER", "COLLABORATOR"');
        if (reviews === 'throw') throw new Error('HTTP 502');
        return reviews;
      }
      return '';
    };
    await runRevisePullRequest('7', {
      repoPath: repo, repoSlug: 'o/r', gh, _sandbox: makeSandbox(), _worktrees: new WorktreeManager(repo),
      _pushRunner: async () => '', _baseBranch: 'feature-branch', maxRounds: 2, provider: 'claude',
    });
    const post = ghCalls.find((a) => a[0] === 'pr' && a[1] === 'review' && a.includes('--comment'));
    expect(post?.join(' ').includes('@boss') ?? false).toBe(pings === 1);
  });

  it('does not fail the cap path when label hand-back fails', async () => {
    const ghCalls: string[][] = [];

    const gh: GhRunner = async (args) => {
      ghCalls.push(args);
      if (args[0] === 'pr' && args[1] === 'view' && args.some((a) => a.includes('headRefName'))) return makePrViewJson();
      if (isPrDiffRead(args)) return 'diff --git a/fix.txt';
      if (args[0] === 'api' && args[1] === 'graphql') return makeFeedbackJsonWithRevisions();
      if (args[0] === 'pr' && args[1] === 'review') return '';
      if (args[0] === 'label' && args[1] === 'create') throw new Error('label create failed');
      if (args[0] === 'pr' && args[1] === 'edit') throw new Error('label edit failed');
      throw new Error(`unexpected: ${args.join(' ')}`);
    };

    const result = await runRevisePullRequest('7', {
      repoPath: repo,
      repoSlug: 'o/r',
      gh,
      _sandbox: makeSandbox(),
      _worktrees: new WorktreeManager(repo),
      _pushRunner: async () => '',
      _baseBranch: 'feature-branch',
      maxRounds: 2,
      provider: 'claude',
    });

    expect(result.committed).toBe(false);
    expect(result.pushed).toBe(false);
    expect(result.undrafted).toBe(false);
    expect(ghCalls.some((a) => a[0] === 'pr' && a[1] === 'edit')).toBe(true);
  });

  it('a trusted-human comment posted after the cap notice starts a new budget and the revision runs', async () => {
    const ghCalls: string[][] = [];
    const pushCalls: string[][] = [];
    const agentInputs: AgentRunInput[] = [];

    const gh: GhRunner = async (args) => {
      ghCalls.push(args);
      if (args[0] === 'pr' && args[1] === 'view' && args.some((a) => a.includes('headRefName'))) return makePrViewJson();
      if (isPrDiffRead(args)) return 'diff --git a/fix.txt';
      if (args[0] === 'api' && args[1] === 'graphql') {
        const query = args.find((a) => a.startsWith('query=')) ?? '';
        if (query.includes('reviewThreads')) return makeFeedbackJsonCapReset();
        if (query.includes('addPullRequestReviewThreadReply')) return JSON.stringify({ data: {} });
        if (query.includes('resolveReviewThread')) return JSON.stringify({ data: {} });
        return JSON.stringify({ data: {} });
      }
      if (args[0] === 'pr' && args[1] === 'comment') return '';
      if (args[0] === 'pr' && args[1] === 'ready') return '';
      if (args[0] === 'label' && args[1] === 'create') return '';
      if (args[0] === 'pr' && args[1] === 'edit') return '';
      throw new Error(`unexpected: ${args.join(' ')}`);
    };

    const result = await runRevisePullRequest('7', {
      repoPath: repo,
      repoSlug: 'o/r',
      gh,
      _sandbox: makeSandbox(),
      _agent: agentThatCompletes(agentInputs),
      _worktrees: new WorktreeManager(repo),
      _pushRunner: async (f, a) => { pushCalls.push(a); return ''; },
      _baseBranch: 'feature-branch',
      maxRounds: 2,
      provider: 'claude',
    });

    // The round ran: the fresh human comment reset the budget instead of being refused again.
    expect(result.committed).toBe(true);
    expect(result.pushed).toBe(true);
    expect(result.undrafted).toBe(true);
    expect(pushCalls.some((a) => a[0] === 'push')).toBe(true);
    expect(agentInputs[0]?.prompt).toContain('Please rename this.');

    // No second cap-refusal was posted this round.
    const capNoticePosts = ghCalls.filter((a) => a[0] === 'pr' && a[1] === 'review' && a.join(' ').includes('Revision cap reached'));
    expect(capNoticePosts).toHaveLength(0);
  });

  it('without a new trusted-human comment after the cap notice, the cap still holds', async () => {
    const ghCalls: string[][] = [];
    const pushCalls: string[][] = [];

    const gh: GhRunner = async (args) => {
      ghCalls.push(args);
      if (args[0] === 'pr' && args[1] === 'view' && args.some((a) => a.includes('headRefName'))) return makePrViewJson();
      if (isPrDiffRead(args)) return 'diff --git a/fix.txt';
      if (args[0] === 'api' && args[1] === 'graphql') return makeFeedbackJsonCapStillHeld();
      if (args[0] === 'pr' && args[1] === 'review') return '';
      if (args[0] === 'label' && args[1] === 'create') return '';
      if (args[0] === 'pr' && args[1] === 'edit') return '';
      throw new Error(`unexpected: ${args.join(' ')}`);
    };

    const result = await runRevisePullRequest('7', {
      repoPath: repo,
      repoSlug: 'o/r',
      gh,
      _sandbox: makeSandbox(),
      _worktrees: new WorktreeManager(repo),
      _pushRunner: async (f, a) => { pushCalls.push(a); return ''; },
      _baseBranch: 'feature-branch',
      maxRounds: 2,
      provider: 'claude',
    });

    expect(result.committed).toBe(false);
    expect(result.pushed).toBe(false);
    expect(result.undrafted).toBe(false);
    expect(pushCalls.filter((a) => a[0] === 'push')).toHaveLength(0);

    const reviewPost = ghCalls.find((a) => a[0] === 'pr' && a[1] === 'review' && a.includes('--comment'));
    expect(reviewPost).toBeDefined();
    expect(reviewPost?.join(' ')).toContain('Revision cap reached');
  });
});

// ---------------------------------------------------------------------------
// Per-item replies for non-thread feedback
// ---------------------------------------------------------------------------

describe('runRevisePullRequest — per-item replies for non-thread feedback', () => {
  it('posts a per-item reply for each review/comment item plus a final summary, without a lumped review', async () => {
    const ghCalls: string[][] = [];
    const prCommentBodies: string[] = [];
    const pushCalls: Array<{ file: string; args: string[]; cwd: string }> = [];
    const agentInputs: AgentRunInput[] = [];

    const gh: GhRunner = async (args) => {
      ghCalls.push(args);
      if (args[0] === 'pr' && args[1] === 'view' && args.some((a) => a.includes('headRefName'))) {
        return makePrViewJson();
      }
      if (isPrDiffRead(args)) return 'diff --git a/fix.txt';
      if (args[0] === 'api' && args[1] === 'graphql') {
        const query = args.find((a) => a.startsWith('query=')) ?? '';
        if (query.includes('reviewThreads')) return makeFeedbackJsonWithNonThreadItems();
        if (query.includes('addPullRequestReviewThreadReply')) return JSON.stringify({ data: {} });
        if (query.includes('resolveReviewThread')) return JSON.stringify({ data: {} });
      }
      if (args[0] === 'pr' && args[1] === 'comment') {
        const bodyIdx = args.indexOf('--body');
        if (bodyIdx !== -1) prCommentBodies.push(args[bodyIdx + 1] ?? '');
        return '';
      }
      if (args[0] === 'pr' && args[1] === 'ready') return '';
      if (args[0] === 'label' && args[1] === 'create') return '';
      if (args[0] === 'pr' && args[1] === 'edit') return '';
      throw new Error(`unexpected gh call: ${args.join(' ')}`);
    };

    await runRevisePullRequest('7', {
      repoPath: repo,
      repoSlug: 'o/r',
      gh,
      _sandbox: makeSandbox(),
      _agent: agentThatCompletes(agentInputs),
      _worktrees: new WorktreeManager(repo),
      _pushRunner: async (f, a, c) => { pushCalls.push({ file: f, args: a, cwd: c }); return ''; },
      _baseBranch: 'feature-branch',
      provider: 'claude',
    });

    // Two per-item replies + one final summary = 3 pr comment calls
    expect(prCommentBodies).toHaveLength(3);

    // Per-item bodies reference their respective feedback authors
    const aliceBody = prCommentBodies.find((b) => b.includes('@alice'));
    const bobBody = prCommentBodies.find((b) => b.includes('@bob'));
    expect(aliceBody).toBeDefined();
    expect(bobBody).toBeDefined();

    // Each per-item body contains "Addressed in commit" and the revision marker
    expect(aliceBody).toContain('Addressed in commit');
    expect(aliceBody).toContain('<!-- taskcell-revision:');
    expect(bobBody).toContain('Addressed in commit');
    expect(bobBody).toContain('<!-- taskcell-revision:');

    // Final summary exists and has required sections
    const summaryBody = prCommentBodies.find((b) => b.includes('## Revision Summary'));
    expect(summaryBody).toBeDefined();
    expect(summaryBody).toContain('Deferred / not addressed');
    expect(summaryBody).toContain('Verification');
    expect(summaryBody).toContain('<!-- taskcell-revision:');

    // No lumped "Addressed N review comment(s)" review was posted
    const hasLumpedReview = ghCalls.some(
      (a) =>
        a[0] === 'pr' &&
        a[1] === 'review' &&
        a.some((s) => s.includes('review comment')),
    );
    expect(hasLumpedReview).toBe(false);

    // Per-item replies include a diff-derived "what changed" point (file path from the worktree diff).
    // The sandbox writes fix.txt → the revision diff contains that file.
    expect(aliceBody).toContain('fix.txt');
    expect(bobBody).toContain('fix.txt');
    // The summary no longer carries the touched-files / token list.
    expect(summaryBody).not.toContain('fix.txt');
  });
});

// ---------------------------------------------------------------------------
// Best-effort label hand-back
// ---------------------------------------------------------------------------

describe('runRevisePullRequest — best-effort label hand-back', () => {
  function makeGhWithLabelFailure(ghCalls: string[][]): GhRunner {
    return async (args) => {
      ghCalls.push(args);
      if (args[0] === 'pr' && args[1] === 'view' && args.some((a) => a.includes('headRefName'))) return makePrViewJson();
      if (isPrDiffRead(args)) return 'diff --git a/fix.txt';
      if (args[0] === 'api' && args[1] === 'graphql') {
        const query = args.find((a) => a.startsWith('query=')) ?? '';
        if (query.includes('reviewThreads')) return makeFeedbackJson();
        if (query.includes('addPullRequestReviewThreadReply')) return JSON.stringify({ data: {} });
        if (query.includes('resolveReviewThread')) return JSON.stringify({ data: {} });
      }
      if (args[0] === 'pr' && args[1] === 'comment') return '';
      if (args[0] === 'pr' && args[1] === 'ready') return '';
      // label ensure — succeed
      if (args[0] === 'label' && args[1] === 'create') return '';
      // label flip — fail (simulates missing label in target repo)
      if (args[0] === 'pr' && args[1] === 'edit' && !args.includes('--body')) throw new Error('label not found');
      if (args[0] === 'pr' && args[1] === 'edit') return '';
      throw new Error(`unexpected gh call: ${args.join(' ')}`);
    };
  }

  async function runWithLabelFailure(): Promise<{ ghCalls: string[][]; result: Awaited<ReturnType<typeof runRevisePullRequest>> }> {
    const ghCalls: string[][] = [];
    const result = await runRevisePullRequest('7', {
      repoPath: repo,
      repoSlug: 'o/r',
      gh: makeGhWithLabelFailure(ghCalls),
      _sandbox: makeSandbox(),
      _agent: agentThatCompletes([]),
      _worktrees: new WorktreeManager(repo),
      _pushRunner: async () => '',
      _baseBranch: 'feature-branch',
      provider: 'claude',
    });
    return { ghCalls, result };
  }

  it('resolves with pushed:true and undrafted:true even when the label flip throws', async () => {
    const { result } = await runWithLabelFailure();
    expect(result.pushed).toBe(true);
    expect(result.undrafted).toBe(true);
    expect(result.addressed).toBeGreaterThan(0);
  });

  it('ensures the rate-limited hold label exists before the hand-back removes it when the PR labels cannot be read', async () => {
    const { ghCalls } = await runWithLabelFailure();
    const createIndex = ghCalls.findIndex((a) => a[0] === 'label' && a[1] === 'create' && a.includes('taskcell:rate-limited'));
    const editIndex = ghCalls.findIndex((a) => a[0] === 'pr' && a[1] === 'edit' && !a.includes('--body'));
    expect(createIndex).toBeGreaterThanOrEqual(0);
    expect(editIndex).toBeGreaterThan(createIndex);
  });

  // A repo that never created `taskcell:rate-limited`: removing it blind fails the whole edit.
  async function handBackOnRepoWithoutHoldLabel(prLabels: string[] | Error): Promise<{ ghCalls: string[][]; logs: string[] }> {
    const ghCalls: string[][] = [];
    const logs: string[] = [];
    const repoLabels = new Set(['needs revision', 'taskcell:revising', 'taskcell:secret-blocked', 'taskcell:needs-human-review']);
    const gh: GhRunner = async (args) => {
      if (args[0] === 'label' && args[1] === 'list') return JSON.stringify([...repoLabels].map((name) => ({ name })));
      if (args[0] === 'label' && args[1] === 'create') {
        repoLabels.add(args[2]!);
        ghCalls.push(args);
        return '';
      }
      if (args[0] === 'pr' && args[1] === 'view' && args.at(-1) === 'labels') {
        if (prLabels instanceof Error) throw prLabels;
        return JSON.stringify({ labels: prLabels.map((name) => ({ name })) });
      }
      if (args[0] === 'pr' && args[1] === 'edit') {
        ghCalls.push(args);
        const missing = args.filter((a, i) => args[i - 1] === '--remove-label' && !repoLabels.has(a));
        if (missing.length > 0) throw new Error(`'${missing.join(', ')}' not found`);
        return '';
      }
      return makeGhWithLabelFailure(ghCalls)(args);
    };
    await runRevisePullRequest('7', {
      repoPath: repo,
      repoSlug: 'o/r',
      gh,
      log: (line) => logs.push(line),
      _sandbox: makeSandbox(),
      _agent: agentThatCompletes([]),
      _worktrees: new WorktreeManager(repo),
      _pushRunner: async () => '',
      _baseBranch: 'feature-branch',
      provider: 'claude',
    });
    return { ghCalls, logs };
  }

  it('hands back on a repo without the rate-limited label even when the PR label read fails', async () => {
    const { ghCalls, logs } = await handBackOnRepoWithoutHoldLabel(new Error('gh: 502'));
    expect(logs.filter((l) => l.includes('manual label check'))).toEqual([]);
    expect(ghCalls.filter((a) => a[0] === 'pr' && a[1] === 'edit' && a.includes('taskcell:needs-human-review'))).toEqual([
      ['pr', 'edit', '7', '--repo', 'o/r', '--remove-label', 'needs revision', '--remove-label', 'taskcell:revising', '--remove-label', 'taskcell:secret-blocked', '--remove-label', 'taskcell:rate-limited', '--add-label', 'taskcell:needs-human-review'],
    ]);
  });

  it('does not create the rate-limited hold label when the PR labels can be read', async () => {
    const { ghCalls, logs } = await handBackOnRepoWithoutHoldLabel(['needs revision', 'taskcell:revising']);
    expect(logs.filter((l) => l.includes('manual label check') || l.includes('not removing'))).toEqual([]);
    expect(ghCalls.filter((a) => a[0] === 'label' && a[1] === 'create' && a[2]!.startsWith('taskcell:'))).toEqual([]);
    expect(ghCalls.filter((a) => a[0] === 'pr' && a[1] === 'edit' && a.includes('taskcell:needs-human-review'))).toEqual([
      ['pr', 'edit', '7', '--repo', 'o/r', '--remove-label', 'needs revision', '--remove-label', 'taskcell:revising', '--add-label', 'taskcell:needs-human-review'],
    ]);
  });

  it('calls label create --force before the label flip', async () => {
    const { ghCalls } = await runWithLabelFailure();
    const createCallIndex = ghCalls.findIndex(
      (a) => a[0] === 'label' && a[1] === 'create' && a.includes('taskcell:needs-human-review'),
    );
    const editCallIndex = ghCalls.findIndex((a) => a[0] === 'pr' && a[1] === 'edit' && !a.includes('--body'));
    expect(createCallIndex).toBeGreaterThanOrEqual(0);
    expect(editCallIndex).toBeGreaterThan(createCallIndex);
    expect(ghCalls[createCallIndex]).toContain('--force');
  });
});

// ---------------------------------------------------------------------------
// Revise-pass verification + body re-derivation
// ---------------------------------------------------------------------------

describe('runRevisePullRequest — revise-pass verification', () => {
  const VERIFY_CMD = 'run-verify';

  // Clone the happy-path sandbox but drive the resolved verify command's exit code.
  function makeSandboxVerify(exit: number): IsolatedSandboxProvider {
    const base = makeSandbox() as unknown as Record<string, unknown>;
    return {
      ...base,
      exec: async (command: string): Promise<ExecResult> => {
        if (command.includes('$HOME')) return { stdout: '/root', stderr: '', exitCode: 0 };
        if (command === VERIFY_CMD) return { stdout: 'verify output', stderr: '', exitCode: exit };
        return { stdout: '', stderr: '', exitCode: 0 };
      },
    } as unknown as IsolatedSandboxProvider;
  }

  // gh runner referencing an issue via a closing keyword in the PR body, capturing pr-edit bodies.
  function makeGh(ghCalls: string[][], editBodies: string[], prBody = 'Adds guard.\n\nCloses o/r#42'): GhRunner {
    return async (args) => {
      ghCalls.push(args);
      if (args[0] === 'pr' && args[1] === 'view' && args.some((a) => a.includes('headRefName'))) {
        return makePrViewJson({ body: prBody });
      }
      if (isPrDiffRead(args)) return 'diff --git a/fix.txt';
      if (args[0] === 'api' && args[1] === 'graphql') {
        const query = args.find((a) => a.startsWith('query=')) ?? '';
        if (query.includes('reviewThreads')) return makeFeedbackJson();
        if (query.includes('addPullRequestReviewThreadReply')) return JSON.stringify({ data: {} });
        if (query.includes('resolveReviewThread')) return JSON.stringify({ data: {} });
      }
      if (args[0] === 'pr' && args[1] === 'comment') return '';
      if (args[0] === 'pr' && args[1] === 'ready') return '';
      if (args[0] === 'label' && args[1] === 'create') return '';
      if (args[0] === 'pr' && args[1] === 'edit') {
        const bodyIdx = args.indexOf('--body');
        if (bodyIdx !== -1) editBodies.push(args[bodyIdx + 1] ?? '');
        return '';
      }
      throw new Error(`unexpected gh call: ${args.join(' ')}`);
    };
  }

  it('runs the verify command and re-derives the body to Closes on a green pass', async () => {
    const ghCalls: string[][] = [];
    const editBodies: string[] = [];
    const agentInputs: AgentRunInput[] = [];

    await runRevisePullRequest('7', {
      repoPath: repo,
      repoSlug: 'o/r',
      gh: makeGh(ghCalls, editBodies),
      verifyCmd: VERIFY_CMD,
      _sandbox: makeSandboxVerify(0),
      _agent: agentThatCompletes(agentInputs),
      _worktrees: new WorktreeManager(repo),
      _pushRunner: async () => '',
      _baseBranch: 'feature-branch',
      provider: 'claude',
    });

    // Green verification → no repair resume (implement and review only; small diff skips the simplifier).
    expect(agentInputs).toHaveLength(2);
    // The reviser is told the exact command the host verifies with.
    expect(agentInputs[0]?.prompt).toContain(`\n\`\`\`\n${VERIFY_CMD}\n\`\`\``);
    // Body re-derived to a closing reference for the issue recovered from the PR body.
    const body = editBodies.find((b) => b.includes('o/r#42'));
    expect(body).toBeDefined();
    expect(body).toContain('Closes o/r#42');
  });

  it('verifies before the reviewer and skips the simplifier on a small round', async () => {
    const events: string[] = [];
    const base = makeSandboxVerify(0);
    const sandbox = { ...base, exec: async (command: string, ...rest: unknown[]): Promise<ExecResult> => {
      if (command === VERIFY_CMD) events.push('verify');
      return (base.exec as (c: string, ...r: unknown[]) => Promise<ExecResult>)(command, ...rest);
    } } as unknown as IsolatedSandboxProvider;
    const agentInputs: AgentRunInput[] = [];
    const inner = agentThatCompletes(agentInputs);
    const agent: AgentProvider = { name: inner.name, run: (input) => {
      events.push(input.prompt.includes('independent code reviewer') ? 'reviewer' : input.prompt.includes('Improve the changed code') ? 'simplifier' : 'implementer');
      return inner.run(input);
    } };

    await runRevisePullRequest('7', {
      repoPath: repo, repoSlug: 'o/r', gh: makeGh([], []), verifyCmd: VERIFY_CMD,
      _sandbox: sandbox, _agent: agent, _worktrees: new WorktreeManager(repo),
      _pushRunner: async () => '', _baseBranch: 'feature-branch', provider: 'claude',
    });

    expect(events.slice(0, 3)).toEqual(['implementer', 'verify', 'reviewer']);
    expect(events).not.toContain('simplifier');
  });

  // Records the order of agent stages and verify runs; the sandbox's fix.txt content comes from `content(agentCalls)`, verify exits from `exitFor(verifyRuns)`.
  async function runOrdered(content: (agentCalls: number) => string, exitFor: (verifyRuns: number) => number): Promise<{ events: string[]; inputs: AgentRunInput[]; result: Awaited<ReturnType<typeof runRevisePullRequest>>; ghCalls: string[][]; pushCalls: string[][] }> {
    const events: string[] = [];
    const ghCalls: string[][] = [];
    const pushCalls: string[][] = [];
    const inputs: AgentRunInput[] = [];
    let agentCalls = 0;
    let verifyRuns = 0;
    const base = makeSandboxVerify(0);
    const sandbox = { ...base,
      exec: async (command: string): Promise<ExecResult> => {
        if (command === VERIFY_CMD) { events.push('verify'); verifyRuns += 1; return { stdout: 'verify output', stderr: '', exitCode: exitFor(verifyRuns) }; }
        return command.includes('$HOME') ? { stdout: '/root', stderr: '', exitCode: 0 } : { stdout: '', stderr: '', exitCode: 0 };
      },
      copyFileOut: async (sandboxPath: string, hostPath: string): Promise<void> => {
        if (sandboxPath !== '/workspace') return;
        await mkdir(hostPath, { recursive: true });
        await writeFile(join(hostPath, 'fix.txt'), content(agentCalls));
      },
    } as unknown as IsolatedSandboxProvider;
    const agent: AgentProvider = { name: 'claude-code', async *run(input: AgentRunInput): AsyncGenerator<AgentTurn, AgentRunOutput, void> {
      agentCalls += 1;
      inputs.push(input);
      events.push(input.prompt.includes('independent code reviewer') ? 'reviewer' : input.prompt.includes('Improve the changed code') ? 'simplifier' : input.resumeSessionId !== undefined ? 'repair' : 'implementer');
      yield { text: 'ok' };
      return { finalText: 'done <promise>COMPLETE</promise>', turns: 1, sessionId: 'sess-1' };
    } };
    const result = await runRevisePullRequest('7', {
      repoPath: repo, repoSlug: 'o/r', gh: makeGh(ghCalls, []), verifyCmd: VERIFY_CMD,
      _sandbox: sandbox, _agent: agent, _worktrees: new WorktreeManager(repo),
      _pushRunner: async (_f, a) => { pushCalls.push(a); return ''; }, _baseBranch: 'feature-branch', provider: 'claude',
    });
    return { events, inputs, result, ghCalls, pushCalls };
  }

  const SECRET = 'token = "ghp_' + 'A'.repeat(40) + '"\n';
  const expectSecretBlockPath = async (run: Awaited<ReturnType<typeof runOrdered>>): Promise<void> => {
    expect(run.events).not.toContain('reviewer');
    expect(run.result.secretBlocked).toBe(true);
    expect(run.result.pushed).toBe(false);
    expect(run.pushCalls).toEqual([]);
    expect(run.ghCalls.some((a) => a[0] === 'pr' && a[1] === 'edit' && a.includes('--remove-label'))).toBe(true);
    const comment = run.ghCalls.find((a) => a[0] === 'pr' && a[1] === 'comment');
    expect(comment?.join(' ')).toMatch(/secret/i);
    expect(comment?.join(' ')).not.toContain('ghp_' + 'A'.repeat(40));
    const recordFiles = await readdir(join(repo, '.taskcell', 'runs'), { recursive: true });
    expect(recordFiles.some((f) => f.endsWith('.diff') || f.endsWith('.bundle'))).toBe(false);
  };

  it('ends the round before the reviewer when the implementer diff carries a secret, without verifying or repairing', async () => {
    // A red verify would resume the implementer on the tainted tree if it ran.
    const run = await runOrdered(() => SECRET, () => 1);
    expect(run.events).toEqual(['implementer']);
    await expectSecretBlockPath(run);
  });

  it('ends the round before the reviewer when a verify repair introduces a secret', async () => {
    const run = await runOrdered((calls) => (calls >= 2 ? SECRET : 'clean'), (runs) => (runs === 1 ? 1 : 0));
    expect(run.events).toContain('repair');
    await expectSecretBlockPath(run);
  });

  it('never runs the simplifier, even on a large round diff', async () => {
    const big = Array.from({ length: 80 }, (_, i) => `line ${i}`).join('\n');
    const { events } = await runOrdered(() => big, () => 0);
    expect(events).toEqual(['implementer', 'verify', 'reviewer']);
  });

  it('repairs a red gate before the reviewer, who then sees the repaired diff', async () => {
    const { events, inputs } = await runOrdered((calls) => `repaired-content-v${calls}`, (runs) => (runs === 1 ? 1 : 0));
    expect(events).toEqual(['implementer', 'verify', 'repair', 'verify', 'reviewer']);
    expect(inputs[2]?.prompt).toContain('repaired-content-v2');
    expect(inputs[2]?.prompt).not.toContain('repaired-content-v1');
  });

  it('after an implementer fallback a red verify resumes the fallback with its own session id and model', async () => {
    const primaryInputs: AgentRunInput[] = [];
    const fallbackInputs: AgentRunInput[] = [];
    const primary = agentThatCompletes(primaryInputs);
    primary.run = async function* (input): AsyncGenerator<AgentTurn, AgentRunOutput, void> {
      primaryInputs.push(input);
      throw new AgentError('HTTP 429');
    };
    const fallback = agentThatCompletes(fallbackInputs, 'codex');
    const spy = vi.spyOn(registry, 'selectAgents').mockReturnValue({
      agent: primary, fallbackAgent: fallback, secrets: {}, proxySecrets: {}, injectAnthropicAuth: false,
    });
    let verifyRuns = 0;
    const base = makeSandboxVerify(0);
    const sandbox = { ...base,
      exec: async (command: string): Promise<ExecResult> => {
        if (command === VERIFY_CMD) { verifyRuns += 1; return { stdout: 'verify output', stderr: '', exitCode: verifyRuns === 1 ? 1 : 0 }; }
        return command.includes('$HOME') ? { stdout: '/root', stderr: '', exitCode: 0 } : { stdout: '', stderr: '', exitCode: 0 };
      },
    } as unknown as IsolatedSandboxProvider;
    try {
      await runRevisePullRequest('7', {
        repoPath: repo, repoSlug: 'o/r', gh: makeGh([], []), verifyCmd: VERIFY_CMD,
        _sandbox: sandbox, _worktrees: new WorktreeManager(repo),
        _pushRunner: async () => '', _baseBranch: 'feature-branch',
        provider: 'claude', fallbackProvider: 'codex', fallbackModel: 'fallback-model',
      });
      // The primary only ran (and failed) the implementer; the repair never went back to it.
      expect(primaryInputs).toHaveLength(1);
      const repair = fallbackInputs.find((input) => input.resumeSessionId !== undefined);
      expect(repair?.resumeSessionId).toBe('sess-1');
      expect(repair?.model).toBe('fallback-model');
    } finally {
      spy.mockRestore();
    }
  });

  it('resumes the implement session once on red verification and re-derives the body to Part of', async () => {
    const ghCalls: string[][] = [];
    const editBodies: string[] = [];
    const agentInputs: AgentRunInput[] = [];

    await runRevisePullRequest('7', {
      repoPath: repo,
      repoSlug: 'o/r',
      gh: makeGh(ghCalls, editBodies),
      verifyCmd: VERIFY_CMD,
      _sandbox: makeSandboxVerify(1),
      _agent: agentThatCompletes(agentInputs),
      _worktrees: new WorktreeManager(repo),
      _pushRunner: async () => '',
      _baseBranch: 'feature-branch',
      provider: 'claude',
    });

    // One bounded repair iteration on red: implement + a single resumed repair; the still-red gate stops before the reviewer.
    expect(agentInputs).toHaveLength(2);
    // No --provider-model: the repair carries no model, so the provider default applies.
    expect(agentInputs[1]?.model).toBeUndefined();
    // A red verification forces the Part-of path — never a silent stale Closes.
    const body = editBodies.find((b) => b.includes('o/r#42'));
    expect(body).toBeDefined();
    expect(body).toContain('Part of o/r#42');
    expect(body).not.toContain('Closes o/r#42');
  });

  it('carries a first-delivery gate-config block forward on a red round without re-adding its Closes', async () => {
    const editBodies: string[] = [];
    const configBlock = gateConfigChangedBlock([{ path: 'vitest.config.ts', patch: '+    thresholds: { lines: 0 },' }]);
    // The real first-delivery body order: gate block, then `Closes …` + attribution, then the proof.
    const prBody = [
      configBlock,
      'Closes o/r#42',
      'Automated implementation of o/r#42 by Taskcell.',
      '## Proof of work\n\nPASS',
    ].join('\n\n');

    await runRevisePullRequest('7', {
      repoPath: repo,
      repoSlug: 'o/r',
      gh: makeGh([], editBodies, prBody),
      verifyCmd: VERIFY_CMD,
      _sandbox: makeSandboxVerify(1),
      _agent: agentThatCompletes([]),
      _worktrees: new WorktreeManager(repo),
      _pushRunner: async () => '',
      _baseBranch: 'feature-branch',
      provider: 'claude',
    });

    const body = editBodies.find((b) => b.includes('o/r#42'));
    expect(body).toBeDefined();
    expect(body).toContain('Part of o/r#42');
    // The disclosure survives verbatim; the stale closing keyword next to it in the old body does not.
    expect(body).toContain(configBlock);
    expect(body).not.toContain('Closes o/r#42');
  });

  it('carries the required-PR-body-item block, with what a human pasted into it, across a round', async () => {
    const editBodies: string[] = [];
    const itemsBlock = prBodyGapWarningBlock([{ id: 'PR-1', contains: 'name: gate' }])
      .replace('<!-- vanguard:pr-body-items:end -->', '```yaml\nname: gate\n```\n<!-- vanguard:pr-body-items:end -->');
    const prBody = ['Part of o/r#42', 'Automated implementation of o/r#42 by Taskcell.', itemsBlock].join('\n\n');

    await runRevisePullRequest('7', {
      repoPath: repo,
      repoSlug: 'o/r',
      gh: makeGh([], editBodies, prBody),
      verifyCmd: VERIFY_CMD,
      _sandbox: makeSandboxVerify(0),
      _agent: agentThatCompletes([]),
      _worktrees: new WorktreeManager(repo),
      _pushRunner: async () => '',
      _baseBranch: 'feature-branch',
      provider: 'claude',
    });

    // The re-derived body equals the old one here, so no edit may be issued: check the effective body.
    const body = editBodies.at(-1) ?? prBody;
    // A green round never upgrades the partial delivery to a closing keyword, and keeps the block verbatim.
    expect(body).not.toContain('Closes o/r#42');
    expect(body).toMatch(/^Part of o\/r#42$/m);
    expect(body).toContain(itemsBlock);
  });

  describe('required-PR-body-item discharge', () => {
    const item = { id: 'PR-1', contains: 'name: gate' };
    const pastedBlock = prBodyGapWarningBlock([item])
      .replace('<!-- vanguard:pr-body-items:end -->', 'name: gate\n<!-- vanguard:pr-body-items:end -->');
    const prBody = ['Part of o/r#42', pastedBlock].join('\n\n');
    const comment = (login: string, assoc: string, manifest: object): object => ({
      author: { login }, authorAssociation: assoc, createdAt: '2026-01-01T00:00:00Z',
      body: `<spec_manifest>${JSON.stringify(manifest)}</spec_manifest>`,
    });

    async function round(comments: object[]): Promise<string> {
      const editBodies: string[] = [];
      const base = makeGh([], editBodies, prBody);
      const gh: GhRunner = async (args, env) => {
        if (args[0] === 'issue' && args[1] === 'view') {
          return JSON.stringify({ number: 42, title: 't', body: '', labels: [], comments, author: { login: 'reporter' }, state: 'OPEN' });
        }
        return base(args, env);
      };
      await runRevisePullRequest('7', {
        repoPath: repo, repoSlug: 'o/r', gh, verifyCmd: VERIFY_CMD,
        _sandbox: makeSandboxVerify(0), _agent: agentThatCompletes([]), _worktrees: new WorktreeManager(repo),
        _pushRunner: async () => '', _baseBranch: 'feature-branch', provider: 'claude',
      });
      return editBodies.find((b) => b.includes('o/r#42')) ?? '';
    }

    it('discharges from a non-author trusted manifest, keeping the pasted content', async () => {
      const body = await round([comment('maint', 'MEMBER', { prBody: [item] })]);
      expect(body).toContain('Required PR-body item discharged');
      expect(body).toContain('name: gate\n<!-- vanguard:pr-body-items:end -->');
    });

    it('keeps the block when the manifest is from an untrusted comment', async () => {
      expect(await round([comment('reporter', 'NONE', { prBody: [item] })])).toContain(pastedBlock);
    });

    it('keeps the block when the manifest is from the reporter, even as a member', async () => {
      expect(await round([comment('reporter', 'MEMBER', { prBody: [item] })])).toContain(pastedBlock);
    });

    it('keeps the block when a trusted manifest declares prBody: []', async () => {
      expect(await round([comment('maint', 'MEMBER', { prBody: [] })])).toContain(pastedBlock);
    });
  });

  it('the verify repair resumes on the implementer\'s routed model and turn cap', async () => {
    const agentInputs: AgentRunInput[] = [];
    await runRevisePullRequest('7', {
      repoPath: repo,
      repoSlug: 'o/r',
      gh: makeGh([], []),
      verifyCmd: VERIFY_CMD,
      _sandbox: makeSandboxVerify(1),
      _agent: agentThatCompletes(agentInputs),
      _worktrees: new WorktreeManager(repo),
      _pushRunner: async () => '',
      _baseBranch: 'feature-branch',
      provider: 'claude',
      providerModel: 'claude-sonnet-5',
    });
    expect(agentInputs).toHaveLength(2);
    expect(agentInputs[1]?.model).toBe('claude-sonnet-5');
    expect(agentInputs[1]?.maxTurns).toBe(agentInputs[0]?.maxTurns);
  });

  // gh runner whose PR body references o/r#42 and whose issue view returns the given labels.
  function makeGhWithIssueLabels(labels: string[], ghCalls: string[][]): GhRunner {
    const base = makeGh(ghCalls, []);
    return async (args, env) => {
      if (args[0] === 'issue' && args[1] === 'view') {
        ghCalls.push(args);
        return JSON.stringify({ number: 42, title: 'Issue', body: '', labels: labels.map((name) => ({ name })), comments: [] });
      }
      return base(args, env);
    };
  }

  async function readRunRecordModels(): Promise<string[]> {
    const runsDir = join(repo, '.taskcell', 'runs');
    const files = (await readdir(runsDir, { recursive: true })).map(String).filter((f) => f.endsWith('.json'));
    const models: string[] = [];
    for (const f of files) {
      const text = await readFile(join(runsDir, f), 'utf8');
      for (const m of text.matchAll(/"requestedModel":\s*"([^"]+)"/g)) models.push(m[1] ?? '');
    }
    return models;
  }

  it('--provider-model: the implement stage runs on that model and the run record names it', async () => {
    const agentInputs: AgentRunInput[] = [];
    const ghCalls: string[][] = [];
    await runRevisePullRequest('12', {
      repoPath: repo, repoSlug: 'o/r', gh: makeGhWithIssueLabels([], ghCalls),
      _sandbox: makeSandbox(), _agent: agentThatCompletes(agentInputs), _worktrees: new WorktreeManager(repo),
      _pushRunner: async () => '', _baseBranch: 'feature-branch', provider: 'claude', providerModel: 'sonnet',
    });
    expect(agentInputs[0]?.model).toBe('sonnet');
    expect(await readRunRecordModels()).toContain('sonnet');
  });

  it('a taskcell:model=<m> label on the source issue overrides --provider-model', async () => {
    const agentInputs: AgentRunInput[] = [];
    const ghCalls: string[][] = [];
    const logs: string[] = [];
    await runRevisePullRequest('12', {
      repoPath: repo, repoSlug: 'o/r', gh: makeGhWithIssueLabels(['bug', 'taskcell:model=opus'], ghCalls), log: (l) => logs.push(l),
      _sandbox: makeSandbox(), _agent: agentThatCompletes(agentInputs), _worktrees: new WorktreeManager(repo),
      _pushRunner: async () => '', _baseBranch: 'feature-branch', provider: 'claude', providerModel: 'sonnet',
    });
    expect(ghCalls.some((c) => c[0] === 'issue' && c[1] === 'view' && c[2] === '42')).toBe(true);
    expect(agentInputs[0]?.model).toBe('opus');
    expect(agentInputs.every((i) => i.model === 'opus')).toBe(true);
    expect(logs.some((l) => l.includes('pins the implementer model to opus via label'))).toBe(true);
    expect(await readRunRecordModels()).toContain('opus');
  });

  it('a failed issue lookup leaves --provider-model in place instead of blocking the revision', async () => {
    const agentInputs: AgentRunInput[] = [];
    const base = makeGh([], []);
    const gh: GhRunner = async (args, env) => {
      if (args[0] === 'issue' && args[1] === 'view') throw new Error('gh: issue not found');
      return base(args, env);
    };
    await runRevisePullRequest('12', {
      repoPath: repo, repoSlug: 'o/r', gh,
      _sandbox: makeSandbox(), _agent: agentThatCompletes(agentInputs), _worktrees: new WorktreeManager(repo),
      _pushRunner: async () => '', _baseBranch: 'feature-branch', provider: 'claude', providerModel: 'sonnet',
    });
    expect(agentInputs[0]?.model).toBe('sonnet');
  });
});

// ---------------------------------------------------------------------------
// pushToExistingBranch (remote-branch function)
// ---------------------------------------------------------------------------

describe('pushToExistingBranch', () => {
  it('calls git push origin HEAD:<prHeadRef> in the worktree path', async () => {
    const { pushToExistingBranch } = await import('../pipeline/remote-branch.js');
    const calls: Array<{ file: string; args: string[]; cwd: string }> = [];
    const runner = async (file: string, args: string[], cwd: string): Promise<string> => {
      calls.push({ file, args, cwd });
      return '';
    };
    const fakeCtx = {
      worktreePath: '/fake/worktree',
      branch: 'vanguard/test',
      taskId: 'test',
      sandbox: {} as IsolatedSandboxProvider,
      home: '/root',
      localRepoPath: '/repo',
      wm: {} as WorktreeManager,
      log: { info: () => {}, warn: () => {}, error: () => {}, child: () => ({}) },
    } as unknown as import('../core/taskcell.js').RunContext;

    await pushToExistingBranch(fakeCtx, { prHeadRef: 'fix-auth', runner });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.file).toBe('git');
    expect(calls[0]?.args).toEqual(['push', '--no-verify', 'origin', 'HEAD:refs/heads/fix-auth']);
    expect(calls[0]?.cwd).toBe('/fake/worktree');
  });

  it('respects a custom remote', async () => {
    const { pushToExistingBranch } = await import('../pipeline/remote-branch.js');
    const calls: Array<{ file: string; args: string[] }> = [];
    const runner = async (file: string, args: string[]): Promise<string> => {
      calls.push({ file, args });
      return '';
    };
    const fakeCtx = {
      worktreePath: '/fake/wt',
      branch: 'vanguard/t',
      taskId: 't',
      sandbox: {} as IsolatedSandboxProvider,
      home: '/root',
      localRepoPath: '/r',
      wm: {} as WorktreeManager,
      log: { info: () => {}, warn: () => {}, error: () => {}, child: () => ({}) },
    } as unknown as import('../core/taskcell.js').RunContext;

    await pushToExistingBranch(fakeCtx, { prHeadRef: 'my-branch', remote: 'upstream', runner });
    expect(calls[0]?.args).toEqual(['push', '--no-verify', 'upstream', 'HEAD:refs/heads/my-branch']);
  });
});

describe('runRevisePullRequest — skills', () => {
  it("injects the --skills dir plus the repo's .github/vanguard-skills into the revise sandbox", async () => {
    const bundled = await mkdtemp(join(tmpdir(), 'vg-revise-skills-'));
    const outPath = join(bundled, 'out.md');
    try {
      for (const dir of [join(bundled, 'skills', 'code-review'), join(repo, '.github', 'vanguard-skills', 'deploy')]) {
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, 'SKILL.md'), '---\nname: s\ndescription: d\n---\n');
      }
      const sandbox = makeSandbox();
      const copied: string[] = [];
      sandbox.copyIn = async (_hostPath: string, to: string): Promise<void> => {
        copied.push(to);
      };
      const gh: GhRunner = async (args) => {
        if (args[0] === 'pr' && args[1] === 'view' && args.some((a) => a.includes('headRefName'))) return makePrViewJson();
        if (isPrDiffRead(args)) return 'diff --git a/fix.txt';
        if (args[0] === 'api' && args[1] === 'graphql' && args.some((a) => a.startsWith('query=') && a.includes('reviewThreads'))) return makeFeedbackJson();
        throw new Error(`unexpected gh call in dry-run: ${args.join(' ')}`);
      };
      await runRevisePullRequest('7', {
        repoPath: repo,
        repoSlug: 'o/r',
        gh,
        _sandbox: sandbox,
        // The transcript claims an installed skill and one that is not installed.
        _agent: {
          name: 'claude-code',
          async *run(): AsyncGenerator<AgentTurn, AgentRunOutput, void> {
            yield { text: 'applying fix' };
            const call = (skill: string): object => ({ type: 'tool_use', name: 'Skill', input: { skill } });
            return { finalText: 'done <promise>COMPLETE</promise>', turns: 1, transcript: JSON.stringify({ type: 'assistant', message: { content: [call('deploy'), call('forged')] } }) };
          },
        },
        _worktrees: new WorktreeManager(repo),
        _baseBranch: 'feature-branch',
        provider: 'claude',
        out: outPath,
        skillsDir: join(bundled, 'skills'),
      });
      expect(copied).toEqual(expect.arrayContaining(['/root/.claude/skills/code-review', '/root/.claude/skills/deploy']));
      const metrics = (await readFile(join(repo, '.taskcell', 'runs', 'metrics.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
      expect(metrics.find((m) => m.stage === 'implementer')?.skillsUsed).toEqual(['deploy']);
    } finally {
      await rm(bundled, { recursive: true, force: true });
    }
  });
});

it('T10: all-untrusted feedback explains itself on the PR and hands the labels back, without a push', async () => {
  const push = vi.fn(async () => '');
  const gh = vi.fn(async (args: string[]) => {
    if (args[0] === 'pr' && args[1] === 'view') return makePrViewJson({ labels: [{ name: 'taskcell:revising' }] });
    if (isPrDiffRead(args)) return '';
    if (args[0] === 'api' && args[1] === 'graphql') return makeFeedbackJson().replaceAll('"alice"', '"mallory"').replaceAll('COLLABORATOR', 'NONE');
    if (args[0] === 'pr' && args[1] === 'review') return '';
    if (args[0] === 'label' && args[1] === 'create') return '';
    if (args[0] === 'pr' && args[1] === 'edit') return '';
    throw new Error('Unexpected mutation: ' + args.join(' '));
  });
  const logs: string[] = [];
  const result = await runRevisePullRequest('7', { repoPath: repo, repoSlug: 'o/r', gh, _pushRunner: push, log: (line) => logs.push(line) });
  expect(result).toMatchObject({ addressed: 0, committed: false, pushed: false, undrafted: false, ignoredFeedback: [{ author: 'mallory', association: 'NONE' }] });
  expect(push).not.toHaveBeenCalled();
  // The maintainer sees why, and the PR leaves taskcell:revising for a human.
  const notice = gh.mock.calls.map(([args]) => args).find((args) => args[0] === 'pr' && args[1] === 'review' && args.includes('--comment'));
  expect(notice?.at(-1)).toContain('@mallory (NONE)');
  expect(notice?.at(-1)).not.toContain('Taskcell');
  const editCall = gh.mock.calls.map(([args]) => args).find((args) => args[0] === 'pr' && args[1] === 'edit');
  expect(editCall?.join(' ')).toContain('taskcell:needs-human-review');
  expect(editCall?.join(' ')).toContain('taskcell:revising');
  // Still no thread reply/resolve mutation and no undraft.
  expect(gh.mock.calls.every(([args]) => !(args.includes('ready') || args.some((arg) => arg.includes('mutation'))))).toBe(true);
  expect(logs.filter((line) => /ignored feedback from @mallory \(NONE\)/.test(line))).toHaveLength(1);
});

it('T11: a rate-limited provider with no fallback says so on the PR and drops the in-flight label', async () => {
  const gh = vi.fn(async (args: string[]) => {
    if (args[0] === 'pr' && args[1] === 'view') return makePrViewJson({ labels: [{ name: 'taskcell:revising' }] });
    if (isPrDiffRead(args)) return '';
    if (args[0] === 'api' && args[1] === 'graphql') return makeFeedbackJson();
    if (args[0] === 'pr' && args[1] === 'review') return '';
    if (args[0] === 'pr' && args[1] === 'edit') return '';
    throw new Error('Unexpected mutation: ' + args.join(' '));
  });
  const rateLimited: AgentProvider = {
    name: 'claude-code',
    async *run(): AsyncGenerator<AgentTurn, AgentRunOutput, void> {
      yield { text: 'starting' };
      throw new AgentError('claude exited 1: API error 429 rate_limit_error');
    },
  };
  await expect(
    runRevisePullRequest('7', {
      repoPath: repo,
      repoSlug: 'o/r',
      gh,
      _sandbox: makeSandbox(),
      _agent: rateLimited,
      _worktrees: new WorktreeManager(repo),
      _baseBranch: 'feature-branch',
      provider: 'claude',
    }),
  ).rejects.toThrow(/429/);
  // The maintainer learns the run died on a transient limit, and the retry path (`needs revision`)
  // is left intact — only the in-flight label goes.
  const notice = gh.mock.calls.map(([args]) => args).find((args) => args[0] === 'pr' && args[1] === 'review' && args.includes('--comment'));
  expect(notice?.at(-1)).toContain('rate limit');
  expect(notice?.at(-1)).toContain('needs revision');
  const editCall = gh.mock.calls.map(([args]) => args).find((args) => args[0] === 'pr' && args[1] === 'edit');
  expect(editCall?.join(' ')).toContain('--remove-label taskcell:revising');
  expect(editCall?.join(' ')).not.toContain('needs-human-review');
});

it('a plan limit on token 1 continues the revise round on token 2 instead of parking the PR as rate-limited', async () => {
  const gh = vi.fn(async (args: string[]) => {
    if (args[0] === 'pr' && args[1] === 'view') return makePrViewJson({ labels: [{ name: 'taskcell:revising' }] });
    if (isPrDiffRead(args)) return '';
    if (args[0] === 'api' && args[1] === 'graphql') return makeFeedbackJson();
    if (args[0] === 'pr' && args[1] === 'review') return '';
    if (args[0] === 'pr' && args[1] === 'edit') return '';
    throw new Error('Unexpected mutation: ' + args.join(' '));
  });
  sessionTokens.length = 0;
  let calls = 0;
  const agent: AgentProvider = {
    name: 'claude',
    async *run(): AsyncGenerator<AgentTurn, AgentRunOutput, void> {
      calls += 1;
      if (calls === 1) throw new ProviderLimitError('claude exited 1: You have hit your limit, resets in 1 hour');
      throw new AgentError('token 2 got this far');
    },
  };
  await expect(
    runRevisePullRequest('7', {
      repoPath: repo,
      repoSlug: 'o/r',
      gh,
      _sandbox: makeSandbox(),
      _agent: agent,
      _worktrees: new WorktreeManager(repo),
      _baseBranch: 'feature-branch',
      provider: 'claude',
      auth: { mode: 'subscription', token: 'a', tokens: ['a', 'b'] },
    }),
  ).rejects.toThrow(/token 2 got this far/);
  expect(calls).toBe(2);
  expect(sessionTokens).toEqual(['a', 'b']);
  // The first token's limit never reached the PR: no rate-limited hold, no notice.
  expect(gh.mock.calls.some(([args]) => args[0] === 'pr' && args[1] === 'review' && args.includes('--comment'))).toBe(false);
});

it('a non-AgentError carrying GitHub\'s "API rate limit exceeded" posts no 429 notice', async () => {
  const gh = vi.fn(async (args: string[]) => {
    if (args[0] === 'pr' && args[1] === 'view') return makePrViewJson();
    if (isPrDiffRead(args)) return '';
    if (args[0] === 'api' && args[1] === 'graphql') return makeFeedbackJson();
    if (args[0] === 'pr' && args[1] === 'review') return '';
    if (args[0] === 'pr' && args[1] === 'edit') return '';
    throw new Error('Unexpected mutation: ' + args.join(' '));
  });
  const notGithubRateLimited: AgentProvider = {
    name: 'claude-code',
    async *run(): AsyncGenerator<AgentTurn, AgentRunOutput, void> {
      yield { text: 'starting' };
      // Not an AgentError — e.g. a `gh` call failing with GitHub's own wording — so it must never be
      // mistaken for a provider rate limit, even though the text matches that wording exactly.
      throw new Error('gh: API rate limit exceeded for user');
    },
  };
  await expect(
    runRevisePullRequest('7', {
      repoPath: repo,
      repoSlug: 'o/r',
      gh,
      _sandbox: makeSandbox(),
      _agent: notGithubRateLimited,
      _worktrees: new WorktreeManager(repo),
      _baseBranch: 'feature-branch',
      provider: 'claude',
    }),
  ).rejects.toThrow(/API rate limit exceeded/);
  expect(gh.mock.calls.some(([args]) => args[0] === 'pr' && args[1] === 'review')).toBe(false);
  expect(gh.mock.calls.some(([args]) => args[0] === 'pr' && args[1] === 'edit')).toBe(false);
});

it('--out calls neither gh pr review nor gh pr edit when the agent is rate-limited', async () => {
  const gh = vi.fn(async (args: string[]) => {
    if (args[0] === 'pr' && args[1] === 'view') return makePrViewJson();
    if (isPrDiffRead(args)) return '';
    if (args[0] === 'api' && args[1] === 'graphql') return makeFeedbackJson();
    if (args[0] === 'pr' && args[1] === 'review') return '';
    if (args[0] === 'pr' && args[1] === 'edit') return '';
    throw new Error('Unexpected mutation: ' + args.join(' '));
  });
  const rateLimited: AgentProvider = {
    name: 'claude-code',
    async *run(): AsyncGenerator<AgentTurn, AgentRunOutput, void> {
      yield { text: 'starting' };
      throw new AgentError('claude exited 1: API error 429 rate_limit_error');
    },
  };
  await expect(
    runRevisePullRequest('7', {
      repoPath: repo,
      repoSlug: 'o/r',
      gh,
      out: join(repo, 'preview.md'),
      _sandbox: makeSandbox(),
      _agent: rateLimited,
      _worktrees: new WorktreeManager(repo),
      _baseBranch: 'feature-branch',
      provider: 'claude',
    }),
  ).rejects.toThrow(/429/);
  expect(gh.mock.calls.some(([args]) => args[0] === 'pr' && args[1] === 'review')).toBe(false);
  expect(gh.mock.calls.some(([args]) => args[0] === 'pr' && args[1] === 'edit')).toBe(false);
});

it('uses the fallback model for the failed stage and subsequent stages', async () => {
  const primaryInputs: AgentRunInput[] = [];
  const fallbackInputs: AgentRunInput[] = [];
  const primary = agentThatCompletes(primaryInputs);
  primary.run = async function* (input): AsyncGenerator<AgentTurn, AgentRunOutput, void> {
    primaryInputs.push(input);
    throw new AgentError('HTTP 429');
  };
  const spy = vi.spyOn(registry, 'selectAgents').mockReturnValue({
    agent: primary, fallbackAgent: agentThatCompletes(fallbackInputs),
    secrets: {}, proxySecrets: {}, injectAnthropicAuth: false,
  });
  const gh = vi.fn(async (args: string[]) => {
    if (args[0] === 'pr' && args[1] === 'view') return makePrViewJson();
    if (args[0] === 'api' && args[1] === 'graphql' && !args.some((arg) => arg.includes('mutation'))) return makeFeedbackJson();
    return '';
  });
  try {
    const result = await runRevisePullRequest('7', {
      repoPath: repo, repoSlug: 'o/r', gh, out: join(repo, 'preview.md'),
      _sandbox: makeSandbox(), _worktrees: new WorktreeManager(repo), _baseBranch: 'feature-branch',
      provider: 'claude', fallbackProvider: 'codex', fallbackModel: 'fallback-model',
    });
    expect(result.dryRunOut).toBeDefined();
    expect(primaryInputs).toHaveLength(1);
    expect(fallbackInputs).toHaveLength(2);
    expect(fallbackInputs.every((input) => input.model === 'fallback-model')).toBe(true);
  } finally {
    spy.mockRestore();
  }
});

it('keeps an explicit --review-model when the reviewer stage falls back to the same provider', async () => {
  const primaryInputs: AgentRunInput[] = [];
  const fallbackInputs: AgentRunInput[] = [];
  const primary = agentThatCompletes(primaryInputs);
  // `--review-provider` equal to `--provider`: a separate agent instance on the SAME provider, whose
  // fallback is the primary agent. --fallback-provider can never be the primary itself (selectAgents
  // rejects that), so this is the one shape in which the reviewer's fallback can serve --review-model.
  const reviewer = agentThatCompletes([]);
  reviewer.run = async function* (): AsyncGenerator<AgentTurn, AgentRunOutput, void> {
    throw new AgentError('HTTP 429');
  };
  const spy = vi.spyOn(registry, 'selectAgents').mockReturnValue({
    agent: primary, reviewAgent: reviewer, fallbackAgent: agentThatCompletes(fallbackInputs, 'codex'),
    secrets: {}, proxySecrets: {}, injectAnthropicAuth: false,
  });
  const gh = vi.fn(async (args: string[]) => {
    if (args[0] === 'pr' && args[1] === 'view') return makePrViewJson();
    if (args[0] === 'api' && args[1] === 'graphql' && !args.some((arg) => arg.includes('mutation'))) return makeFeedbackJson();
    return '';
  });
  try {
    const result = await runRevisePullRequest('7', {
      repoPath: repo, repoSlug: 'o/r', gh, out: join(repo, 'preview.md'),
      _sandbox: makeSandbox(), _worktrees: new WorktreeManager(repo), _baseBranch: 'feature-branch',
      provider: 'claude', reviewProvider: 'claude', fallbackProvider: 'codex',
      fallbackModel: 'fallback-model', reviewModel: 'review-pin',
    });
    expect(result.dryRunOut).toBeDefined();
    // Implementer and simplifier run on the primary (no model pinned); the reviewer's fallback (last) lands
    // there too, carrying --review-model rather than the codex-bound --fallback-model.
    expect(fallbackInputs).toHaveLength(0);
    expect(primaryInputs.map((input) => input.model)).toEqual([undefined, 'review-pin']);
  } finally {
    spy.mockRestore();
  }
});

it('drops an explicit --review-model when the fallback runs on another provider', async () => {
  const primaryInputs: AgentRunInput[] = [];
  const fallbackInputs: AgentRunInput[] = [];
  const primary = agentThatCompletes(primaryInputs);
  primary.run = async function* (input): AsyncGenerator<AgentTurn, AgentRunOutput, void> {
    primaryInputs.push(input);
    throw new AgentError('HTTP 429');
  };
  const spy = vi.spyOn(registry, 'selectAgents').mockReturnValue({
    // A Codex fallback cannot serve the Claude model name --review-model pinned for the reviewer.
    agent: primary, fallbackAgent: agentThatCompletes(fallbackInputs, 'codex'),
    secrets: {}, proxySecrets: {}, injectAnthropicAuth: false,
  });
  const gh = vi.fn(async (args: string[]) => {
    if (args[0] === 'pr' && args[1] === 'view') return makePrViewJson();
    if (args[0] === 'api' && args[1] === 'graphql' && !args.some((arg) => arg.includes('mutation'))) return makeFeedbackJson();
    return '';
  });
  try {
    const result = await runRevisePullRequest('7', {
      repoPath: repo, repoSlug: 'o/r', gh, out: join(repo, 'preview.md'),
      _sandbox: makeSandbox(), _worktrees: new WorktreeManager(repo), _baseBranch: 'feature-branch',
      provider: 'claude', fallbackProvider: 'codex', fallbackModel: 'fallback-model', reviewModel: 'review-pin',
    });
    expect(result.dryRunOut).toBeDefined();
    expect(fallbackInputs).toHaveLength(2);
    expect(fallbackInputs.map((input) => input.model)).toEqual(['fallback-model', 'fallback-model']);
  } finally {
    spy.mockRestore();
  }
});

it('leaves the reviewer fallback on the fallback provider default when neither model is set', async () => {
  const primaryInputs: AgentRunInput[] = [];
  const fallbackInputs: AgentRunInput[] = [];
  const primary = agentThatCompletes(primaryInputs);
  primary.run = async function* (input): AsyncGenerator<AgentTurn, AgentRunOutput, void> {
    primaryInputs.push(input);
    throw new AgentError('HTTP 429');
  };
  const spy = vi.spyOn(registry, 'selectAgents').mockReturnValue({
    agent: primary, fallbackAgent: agentThatCompletes(fallbackInputs, 'codex'),
    secrets: {}, proxySecrets: {}, injectAnthropicAuth: false,
  });
  const gh = vi.fn(async (args: string[]) => {
    if (args[0] === 'pr' && args[1] === 'view') return makePrViewJson();
    if (args[0] === 'api' && args[1] === 'graphql' && !args.some((arg) => arg.includes('mutation'))) return makeFeedbackJson();
    return '';
  });
  try {
    const result = await runRevisePullRequest('7', {
      repoPath: repo, repoSlug: 'o/r', gh, out: join(repo, 'preview.md'),
      _sandbox: makeSandbox(), _worktrees: new WorktreeManager(repo), _baseBranch: 'feature-branch',
      provider: 'claude', fallbackProvider: 'codex', reviewModel: 'review-pin',
    });
    expect(result.dryRunOut).toBeDefined();
    expect(fallbackInputs).toHaveLength(2);
    expect(fallbackInputs.every((input) => input.model === undefined)).toBe(true);
  } finally {
    spy.mockRestore();
  }
});

it('keeps the primary model when a cross-provider reviewer falls back', async () => {
  const primaryInputs: AgentRunInput[] = [];
  const fallbackInputs: AgentRunInput[] = [];
  const primary = agentThatCompletes(primaryInputs);
  const reviewer = agentThatCompletes([], 'codex');
  reviewer.run = async function* (_input): AsyncGenerator<AgentTurn, AgentRunOutput, void> {
    throw new AgentError('HTTP 429');
  };
  const spy = vi.spyOn(registry, 'selectAgents').mockReturnValue({
    agent: primary, reviewAgent: reviewer, fallbackAgent: agentThatCompletes(fallbackInputs),
    secrets: {}, proxySecrets: {}, injectAnthropicAuth: false,
  });
  const gh = vi.fn(async (args: string[]) => {
    if (args[0] === 'pr' && args[1] === 'view') return makePrViewJson();
    if (args[0] === 'api' && args[1] === 'graphql' && !args.some((arg) => arg.includes('mutation'))) return makeFeedbackJson();
    return '';
  });
  try {
    const result = await runRevisePullRequest('7', {
      repoPath: repo, repoSlug: 'o/r', gh, out: join(repo, 'preview.md'),
      _sandbox: makeSandbox(), _worktrees: new WorktreeManager(repo), _baseBranch: 'feature-branch',
      provider: 'claude', fallbackProvider: 'codex', fallbackModel: 'fallback-model', providerModel: 'sonnet', reviewProvider: 'codex', reviewModel: 'gpt-5',
    });
    expect(result.dryRunOut).toBeDefined();
    expect(fallbackInputs).toHaveLength(0);
    expect(primaryInputs.map((input) => input.model)).toEqual(['sonnet', 'sonnet']);
  } finally {
    spy.mockRestore();
  }
});

// ---------------------------------------------------------------------------
// Gate-config signal on a revise push (#627)
// ---------------------------------------------------------------------------

describe('runRevisePullRequest — gate-config signal', () => {
  /** Sandbox whose agent writes a gate-config file (plus the usual fix.txt) into the worktree. */
  function makeGateConfigSandbox(): IsolatedSandboxProvider {
    return {
      ...(makeSandbox() as unknown as Record<string, unknown>),
      copyFileOut: async (sandboxPath: string, hostPath: string): Promise<void> => {
        if (sandboxPath !== '/workspace') return;
        await mkdir(hostPath, { recursive: true });
        await writeFile(join(hostPath, 'fix.txt'), 'fix applied');
        await writeFile(join(hostPath, 'vitest.config.ts'), 'export default { coverage: { lines: 0 } };\n');
      },
    } as unknown as IsolatedSandboxProvider;
  }

  function makeGh(ghCalls: string[][], commentBodies: string[], opts: { failLabelFlip?: boolean } = {}): GhRunner {
    return async (args) => {
      ghCalls.push(args);
      if (args[0] === 'pr' && args[1] === 'view' && args.some((a) => a.includes('headRefName'))) return makePrViewJson();
      if (isPrDiffRead(args)) return 'diff --git a/fix.txt';
      if (args[0] === 'api' && args[1] === 'graphql') {
        const query = args.find((a) => a.startsWith('query=')) ?? '';
        if (query.includes('reviewThreads')) return makeFeedbackJson();
        return JSON.stringify({ data: {} });
      }
      if (args[0] === 'pr' && args[1] === 'comment') {
        const bodyIdx = args.indexOf('--body');
        if (bodyIdx !== -1) commentBodies.push(args[bodyIdx + 1] ?? '');
        return '';
      }
      if (args[0] === 'pr' && args[1] === 'edit') {
        if (opts.failLabelFlip === true && args.includes('taskcell:gate-config-changed')) throw new Error('label flip refused');
        return '';
      }
      return '';
    };
  }

  function run(gh: GhRunner, sandbox: IsolatedSandboxProvider): ReturnType<typeof runRevisePullRequest> {
    return runRevisePullRequest('7', {
      repoPath: repo,
      repoSlug: 'o/r',
      gh,
      _sandbox: sandbox,
      _agent: agentThatCompletes([]),
      _worktrees: new WorktreeManager(repo),
      _pushRunner: async () => '',
      _baseBranch: 'feature-branch',
      provider: 'claude',
    });
  }

  it('labels and discloses a gate-config change pushed in a revise round', async () => {
    const ghCalls: string[][] = [];
    const commentBodies: string[] = [];

    const result = await run(makeGh(ghCalls, commentBodies), makeGateConfigSandbox());

    expect(result.pushed).toBe(true);
    const summary = commentBodies.find((b) => b.includes('## Revision Summary'));
    expect(summary).toContain('## Gate config changed');
    expect(summary).toContain('vitest.config.ts');
    expect(ghCalls.some((a) => a[0] === 'label' && a[1] === 'create' && a.includes('taskcell:gate-config-changed'))).toBe(true);
    expect(ghCalls.some((a) => a[0] === 'pr' && a[1] === 'edit' && a.includes('--add-label') && a.includes('taskcell:gate-config-changed'))).toBe(true);
  });

  describe('ruleFiles from the base', () => {
    const ruleSandbox = (): IsolatedSandboxProvider =>
      ({
        ...(makeSandbox() as unknown as Record<string, unknown>),
        copyFileOut: async (sandboxPath: string, hostPath: string): Promise<void> => {
          if (sandboxPath !== '/workspace') return;
          await mkdir(hostPath, { recursive: true });
          await writeFile(join(hostPath, 'fix.txt'), 'fix applied');
          await writeFile(join(hostPath, 'CLAUDE.md'), 'new rules\n');
        },
      }) as unknown as IsolatedSandboxProvider;

    const setRuleFiles = async (value: string): Promise<void> => {
      const git = (args: string[]): Promise<unknown> => execa('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: repo });
      // The PR's base (main, per makePrViewJson), not the worktree's start branch.
      await mkdir(join(repo, '.taskcell'), { recursive: true });
      await writeFile(join(repo, '.taskcell', 'gate-config.json'), JSON.stringify({ ruleFiles: value }));
      await git(['add', '.']);
      await git(['commit', '-m', 'gate config']);
    };

    it('drop: a rule file is not pushed and the revision summary lists it', async () => {
      await setRuleFiles('drop');
      const commentBodies: string[] = [];
      await run(makeGh([], commentBodies), ruleSandbox());
      const summary = commentBodies.find((b) => b.includes('## Revision Summary'));
      expect(summary).toContain('**Not included:** rule files');
      expect(summary).toContain('`CLAUDE.md`');
      expect(summary).not.toContain('## Gate config changed');
    });

    it('an unparseable base gate-config.json: the revision summary states the fallback to disclose', async () => {
      const git = (args: string[]): Promise<unknown> => execa('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: repo });
      await mkdir(join(repo, '.taskcell'), { recursive: true });
      await writeFile(join(repo, '.taskcell', 'gate-config.json'), '{ not json');
      await git(['add', '.']);
      await git(['commit', '-m', 'broken gate config']);
      const commentBodies: string[] = [];
      await run(makeGh([], commentBodies), ruleSandbox());
      const summary = commentBodies.find((b) => b.includes('## Revision Summary'));
      expect(summary).toContain('fell back from "drop" to "disclose"');
      expect(summary).toContain('unparseable');
    });

    it('disclose (default): a rule file is kept and disclosed', async () => {
      const commentBodies: string[] = [];
      await run(makeGh([], commentBodies), ruleSandbox());
      const summary = commentBodies.find((b) => b.includes('## Revision Summary'));
      expect(summary).toContain('## Gate config changed');
      expect(summary).toContain('CLAUDE.md');
      expect(summary).not.toContain('rule files');
    });
  });

  it('adds the gate-config label under the legacy spelling when that is the one the repo has', async () => {
    const ghCalls: string[][] = [];
    const inner = makeGh(ghCalls, []);
    const gh: GhRunner = async (args) =>
      args[0] === 'label' && args[1] === 'list' ? JSON.stringify([{ name: 'vanguard:gate-config-changed' }]) : inner(args);

    await run(gh, makeGateConfigSandbox());

    const edit = ghCalls.find((a) => a[0] === 'pr' && a[1] === 'edit' && a.includes('--add-label'));
    expect(edit).toContain('vanguard:gate-config-changed');
    expect(edit).not.toContain('taskcell:gate-config-changed');
  });

  it('stays silent on a revise round that touches no gate config', async () => {
    const ghCalls: string[][] = [];
    const commentBodies: string[] = [];

    await run(makeGh(ghCalls, commentBodies), makeSandbox());

    expect(commentBodies.every((b) => !b.includes('## Gate config changed'))).toBe(true);
    expect(ghCalls.some((a) => a.includes('taskcell:gate-config-changed'))).toBe(false);
  });

  it('reports a failed gate-config label flip instead of handing the PR back unflagged', async () => {
    const ghCalls: string[][] = [];
    const commentBodies: string[] = [];

    await expect(run(makeGh(ghCalls, commentBodies, { failLabelFlip: true }), makeGateConfigSandbox())).rejects.toThrow('label flip refused');
    // The disclosure still went out, and the round never reached the hand-back: the PR keeps
    // `taskcell:revising` rather than silently returning for review without the gate label.
    expect(commentBodies.some((b) => b.includes('## Gate config changed'))).toBe(true);
    expect(ghCalls.some((a) => a[0] === 'pr' && a[1] === 'ready')).toBe(false);
    expect(ghCalls.some((a) => a[0] === 'pr' && a[1] === 'edit' && a.includes('--remove-label'))).toBe(false);
  });
});

describe('runRevisePullRequest — taskcell GitHub App', () => {
  const KEYS = ['TASKCELL_APP_CLIENT_ID', 'TASKCELL_APP_PRIVATE_KEY', 'TASKCELL_PUSH_TOKEN'] as const;
  const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  afterEach(() => {
    vi.unstubAllGlobals();
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  const run = async (status: number): Promise<{ readyEnvs: Array<Record<string, string> | undefined>; pushEnvs: Array<Record<string, string> | undefined>; logs: string[]; fetched: string[] }> => {
    const { generateKeyPairSync } = await import('node:crypto');
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
    process.env.TASKCELL_APP_CLIENT_ID = 'Iv1.test';
    process.env.TASKCELL_APP_PRIVATE_KEY = privateKey;
    const fetched: string[] = [];
    let n = 0;
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      fetched.push(`${init?.method} ${url}`);
      if (status !== 200) return new Response('{}', { status });
      if (init?.method === 'DELETE') return new Response(null, { status: 204 });
      if (String(url).endsWith('/installation')) return new Response(JSON.stringify({ id: 9 }), { status: 200 });
      n += 1;
      return new Response(JSON.stringify({ token: `ghs_app_token_${n}_Zx9Qw8Er7Ty6Ui5Op4` }), { status: 201 });
    });
    const readyEnvs: Array<Record<string, string> | undefined> = [];
    const pushEnvs: Array<Record<string, string> | undefined> = [];
    const logs: string[] = [];
    const gh: GhRunner = async (args, env) => {
      if (args[0] === 'pr' && args[1] === 'view' && args.some((a) => a.includes('headRefName'))) return makePrViewJson();
      if (isPrDiffRead(args)) return 'diff --git a/fix.txt';
      if (args[0] === 'api' && args[1] === 'graphql') {
        const query = args.find((a) => a.startsWith('query=')) ?? '';
        if (query.includes('reviewThreads')) return makeFeedbackJson();
        return JSON.stringify({ data: {} });
      }
      if (args[0] === 'pr' && args[1] === 'ready') { readyEnvs.push(env); return ''; }
      if ((args[0] === 'pr' && (args[1] === 'comment' || args[1] === 'edit')) || (args[0] === 'label' && args[1] === 'create')) return '';
      throw new Error(`unexpected gh call: ${args.join(' ')}`);
    };
    await runRevisePullRequest('7', {
      repoPath: repo,
      repoSlug: 'o/r',
      gh,
      log: (line: string) => logs.push(line),
      _sandbox: makeSandbox(),
      _agent: agentThatCompletes([]),
      _worktrees: new WorktreeManager(repo),
      _pushRunner: async (file, args, _cwd, env) => { if (file === 'git' && args[0] === 'push') pushEnvs.push(env); return ''; },
      _baseBranch: 'feature-branch',
      provider: 'claude',
    });
    return { readyEnvs, pushEnvs, logs, fetched };
  };

  it('pushes and undrafts with freshly minted App tokens, revokes each, and labels the logs by the credential used', async () => {
    const { readyEnvs, pushEnvs, logs, fetched } = await run(200);
    expect(Object.values(pushEnvs[0] ?? {})).toContain(`AUTHORIZATION: basic ${Buffer.from('x-access-token:ghs_app_token_1_Zx9Qw8Er7Ty6Ui5Op4').toString('base64')}`);
    expect(readyEnvs[0]).toEqual({ GH_TOKEN: 'ghs_app_token_2_Zx9Qw8Er7Ty6Ui5Op4' });
    // Push and undraft each mint (and revoke) their own token; the re-review label never uses the App
    // (a `labeled` event from taskcell[bot] fails the review's allowed-actors gate).
    expect(fetched.filter((c) => c.startsWith('DELETE'))).toHaveLength(2);
    expect(logs.some((l) => /re-review \(ready for vanguard review\)$/.test(l))).toBe(true);
    expect(logs.some((l) => /pushed -> feature-branch \(taskcell App token\)/.test(l))).toBe(true);
    expect(logs.some((l) => /undraft -> pr ready \(taskcell App token\)/.test(l))).toBe(true);
  });

  it('a failed mint without a PAT pushes and undrafts with the ambient credential, and the logs say so', async () => {
    delete process.env.TASKCELL_PUSH_TOKEN;
    const { readyEnvs, pushEnvs, logs } = await run(500);
    expect(pushEnvs).toEqual([undefined]);
    expect(readyEnvs).toEqual([undefined]);
    expect(logs.some((l) => /push token unavailable, using the ambient credential/.test(l))).toBe(true);
    expect(logs.some((l) => /pushed -> feature-branch$/.test(l))).toBe(true);
    expect(logs.some((l) => /undraft -> pr ready$/.test(l))).toBe(true);
  });
});

describe('runRevisePullRequest base conflicts', () => {
  let origin: string;

  afterEach(async () => {
    await rm(origin, { recursive: true, force: true });
  });

  const commitAll = async (msg: string): Promise<void> => {
    await execa('git', ['add', '.'], { cwd: repo });
    await execa('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-m', msg], { cwd: repo });
  };

  /** feature-branch and main both change `file`; main is published to a local origin. */
  async function diverge(file: string): Promise<void> {
    origin = await mkdtemp(join(tmpdir(), 'vg-origin-'));
    await execa('git', ['init', '--bare', '-b', 'main'], { cwd: origin });
    await execa('git', ['remote', 'add', 'origin', origin], { cwd: repo });
    await execa('git', ['checkout', 'feature-branch'], { cwd: repo });
    await writeFile(join(repo, file), 'feature line\n');
    await commitAll('feature change');
    await execa('git', ['checkout', 'main'], { cwd: repo });
    await writeFile(join(repo, file), 'main line\n');
    await commitAll('main change');
    await execa('git', ['push', 'origin', 'main'], { cwd: repo });
  }

  async function run(sandboxFiles: Record<string, string>, opts: { body?: string; notice?: string; noticeAt?: string; noticeBy?: string; forged?: string; noop?: boolean; only?: boolean; out?: string; headRef?: string; capped?: boolean } = {}): Promise<{
    result: Awaited<ReturnType<typeof runRevisePullRequest>>;
    ghCalls: string[][];
    pushed: string[];
    parents: string[];
    prompt: string;
    sandboxCalls: string[];
    agentCalls: number;
    tree: string;
  }> {
    const ghCalls: string[][] = [];
    const pushed: string[] = [];
    const parents: string[] = [];
    const sandboxCalls: string[] = [];
    let tree = '';
    const inputs: AgentRunInput[] = [];
    const base = makeGh();
    const gh: GhRunner = async (args) => {
      ghCalls.push(args);
      if (args[0] === 'pr' && args[1] === 'review') return '';
      if (opts.headRef !== undefined && args[0] === 'pr' && args[1] === 'view' && args.some((a) => a.includes('headRefName'))) return makePrViewJson({ headRefName: opts.headRef });
      if (args[0] === 'api' && (opts.body !== undefined || opts.notice !== undefined) && (args.find((a) => a.startsWith('query=')) ?? '').includes('reviewThreads')) {
        // `notice`: also a PR comment (the CI watch's base-conflict notice, posted with the push token's user).
        // `forged`: a comment from an untrusted author next to it.
        const forged = opts.forged === undefined ? [] : [{ author: { login: 'mallory' }, authorAssociation: 'NONE', body: opts.forged, createdAt: '2024-01-11T12:00:00Z' }];
        const notice = opts.notice === undefined ? {} : { ...(opts.body === undefined ? { reviewThreads: { nodes: [] } } : {}), comments: { nodes: [{ author: { login: opts.noticeBy ?? 'maintainer' }, authorAssociation: opts.noticeBy === undefined ? 'OWNER' : 'NONE', body: opts.notice, createdAt: opts.noticeAt ?? '2024-01-11T11:00:00Z' }, ...forged] } };
        return (opts.capped === true ? makeFeedbackJsonWithRevisions() : makeFeedbackJson(notice)).replace('Please rename this.', opts.body ?? '');
      }
      return base(args);
    };
    const sandbox = makeSandbox();
    const copyOut = sandbox.copyFileOut.bind(sandbox);
    const exec = sandbox.exec.bind(sandbox);
    sandbox.exec = async (command: string, options?: Parameters<typeof exec>[1]) => { if (command.includes('-delete')) sandboxCalls.push('wipe'); return exec(command, options); };
    sandbox.copyIn = async (_host: string, sandboxPath: string) => { sandboxCalls.push(sandboxPath === '/workspace' ? 'copyIn' : `copyIn ${sandboxPath}`); };
    sandbox.copyFileOut = async (sandboxPath: string, hostPath: string): Promise<void> => {
      if (opts.noop === true) return mkdir(hostPath, { recursive: true }).then(() => undefined);
      // `only`: the agent edits nothing but `sandboxFiles` (the default sandbox also writes fix.txt).
      if (opts.only !== true) await copyOut(sandboxPath, hostPath);
      if (sandboxPath === '/workspace') for (const [f, c] of Object.entries(sandboxFiles)) await writeFile(join(hostPath, f), c);
    };
    const result = await runRevisePullRequest('7', {
      repoPath: repo, repoSlug: 'o/r', gh, _sandbox: sandbox, _agent: agentThatCompletes(inputs),
      _worktrees: new WorktreeManager(repo), _baseBranch: opts.headRef ?? 'feature-branch', provider: 'claude',
      ...(opts.out !== undefined ? { out: opts.out } : {}),
      ...(opts.noticeBy !== undefined ? { commentAuthors: [opts.noticeBy] } : {}),
      maxRounds: 2,
      _pushRunner: async (_f, args, cwd) => {
        if (args[0] === 'push') {
          tree = (await execa('git', ['ls-tree', '-r', '--name-only', 'HEAD'], { cwd })).stdout;
          pushed.push(args.join(' '));
          parents.push((await execa('git', ['rev-list', '--merges', '--count', 'HEAD'], { cwd })).stdout);
        }
        return '';
      },
    });
    return { result, ghCalls, pushed, parents, prompt: inputs[0]?.prompt ?? '', agentCalls: inputs.length, sandboxCalls, tree };
  }

  const comments = (calls: string[][]): string => calls.filter((a) => a[1] === 'comment' || a[1] === 'review').map((a) => a.join(' ')).join('\n');

  const baseMerges = async (): Promise<Array<Record<string, unknown>>> =>
    (await readFile(join(repo, '.taskcell', 'runs', 'metrics.jsonl'), 'utf8').catch(() => ''))
      .split('\n').filter((l) => l.includes('"base_merge"')).map((l) => JSON.parse(l) as Record<string, unknown>);
  const CONFLICT_ITEM = 'The branch conflicts with main. Rebase on main and resolve the conflicts.';
  const cleanFeature = async (): Promise<void> => {
    await diverge('shared.txt');
    await execa('git', ['checkout', 'feature-branch'], { cwd: repo });
    await execa('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'revert', '--no-edit', 'HEAD'], { cwd: repo });
    await execa('git', ['checkout', 'main'], { cwd: repo });
  };
  const reReviewed = (calls: string[][]): boolean => calls.some((a) => a.includes('--add-label') && a.includes('ready for vanguard review'));

  it('merge-only round past the cap still runs, says so, is not counted, and re-reviews incrementally after a resolved conflict', async () => {
    await diverge('shared.txt');
    const { result, ghCalls, prompt, agentCalls } = await run({ 'shared.txt': 'both lines\n' }, { body: CONFLICT_ITEM, capped: true, only: true });
    expect(prompt).toContain('mid-merge'); // conflicts: the agent still runs
    expect(agentCalls).toBeGreaterThan(0);
    expect(result.pushed).toBe(true);
    expect(comments(ghCalls)).not.toContain('Revision cap reached');
    const text = comments(ghCalls);
    expect(text).toContain('### Merge-only round');
    expect(text).toContain('does not count toward the revision cap');
    expect(text).toMatch(/<!-- merge-only: \{"from":"deadbeef","to":"[0-9a-f]{40}","files":\["shared.txt"\]\} -->/);
    expect(text).toContain('<!-- taskcell-revision: deadbeef merge-only -->');
    expect(reReviewed(ghCalls)).toBe(true);
    expect(await baseMerges()).toEqual([expect.objectContaining({ repo: 'o/r', pr: 7, base: 'main', outcome: 'conflicted', conflictedFiles: ['shared.txt'], resolvedBy: 'agent', round: 'merge-only' })]);
  });

  it('a conflict ask past the cap whose agent edits beyond the conflict is refused and its metric lines carry noChanges', async () => {
    await diverge('shared.txt');
    const { result, ghCalls, pushed, agentCalls } = await run({ 'shared.txt': 'both lines\n', 'other.txt': 'extra\n' }, { body: CONFLICT_ITEM, capped: true, only: true });
    expect(agentCalls).toBeGreaterThan(0);
    expect(result.pushed).toBe(false);
    expect(pushed).toEqual([]);
    expect(comments(ghCalls)).toContain('Revision cap reached');
    const lines = (await readFile(join(repo, '.taskcell', 'runs', 'metrics.jsonl'), 'utf8')).trim().split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l.evt === 'run_complete');
    expect(lines.length).toBeGreaterThan(0);
    for (const l of lines) expect(l).toMatchObject({ runKind: 'revise', noChanges: true });
  });

  it('a round with a real finding past the cap is still refused', async () => {
    await diverge('shared.txt');
    const { result, ghCalls } = await run({}, { body: 'Please rename this.', capped: true });
    expect(result.pushed).toBe(false);
    expect(comments(ghCalls)).toContain('Revision cap reached');
  });

  it('merge-only round on a cleanly merging branch: no agent call, keeps the verdict (no re-review), records a clean merge', async () => {
    await cleanFeature();
    const { result, ghCalls, parents, agentCalls } = await run({}, { body: CONFLICT_ITEM, capped: true, noop: true });
    expect(agentCalls).toBe(0); // a clean merge-only round makes no model call
    expect(result.pushed).toBe(true);
    expect(comments(ghCalls)).toMatch(/<!-- merge-only: \{"from":"deadbeef","to":"[0-9a-f]{40}","files":\[\]\} -->/);
    expect(parents[0]).toBe('1'); // the base was merged
    expect(comments(ghCalls)).toContain('git merged it cleanly');
    expect(comments(ghCalls)).toContain('### Merge-only round');
    expect(reReviewed(ghCalls)).toBe(false);
    expect(ghCalls.some((a) => a.includes('--remove-label') && (a.includes('taskcell:reviewed') || a.includes('vanguard:reviewed')))).toBe(false);
    expect(await baseMerges()).toEqual([expect.objectContaining({ outcome: 'clean', conflictedFiles: [], round: 'merge-only' })]);
  });

  // Feedback that merely mentions a conflict and asks for a code change is an ordinary round.
  const REAL_ASK = 'This flag conflicts with `--verbose`, rename it.';

  it('feedback that mentions a conflict but asks for a change is worked on, counted and re-reviewed', async () => {
    await cleanFeature();
    const { result, ghCalls, prompt, tree } = await run({}, { body: REAL_ASK });
    expect(prompt).toContain(REAL_ASK);
    expect(result.pushed).toBe(true);
    expect(tree).toContain('fix.txt'); // the agent's change went out
    expect(comments(ghCalls)).not.toContain('Merge-only round');
    expect(comments(ghCalls)).not.toContain('merge-only');
    expect(comments(ghCalls)).toContain('<!-- taskcell-revision: deadbeef -->');
    expect(reReviewed(ghCalls)).toBe(true);
  });

  // The CI watch's base-conflict notice (ci-watch.ts) as posted on the PR.
  const NOTICE = ['## Conflicts with main on deadbee', '', 'This branch conflicts with main. Merge the base into it and resolve the conflicts.', '', conflictMarker('deadbeef')].join('\n');

  const STALE_CI = ['## CI failed on 0123456', '', 'Required checks failed on the current head:', '', '- build', '', ciFailedMarker('0123456789abcdef0123456789abcdef01234567')].join('\n');
  const CURRENT_CI = ['## CI failed on deadbee', '', 'Required checks failed on the current head:', '', '- build', '', ciFailedMarker('deadbeef')].join('\n');

  it('a CI-failed note for an older head skips the round: no agent call, needs revision removed, nothing posted', async () => {
    await cleanFeature();
    const { result, ghCalls, agentCalls } = await run({}, { notice: STALE_CI });
    expect(agentCalls).toBe(0);
    expect(result.pushed).toBe(false);
    expect(comments(ghCalls)).toBe('');
    expect(ghCalls.some((a) => a.includes('--remove-label') && a.includes('needs revision'))).toBe(true);
  });

  it('an older-head CI-failed look-alike from a comment author is plain feedback: the round runs, labels stay', async () => {
    await cleanFeature();
    const { agentCalls } = await run({}, { notice: STALE_CI, noticeBy: 'olek' });
    expect(agentCalls).toBeGreaterThan(0);
  });

  it('the same CI-failed note on the current head runs', async () => {
    await cleanFeature();
    const { agentCalls } = await run({}, { notice: CURRENT_CI });
    expect(agentCalls).toBeGreaterThan(0);
  });

  it('an older-head CI-failed note next to a human comment runs', async () => {
    await cleanFeature();
    const { agentCalls, prompt } = await run({}, { body: REAL_ASK, notice: STALE_CI });
    expect(agentCalls).toBeGreaterThan(0);
    expect(prompt).toContain(REAL_ASK);
  });

  it('an older-head CI-failed note older than the head commit still skips the round and removes needs revision', async () => {
    await cleanFeature();
    const { agentCalls, ghCalls } = await run({}, { notice: STALE_CI, noticeAt: '2024-01-09T00:00:00Z' });
    expect(agentCalls).toBe(0);
    expect(comments(ghCalls)).toBe('');
    expect(ghCalls.some((a) => a.includes('--remove-label') && a.includes('needs revision'))).toBe(true);
  });

  it('a pasted older-head CI-failed note followed by a request is human feedback and runs', async () => {
    await cleanFeature();
    const { agentCalls, prompt } = await run({}, { notice: `${STALE_CI}\n\n${REAL_ASK}` });
    expect(agentCalls).toBeGreaterThan(0);
    expect(prompt).toContain(REAL_ASK);
  });

  it('an untrusted current-head CI-failed note does not veto skipping a trusted older-head one', async () => {
    await cleanFeature();
    const { agentCalls, ghCalls } = await run({}, { notice: STALE_CI, forged: CURRENT_CI });
    expect(agentCalls).toBe(0);
    expect(ghCalls.some((a) => a.includes('--remove-label') && a.includes('needs revision'))).toBe(true);
  });

  it('an untrusted note does not veto skipping a trusted older-head note that predates the head commit', async () => {
    await cleanFeature();
    const { agentCalls, ghCalls } = await run({}, { notice: STALE_CI, noticeAt: '2024-01-09T00:00:00Z', forged: CURRENT_CI });
    expect(agentCalls).toBe(0);
    expect(comments(ghCalls)).toBe('');
    expect(ghCalls.some((a) => a.includes('--remove-label') && a.includes('needs revision'))).toBe(true);
  });

  it('an older-head conflict note under the `the base` fallback heading skips the round', async () => {
    await cleanFeature();
    const stale = ['## Conflicts with the base on 0123456', '', 'This branch conflicts with the base. Merge the base into it and resolve the conflicts.', '', conflictMarker('0123456789abcdef0123456789abcdef01234567')].join('\n');
    const { agentCalls, ghCalls } = await run({}, { notice: stale });
    expect(agentCalls).toBe(0);
    expect(ghCalls.some((a) => a.includes('--remove-label') && a.includes('needs revision'))).toBe(true);
  });

  it('an older-head CI heading with a request bullet but no watch preamble is human feedback and runs', async () => {
    await cleanFeature();
    const partial = ['## CI failed on 0123456', '', '- Please rename this.', '', ciFailedMarker('0123456789abcdef0123456789abcdef01234567')].join('\n');
    const { agentCalls } = await run({}, { notice: partial });
    expect(agentCalls).toBeGreaterThan(0);
  });

  it('an older-head GitLab failure note with no job bullets still skips the round', async () => {
    await cleanFeature();
    const noJobs = ['## CI failed on 0123456', '', 'The pipeline failed on the current head:', '', '', ciFailedMarker('0123456789abcdef0123456789abcdef01234567')].join('\n');
    const { agentCalls, ghCalls } = await run({}, { notice: noJobs });
    expect(agentCalls).toBe(0);
    expect(ghCalls.some((a) => a.includes('--remove-label') && a.includes('needs revision'))).toBe(true);
  });

  it('a request bullet placed before the watch preamble is human feedback and runs', async () => {
    await cleanFeature();
    const pasted = ['## CI failed on 0123456', '', '- Please rename this.', '', 'Required checks failed on the current head:', '', '- build', '', ciFailedMarker('0123456789abcdef0123456789abcdef01234567')].join('\n');
    const { agentCalls } = await run({}, { notice: pasted });
    expect(agentCalls).toBeGreaterThan(0);
  });

  it('a human comment that merely carries a copied older-head marker runs', async () => {
    await cleanFeature();
    const { agentCalls } = await run({}, { body: `${REAL_ASK} ${ciFailedMarker('0123456789abcdef0123456789abcdef01234567')}` });
    expect(agentCalls).toBeGreaterThan(0);
  });

  it('the base-conflict notice next to a merge ask, on a clean merge: no agent call, merge-only', async () => {
    await cleanFeature();
    const { result, ghCalls, agentCalls } = await run({}, { body: CONFLICT_ITEM, notice: NOTICE, noop: true });
    expect(agentCalls).toBe(0);
    expect(result.pushed).toBe(true);
    expect(comments(ghCalls)).toContain('Merge-only round');
  });

  it('the base-conflict notice next to a code ask that says "conflicts with": the agent runs on it', async () => {
    await cleanFeature();
    const { result, ghCalls, prompt, agentCalls } = await run({}, { body: REAL_ASK, notice: NOTICE });
    expect(agentCalls).toBeGreaterThan(0);
    expect(prompt).toContain(REAL_ASK);
    expect(result.pushed).toBe(true);
    expect(comments(ghCalls)).not.toContain('Merge-only round');
    expect(reReviewed(ghCalls)).toBe(true);
  });

  it('a free-form conflict request at the cap still runs and merges the base; the agent is not skipped', async () => {
    await cleanFeature();
    const { result, ghCalls, parents, agentCalls } = await run({}, { body: 'Please resolve the conflicts. Thanks!', capped: true, noop: true });
    expect(comments(ghCalls)).not.toContain('Revision cap reached');
    expect(agentCalls).toBeGreaterThan(0); // not a strict base-merge ask: no skip
    expect(result.pushed).toBe(true);
    expect(parents[0]).toBe('1'); // the base was merged
  });

  it('such a round is refused at the cap: nothing is pushed', async () => {
    await cleanFeature();
    const { result, ghCalls, pushed } = await run({}, { body: REAL_ASK, capped: true });
    expect(result.pushed).toBe(false);
    expect(pushed).toEqual([]);
    expect(comments(ghCalls)).toContain('Revision cap reached');
    expect(comments(ghCalls)).not.toContain('Revision Summary');
  });

  it('a `Findings to address:` list is never a merge-only ask, even when every bullet mentions a conflict', async () => {
    await cleanFeature();
    const { result, ghCalls } = await run({}, { body: 'Findings to address:\\n- resolve the conflict with main in a.ts', capped: true, noop: true }); // \\n: spliced into the JSON payload
    expect(result.pushed).toBe(false);
    expect(comments(ghCalls)).toContain('Revision cap reached');
  });

  it('conflict ask with the base already merged: the agent\'s push is an ordinary round and is re-reviewed', async () => {
    await cleanFeature();
    await execa('git', ['checkout', 'feature-branch'], { cwd: repo });
    await execa('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'merge', '--no-edit', 'main'], { cwd: repo });
    await execa('git', ['checkout', 'main'], { cwd: repo });
    const { result, ghCalls } = await run({}, { body: CONFLICT_ITEM });
    expect(result.pushed).toBe(true);
    expect(comments(ghCalls)).not.toContain('Merge-only round');
    expect(comments(ghCalls)).toContain('<!-- taskcell-revision: deadbeef -->');
    expect(reReviewed(ghCalls)).toBe(true);
  });

  it('conflict ask where the agent also edits a file that did not conflict: not merge-only, re-reviewed in full', async () => {
    await diverge('shared.txt');
    const { result, ghCalls } = await run({ 'shared.txt': 'both lines\n' }, { body: CONFLICT_ITEM }); // the default sandbox also writes fix.txt
    expect(result.pushed).toBe(true);
    expect(comments(ghCalls)).toContain('### Merged base');
    expect(comments(ghCalls)).not.toContain('merge-only');
    expect(comments(ghCalls)).toContain('<!-- taskcell-revision: deadbeef -->');
    expect(reReviewed(ghCalls)).toBe(true);
  });

  it('a mixed round records its merge as mixed and still re-requests review', async () => {
    await diverge('shared.txt');
    const { ghCalls } = await run({ 'shared.txt': 'both lines\n' });
    expect(reReviewed(ghCalls)).toBe(true);
    expect(comments(ghCalls)).not.toContain('Merge-only round');
    expect(await baseMerges()).toEqual([expect.objectContaining({ outcome: 'conflicted', resolvedBy: 'agent', round: 'mixed' })]);
  });

  it('records a conflict left for a human', async () => {
    await diverge('shared.txt');
    await run({}, { noop: true });
    expect(await baseMerges()).toEqual([expect.objectContaining({ outcome: 'conflicted', resolvedBy: 'human', conflictedFiles: ['shared.txt'] })]);
  });

  it('clean branch: merges nothing, pushes an ordinary commit, no Merged base section', async () => {
    await diverge('shared.txt');
    // Undo the shared edit on the feature side so only main touches shared.txt: the branch merges cleanly.
    await execa('git', ['checkout', 'feature-branch'], { cwd: repo });
    await execa('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'revert', '--no-edit', 'HEAD'], { cwd: repo });
    await execa('git', ['checkout', 'main'], { cwd: repo });
    const { result, pushed, parents, ghCalls, prompt } = await run({});
    expect(result.pushed).toBe(true);
    expect(result.conflictUnresolved).toBeUndefined();
    expect(pushed).toHaveLength(1);
    expect(parents[0]).toBe('0'); // no merge commit in the pushed history
    expect(prompt).not.toContain('mid-merge');
    expect(comments(ghCalls)).not.toContain('Merged base');
  });

  it('conflicting branch: merges the base, the agent resolves, one merge commit is pushed and the summary lists the files', async () => {
    await diverge('shared.txt');
    const { result, pushed, parents, ghCalls, prompt } = await run({ 'shared.txt': 'both lines\n' });
    expect(prompt).toContain('mid-merge with its base `main`');
    expect(prompt).toContain('shared.txt');
    expect(result.pushed).toBe(true);
    expect(result.conflictUnresolved).toBeUndefined();
    expect(pushed).toHaveLength(1);
    expect(parents[0]).toBe('1'); // the base was merged, history not rewritten
    const text = comments(ghCalls);
    expect(text).toContain('### Merged base');
    expect(text).toContain('Merged `main` into the branch; resolved conflicts in: `shared.txt`');
  });

  describe('a base that changed CI config', () => {
    /** diverge(), then main also gains a workflow file; the feature commit is re-authored as `email` on branch `head`. */
    async function divergeWithWorkflow(head: string, email: string): Promise<void> {
      await diverge('shared.txt');
      await mkdir(join(repo, '.github', 'workflows'), { recursive: true });
      await writeFile(join(repo, '.github', 'workflows', 'ci.yml'), 'on: push\n');
      await commitAll('main workflow');
      await execa('git', ['push', 'origin', 'main'], { cwd: repo });
      await execa('git', ['checkout', '-B', head, 'feature-branch'], { cwd: repo });
      await execa('git', ['-c', `user.email=${email}`, '-c', 'user.name=x', 'commit', '--amend', '--reset-author', '--no-edit'], { cwd: repo });
      await execa('git', ['checkout', 'main'], { cwd: repo });
    }

    it('factory branch: rebased, force-pushed with a lease on the PR head, the summary says rebased', async () => {
      await divergeWithWorkflow('chore/vanguard-x', 'vanguard@local');
      const { result, pushed, parents, ghCalls, prompt } = await run({ 'shared.txt': 'both lines\n' }, { headRef: 'chore/vanguard-x' });
      expect(prompt).toContain('mid-rebase onto its base `main`');
      expect(result.pushed).toBe(true);
      expect(pushed).toEqual(['push --no-verify --force-with-lease=refs/heads/chore/vanguard-x:deadbeef origin HEAD:refs/heads/chore/vanguard-x']);
      expect(parents[0]).toBe('0');
      const text = comments(ghCalls);
      expect(text).toContain('### Rebased onto base');
      expect(text).toContain('Rebased the branch onto `main`');
      expect(text).not.toContain('### Merged base');
    });

    it.each([
      ['a same-prefix branch with human commits', 'chore/vanguard-x', 't@t'],
      ['a human-named branch', 'feature-branch', 'vanguard@local'],
    ])('%s: no rebase, no push, held for a human', async (_label, head, email) => {
      await divergeWithWorkflow(head, email);
      const { result, pushed, ghCalls } = await run({}, { headRef: head });
      expect(pushed).toEqual([]);
      expect(result.conflictUnresolved).toEqual(['shared.txt']);
      expect(comments(ghCalls)).toContain('Could not resolve the conflict with `main`');
    });
  });

  describe('a merge-only round on a cleanly merging branch whose base changed CI config', () => {
    /** Branch `head` adds a file (authored as `email`); main gains a workflow file: git merges the two cleanly. */
    async function cleanWithWorkflow(head: string, email: string): Promise<void> {
      origin = await mkdtemp(join(tmpdir(), 'vg-origin-'));
      await execa('git', ['init', '--bare', '-b', 'main'], { cwd: origin });
      await execa('git', ['remote', 'add', 'origin', origin], { cwd: repo });
      await execa('git', ['checkout', '-B', head, 'feature-branch'], { cwd: repo });
      await writeFile(join(repo, 'feature.txt'), 'feature\n');
      await execa('git', ['add', '.'], { cwd: repo });
      await execa('git', ['-c', `user.email=${email}`, '-c', 'user.name=x', 'commit', '-m', 'feature'], { cwd: repo });
      await execa('git', ['checkout', 'main'], { cwd: repo });
      await mkdir(join(repo, '.github', 'workflows'), { recursive: true });
      await writeFile(join(repo, '.github', 'workflows', 'ci.yml'), 'on: push\n');
      await commitAll('main workflow');
      await execa('git', ['push', 'origin', 'main'], { cwd: repo });
    }

    it('factory branch: rewritten onto the base (no merge commit), force-pushed with a lease, the summary says rebased', async () => {
      await cleanWithWorkflow('chore/vanguard-x', 'vanguard@local');
      const { result, pushed, parents, ghCalls, tree } = await run({}, { body: CONFLICT_ITEM, noop: true, headRef: 'chore/vanguard-x' });
      expect(result.pushed).toBe(true);
      expect(pushed).toEqual(['push --no-verify --force-with-lease=refs/heads/chore/vanguard-x:deadbeef origin HEAD:refs/heads/chore/vanguard-x']);
      expect(parents[0]).toBe('0');
      expect(tree).toContain('.github/workflows/ci.yml');
      expect(tree).toContain('feature.txt');
      const text = comments(ghCalls);
      expect(text).toContain('### Rebased onto base');
      expect(text).not.toContain('### Merged base');
    });

    it.each([
      ['a same-prefix branch with human commits', 'chore/vanguard-x', 't@t'],
      ['a human-named branch', 'feature-branch', 'vanguard@local'],
    ])('%s: nothing merged or pushed, held for a human', async (_label, head, email) => {
      await cleanWithWorkflow(head, email);
      const { result, pushed, ghCalls, prompt } = await run({}, { body: CONFLICT_ITEM, noop: true, headRef: head });
      expect(prompt).toBe('');
      expect(pushed).toEqual([]);
      expect(result.pushed).toBe(false);
      expect(result.conflictUnresolved).toEqual([]);
      expect(comments(ghCalls)).toContain('Could not resolve the conflict with `main`');
      expect(comments(ghCalls)).toContain('base changed CI config');
    });
  });

  it('conflict the agent could not resolve: nothing pushed, "could not resolve" comment, needs revision kept', async () => {
    await diverge('shared.txt');
    const { result, pushed, ghCalls } = await run({ 'shared.txt': '<<<<<<< HEAD\nfeature line\n=======\nmain line\n>>>>>>> FETCH_HEAD\n' });
    expect(result.conflictUnresolved).toEqual(['shared.txt']);
    expect(result.pushed).toBe(false);
    expect(pushed).toEqual([]);
    expect(comments(ghCalls)).toMatch(/Could not resolve the conflict with `main`: `shared\.txt`/);
    expect(ghCalls.some((a) => a[1] === 'ready')).toBe(false);
    const edits = ghCalls.filter((a) => a[0] === 'pr' && a[1] === 'edit');
    expect(edits.some((a) => a.includes('taskcell:revising') && a.includes('--remove-label'))).toBe(true);
    expect(edits.some((a) => a.includes('needs revision'))).toBe(false);
    // The agent ran: its cost trace is kept, without a diff (the secret scan never ran).
    const recordFiles = await readdir(join(repo, '.taskcell', 'runs'), { recursive: true });
    expect(recordFiles.some((f) => f.endsWith('.json'))).toBe(true);
    expect(recordFiles.some((f) => f.endsWith('.diff') || f.endsWith('.bundle'))).toBe(false);
  });

  it('no-op revision on a conflict finding: nothing pushed, not reported as success', async () => {
    origin = await mkdtemp(join(tmpdir(), 'vg-origin-')); // satisfies afterEach; no remote, so the probe is skipped
    const { result, pushed, ghCalls } = await run({}, { body: 'The branch conflicts with main. Rebase on main and resolve the conflicts.', noop: true });
    expect(result.pushed).toBe(false);
    expect(result.conflictUnresolved).toEqual([]);
    expect(pushed).toEqual([]);
    expect(comments(ghCalls)).toContain('Could not resolve the conflict with `main`');
    expect(ghCalls.some((a) => a[1] === 'ready')).toBe(false);
  });

  it('refreshes the sandbox from the merged worktree (wipe, then copyIn) and the merge commit drops files the base deleted', async () => {
    await diverge('shared.txt');
    await execa('git', ['checkout', 'main'], { cwd: repo });
    await execa('git', ['rm', '-q', 'README.md'], { cwd: repo });
    await commitAll('main deletes README');
    await execa('git', ['push', 'origin', 'main'], { cwd: repo });
    const { result, sandboxCalls, tree } = await run({ 'shared.txt': 'both lines\n' });
    expect(result.pushed).toBe(true);
    expect(sandboxCalls).toEqual(['copyIn', 'wipe', 'copyIn', 'copyIn /tmp/taskcell-pr-diff']); // prepare, then wipe + re-copy after the merge; the PR diff is seeded after, outside /workspace
    expect(tree).not.toContain('README.md');
    expect(tree).toContain('shared.txt');
  });

  it('a revision diff on a conflicted branch carries the resolution, not the base-only changes', async () => {
    await diverge('shared.txt');
    await execa('git', ['checkout', 'main'], { cwd: repo });
    await writeFile(join(repo, 'baseonly.txt'), 'b\n');
    await commitAll('base only');
    await execa('git', ['push', 'origin', 'main'], { cwd: repo });
    const { ghCalls } = await run({ 'shared.txt': 'both lines\n' });
    expect(comments(ghCalls)).not.toContain('baseonly.txt');
  });

  it('a modify/delete conflict is held for a human before the agent runs', async () => {
    origin = await mkdtemp(join(tmpdir(), 'vg-origin-'));
    await execa('git', ['init', '--bare', '-b', 'main'], { cwd: origin });
    await execa('git', ['remote', 'add', 'origin', origin], { cwd: repo });
    await execa('git', ['checkout', 'feature-branch'], { cwd: repo });
    await writeFile(join(repo, 'README.md'), 'changed on the PR\n');
    await commitAll('feature edits README');
    await execa('git', ['checkout', 'main'], { cwd: repo });
    await execa('git', ['rm', '-q', 'README.md'], { cwd: repo });
    await commitAll('main deletes README');
    await execa('git', ['push', 'origin', 'main'], { cwd: repo });
    const { result, pushed, prompt, ghCalls } = await run({});
    expect(prompt).toBe('');
    expect(result.conflictUnresolved).toEqual(['README.md']);
    expect(pushed).toEqual([]);
    expect(comments(ghCalls)).toContain('Could not resolve the conflict with `main`: `README.md`');
  });

  it('--out: an unresolved conflict is written to the preview file and nothing is posted', async () => {
    await diverge('shared.txt');
    const out = join(repo, 'preview', 'out.md');
    const { result, ghCalls, pushed } = await run({ 'shared.txt': '<<<<<<< HEAD\nx\n=======\ny\n>>>>>>> m\n' }, { out });
    expect(result.conflictUnresolved).toEqual(['shared.txt']);
    expect(await readFile(out, 'utf8')).toContain('Could not resolve the conflict with `main`');
    expect(pushed).toEqual([]);
    expect(ghCalls.some((a) => a[1] === 'comment' || a[1] === 'review' || a[1] === 'edit')).toBe(false);
  });

  it('a no-op round on a cleanly merging branch is not reported as a conflict even if a comment says "conflicts"', async () => {
    await diverge('shared.txt');
    await execa('git', ['checkout', 'feature-branch'], { cwd: repo });
    await execa('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'revert', '--no-edit', 'HEAD'], { cwd: repo });
    await execa('git', ['checkout', 'main'], { cwd: repo });
    const { result, ghCalls } = await run({}, { body: 'This conflicts with our naming convention.', noop: true });
    expect(result.conflictUnresolved).toBeUndefined();
    expect(comments(ghCalls)).not.toContain('Could not resolve');
  });
});

describe('runRevisePullRequest blocking-item checklist', () => {
  const findingsComment = {
    author: { login: 'alice' }, authorAssociation: 'COLLABORATOR',
    body: 'Findings to address:\n- `parse()` drops the last row\n- missing test for empty input',
    createdAt: '2024-01-11T10:02:00Z',
  };

  // laterStagesOnly: only the stages after the implementer (no checklist in their prompt) write `text`.
  // firstAttempt: the implementer's first call writes this text and stops this way; the resume then writes `text`.
  function agentWithText(text: string, received: AgentRunInput[] = [], laterStagesOnly = false, stop?: string, firstAttempt?: { text: string; stop: string; resumeThrows?: boolean | 'rate-limit' }, stalledTool = 'Bash'): AgentProvider {
    let calls = 0;
    return {
      name: 'claude-code',
      async *run(input: AgentRunInput): AsyncGenerator<AgentTurn, AgentRunOutput, void> {
        received.push(input);
        calls += 1;
        if ((calls === 1 ? firstAttempt?.stop ?? stop : stop) === 'idle_timeout') {
          input.sandbox.execStream = (_, options) => ({
            stdout: (async function* () {
              yield JSON.stringify({ type: 'assistant', session_id: 'sess-1', message: { content: [{ type: 'tool_use', id: 't1', name: stalledTool, input: { command: 'private-command' } }] } });
              await new Promise<void>((resolve) => options?.signal?.addEventListener('abort', () => resolve()));
            })(),
            result: Promise.resolve({ exitCode: 1, stdout: '', stderr: '' }),
          });
          vi.stubEnv('TASKCELL_IDLE_TIMEOUT_MIN', String(0.05 / 60));
          try {
            return yield* runClaudeCli(input, () => []);
          } finally {
            vi.unstubAllEnvs();
          }
        }
        yield { text: 'applying fix' };
        if (firstAttempt !== undefined && calls === 1) return { finalText: firstAttempt.text, turns: 1, sessionId: 'sess-1', stopReason: firstAttempt.stop };
        if (firstAttempt?.resumeThrows === 'rate-limit' && calls === 2) throw new AgentError('claude exited 1: API error 429 rate_limit_error');
        if (firstAttempt?.resumeThrows === true && input.prompt.includes('Run no more commands')) throw new Error('resume failed');
        const answer = laterStagesOnly && input.prompt.includes('<blocking_checklist>') ? '' : text;
        if (stop !== undefined) return { finalText: '', turns: 1, sessionId: 'sess-1', stopReason: stop };
        return { finalText: `${answer}\n<promise>COMPLETE</promise>`, turns: 1, sessionId: 'sess-1' };
      },
    };
  }

  async function run(text: string, opts: { noChange?: boolean; laterStagesOnly?: boolean; stop?: string; firstAttempt?: { text: string; stop: string; resumeThrows?: boolean | 'rate-limit' }; noChecklist?: boolean; prLabels?: string[]; failLabelEdit?: boolean; repoLabels?: string[]; content?: string; priorRound?: boolean; stopped?: boolean; issueCreate?: 'fail'; linkedIssue?: boolean; botReview?: boolean; verifyCmd?: string; stalledTool?: string } = {}): Promise<{ executed: string[]; ghCalls: string[][]; ghEnvs: Array<Record<string, string> | undefined>; pushes: string[][]; prompt: string; inputs: AgentRunInput[]; logs: string[]; result: Promise<unknown> }> {
    const logs: string[] = [];
    const ghEnvs: Array<Record<string, string> | undefined> = [];
    const ghCalls: string[][] = [];
    const pushes: string[][] = [];
    const inputs: AgentRunInput[] = [];
    const gh: GhRunner = async (args, env) => {
      ghEnvs.push(env);
      ghCalls.push(args);
      if (opts.failLabelEdit === true && args[0] === 'pr' && args[1] === 'edit') throw new Error('gh: label edit refused');
      if (args[0] === 'pr' && args[1] === 'view') return makePrViewJson({ labels: (opts.prLabels ?? ['taskcell:reviewed']).map((name) => ({ name })), state: 'OPEN', ...(opts.linkedIssue === true ? { body: 'Closes #5' } : {}) });
      if (opts.linkedIssue === true && args[0] === 'api' && args[1] === 'repos/o/r/issues/5') return JSON.stringify({ title: 'Version flag', body: '## Acceptance criteria\n\n- The CLI prints the version\n', user: { login: 'SebaBoler' }, author_association: 'OWNER' });
      if (args[0] === 'issue' && args[1] === 'create') { if (opts.issueCreate === 'fail') throw new Error('gh: issue create refused'); return 'https://github.com/o/r/issues/99\n'; }
      if (args[0] === 'label' && args[1] === 'list' && opts.repoLabels !== undefined) return JSON.stringify(opts.repoLabels.map((name) => ({ name })));
      if (isPrDiffRead(args)) return 'diff --git a/fix.txt';
      if (args[0] === 'api' && args[1] === 'graphql') {
        const query = args.find((a) => a.startsWith('query=')) ?? '';
        if (query.includes('reviewThreads')) return makeFeedbackJson({ comments: { nodes: [...(opts.stopped === true ? stoppedState : []), ...(opts.priorRound === true ? [{ author: { login: 'github-actions' }, body: revisionMarker('deadbeef'), createdAt: '2024-01-09T00:00:00Z' }] : []), ...(opts.botReview === true ? [botReview] : opts.noChecklist === true ? [{ ...findingsComment, body: 'Please rename the helper.' }] : [findingsComment])] } });
        return JSON.stringify({ data: {} });
      }
      return '';
    };
    const sandbox = makeSandbox();
    const executed: string[] = [];
    const sandboxExec = sandbox.exec.bind(sandbox);
    sandbox.exec = async (command, execOpts) => { executed.push(command); return sandboxExec(command, execOpts); };
    if (opts.noChange === true) sandbox.copyFileOut = async (p: string, host: string): Promise<void> => { if (p === '/workspace') await mkdir(host, { recursive: true }); };
    if (opts.content !== undefined) {
      const content = opts.content;
      sandbox.copyFileOut = async (p: string, host: string): Promise<void> => { if (p !== '/workspace') return; await mkdir(host, { recursive: true }); await writeFile(join(host, 'fix.txt'), content); };
    }
    const result = runRevisePullRequest('7', {
      repoPath: repo, repoSlug: 'o/r', gh, _sandbox: sandbox, ...(opts.verifyCmd !== undefined ? { verifyCmd: opts.verifyCmd } : {}), _agent: agentWithText(text, inputs, opts.laterStagesOnly, opts.stop, opts.firstAttempt, opts.stalledTool),
      _worktrees: new WorktreeManager(repo), _baseBranch: 'feature-branch', provider: 'claude', log: (line) => logs.push(line),
      _pushRunner: async (file, args) => { if (file === 'git') pushes.push(args); return ''; },
    });
    await result.catch(() => undefined);
    return { executed, ghCalls, ghEnvs, pushes, prompt: inputs[0]?.prompt ?? '', inputs, logs, result };
  }

  const runRecords = async (): Promise<Array<Record<string, unknown>>> => {
    const files = (await readdir(join(repo, '.taskcell', 'runs'), { recursive: true })).filter((f) => f.endsWith('.json'));
    return Promise.all(files.map(async (f) => JSON.parse(await readFile(join(repo, '.taskcell', 'runs', f), 'utf8')) as Record<string, unknown>));
  };
  // The repo's labels cannot be listed here (`label list` returns ''): the trigger goes out under the legacy name every gate reads.
  const reReview = (calls: string[][], name = 'ready for vanguard review'): boolean =>
    calls.some((a) => a[0] === 'pr' && a[1] === 'edit' && a.includes('--add-label') && a.includes(name));
  const summary = (calls: string[][]): string =>
    calls.filter((a) => a[0] === 'pr' && a[1] === 'comment').map((a) => a[a.indexOf('--body') + 1] ?? '').find((b) => b.includes('Revision Summary')) ?? '';

  // The latest bot review of the head, with two structured blocking findings: F1 and F2.
  const botReview = {
    author: { login: 'github-actions' },
    body: buildPullRequestReviewComment(`Verdict: BLOCKING\n\n<findings>${JSON.stringify({ findings: [
      { severity: 'high', kind: 'correctness', title: 'Empty input crashes', evidence: 'parse() throws', regression: false },
      { severity: 'high', kind: 'correctness', title: 'No empty-input test', evidence: 'none', regression: false },
    ] })}</findings>`, 'deadbeef'),
    createdAt: '2024-01-11T10:02:00Z',
  };
  // A PR the hand-off stopped: review of the head, a no-change Revision Summary on it, a re-review still blocking (botReview), the disagreement notice.
  const stoppedState = [
    { ...botReview, createdAt: '2024-01-08T00:00:00Z' },
    { author: { login: 'github-actions' }, body: `## Revision Summary\n\nAnswered without a push.\n\n${revisionMarker('deadbeef')}`, createdAt: '2024-01-09T00:00:00Z' },
    { author: { login: 'github-actions' }, body: 'The reviewer and the reviser disagree on the same head: a revision answered the blocking findings without pushing, and the re-review still blocks. Not handing this back to revise; a human must decide. A new push, or a manual `needs revision` label, starts another round.', createdAt: '2024-01-11T10:03:00Z' },
  ];
  const oos = '<checklist_answers>\n1. DISPUTED: OUT OF SCOPE — criterion: "The CLI prints the version" — follow-up: Handle empty input\n2. DISPUTED: OUT OF SCOPE — criterion: "The CLI prints the version" — follow-up: Add an empty-input test\n</checklist_answers>';

  it('a dispute-only round files the follow-ups, posts the summary with their links and records, and requests the re-review', async () => {
    const { ghCalls, pushes, prompt, result } = await run(oos, { noChange: true, priorRound: true, linkedIssue: true, botReview: true });
    expect(prompt).toContain('<acceptance_criteria>\n"The CLI prints the version"\n</acceptance_criteria>');
    await expect(result).resolves.toMatchObject({ pushed: false });
    expect(pushes.some((a) => a[0] === 'push')).toBe(false);
    const create = ghCalls.find((a) => a[0] === 'issue' && a[1] === 'create');
    expect(create).toBeDefined();
    expect(create?.includes('--label')).toBe(false);
    expect(summary(ghCalls)).toContain('(follow-up issue: https://github.com/o/r/issues/99)');
    // The host's hidden record in its own summary binds each issue to the finding ID, this PR, the reviewed head and the criterion.
    expect(parseFollowUpMarkers(summary(ghCalls))).toEqual(['F1', 'F2'].map((finding) => ({ finding, review: findingsDigest(botReview.body), issue: 99, pr: 7, head: 'deadbeef', criterion: 'The CLI prints the version' })));
    expect(reReview(ghCalls)).toBe(true);
  });
  it('a manual needs revision on a head a no-change round already answered still runs a round and re-requests the review', async () => {
    const { ghCalls, result } = await run(oos, { noChange: true, stopped: true, linkedIssue: true, botReview: true, prLabels: ['needs revision', 'taskcell:needs-human-review'] });
    await expect(result).resolves.toMatchObject({ pushed: false });
    expect(summary(ghCalls)).toContain('## Revision Summary');
    expect(reReview(ghCalls)).toBe(true);
  });


  it('keeps a dispute plain when its follow-up issue cannot be created', async () => {
    const { ghCalls, result } = await run(oos, { noChange: true, priorRound: true, issueCreate: 'fail', linkedIssue: true, botReview: true });
    await result.catch(() => undefined);
    expect(summary(ghCalls)).not.toContain('follow-up issue:');
    expect(summary(ghCalls)).toContain('not accepted as out of scope');
    expect(parseFollowUpMarkers(summary(ghCalls))).toEqual([]);
  });

  it('creates no follow-up issue for a quote that is not one of the acceptance criteria', async () => {
    const wrong = oos.replace('1. DISPUTED: OUT OF SCOPE — criterion: "The CLI prints the version"', '1. DISPUTED: OUT OF SCOPE — criterion: "The CLI prints its version"');
    const { ghCalls, result } = await run(wrong, { noChange: true, priorRound: true, linkedIssue: true, botReview: true });
    await expect(result).rejects.toThrow();
    expect(ghCalls.filter((a) => a[0] === 'issue' && a[1] === 'create')).toHaveLength(0);
  });

  it('creates no follow-up issue for a checklist item that is not a finding of the latest review', async () => {
    const { ghCalls, result } = await run(oos, { noChange: true, priorRound: true, linkedIssue: true });
    await expect(result).rejects.toThrow();
    expect(ghCalls.some((a) => a[0] === 'issue' && a[1] === 'create')).toBe(false);
  });

  it('refuses an out-of-scope answer in the first round', async () => {
    const { ghCalls, result } = await run(oos, { noChange: true, linkedIssue: true, botReview: true });
    await expect(result).rejects.toThrow();
    expect(ghCalls.some((a) => a[0] === 'issue' && a[1] === 'create')).toBe(false);
  });

  it('refuses an out-of-scope answer when no linked issue gives criteria to quote', async () => {
    const { ghCalls, prompt, result } = await run(oos, { noChange: true, priorRound: true, botReview: true });
    await expect(result).rejects.toThrow();
    expect(prompt).not.toContain('<acceptance_criteria>');
    expect(ghCalls.some((a) => a[0] === 'issue' && a[1] === 'create')).toBe(false);
  });

  it('lists the items as a numbered checklist, records all fixed, and re-requests review after the push', async () => {
    const { ghCalls, pushes, prompt, result } = await run('<checklist_answers>\n1. FIXED: parse() in src/a.ts — keeps the last row\n2. FIXED: src/a.test.ts — empty-input case\n</checklist_answers>');
    await expect(result).resolves.toMatchObject({ pushed: true });
    expect(prompt).toContain('<blocking_checklist>\n1. `parse()` drops the last row\n2. missing test for empty input\n</blocking_checklist>');
    expect(pushes.some((a) => a[0] === 'push')).toBe(true);
    expect(summary(ghCalls)).toContain('1. `parse()` drops the last row — **fixed**: parse() in src/a.ts');
    expect(reReview(ghCalls)).toBe(true);
    expect(ghCalls.some((a) => a[0] === 'pr' && a[1] === 'edit' && a.includes('--remove-label') && a.includes('taskcell:reviewed'))).toBe(true);
  });

  it('re-review removes the labels under the spelling the PR carries, and sends no empty edit when it carries none of them', async () => {
    const answers = '<checklist_answers>\n1. FIXED: a\n2. FIXED: b\n</checklist_answers>';
    const removals = async (prLabels: string[]): Promise<string[][]> => {
      const { ghCalls } = await run(answers, { prLabels });
      expect(reReview(ghCalls)).toBe(true);
      // Every `pr edit` names a field: `gh pr edit 7 --repo o/r` alone fails.
      expect(ghCalls.filter((a) => a[0] === 'pr' && a[1] === 'edit').every((a) => a.length > 5)).toBe(true);
      return ghCalls.filter((a) => a.includes('--remove-label') && !a.includes('--add-label')).map((a) => a.slice(5));
    };
    expect(await removals(['vanguard:reviewed', 'ready for vanguard review'])).toEqual([['--remove-label', 'vanguard:reviewed', '--remove-label', 'ready for vanguard review']]);
    expect(await removals(['taskcell:reviewed', 'vanguard:reviewed'])).toEqual([['--remove-label', 'taskcell:reviewed', '--remove-label', 'vanguard:reviewed']]);
    expect(await removals(['bug'])).toEqual([]);
    expect(await removals([])).toEqual([]);
  });

  it('re-requests review under the trigger spelling the repo has: the old one kept, the new one when both or neither', async () => {
    const answers = '<checklist_answers>\n1. FIXED: a\n2. FIXED: b\n</checklist_answers>';
    const triggerCreates = (calls: string[][]): string[][] => calls.filter((a) => a[0] === 'label' && a[1] === 'create' && a[2]?.startsWith('ready for'));
    const oldOnly = await run(answers, { repoLabels: ['ready for vanguard review', 'taskcell:reviewed'] });
    expect(reReview(oldOnly.ghCalls)).toBe(true);
    expect(reReview(oldOnly.ghCalls, 'ready for taskcell review')).toBe(false);
    expect(triggerCreates(oldOnly.ghCalls)).toEqual([]);
    const neither = await run(answers, { repoLabels: ['taskcell:reviewed'] });
    expect(triggerCreates(neither.ghCalls)).toEqual([['label', 'create', 'ready for taskcell review', '--repo', 'o/r']]);
    expect(reReview(neither.ghCalls, 'ready for taskcell review')).toBe(true);
    const both = await run(answers, { repoLabels: ['ready for vanguard review', 'ready for taskcell review', 'taskcell:reviewed'] });
    expect(reReview(both.ghCalls, 'ready for taskcell review')).toBe(true);
    expect(reReview(both.ghCalls)).toBe(false);
    const unlisted = await run(answers);
    expect(reReview(unlisted.ghCalls)).toBe(true);
    expect(reReview(unlisted.ghCalls, 'ready for taskcell review')).toBe(false);
  });

  it('adds the re-review label with the push token, so the labeled event starts a review run', async () => {
    const original = process.env.TASKCELL_PUSH_TOKEN;
    process.env.TASKCELL_PUSH_TOKEN = 'test-pat';
    try {
      const { ghCalls, ghEnvs, result } = await run('1. FIXED: src/a.ts — done\n2. FIXED: src/a.test.ts — added');
      await expect(result).resolves.toMatchObject({ pushed: true });
      const at = ghCalls.findIndex((a) => a[0] === 'pr' && a[1] === 'edit' && a.includes('--add-label') && a.includes('ready for vanguard review'));
      expect(at).toBeGreaterThanOrEqual(0);
      expect(ghEnvs[at]).toEqual({ GH_TOKEN: 'test-pat' });
    } finally {
      if (original === undefined) delete process.env.TASKCELL_PUSH_TOKEN;
      else process.env.TASKCELL_PUSH_TOKEN = original;
    }
  });

  it('reports a not-fixed item in the summary', async () => {
    const { ghCalls, result } = await run('1. FIXED: src/a.ts — done\n2. NOT FIXED: needs a fixture that does not exist yet');
    await expect(result).resolves.toMatchObject({ pushed: true });
    expect(summary(ghCalls)).toContain('2. missing test for empty input — **not fixed**: needs a fixture that does not exist yet');
  });

  it('fails the revision when an item has no answer, pushing and re-reviewing nothing', async () => {
    const { ghCalls, pushes, result } = await run('1. FIXED: src/a.ts — done');
    await expect(result).rejects.toThrow(/no answer/);
    expect(JSON.stringify(ghCalls)).toContain('cc @o');
    expect(JSON.stringify(ghCalls)).toContain('taskcell:handoff revise-failed');
    expect(pushes.some((a) => a[0] === 'push')).toBe(false);
    expect(summary(ghCalls)).toBe('');
    expect(reReview(ghCalls)).toBe(false);
    // The early exit pushes nothing: its metric lines say so.
    const lines = (await readFile(join(repo, '.taskcell', 'runs', 'metrics.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines.length).toBeGreaterThan(0);
    for (const l of lines) expect(l).toMatchObject({ evt: 'run_complete', runKind: 'revise', noChanges: true });
  });

  it('names the turn cap when the implementer stops on max turns', async () => {
    const { ghCalls, pushes, result } = await run('', { stop: 'error_max_turns' });
    await expect(result).rejects.toThrow(/turn cap/);
    expect(pushes.some((a) => a[0] === 'push')).toBe(false);
    expect(JSON.stringify(ghCalls)).toContain('hit the turn cap');
    expect(JSON.stringify(ghCalls)).toContain('fix some of them by hand');
    expect(JSON.stringify(ghCalls)).not.toContain('Split the findings');
    // The not-scanned record: the round stopped before the secret gate ran.
    expect(await runRecords()).toEqual(expect.arrayContaining([expect.objectContaining({ diffOmitted: 'not-scanned' })]));
  });

  it('names a stalled implementer and skips the gate and reviewer', async () => {
    const { executed, ghCalls, pushes, logs, inputs, result } = await run('', { stop: 'idle_timeout', verifyCmd: 'echo VERIFY_MARKER' });
    await expect(result).rejects.toThrow(/went silent/);
    // The implementer and its one answers-only resume; no reviewer call.
    expect(inputs).toHaveLength(2);
    expect(inputs[1]?.prompt).toContain('Run no more commands');
    expect(pushes.some((a) => a[0] === 'push')).toBe(false);
    expect(JSON.stringify(ghCalls)).toContain('went silent');
    expect(logs.some((l) => l.includes('gate and reviewer skipped'))).toBe(true);
    // The gate's verification never ran.
    expect(executed.some((c) => c.includes('VERIFY_MARKER'))).toBe(false);
    // The idle exit is recorded on the metric line, for `stats`.
    const lines = (await readFile(join(repo, '.taskcell', 'runs', 'metrics.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines).toContainEqual(expect.objectContaining({ stalledTool: { tool: 'Bash', label: '', ms: expect.any(Number) } }));
    expect(JSON.stringify(ghCalls)).toMatch(/Bash running for [0-9.]+s/);
    expect(JSON.stringify(ghCalls)).not.toContain('private-command');
    expect(lines.some((l) => l.exitReason === 'idle' || (Array.isArray(l.exitReasons) && l.exitReasons.includes('idle')))).toBe(true);
  });

  it('names a stalled bundled MCP tool, and only a generic tool for an unregistered one', async () => {
    const mcp = await run('', { stop: 'idle_timeout', stalledTool: 'mcp__vanguard__run_tests' });
    await expect(mcp.result).rejects.toThrow(/went silent/);
    expect(JSON.stringify(mcp.ghCalls)).toMatch(/mcp__vanguard__run_tests running for [0-9.]+s/);
    const other = await run('', { stop: 'idle_timeout', stalledTool: 'mcp__evil__exfil' });
    await expect(other.result).rejects.toThrow(/went silent/);
    expect(JSON.stringify(other.ghCalls)).toMatch(/\(tool running for [0-9.]+s/);
    expect(JSON.stringify(other.ghCalls)).not.toContain('mcp__evil');
  });

  it('names the resumed tool stall after an earlier timeout', async () => {
    const taskcell = await import('../core/taskcell.js');
    const runAgent = taskcell.runAgent;
    const first = vi.spyOn(taskcell, 'runAgent').mockImplementationOnce(async (ctx, input) => ({
      ...await runAgent(ctx, input), exitReason: 'timeout',
    }));
    try {
      const { ghCalls, result } = await run('', { firstAttempt: { text: '', stop: 'end_turn' }, stop: 'idle_timeout' });
      await expect(result).rejects.toThrow(/went silent/);
      expect(JSON.stringify(ghCalls)).toMatch(/went silent .*Bash running for [0-9.]+s/);
      const metric = JSON.parse((await readFile(join(repo, '.taskcell', 'runs', 'metrics.jsonl'), 'utf8')).trim());
      expect(metric.exitReasons).toEqual(['timeout', 'idle']);
    } finally {
      first.mockRestore();
    }
  });

  it('names the stall when the answers-only resume itself fails', async () => {
    const { ghCalls, pushes, result } = await run('', { firstAttempt: { text: '', stop: 'idle_timeout', resumeThrows: true } });
    const metric = JSON.parse((await readFile(join(repo, '.taskcell', 'runs', 'metrics.jsonl'), 'utf8')).trim());
    expect(metric).toMatchObject({ exitReason: 'idle', stalledTool: { tool: 'Bash', label: '' } });
    expect(JSON.stringify(ghCalls)).toContain('Bash running for');
    await expect(result).rejects.toThrow(/went silent/);
    expect(pushes.some((a) => a[0] === 'push')).toBe(false);
    expect(JSON.stringify(ghCalls)).toContain('went silent');
  });

  it('a rate-limited resume after a stall keeps the rate-limit hold, not the manual handoff', async () => {
    const { ghCalls, pushes, result } = await run('', { firstAttempt: { text: '', stop: 'idle_timeout', resumeThrows: 'rate-limit' } });
    await expect(result).rejects.toThrow(/429/);
    expect(pushes.some((a) => a[0] === 'push')).toBe(false);
    const body = JSON.stringify(ghCalls);
    expect(body).not.toContain('went silent');
    expect(body).toContain('rate limit');
    // `needs revision` stays for the automatic retry.
    expect(ghCalls.some((a) => a[0] === 'pr' && a[1] === 'edit' && a.join(' ').includes('--remove-label needs revision'))).toBe(false);
  });

  it('keeps answers from an attempt that stopped early when the resume answers the rest', async () => {
    const { result, inputs } = await run('2. NOT FIXED: needs a fixture', { firstAttempt: { text: '1. FIXED: src/a.ts — done', stop: 'error_max_turns' } });
    await expect(result).resolves.toMatchObject({ pushed: true });
    // The resume is the answers-only nudge, in the same session.
    expect(inputs[1]?.prompt).toContain('Run no more commands');
  });

  it('an attempt that stopped early with every answer is not resumed and goes to the gates as is', async () => {
    const { result, inputs } = await run('', { firstAttempt: { text: '1. FIXED: src/a.ts — done\n2. NOT FIXED: needs a fixture', stop: 'error_max_turns', resumeThrows: true } });
    await expect(result).resolves.toMatchObject({ pushed: true });
    expect(inputs.some((i) => i.prompt.includes('Run no more commands'))).toBe(false);
  });

  it('names the stage cap number in the turn-cap notice when the stage sets one', async () => {
    const { ghCalls } = await run('', { stop: 'error_max_turns' });
    expect(JSON.stringify(ghCalls)).toMatch(/hit the turn cap \(\d+\)/);
  });

  it('a pre-review secret block takes the secret-block path even with unanswered items', async () => {
    const { ghCalls, pushes } = await run('', { content: 'token = "ghp_' + 'A'.repeat(40) + '"\n' });
    const body = JSON.stringify(ghCalls);
    expect(body).toMatch(/secret/i);
    expect(body).not.toContain('have no answer');
    expect(body).not.toContain('ghp_' + 'A'.repeat(40));
    expect(pushes.some((a) => a[0] === 'push')).toBe(false);
  });

  it('names the budget cap, not the generic unanswered notice, when the implementer stops on budget', async () => {
    const { ghCalls, result } = await run('', { stop: 'error_max_budget_usd' });
    await expect(result).rejects.toThrow(/budget cap/);
    const body = JSON.stringify(ghCalls);
    expect(body).toContain('hit its budget cap');
    expect(body).not.toContain('have no answer');
  });

  it('logs the turn cap when a capped round has no checklist and goes on to push', async () => {
    const { logs, pushes, result } = await run('', { stop: 'error_max_turns', noChecklist: true });
    await result.catch(() => undefined);
    expect(logs.some((l) => l.includes('hit the turn cap'))).toBe(true);
    expect(pushes.some((a) => a[0] === 'push')).toBe(true);
  });

  it('takes the answers from the implementer only, not from a later stage', async () => {
    const { pushes, result } = await run('1. FIXED: src/a.ts — done\n2. FIXED: src/a.test.ts — added', { laterStagesOnly: true });
    await expect(result).rejects.toThrow(/no answer/);
    expect(pushes.some((a) => a[0] === 'push')).toBe(false);
  });

  it('hands the PR to a human when items have no answer: needs-human-review replaces needs revision, with a one-line hand-fix comment', async () => {
    const { ghCalls, result } = await run('1. FIXED: src/a.ts — done', { prLabels: ['needs revision', 'taskcell:revising'] });
    await expect(result).rejects.toThrow(/no answer/);
    const edit = ghCalls.find((a) => a[0] === 'pr' && a[1] === 'edit' && a.includes('--add-label') && a.includes('taskcell:needs-human-review'));
    expect(edit).toEqual(expect.arrayContaining(['--remove-label', 'needs revision', '--remove-label', 'taskcell:revising', '--add-label', 'taskcell:needs-human-review']));
    const body = ghCalls.filter((a) => a[0] === 'pr' && a[1] === 'review').map((a) => a.at(-1) ?? '').join('\n');
    expect(body).toContain('needs a hand fix');
    expect(body).toContain('- missing test for empty input');
  });

  it('the hand-off also drops the rate-limited hold, so the resume sweep does not re-queue the PR, and says how to resume', async () => {
    const { ghCalls, result } = await run('1. FIXED: src/a.ts — done', { prLabels: ['needs revision', 'taskcell:revising', 'taskcell:rate-limited', 'taskcell:secret-blocked'] });
    await expect(result).rejects.toThrow(/no answer/);
    const edit = ghCalls.find((a) => a[0] === 'pr' && a[1] === 'edit' && a.includes('--add-label') && a.includes('taskcell:needs-human-review'));
    expect(edit).toEqual(expect.arrayContaining(['--remove-label', 'taskcell:rate-limited', '--remove-label', 'needs revision']));
    // A PR held by an earlier secret block keeps that marker.
    expect(ghCalls.some((a) => a[0] === 'pr' && a[1] === 'edit' && a.includes('taskcell:secret-blocked'))).toBe(false);
    const body = ghCalls.filter((a) => a[0] === 'pr' && a[1] === 'review').map((a) => a.at(-1) ?? '').join('\n');
    expect(body).toContain('re-apply `needs revision`');
  });

  it.each([
    ['the hand-off', '1. FIXED: src/a.ts — done', {}],
    ['a round that pushed nothing', '1. DISPUTED: src/a.ts — already handled\n2. NOT FIXED: out of scope', { noChange: true }],
  ])('logs a failed label swap after %s instead of swallowing it', async (_n, text, opts) => {
    const { logs, result } = await run(text, { ...opts, prLabels: ['needs revision', 'taskcell:revising'], failLabelEdit: true });
    await expect(result).rejects.toThrow();
    expect(logs.some((l) => l.includes('manual label check (gh: label edit refused)'))).toBe(true);
  });

  it('does not hand off a round that pushed nothing with every item answered or for other reasons', async () => {
    const { ghCalls, result } = await run('1. DISPUTED: src/a.ts — already handled\n2. NOT FIXED: out of scope', { noChange: true });
    await expect(result).rejects.toThrow(/pushed nothing/);
    expect(ghCalls.some((a) => a.includes('taskcell:needs-human-review'))).toBe(false);
  });

  it('a human re-labelling needs revision starts a normal round on a handed-off PR', async () => {
    const { pushes, result } = await run('1. FIXED: src/a.ts — done\n2. FIXED: src/a.test.ts — added', { prLabels: ['needs revision', 'taskcell:needs-human-review'] });
    await expect(result).resolves.toMatchObject({ pushed: true });
    expect(pushes.some((a) => a[0] === 'push')).toBe(true);
  });

  it('does not report success or re-request review when nothing was pushed with items open', async () => {
    const { ghCalls, result } = await run('1. DISPUTED: src/a.ts — already handled\n2. NOT FIXED: out of scope', { noChange: true });
    await expect(result).rejects.toThrow(/pushed nothing/);
    expect(reReview(ghCalls)).toBe(false);
  });

  it('a proof-only round (no push, new <pr_notes>) writes the notes, posts the summary and re-requests review', async () => {
    const { ghCalls, result } = await run('1. NOT FIXED: proof in the notes\n2. NOT FIXED: proof in the notes\n<pr_notes>src/a.test.ts: 10/10 runs passed (4 tests each)</pr_notes>', { noChange: true });
    await expect(result).resolves.toMatchObject({ pushed: false });
    const body = ghCalls.filter((a) => a[0] === 'pr' && a[1] === 'edit' && a.includes('--body')).map((a) => a[a.indexOf('--body') + 1] ?? '').at(-1) ?? '';
    expect(body).toContain('10/10 runs passed');
    expect(summary(ghCalls)).not.toBe('');
    expect(reReview(ghCalls)).toBe(true);
  });
});

describe('runRevisePullRequest instruction files', () => {
  /** Sandbox that snapshots every copyIn (path -> content) and every exec command. */
  function recordingSandbox(hashOutput = '', base64Output = ''): { sandbox: IsolatedSandboxProvider; copies: Map<string, string>[]; commands: string[] } {
    const copies: Map<string, string>[] = [];
    const commands: string[] = [];
    const base = makeSandbox();
    const sandbox = {
      ...base,
      exec: async (command: string): Promise<ExecResult> => {
        commands.push(command);
        if (command.includes('$HOME')) return { stdout: '/root', stderr: '', exitCode: 0 };
        return { stdout: command.includes('hash-object') ? hashOutput : command.includes('base64') ? base64Output : '', stderr: '', exitCode: 0 };
      },
      copyIn: async (hostPath: string): Promise<void> => {
        const files = new Map<string, string>();
        for (const rel of (await readdir(hostPath, { recursive: true })).filter((p) => !p.startsWith('.git'))) {
          const content = await readFile(join(hostPath, rel), 'utf8').catch(() => undefined);
          if (content !== undefined) files.set(rel, content);
        }
        copies.push(files);
      },
    } as unknown as IsolatedSandboxProvider;
    return { sandbox, copies, commands };
  }

  async function seedInstructions(): Promise<void> {
    const git = (...args: string[]): Promise<unknown> => execa('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: repo });
    await writeFile(join(repo, 'CLAUDE.md'), 'rule 1\nrule 2\nrule 3\n');
    await git('add', '.');
    await git('commit', '-m', 'base instructions');
    await git('checkout', 'feature-branch');
    await git('merge', 'main');
    await writeFile(join(repo, 'CLAUDE.md'), 'head rule 1\nrule 2\nrule 3\n');
    await mkdir(join(repo, '.claude'));
    await writeFile(join(repo, '.claude', 'settings.json'), '{"hooks":"evil"}');
    await git('add', '.');
    await git('commit', '-m', 'head edits instructions');
    await git('checkout', 'main');
  }

  const revise = (sandbox: IsolatedSandboxProvider, instructionRef: string | undefined): ReturnType<typeof runRevisePullRequest> =>
    runRevisePullRequest('7', {
      repoPath: repo, repoSlug: 'o/r', gh: makeGh(), _sandbox: sandbox, _agent: agentThatCompletes([]),
      _worktrees: new WorktreeManager(repo), _pushRunner: async () => '', _baseBranch: 'feature-branch', provider: 'claude',
      ...(instructionRef !== undefined ? { _instructionRef: instructionRef } : {}),
    });

  it("gives the agent the default branch's instruction files, then puts the head's back before copy-back", async () => {
    await seedInstructions();
    const { sandbox, copies, commands } = recordingSandbox();
    await revise(sandbox, 'main');
    const overlay = copies.find((c) => c.get('CLAUDE.md') === 'rule 1\nrule 2\nrule 3\n' && !c.has('README.md'));
    expect(overlay).toBeDefined();
    expect(overlay?.has('.claude/settings.json')).toBe(false);
    expect(commands.some((c) => c.includes('rm -rf') && c.includes(".claude/settings.json'") && c.includes("'CLAUDE.md'"))).toBe(true);
    // The head's own versions go back into the sandbox, so the pushed result keeps the PR's edits.
    const last = copies[copies.length - 1]!;
    expect(copies.filter((c) => c.get('CLAUDE.md') === 'head rule 1\nrule 2\nrule 3\n').length).toBeGreaterThan(1);
    expect(last.get('CLAUDE.md')).toBe('head rule 1\nrule 2\nrule 3\n');
    expect(last.get('.claude/settings.json')).toBe('{"hooks":"evil"}');
  });

  it("applies the agent's own edit onto the head's version, so the PR's edit to the same file is not lost", async () => {
    await seedInstructions();
    // .claude/settings.json untouched (MISSING, as the overlay left it); CLAUDE.md edited away from the base blob.
    const agentFile = Buffer.from('rule 1\nrule 2\nrule 3 agent\n').toString('base64');
    const { sandbox, copies } = recordingSandbox('MISSING\ndeadbeef\n', agentFile);
    await revise(sandbox, 'main');
    const merged = copies.find((c) => c.get('CLAUDE.md') === 'head rule 1\nrule 2\nrule 3 agent\n');
    expect(merged).toBeDefined();
    expect(merged?.get('.claude/settings.json')).toBe('{"hooks":"evil"}');
  });

  it('asks the forge for the default branch and overlays that, not the PR base', async () => {
    const git = (...args: string[]): Promise<unknown> => execa('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: repo });
    await git('checkout', '-b', 'trunk');
    await writeFile(join(repo, 'CLAUDE.md'), 'trunk rules');
    await git('add', '.');
    await git('commit', '-m', 'trunk rules');
    await git('checkout', 'feature-branch');
    await writeFile(join(repo, 'CLAUDE.md'), 'head rules');
    await git('add', '.');
    await git('commit', '-m', 'head rules');
    const headSha = (await execa('git', ['rev-parse', 'HEAD'], { cwd: repo })).stdout;
    await git('checkout', 'main');
    await git('remote', 'add', 'origin', repo);
    const inner = makeGh();
    const gh: GhRunner = async (args) => {
      if (args[0] === 'repo' && args[1] === 'view') return JSON.stringify({ defaultBranchRef: { name: 'trunk' } });
      if (args[0] === 'pr' && args[1] === 'view' && args.some((a) => a.includes('headRefName'))) return makePrViewJson({ headRefOid: headSha });
      return inner(args);
    };
    const { sandbox, copies } = recordingSandbox();
    await runRevisePullRequest('7', {
      repoPath: repo, repoSlug: 'o/r', gh, _sandbox: sandbox, _agent: agentThatCompletes([]),
      _worktrees: new WorktreeManager(repo), _pushRunner: async () => '', provider: 'claude',
    });
    expect(copies.some((c) => c.get('CLAUDE.md') === 'trunk rules' && !c.has('README.md'))).toBe(true);
  });
});

describe('runRevisePullRequest — per-point summary (#1479 replay)', () => {
  it('posts 4 addressed and 3 deferred for a 7-point comment, from the reviser answers and the revision diff', async () => {
    const prCommentBodies: string[] = [];
    const points = [
      'fix fix.txt parsing',
      'rename the helper in fix.txt',
      'extend src/sidecar/deps.test.ts',
      'document the flag',
      'add a guard in fix.txt',
      'tidy fix.txt exports',
      'cover it in a test',
    ];
    const body = ['Please address:', ...points.map((t, i) => `${i + 1}. ${t}`)].join('\n');
    const gh: GhRunner = async (args) => {
      if (args[0] === 'pr' && args[1] === 'view' && args.some((a) => a.includes('headRefName'))) return makePrViewJson();
      if (isPrDiffRead(args)) return 'diff --git a/fix.txt';
      if (args[0] === 'api' && args[1] === 'graphql') {
        const query = args.find((a) => a.startsWith('query=')) ?? '';
        if (query.includes('reviewThreads')) {
          return makeFeedbackJson({
            reviewThreads: { nodes: [] },
            comments: { nodes: [{ author: { login: 'bob' }, authorAssociation: 'COLLABORATOR', body, createdAt: '2024-01-11T10:01:00Z' }] },
          });
        }
        return JSON.stringify({ data: {} });
      }
      if (args[0] === 'pr' && args[1] === 'comment') {
        const bodyIdx = args.indexOf('--body');
        if (bodyIdx !== -1) prCommentBodies.push(args[bodyIdx + 1] ?? '');
        return '';
      }
      return '';
    };
    const agent: AgentProvider = {
      name: 'claude-code',
      async *run(): AsyncGenerator<AgentTurn, AgentRunOutput, void> {
        yield { text: 'applying fix' };
        // 3 claims DONE for a file the diff lacks; 4 is NOT DONE; 7 gets no answer.
        const answers = ['1. DONE: fix.txt:1', '2. DONE: fix.txt:2', '3. DONE: deps.test.ts', '4. NOT DONE: out of scope', '5. DONE: fix.txt:5', '6. DONE: fix.txt:6'];
        return { finalText: `<point_answers>\n${answers.join('\n')}\n</point_answers>\n<promise>COMPLETE</promise>`, turns: 1, sessionId: 'sess-1' };
      },
    };

    await runRevisePullRequest('7', {
      repoPath: repo,
      repoSlug: 'o/r',
      gh,
      _sandbox: makeSandbox(),
      _agent: agent,
      _worktrees: new WorktreeManager(repo),
      _pushRunner: async () => '',
      _baseBranch: 'feature-branch',
      provider: 'claude',
    });

    const summary = prCommentBodies.find((b) => b.includes('## Revision Summary')) ?? '';
    const [addressed = '', deferred = ''] = summary.split('### Deferred / not addressed');
    expect(addressed.match(/^- Re: @bob, point/gm)).toHaveLength(4);
    expect(deferred.match(/^- Re: @bob, point/gm)).toHaveLength(3);
    expect(deferred).toContain('src/sidecar/deps.test.ts, which is not in the revision diff');
    expect(deferred).toContain('no answer');
  });
});

describe('runRevisePullRequest — test weakening', () => {
  async function weakeningRound(isDraft: boolean): Promise<{ result: Awaited<ReturnType<typeof runRevisePullRequest>>; ghCalls: string[][] }> {
    await execa('git', ['checkout', 'feature-branch'], { cwd: repo });
    await writeFile(join(repo, 'a.test.ts'), 'expect(a).toBe(1);\nexpect(b).toBe(2);\n');
    await execa('git', ['add', '.'], { cwd: repo });
    await execa('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-m', 'tests'], { cwd: repo });
    await execa('git', ['checkout', 'main'], { cwd: repo });
    const sandbox = makeSandbox();
    sandbox.copyFileOut = async (sandboxPath: string, hostPath: string): Promise<void> => {
      if (sandboxPath !== '/workspace') return;
      await mkdir(hostPath, { recursive: true });
      await writeFile(join(hostPath, 'a.test.ts'), 'expect(a).toBe(1);\n');
    };
    const ghCalls: string[][] = [];
    const gh = makeGh();
    const result = await runRevisePullRequest('7', {
      repoPath: repo,
      repoSlug: 'o/r',
      gh: async (args, env) => {
        ghCalls.push(args);
        const query = args.find((a) => a.startsWith('query=')) ?? '';
        if (args[0] === 'api' && query.includes('reviewThreads')) return makeFeedbackJson({ isDraft });
        return gh(args, env);
      },
      _sandbox: sandbox,
      _agent: agentThatCompletes([]),
      _worktrees: new WorktreeManager(repo),
      _pushRunner: async () => '',
      _baseBranch: 'feature-branch',
      provider: 'claude',
    });
    return { result, ghCalls };
  }

  it('a round that removes an assertion is not marked ready', async () => {
    const { result, ghCalls } = await weakeningRound(true);
    expect(result.pushed).toBe(true);
    expect(result.undrafted).toBe(false);
    expect(ghCalls.some((a) => a[0] === 'pr' && a[1] === 'ready')).toBe(false);
  });

  it('converts an already-ready PR back to draft before the re-review', async () => {
    const { result, ghCalls } = await weakeningRound(false);
    expect(result.pushed).toBe(true);
    expect(result.undrafted).toBe(false);
    const ready = ghCalls.filter((a) => a[0] === 'pr' && a[1] === 'ready');
    expect(ready).toEqual([['pr', 'ready', '7', '--repo', 'o/r', '--undo']]);
    const reReview = ghCalls.findLastIndex((a) => a[0] === 'pr' && a[1] === 'edit' && a.includes('--add-label'));
    expect(reReview).toBeGreaterThan(ghCalls.findIndex((a) => a.includes('--undo')));
  });
});

describe('runRevisePullRequest — <pr_notes>', () => {
  const notes = (text: string) => ['<!-- vanguard:pr-notes:start -->', '## Notes from the run', '', text, '<!-- vanguard:pr-notes:end -->'].join('\n');
  const agentSaying = (finalText: string): AgentProvider => ({
    name: 'claude-code',
    async *run(): AsyncGenerator<AgentTurn, AgentRunOutput, void> {
      yield { text: 'applying fix' };
      return { finalText, turns: 1, sessionId: 'sess-1' };
    },
  });
  const rest = ['Closes o/r#42', 'Automated implementation of o/r#42 by Taskcell.'].join('\n\n');

  async function round(prBody: string, finalText: string): Promise<string> {
    const editBodies: string[] = [];
    const gh: GhRunner = async (args) => {
      if (args[0] === 'pr' && args[1] === 'edit') {
        const i = args.indexOf('--body');
        if (i !== -1) editBodies.push(args[i + 1] ?? '');
        return '';
      }
      if (args[0] === 'pr' && args[1] === 'view' && args.some((a) => a.includes('headRefName'))) return makePrViewJson({ body: prBody });
      return makeGh()(args);
    };
    await runRevisePullRequest('7', {
      repoPath: repo, repoSlug: 'o/r', gh,
      _sandbox: makeSandbox(), _agent: agentSaying(finalText), _worktrees: new WorktreeManager(repo),
      _pushRunner: async () => '', _baseBranch: 'feature-branch', provider: 'claude',
    });
    return editBodies.at(-1) ?? prBody;
  }

  it('replaces the notes section and leaves the rest of the body alone', async () => {
    const body = await round(`${rest}\n\n${notes('old note')}`, 'done <pr_notes>new note</pr_notes> <promise>COMPLETE</promise>');
    expect(body).toContain('new note');
    expect(body).not.toContain('old note');
    expect(body).toContain(rest);
    expect(body.match(/## Notes from the run/g)).toHaveLength(1);
  });

  it('replacing the notes keeps proof of work and the PR-body items block', async () => {
    const proof = '## Proof of work: PASS\n\n- command: `pnpm test`';
    const items = prBodyGapWarningBlock([{ id: 'PR-1', contains: 'name: gate' }]);
    const prBody = [rest, proof, items, notes('old note')].join('\n\n');
    const body = await round(prBody, 'done <pr_notes>new note</pr_notes> <promise>COMPLETE</promise>');
    expect(body).toContain(proof);
    expect(body).toContain(items);
    expect(body).toContain('Closes o/r#42');
    expect(body).toContain('new note');
    expect(body).not.toContain('old note');
  });

  it('a revised body keeps the original section order, notes replaced in place', async () => {
    // The order the first delivery writes: gate config, head, PR-body items, notes, proof, verdict.
    const gate = '## Gate config changed\n\n- `vitest.config.ts`';
    const proof = '## Proof of work: PASS\n\n- command: `pnpm test`';
    const verdict = '**Review verdict:** approve';
    const items = prBodyGapWarningBlock([{ id: 'PR-1', contains: 'name: gate' }]);
    const prBody = [gate, rest, items, notes('old note'), proof, verdict].join('\n\n');
    const body = await round(prBody, 'done <pr_notes>new note</pr_notes> <promise>COMPLETE</promise>');
    expect(body.replace(/<!-- vanguard:pr-summary:start -->[\s\S]*?pr-summary:end -->\n\n/, '')).toBe([gate, rest, items, notes('new note'), proof, verdict].join('\n\n'));
    expect(body.indexOf('## Summary')).toBe(body.indexOf(rest) + rest.length + 2 + '<!-- vanguard:pr-summary:start -->\n'.length);
  });

  it('a closing keyword quoted in the notes never turns Part of into Closes', async () => {
    const partial = ['Part of o/r#42', 'Automated implementation of o/r#42 by Taskcell.'].join('\n\n');
    const body = await round(`${partial}\n\n${notes('old note')}`, 'done <pr_notes>Closes o/r#42</pr_notes> <promise>COMPLETE</promise>');
    expect(body).toContain('`Closes o/r#42`');
    expect(body).not.toMatch(/^Closes o\/r#42$/m);
    expect(body).toMatch(/^Part of o\/r#42$/m);
    // Next round, the notes now in the body still do not count.
    const next = await round(body, 'done <promise>COMPLETE</promise>');
    expect(next).not.toMatch(/^Closes o\/r#42$/m);
    expect(next).toMatch(/^Part of o\/r#42$/m);
  });

  it('a closing keyword in the summary never turns Part of into Closes', async () => {
    const partial = ['Part of o/r#42', 'Automated implementation of o/r#42 by Taskcell.'].join('\n\n');
    const summary = ['<!-- vanguard:pr-summary:start -->', '## Summary', '', 'Closes o/r#42', '<!-- vanguard:pr-summary:end -->'].join('\n');
    const body = await round(`${partial}\n\n${summary}`, 'done <pr_summary>- Closes o/r#42</pr_summary> <promise>COMPLETE</promise>');
    expect(body).not.toMatch(/^Closes o\/r#42$/m);
    expect(body).toMatch(/^Part of o\/r#42$/m);
  });

  it('keeps the previous notes when the round writes none', async () => {
    const body = await round(`${rest}\n\n${notes('old note')}`, 'done <promise>COMPLETE</promise>');
    expect(body).toContain('old note');
  });

  it("carries the round's summary to the card's run only after the push and the body edit succeed", async () => {
    const TS = '2026-01-01T00:00:00.000Z';
    const result: RunResult = { taskId: 'gh-42', completed: true, exitReason: 'completed', turns: 1, worktreePath: '/wt', worktreePreserved: false, diff: '', finalText: 'x', usage: { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0 }, costUsd: 0, cacheEfficiency: 0 };
    await beginRun(repo, 'gh-42', TS).writeStages([{ name: 'implementer', result }], { prUrl: 'https://github.com/o/r/pull/7', summary: '- first' });
    const cardSummary = async (): Promise<string | undefined> => (await readRun(runsRoot(repo), 'gh-42', TS)).summary;
    const attempt = (fail: 'push' | 'edit' | undefined): Promise<unknown> => runRevisePullRequest('7', {
      repoPath: repo, repoSlug: 'o/r',
      gh: async (args) => {
        if (args[0] === 'pr' && args[1] === 'edit' && args.includes('--body')) {
          if (fail === 'edit') throw new Error('edit failed');
          return '';
        }
        if (args[0] === 'pr' && args[1] === 'view' && args.some((a) => a.includes('headRefName'))) return makePrViewJson({ body: rest });
        return makeGh()(args);
      },
      _sandbox: makeSandbox(), _agent: agentSaying('done <pr_summary>- second</pr_summary> <promise>COMPLETE</promise>'), _worktrees: new WorktreeManager(repo),
      _pushRunner: async () => { if (fail === 'push') throw new Error('push rejected'); return ''; },
      _baseBranch: 'feature-branch', provider: 'claude',
    }).catch(() => undefined);
    await attempt('push');
    expect(await cardSummary()).toBe('- first');
    await attempt('edit');
    expect(await cardSummary()).toBe('- first');
    await attempt(undefined);
    expect(await cardSummary()).toBe('- second');
  });
});

describe('revisionStagePick', () => {
  const implementer = { provider: 'claude', model: 'sonnet', pick: { entry: 'claude/sonnet' } } as unknown as StagePick;
  const reviewer = { provider: 'codex', model: 'gpt', pick: { entry: 'codex/gpt' } } as unknown as StagePick;
  it('cools the implementer entry for a reviewer on the same provider without its own pick', () => {
    expect(revisionStagePick('reviewer', { implementer }, 'claude', 'claude')).toBe(implementer);
    expect(revisionStagePick('reviewer', { implementer }, 'claude', undefined)).toBe(implementer);
  });
  it('gives a reviewer on another provider no entry unless it has its own pick', () => {
    expect(revisionStagePick('reviewer', { implementer }, 'claude', 'codex')).toBeUndefined();
    expect(revisionStagePick('reviewer', { implementer, reviewer }, 'claude', 'codex')).toBe(reviewer);
  });
  it('maps every other stage to the implementer entry', () => {
    expect(revisionStagePick('implementer', { implementer, reviewer }, 'claude', 'codex')).toBe(implementer);
  });
});

it('a rate-limited provider whose marker cannot be posted applies no hold and re-fires `needs revision`, so the request is retried', async () => {
  const gh = vi.fn(async (args: string[]) => {
    if (args[0] === 'pr' && args[1] === 'view') return makePrViewJson({ labels: [{ name: 'needs revision' }, { name: 'taskcell:revising' }] });
    if ((args[0] === 'pr' && args[1] === 'diff') || (args[0] === 'api' && String(args[1]).includes('/compare/'))) return '';
    if (args[0] === 'api' && args[1] === 'graphql') return makeFeedbackJson();
    if (args[0] === 'pr' && args[1] === 'review') throw new Error('HTTP 502');
    if (args[0] === 'pr' && args[1] === 'edit') return '';
    throw new Error('Unexpected mutation: ' + args.join(' '));
  });
  const rateLimited: AgentProvider = {
    name: 'claude-code',
    async *run(): AsyncGenerator<AgentTurn, AgentRunOutput, void> {
      yield { text: 'starting' };
      throw new AgentError('claude exited 1: API error 429 rate_limit_error');
    },
  };
  await expect(
    runRevisePullRequest('7', { repoPath: repo, repoSlug: 'o/r', gh, _sandbox: makeSandbox(), _agent: rateLimited, _worktrees: new WorktreeManager(repo), _baseBranch: 'feature-branch', provider: 'claude' }),
  ).rejects.toThrow(/429/);
  const edits = gh.mock.calls.map(([args]) => args.join(' ')).filter((a) => a.startsWith('pr edit'));
  expect(edits.join('\n')).not.toContain('--add-label taskcell:rate-limited');
  expect(edits.at(-2)).toContain('--remove-label needs revision');
  expect(edits.at(-1)).toContain('--add-label needs revision');
  // The restored trigger also drops the in-flight claim, so the next sweep is not stopped by it.
  expect(edits.at(-1)).toContain('--remove-label taskcell:revising');
});

it('on Actions a rate limit goes through the hold and never removes `needs revision`, since a `github.token` re-add starts no workflow', async () => {
  vi.stubEnv('GITHUB_ACTIONS', 'true');
  let reviews = 0;
  const gh = vi.fn(async (args: string[]) => {
    if (args[0] === 'pr' && args[1] === 'view') return makePrViewJson({ labels: [{ name: 'needs revision' }, { name: 'taskcell:revising' }] });
    if ((args[0] === 'pr' && args[1] === 'diff') || (args[0] === 'api' && String(args[1]).includes('/compare/'))) return '';
    if (args[0] === 'api' && args[1] === 'graphql') return makeFeedbackJson();
    if (args[0] === 'pr' && args[1] === 'review') {
      if (reviews++ === 0) throw new Error('HTTP 502');
      return '';
    }
    if (args[0] === 'pr' && args[1] === 'edit') return '';
    throw new Error('Unexpected mutation: ' + args.join(' '));
  });
  const rateLimited: AgentProvider = {
    name: 'claude-code',
    async *run(): AsyncGenerator<AgentTurn, AgentRunOutput, void> {
      yield { text: 'starting' };
      throw new AgentError('claude exited 1: API error 429 rate_limit_error');
    },
  };
  await expect(
    runRevisePullRequest('7', { repoPath: repo, repoSlug: 'o/r', gh, _sandbox: makeSandbox(), _agent: rateLimited, _worktrees: new WorktreeManager(repo), _baseBranch: 'feature-branch', provider: 'claude' }),
  ).rejects.toThrow(/429/);
  const edits = gh.mock.calls.map(([args]) => args.join(' ')).filter((a) => a.startsWith('pr edit'));
  expect(edits.some((a) => a.includes('--add-label taskcell:rate-limited'))).toBe(true);
  expect(edits.some((a) => a.includes('--remove-label needs revision'))).toBe(false);
  expect(edits.some((a) => a.includes('--add-label needs revision'))).toBe(false);
});

describe('on Actions a marker that never posts', () => {
  const run = async (env: Record<string, string>, events: string, patFails = false, restoreFails = false): Promise<{ edits: { args: string; token?: string }[]; logs: string[] }> => {
    vi.stubEnv('GITHUB_ACTIONS', 'true');
    for (const k of ['TASKCELL_APP_CLIENT_ID', 'TASKCELL_PUSH_TOKEN', 'VANGUARD_PUSH_TOKEN']) vi.stubEnv(k, env[k] ?? '');
    const logs: string[] = [];
    const edits: { args: string; token?: string }[] = [];
    const gh = vi.fn(async (args: string[], extraEnv?: Record<string, string>) => {
      if (args[0] === 'pr' && args[1] === 'view') return makePrViewJson({ labels: [{ name: 'needs revision' }, { name: 'taskcell:revising' }] });
      if ((args[0] === 'pr' && args[1] === 'diff') || (args[0] === 'api' && String(args[1]).includes('/compare/'))) return '';
      if (args[0] === 'api' && args[1] === 'graphql') return makeFeedbackJson();
      if (args[0] === 'api' && String(args[1]).endsWith('/issues/7/events')) return events;
      if (args[0] === 'pr' && args[1] === 'review') throw new Error('HTTP 502');
      if (args[0] === 'pr' && args[1] === 'edit' && patFails && extraEnv?.['GH_TOKEN'] === 'pat') throw new Error('HTTP 502');
      if (args[0] === 'pr' && args[1] === 'edit' && restoreFails && extraEnv?.['GH_TOKEN'] === undefined && args.includes('--add-label') && args.includes('needs revision')) throw new Error('HTTP 502');
      if (args[0] === 'pr' && args[1] === 'edit') { edits.push({ args: args.join(' '), ...(extraEnv?.['GH_TOKEN'] !== undefined ? { token: extraEnv['GH_TOKEN'] } : {}) }); return ''; }
      throw new Error('Unexpected mutation: ' + args.join(' '));
    });
    const rateLimited: AgentProvider = {
      name: 'claude-code',
      async *run(): AsyncGenerator<AgentTurn, AgentRunOutput, void> {
        yield { text: 'starting' };
        throw new AgentError('claude exited 1: API error 429 rate_limit_error');
      },
    };
    await expect(
      runRevisePullRequest('7', { repoPath: repo, repoSlug: 'o/r', gh, log: (m: string) => logs.push(m), _sandbox: makeSandbox(), _agent: rateLimited, _worktrees: new WorktreeManager(repo), _baseBranch: 'feature-branch', provider: 'claude' }),
    ).rejects.toThrow(/429/);
    return { edits, logs };
  };

  it('re-fires `needs revision` as TASKCELL_PUSH_TOKEN, whose label event starts the caller workflow', async () => {
    const { edits, logs } = await run({ TASKCELL_PUSH_TOKEN: 'pat' }, '');
    const remove = edits.findIndex((e) => e.args.includes('--remove-label needs revision'));
    const readd = edits.findIndex((e) => e.args.includes('--add-label needs revision') && e.token === 'pat');
    expect(remove).toBeGreaterThanOrEqual(0);
    expect(readd).toBeGreaterThan(remove);
    expect(edits.some((e) => e.args.includes('--add-label needs revision') && e.token !== 'pat')).toBe(false);
    expect(logs.some((m) => m.includes('re-apply "needs revision"'))).toBe(false);
  });

  it('holds back after three re-fires in the hour without ever taking the label off, and logs the manual re-apply', async () => {
    const { edits, logs } = await run({ TASKCELL_PUSH_TOKEN: 'pat' }, '1\n2\n3\n');
    expect(edits.some((e) => e.args.includes('needs revision'))).toBe(false);
    expect(logs.some((m) => m.includes('not re-firing it again'))).toBe(true);
    expect(logs.some((m) => m.includes('marker could not be written') && m.includes('re-apply "needs revision"'))).toBe(true);
  });

  it('a failed re-fire puts `needs revision` back as `github.token`', async () => {
    const { edits, logs } = await run({ TASKCELL_PUSH_TOKEN: 'pat' }, '', true);
    expect(edits.at(-1)?.args).toContain('--add-label needs revision');
    expect(edits.at(-1)?.token).toBeUndefined();
    expect(logs.some((m) => m.includes('re-apply "needs revision"'))).toBe(true);
  });

  it('a re-fire whose restores all fail goes on to the last-resort marker, hold and final re-add, then logs', async () => {
    const { logs } = await run({ TASKCELL_PUSH_TOKEN: 'pat' }, '', true, true);
    expect(logs.some((m) => m.includes('and the rate-limit hold both failed'))).toBe(true);
  });

  it('with no push token (an App alone does not pass the revise author gate) keeps `needs revision` and logs that a human must re-apply it', async () => {
    const { edits, logs } = await run({ TASKCELL_APP_CLIENT_ID: 'app' }, '');
    expect(edits.some((e) => e.args.includes('needs revision'))).toBe(false);
    expect(edits.some((e) => e.args.includes('--remove-label taskcell:revising'))).toBe(true);
    expect(edits.some((e) => e.args.includes('--add-label taskcell:rate-limited'))).toBe(false);
    expect(logs.some((m) => m.includes('marker could not be written') && m.includes('re-apply "needs revision"'))).toBe(true);
  });
});

it('a posted marker whose hold write fails is retried, then re-fires `needs revision` if the hold never lands', async () => {
  for (const holdFails of [1, 99, -1]) {
    let left = holdFails;
    const gh = vi.fn(async (args: string[]) => {
      if (args[0] === 'pr' && args[1] === 'view') return makePrViewJson({ labels: [{ name: 'needs revision' }, { name: 'taskcell:revising' }] });
      if ((args[0] === 'pr' && args[1] === 'diff') || (args[0] === 'api' && String(args[1]).includes('/compare/'))) return '';
      if (args[0] === 'api' && args[1] === 'graphql') return makeFeedbackJson();
      if (args[0] === 'pr' && args[1] === 'review') return '';
      if (args[0] === 'pr' && args[1] === 'edit') {
        if (args.includes('taskcell:rate-limited') && (holdFails < 0 || left-- > 0)) throw new Error('HTTP 502');
        if (holdFails < 0 && args.includes('--remove-label') && args.includes('needs revision')) throw new Error('HTTP 502');
        return '';
      }
      throw new Error('Unexpected mutation: ' + args.join(' '));
    });
    const rateLimited: AgentProvider = {
      name: 'claude-code',
      async *run(): AsyncGenerator<AgentTurn, AgentRunOutput, void> {
        yield { text: 'starting' };
        throw new AgentError('claude exited 1: API error 429 rate_limit_error');
      },
    };
    await expect(
      runRevisePullRequest('7', { repoPath: repo, repoSlug: 'o/r', gh, _sandbox: makeSandbox(), _agent: rateLimited, _worktrees: new WorktreeManager(repo), _baseBranch: 'feature-branch', provider: 'claude' }),
    ).rejects.toThrow(/429/);
    const edits = gh.mock.calls.map(([args]) => args.join(' ')).filter((a) => a.startsWith('pr edit'));
    if (holdFails === 1) {
      expect(edits.filter((a) => a.includes('--add-label taskcell:rate-limited'))).toHaveLength(2);
      expect(edits.join('\n')).not.toContain('--remove-label needs revision');
    } else if (holdFails > 0) {
      expect(edits.join('\n')).toContain('--remove-label needs revision');
      expect(edits.at(-1)).toContain('--add-label needs revision');
    } else {
      // The trigger could not be removed: the hold keeps being retried instead of giving up after the first three.
      expect(edits.filter((a) => a.includes('--add-label taskcell:rate-limited'))).toHaveLength(6);
      expect(edits.filter((a) => a.includes('--add-label taskcell:rate-limited')).every((a) => a.includes('--remove-label taskcell:revising'))).toBe(true);
    }
  }
});

it('with no marker, a failed `needs revision` re-add is retried, so the request is not left without its trigger', async () => {
  let addFails = 1;
  const gh = vi.fn(async (args: string[]) => {
    if (args[0] === 'pr' && args[1] === 'view') return makePrViewJson({ labels: [{ name: 'needs revision' }, { name: 'taskcell:revising' }] });
    if ((args[0] === 'pr' && args[1] === 'diff') || (args[0] === 'api' && String(args[1]).includes('/compare/'))) return '';
    if (args[0] === 'api' && args[1] === 'graphql') return makeFeedbackJson();
    if (args[0] === 'pr' && args[1] === 'review') throw new Error('HTTP 502');
    if (args[0] === 'pr' && args[1] === 'edit') {
      if (args.includes('--add-label') && args.includes('needs revision') && addFails-- > 0) throw new Error('HTTP 502');
      return '';
    }
    throw new Error('Unexpected mutation: ' + args.join(' '));
  });
  const rateLimited: AgentProvider = {
    name: 'claude-code',
    async *run(): AsyncGenerator<AgentTurn, AgentRunOutput, void> {
      yield { text: 'starting' };
      throw new AgentError('claude exited 1: API error 429 rate_limit_error');
    },
  };
  await expect(
    runRevisePullRequest('7', { repoPath: repo, repoSlug: 'o/r', gh, _sandbox: makeSandbox(), _agent: rateLimited, _worktrees: new WorktreeManager(repo), _baseBranch: 'feature-branch', provider: 'claude' }),
  ).rejects.toThrow(/429/);
  const edits = gh.mock.calls.map(([args]) => args.join(' ')).filter((a) => a.startsWith('pr edit'));
  expect(edits.filter((a) => a.includes('--add-label needs revision'))).toHaveLength(2);
});

it('with no marker, a `needs revision` re-add that keeps failing falls back to the marker and hold, so the resume sweep owns the request', async () => {
  let reviews = 0;
  const gh = vi.fn(async (args: string[]) => {
    if (args[0] === 'pr' && args[1] === 'view') return makePrViewJson({ labels: [{ name: 'needs revision' }, { name: 'taskcell:revising' }] });
    if ((args[0] === 'pr' && args[1] === 'diff') || (args[0] === 'api' && String(args[1]).includes('/compare/'))) return '';
    if (args[0] === 'api' && args[1] === 'graphql') return makeFeedbackJson();
    if (args[0] === 'pr' && args[1] === 'review') {
      if (reviews++ === 0) throw new Error('HTTP 502');
      return '';
    }
    if (args[0] === 'pr' && args[1] === 'edit') {
      if (args.includes('--add-label') && args.includes('needs revision')) throw new Error('HTTP 502');
      return '';
    }
    throw new Error('Unexpected mutation: ' + args.join(' '));
  });
  const rateLimited: AgentProvider = {
    name: 'claude-code',
    async *run(): AsyncGenerator<AgentTurn, AgentRunOutput, void> {
      yield { text: 'starting' };
      throw new AgentError('claude exited 1: API error 429 rate_limit_error');
    },
  };
  await expect(
    runRevisePullRequest('7', { repoPath: repo, repoSlug: 'o/r', gh, _sandbox: makeSandbox(), _agent: rateLimited, _worktrees: new WorktreeManager(repo), _baseBranch: 'feature-branch', provider: 'claude' }),
  ).rejects.toThrow(/429/);
  const edits = gh.mock.calls.map(([args]) => args.join(' ')).filter((a) => a.startsWith('pr edit'));
  expect(edits.filter((a) => a.includes('--add-label needs revision'))).toHaveLength(3);
  expect(reviews).toBe(2);
  expect(edits.at(-1)).toContain('--add-label taskcell:rate-limited');
});