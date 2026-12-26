import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { execa } from 'execa';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executeIssueRun, stagePicks } from './run-execution.js';
import type { GateRecord } from './stage-gate.js';
import { askingCards } from '../hub/asking.js';
import { createHubTask, editHubTask } from '../hub/hub-tasks.js';
import { OWNER } from '../hub/test-kit.js';
import { reviseVerifyInstruction } from '../pipeline/verify-prompt.js';
import { PoolEntryLimited, CredentialLimited, coolRescuedCredential } from './limit-policy.js';
import { UsageCapError } from '../core/usage-cap.js';
import type { IssueRunExecution } from './run-execution.js';
import { planIssueRun } from './run-plan.js';
import { runCredentialContext } from './agent-session.js';
import type { NewPrTarget, ReviewHost, RunIssueDeps, Tracker } from './source-adapter.js';
import type { RunContext } from '../core/taskcell.js';
import type { Task } from '../tasks/fetcher.js';
import type { RunEvent } from '../pipeline/events.js';
import type { AgentProvider, AgentRunInput, AgentRunOutput, AgentTurn } from '../agents/provider.js';
import type { SkillRegistry } from '../context/skill-registry.js';
import type { PipelineStage } from '../pipeline/pipeline.js';
import { AgentError, ProviderLimitError } from '../core/errors.js';
import { readCooldowns } from '../core/model-pool.js';
import { withPrimaryFallback } from '../pipeline/pipeline.js';
import { listRuns, readRun, runsRoot } from '../core/run-store.js';
import { scopeToRun } from '../sandbox/egress-refusals.js';
import { localEgressEnclave, noisyHttpUrl, proxyAuthOf, rawProxyRequest } from '../sandbox/egress-sidecar.fixture.js';
import { registerInjectedSecretValue, forgetInjectedSecretValue } from '../core/secret-scan.js';

// Execution against fakes only: a fake Tracker, a fake ReviewHost, a fake sandbox session and a scripted agent. No module is mocked.

const task: Task = { id: 'group/project#1', title: 'Add a thing', description: '', labels: [], children: [], comments: [] };
const PR_URL = 'https://github.com/group/project/pull/7';
const SECRET_DIFF = `diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -0,0 +1 @@\n+const t = 'ghp_${'a1B2'.repeat(9)}';\n`;
const TOUCH_DIFF = 'diff --git a/x.txt b/x.txt\n--- a/x.txt\n+++ b/x.txt\n@@ -0,0 +1 @@\n+hello\n';

let repo: string;
let worktree: string;
beforeAll(async () => {
  repo = await mkdtemp(join(tmpdir(), 'run-exec-repo-'));
  worktree = await mkdtemp(join(tmpdir(), 'run-exec-wt-'));
  execFileSync('git', ['init', '-q'], { cwd: worktree });
  // The review stages read instruction files from the base branch, so it must resolve.
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: repo });
});
afterAll(async () => {
  await rm(repo, { recursive: true, force: true });
  await rm(worktree, { recursive: true, force: true });
});

interface Fakes {
  tracker: Tracker;
  host: ReviewHost;
  targets: NewPrTarget[];
  exec: ReturnType<typeof vi.fn>;
  prepare: Mock<() => void>;
  /** Arguments of each `gh pr create` the fake command runner saw. */
  prCreates: string[][];
  /** `execExits` are consumed one per sandbox command, then `execExit` applies: a gate can go red, then green. */
  state: { dirty: boolean; diff: string; execExit: number; execExits: number[]; scanError?: Error; failWith?: Error };
}

/** `openPr`: deliver as a real new-pr target over a recording command runner (nothing is pushed), else a local branch. */
function fakes(openPr = false, cli: 'gh' | 'glab' = 'gh'): Fakes {
  const targets: NewPrTarget[] = [];
  const prCreates: string[][] = [];
  const state: Fakes['state'] = { dirty: false, diff: '', execExit: 0, execExits: [] };
  // Only the verify command (pnpm …) is scripted; copy-back's own housekeeping commands succeed silently.
  const exec = vi.fn(async (cmd: string) => (String(cmd).startsWith('pnpm ') ? { exitCode: state.execExits.shift() ?? state.execExit, stdout: 'boom', stderr: '' } : { exitCode: 0, stdout: '', stderr: '' }));
  const tracker: Tracker = {
    prepare: vi.fn(async () => ({ task })),
    taskId: () => 'gl-1',
    closeIssueOnMerge: true,
    stages: () => [],
    signalSecretBlock: vi.fn(async () => {}),
    signalBaseRed: vi.fn(async () => {}),
    signalFlowEnd: vi.fn(async () => {}),
    linkPr: vi.fn(async () => {}),
  };
  const runner = async (file: string, args: string[]): Promise<string> => {
    if ((file === 'gh' && args[0] === 'pr') || (file === 'glab' && args[0] === 'mr')) {
      prCreates.push(args);
      return `${PR_URL}\n`;
    }
    return '';
  };
  const host: ReviewHost = {
    kind: 'gh',
    newPrTarget: (pr) => {
      targets.push(pr);
      return openPr ? { kind: 'new-pr', ...pr, cli, runner } : { kind: 'local-branch' };
    },
    prepareBlockedHandoff: vi.fn(async () => undefined),
    blockedHandoffReady: () => true,
    publishVerdict: vi.fn(async () => {}),
    addFailureLabel: vi.fn(async () => {}),
    addGateConfigLabel: vi.fn(async () => {}),
  };
  return { tracker, host, targets, exec, prepare: vi.fn<() => void>(), prCreates, state };
}

const STAGES: PipelineStage[] = [
  { name: 'implementer', promptTemplate: 'IMPLEMENT', maxTurns: 30, stageCostFraction: 0.6, stageCostFloorUsd: 0.25 },
  { name: 'reviewer', promptTemplate: 'REVIEW', maxTurns: 20 },
];

const BLOCKING = '<findings>' + JSON.stringify({ findings: [{ severity: 'high', kind: 'correctness', title: 'unchecked null deref', evidence: 'src/a.ts:10' }] }) + '</findings>';

type Reply = Partial<AgentRunOutput> | Error;

/** An agent that records every call and answers each one from `reply` (the call's input and its 0-based index). */
function scriptedAgent(reply: (input: AgentRunInput, n: number) => Reply = () => ({})): { agent: AgentProvider; calls: AgentRunInput[] } {
  const calls: AgentRunInput[] = [];
  const agent: AgentProvider = {
    name: 'claude',
    async *run(input: AgentRunInput): AsyncGenerator<AgentTurn, AgentRunOutput, void> {
      // The guided-review call (one extra model call at delivery) is not a pipeline stage: not recorded.
      if (input.prompt.includes('writing a guided review')) return { finalText: 'no chapters', turns: 1 };
      const n = calls.push(input) - 1;
      const r = reply(input, n);
      if (r instanceof Error) throw r;
      yield { text: 'working' };
      return { finalText: 'done <promise>COMPLETE</promise>', turns: 1, sessionId: `sess-${n}`, ...r };
    },
  };
  return { agent, calls };
}

interface RunOptions {
  stages?: PipelineStage[];
  agent?: AgentProvider;
  skillIds?: string[];
  exhausted?: Set<string>;
  resume?: IssueRunExecution['resume'];
  gateRestart?: string;
}

/** The context the last run() handed to executeIssueRun. */
let lastCtx: RunContext | undefined;
/** The options the last run() prepared its session with. */
let lastPrepare: Parameters<IssueRunExecution['session']['prepare']>[0] | undefined;

async function run(f: Fakes, deps: Partial<RunIssueDeps> = {}, events: RunEvent[] = [], opts: RunOptions = {}): Promise<Awaited<ReturnType<typeof executeIssueRun>>> {
  const all: RunIssueDeps = { repoPath: repo, onEvent: (e) => events.push(e), ...deps };
  const exhausted = opts.exhausted ?? new Set<string>();
  const plan = await planIssueRun({
    fetchedTask: (await f.tracker.prepare('group/project#1')).task,
    deps: all,
    baseStages: opts.stages ?? [],
    tracker: f.tracker,
    skillIds: opts.skillIds ?? [],
    cooldowns: await readCooldowns(all.repoPath),
    exhausted,
  });
  const ctx = {
    taskId: f.tracker.taskId(task),
    sandbox: { exec: f.exec, exists: async () => true, copyIn: async () => {}, copyFileOut: async (_from: string, to: string) => { await mkdir(to, { recursive: true }); } },
    worktreePath: worktree,
    branch: 'feat/gl-1',
    home: '/home',
    localRepoPath: repo,
    baseBranch: 'main',
    startRef: '0000sha',
    wm: {
      isDirty: async () => {
        if (f.state.failWith !== undefined) throw f.state.failWith;
        return f.state.dirty;
      },
      diff: async () => f.state.diff,
      outgoingDiff: async () => {
        if (f.state.scanError !== undefined) throw f.state.scanError;
        return f.state.diff;
      },
      commitMessages: async () => [],
      changedPaths: async () => ['x.txt'],
    },
    log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
  } as unknown as RunContext;
  const session: IssueRunExecution['session'] = {
    agents: { agent: opts.agent ?? ({ name: 'claude' } as AgentProvider), secrets: {}, proxySecrets: {}, injectAnthropicAuth: false },
    credentials: runCredentialContext(all),
    prepare: async (options) => {
      lastPrepare = options;
      f.prepare();
      lastCtx = ctx;
      return ctx;
    },
  };
  const skills = { ids: () => [], inject: async () => {} } as unknown as SkillRegistry;
  return executeIssueRun({ issueRef: 'group/project#1', plan, session, skills, tracker: f.tracker, host: f.host, exhausted, ...(opts.resume !== undefined ? { resume: opts.resume } : {}), ...(opts.gateRestart !== undefined ? { gateRestart: opts.gateRestart } : {}) });
}

let fileSeq = 0;
/** A change the real `git commit` in the shared worktree can pick up (each test needs a new file). */
async function dirtyTree(f: Fakes): Promise<void> {
  f.state.dirty = true;
  f.state.diff = TOUCH_DIFF;
  await writeFile(join(worktree, `x${fileSeq++}.txt`), 'hello\n');
}

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

describe('executeIssueRun', () => {
  it('a clean tree is "no changes": no link-back, run-end emitted', async () => {
    const f = fakes();
    const events: RunEvent[] = [];
    const result = await run(f, {}, events);
    expect(result).toEqual({ task });
    expect(f.tracker.linkPr).not.toHaveBeenCalled();
    expect(events.map((e) => e.type)).toEqual(['run-start', 'run-end']);
  });

  it('sets ctx.ruleFiles from the base branch gate-config: "disclose" by default, "drop" when set', async () => {
    await run(fakes());
    expect(lastCtx?.ruleFiles).toBe('disclose');
    const git = (...args: string[]): void => void execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd: repo });
    await mkdir(join(repo, '.taskcell'), { recursive: true });
    await writeFile(join(repo, '.taskcell', 'gate-config.json'), JSON.stringify({ ruleFiles: 'drop' }));
    git('add', '.');
    git('commit', '-q', '-m', 'gate config');
    try {
      await run(fakes());
      expect(lastCtx?.ruleFiles).toBe('drop');
    } finally {
      git('reset', '-q', '--hard', 'HEAD~1');
    }
  });

  it('prepares the session for the planned base branch and task id', async () => {
    const f = fakes();
    const events: RunEvent[] = [];
    await run(f, { baseBranch: 'dev' }, events);
    expect(events[0]).toMatchObject({ type: 'run-start', taskId: 'gl-1', flow: 'default', provider: 'claude', baseBranch: 'dev' });
  });

  it('asks for skills for the provider a flow stage is pinned to', async () => {
    const codex = { ...scriptedAgent().agent, name: 'codex' };
    await run(fakes(), {}, [], { stages: [{ name: 'implementer', promptTemplate: 'IMPLEMENT', provider: codex, skills: ['db'] }], skillIds: ['db'], agent: scriptedAgent().agent });
    expect(lastPrepare?.stageAgentNames).toEqual(['codex']);
  });

  it('a red base stops before implementing and tells the tracker', async () => {
    const f = fakes();
    f.state.execExit = 1;
    const result = await run(f, { verifyCmd: 'pnpm install --frozen-lockfile && pnpm test' });
    expect(result).toEqual({ task, baseRed: true });
    expect(f.tracker.signalBaseRed).toHaveBeenCalledTimes(1);
  });

  it('green forge CI on the base SHA skips the baseline verify', async () => {
    const f = fakes();
    f.state.execExit = 1;
    f.tracker.baseCi = { greenOn: vi.fn(async (sha: string) => `GitHub checks on ${sha}`) };
    const result = await run(f, { verifyCmd: 'pnpm install --frozen-lockfile && pnpm test' });
    expect(result.baseRed).toBeUndefined();
    expect(f.tracker.signalBaseRed).not.toHaveBeenCalled();
  });

  it('a red base on a white-label run is not signalled on the issue', async () => {
    const f = fakes();
    f.state.execExit = 1;
    const result = await run(f, { verifyCmd: 'pnpm install --frozen-lockfile && pnpm test', commitAuthor: { name: 'A', email: 'a@x' } });
    expect(result.baseRed).toBe(true);
    expect(f.tracker.signalBaseRed).not.toHaveBeenCalled();
  });

  it('a secret in the outgoing diff blocks delivery and is signalled on the issue', async () => {
    const f = fakes();
    f.state.dirty = true;
    f.state.diff = SECRET_DIFF;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const result = await run(f);
    expect(result).toEqual({ task, secretBlocked: true });
    expect(f.tracker.signalSecretBlock).toHaveBeenCalledTimes(1);
  });

  it('a white-label secret block stays off the issue', async () => {
    const f = fakes();
    f.state.dirty = true;
    f.state.diff = SECRET_DIFF;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const result = await run(f, { commitAuthor: { name: 'A', email: 'a@x' } });
    expect(result.secretBlocked).toBe(true);
    expect(f.tracker.signalSecretBlock).not.toHaveBeenCalled();
  });

  it('a committed change is handed to the host as a draft target (no verify command), titled from the task', async () => {
    const f = fakes();
    f.state.dirty = true;
    f.state.diff = 'diff --git a/x.txt b/x.txt\n--- a/x.txt\n+++ b/x.txt\n@@ -0,0 +1 @@\n+hello\n';
    await writeFile(join(worktree, 'x.txt'), 'hello\n');
    const result = await run(f);
    expect(result).toEqual({ task, branch: 'feat/gl-1' });
    expect(f.targets).toHaveLength(1);
    expect(f.targets[0]).toMatchObject({ title: 'Add a thing (group/project#1)', draft: true, bugLabel: false });
    // A local delivery has no PR to link back or label.
    expect(f.tracker.linkPr).not.toHaveBeenCalled();
    expect(f.host.addFailureLabel).not.toHaveBeenCalled();
  });
});

describe('executeIssueRun: skill notes', () => {
  it('a "Skills:" line that is prose surfaces its note as a warning event and in the run record', async () => {
    const f = fakes();
    f.tracker.prepare = vi.fn(async () => ({ task: { ...task, description: 'Skills: TypeScript and SQL, good communication' } }));
    const events: RunEvent[] = [];
    await run(f, {}, events);
    expect(events).toContainEqual({ type: 'warning', message: expect.stringContaining('it was ignored') });
  });
});

describe('executeIssueRun: credential rotation', () => {
  const limit = (): Error => new ProviderLimitError('usage limit reached');
  /** A run whose first sandbox call hits `error`; `session.prepare` is the first thing the run awaits. */
  async function limited(error: Error, deps: Partial<RunIssueDeps>): Promise<unknown> {
    const f = fakes();
    f.state.failWith = error;
    f.state.dirty = true;
    return run(f, deps).then(() => undefined, (e: unknown) => e);
  }

  it('a provider limit with another account available throws CredentialLimited and cools no pool entry', async () => {
    const hasNext = vi.fn(async () => true);
    const thrown = await limited(limit(), { credentialRotation: { provider: 'claude', hasNext }, credentialName: 'A' });
    expect(thrown).toBeInstanceOf(CredentialLimited);
    expect((thrown as CredentialLimited).until.getTime()).toBeGreaterThan(Date.now());
  });

  it('writes the attempt records with the credential name and the provider-limit stop, and cools no pool entry', async () => {
    await limited(limit(), { credentialRotation: { provider: 'claude', hasNext: async () => true }, credentialName: 'Key A' });
    const metrics = (await readFile(join(repo, '.taskcell', 'runs', 'metrics.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(metrics.some((m) => m.evt === 'run_complete' && m.credential === 'Key A' && m.stoppedBy === 'provider-limit')).toBe(true);
    await expect(stat(join(repo, '.taskcell', 'model-pool-cooldowns.json'))).rejects.toThrow();
  });

  it('a local usage cap never rotates accounts', async () => {
    const cap = new UsageCapError('claude', 90, 80, new Date(Date.now() + 3600_000));
    const thrown = await limited(cap, { credentialRotation: { provider: 'claude', hasNext: async () => true } });
    expect(thrown).toBeInstanceOf(UsageCapError);
  });

  it('with no account left the original limit error escapes (park)', async () => {
    const thrown = await limited(limit(), { credentialRotation: { provider: 'claude', hasNext: async () => false } });
    expect(thrown).toBeInstanceOf(ProviderLimitError);
  });

  it('with a fallback (chain) configured, a limit rotates to the next account before the fallback runs', async () => {
    const primary = scriptedAgent(() => limit());
    const fallback = scriptedAgent();
    const f = fakes();
    await dirtyTree(f);
    const stages = withPrimaryFallback(STAGES, { provider: { ...fallback.agent, name: 'codex' } });
    const thrown = await run(f, { credentialRotation: { provider: 'claude', hasNext: async () => true } }, [], { stages, agent: primary.agent }).then(() => undefined, (e: unknown) => e);
    expect(thrown).toBeInstanceOf(CredentialLimited);
    expect(primary.calls).toHaveLength(1);
    expect(fallback.calls).toHaveLength(0);
  });

  it('with no other account, the same limit is rescued in-run by the fallback', async () => {
    const primary = scriptedAgent(() => limit());
    const fallback = scriptedAgent();
    const f = fakes();
    await dirtyTree(f);
    const stages = withPrimaryFallback(STAGES, { provider: { ...fallback.agent, name: 'codex' } });
    const cooled = vi.fn(async () => {});
    await run(f, { credentialRotation: { provider: 'claude', hasNext: async () => false }, onCredentialCooled: cooled }, [], { stages, agent: primary.agent });
    expect(fallback.calls.length).toBeGreaterThan(0);
    expect(cooled).toHaveBeenCalledOnce();
  });

  describe('a simplifier limited on both providers', () => {
    const FLOW: PipelineStage[] = [STAGES[0]!, { name: 'simplifier', promptTemplate: 'SIMPLIFY', maxTurns: 20 }, STAGES[1]!];
    /** Primary and fallback both hit a limit on the simplifier, and on the reviewer too when asked. */
    async function runLimited(repoPath: string, reviewerLimited: boolean, primaryReply?: () => Reply) {
      const reply = (i: AgentRunInput): Reply => (i.prompt.includes('SIMPLIFY') || (reviewerLimited && isReview(i)) ? new ProviderLimitError("You've hit your session limit · resets 9pm (UTC)") : {});
      const f = fakes(true);
      await dirtyTree(f);
      const stages = withPrimaryFallback(FLOW, { provider: { ...scriptedAgent(reply).agent, name: 'codex' } });
      const cooled = vi.fn(async () => {});
      const deps = { repoPath, credentialRotation: { provider: 'claude', hasNext: async () => false }, onCredentialCooled: cooled };
      const error = await run(f, deps, [], { stages, agent: scriptedAgent(primaryReply ?? reply).agent }).then(() => undefined, (e: unknown) => e);
      return { cooled, error, summary: (await listRuns(runsRoot(repoPath)))[0] };
    }
    let own: string;
    beforeEach(async () => {
      // Far from the 9pm reset the errors name, so no run waits on it for real.
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2030-01-01T12:00:00Z'));
      own = await mkdtemp(join(tmpdir(), 'run-exec-limit-'));
      execFileSync('git', ['clone', '-q', repo, own]);
    });
    afterEach(async () => {
      vi.useRealTimers();
      await rm(own, { recursive: true, force: true });
    });

    it('names a rescued fallback limit after a skipped primary in the posted verdict, with its reset', async () => {
      let reviews = 0;
      const primary = scriptedAgent(() => new AgentError('connection reset'));
      const fallback = scriptedAgent((i) => (isReview(i) && reviews++ === 0 ? new ProviderLimitError('API Error: 429 rate_limit_error, try again in 2m') : { finalText: 'No blocking issues. <promise>COMPLETE</promise>' }));
      const f = fakes(true);
      await dirtyTree(f);
      const stages = withPrimaryFallback(STAGES, { provider: { ...fallback.agent, name: 'codex' } });
      await run(f, { repoPath: own }, [], { stages, agent: primary.agent });
      expect(f.host.publishVerdict).toHaveBeenCalledWith(expect.objectContaining({ fallbackNote: expect.stringContaining('codex hit a usage or rate limit; it recovers when the limit resets (2030-01-01T12:02:00.000Z).') }));
      // The skipped primary is still the one named as the primary.
      expect(f.host.publishVerdict).toHaveBeenCalledWith(expect.objectContaining({ fallbackNote: expect.stringContaining(`Reviewed by codex because the primary reviewer (${primary.agent.name}) failed.`) }));
    });

    it('cools the primary and still reads as delivered when the reviewer passes on the fallback', async () => {
      const { cooled, error, summary } = await runLimited(own, false);
      expect(error).toBeUndefined();
      expect(cooled).toHaveBeenCalledOnce();
      expect(summary).toMatchObject({ anyFailed: false, prUrl: PR_URL });
    });

    it('reads as a provider-limit stop when the reviewer is limited too', async () => {
      const { cooled, error, summary } = await runLimited(own, true);
      expect(error).toBeInstanceOf(ProviderLimitError);
      expect(cooled).toHaveBeenCalledOnce();
      expect(summary).toMatchObject({ anyFailed: true, stoppedBy: 'provider-limit' });
    });

    it('does not cool a primary that only had an outage for the limit its fallback hit', async () => {
      const { cooled, error } = await runLimited(own, false, () => new AgentError('connection reset'));
      expect(error).toBeUndefined();
      expect(cooled).not.toHaveBeenCalled();
    });
  });

  it('a limit on another provider does not rotate', async () => {
    const thrown = await limited(limit(), { credentialRotation: { provider: 'codex', hasNext: async () => true } });
    expect(thrown).toBeInstanceOf(ProviderLimitError);
  });
});

describe('coolRescuedCredential', () => {
  const reset = new Date(Date.now() + 3600_000).toISOString();
  it('cools the account when a stage on the rotation provider was rescued by its fallback', async () => {
    const cooled = vi.fn(async () => {});
    await coolRescuedCredential([{ name: 'implementer', primaryLimitResetAt: reset }, { name: 'reviewer' }], () => 'claude', 'claude', cooled);
    expect(cooled).toHaveBeenCalledOnce();
    expect(cooled).toHaveBeenCalledWith(new Date(reset));
  });
  it('does not cool the Claude account for a rescued stage on another provider (e.g. a Codex reviewer)', async () => {
    const cooled = vi.fn(async () => {});
    await coolRescuedCredential([{ name: 'reviewer', primaryLimitResetAt: reset }], (stage) => (stage === 'reviewer' ? 'codex' : 'claude'), 'claude', cooled);
    expect(cooled).not.toHaveBeenCalled();
  });
});

const verifyDeps = { verifyCmd: 'pnpm test' } as const;
const verifyRuns = (f: Fakes): number => f.exec.mock.calls.filter(([cmd]) => String(cmd) === 'pnpm test').length;
const isReview = (i: AgentRunInput): boolean => i.prompt.includes('REVIEW');
/** The PR body the opened PR was created with. */
const bodyOf = (f: Fakes): string => f.targets[0]!.body({ commitLeaks: [], facts: { configBlock: undefined } as never });

describe('executeIssueRun: verify prompt wiring', () => {
  const WIRED: PipelineStage[] = [
    { name: 'implementer', promptTemplate: 'IMPLEMENT\n{{VERIFY_INSTRUCTION}}', maxTurns: 30, stageCostFraction: 0.6, stageCostFloorUsd: 0.25 },
    { name: 'reviewer', promptTemplate: 'REVIEW\n{{GATE_RESULT}}', maxTurns: 20 },
  ];
  const CMD = 'pnpm test 2>&1 < in.txt';

  it('the implementer gets the verbatim command; the reviewer gets the post-gate result', async () => {
    const f = fakes(true);
    await dirtyTree(f);
    f.state.execExit = 0;
    const { agent, calls } = scriptedAgent();
    await run(f, { verifyCmd: CMD }, [], { stages: WIRED, agent });
    const impl = calls.find((c) => !isReview(c))!.prompt;
    expect(impl).toContain(`\n\`\`\`\n${CMD}\n\`\`\``);
    expect(impl).not.toContain('&gt;');
    const rev = calls.find(isReview)!.prompt;
    expect(rev).toContain('The host already ran its verification gate');
    expect(rev).toContain('Host verification: PASSED');
    expect(rev).toContain('<gate_result>');
  });

  it('with no resolved command the implementer gets no run instruction', async () => {
    const f = fakes(true);
    await dirtyTree(f);
    const { agent, calls } = scriptedAgent();
    await run(f, {}, [], { stages: WIRED, agent });
    expect(calls.find((c) => !isReview(c))!.prompt).not.toContain('Run exactly');
  });
});

describe('executeIssueRun: repair loop', () => {
  it('a red verify resumes the implementer session and the reviewer then runs once, on the repaired tree', async () => {
    const f = fakes(true);
    await dirtyTree(f);
    f.state.execExits = [1, 0];
    // The repair changes the tree: an identical diff would reuse the red verify result.
    const { agent, calls } = scriptedAgent((i) => { if (i.resumeSessionId !== undefined && !isReview(i)) f.state.diff += '+'; return {}; });
    const result = await run(f, verifyDeps, [], { stages: STAGES, agent });
    expect(result.prUrl).toBe(PR_URL);
    expect(calls).toHaveLength(3);
    expect(calls[1]).toMatchObject({ resumeSessionId: 'sess-0' });
    expect(isReview(calls[2]!)).toBe(true);
    // Red, then green: the repaired tree is the one the reviewer saw, so no third verify and no re-review.
    expect(verifyRuns(f)).toBe(2);
    expect(f.host.addFailureLabel).not.toHaveBeenCalled();
    expect(f.host.publishVerdict).toHaveBeenCalledTimes(1);
    expect(f.targets[0]).toMatchObject({ draft: false });
    expect(bodyOf(f)).toContain(`Closes ${task.id}`);
  });

  it('a green verify never resumes the implementer and never re-reviews', async () => {
    const f = fakes(true);
    await dirtyTree(f);
    const { agent, calls } = scriptedAgent();
    await run(f, verifyDeps, [], { stages: STAGES, agent });
    // The implementer once and the reviewer once: no repair round, no re-review.
    expect(calls).toHaveLength(2);
    expect(calls.filter((c) => !isReview(c))).toHaveLength(1);
    expect(isReview(calls[1]!)).toBe(true);
    expect(verifyRuns(f)).toBe(1);
  });

  it('a verify that stays red exhausts the cap, skips the reviewer and ships a labelled partial draft', async () => {
    const f = fakes(true);
    await dirtyTree(f);
    f.state.execExit = 1;
    const { agent, calls } = scriptedAgent();
    const result = await run(f, { ...verifyDeps, maxRepairIterations: 1 }, [], { stages: STAGES, agent });
    expect(result).toMatchObject({ prUrl: PR_URL, verificationFailed: true });
    // The implementer and exactly one repair; the reviewer never ran on a red tree.
    expect(calls).toHaveLength(2);
    expect(calls.some(isReview)).toBe(false);
    expect(f.host.publishVerdict).not.toHaveBeenCalled();
    expect(f.host.addFailureLabel).toHaveBeenCalledWith(PR_URL, 'verify');
    expect(f.targets[0]).toMatchObject({ draft: true });
    expect(bodyOf(f)).not.toContain(`Closes ${task.id}`);
  });

  it('hands the reviewer\'s blocking findings back to the implementer, then publishes the re-review (#673)', async () => {
    const f = fakes(true);
    await dirtyTree(f);
    const { agent, calls } = scriptedAgent((input, n) => (isReview(input) && n === 1 ? { finalText: BLOCKING } : isReview(input) ? { finalText: 'No blocking issues.' } : {}));
    const result = await run(f, verifyDeps, [], { stages: STAGES, agent });
    expect(result.prUrl).toBe(PR_URL);
    // implement, review (blocking), one repair on the implementer's session carrying the finding, re-review.
    expect(calls).toHaveLength(4);
    expect(calls[2]).toMatchObject({ resumeSessionId: 'sess-0' });
    expect(calls[2]!.prompt).toContain('unchecked null deref');
    expect(calls[2]!.prompt).toContain('src/a.ts:10');
    expect(isReview(calls[3]!)).toBe(true);
    // The verdict is the re-review's, never the stale blocking one.
    const verdict = vi.mocked(f.host.publishVerdict).mock.calls[0]![0];
    expect(verdict.reviewerOutcome?.result.finalText).toBe('No blocking issues.');
    expect(f.host.prepareBlockedHandoff).not.toHaveBeenCalled();
    // The body carries the re-review's verdict line, once.
    expect(bodyOf(f).match(/^Review: PASS \(0 findings\)$/gm)).toHaveLength(1);
  });

  it('a re-review that fails publishes a masked, incomplete verdict on a draft', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const f = fakes(true);
    await dirtyTree(f);
    const token = `ghp_${'a'.repeat(36)}`;
    const { agent } = scriptedAgent((input, n) => {
      if (isReview(input) && n === 1) return { finalText: BLOCKING };
      if (isReview(input)) return new AgentError(`usage limit reached for token ${token}`);
      return {};
    });
    const result = await run(f, verifyDeps, [], { stages: STAGES, agent });
    expect(f.host.prepareBlockedHandoff).not.toHaveBeenCalled();
    // Gate-green work still ships, as a draft: nothing reviewed what ships.
    expect(result.prUrl).toBe(PR_URL);
    expect(f.targets[0]).toMatchObject({ draft: true });
    const text = vi.mocked(f.host.publishVerdict).mock.calls[0]![0].reviewerOutcome?.result.finalText ?? '';
    expect(text).toContain('Review unavailable:');
    // A provider error can quote a credential: the verdict comment carries the reason, masked.
    expect(text).toContain('[REDACTED-GH]');
    expect(text).not.toContain(token);
    const body = bodyOf(f);
    expect(body.match(/^Review: INCOMPLETE \(0 findings\)$/gm)).toHaveLength(1);
    expect(body).not.toContain(token);
    expect(f.prCreates.flat().join('\n')).not.toContain(token);
  });

  it('flags the re-review as stopped by a provider limit only for the limit error itself', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const rereviewOf = async (error: Error): Promise<{ stoppedBy?: string; taskId?: string }> => {
      const f = fakes(true);
      await dirtyTree(f);
      const { agent } = scriptedAgent((input, n) => (isReview(input) ? (n === 1 ? { finalText: BLOCKING } : error) : {}));
      await run(f, verifyDeps, [], { stages: STAGES, agent });
      return vi.mocked(f.host.publishVerdict).mock.calls[0]![0].reviewerOutcome?.result ?? {};
    };
    const limited = await rereviewOf(new ProviderLimitError("You've hit your session limit · resets 9pm (UTC)"));
    expect(limited.stoppedBy).toBe('provider-limit');
    // The synthetic outcome carries the run's task id (what the real stages use), not the issue's: stats key on it.
    expect(limited.taskId).toBe('gl-1');
    expect((await rereviewOf(new AgentError('crashed after adding handling for usage limit reached'))).stoppedBy).toBeUndefined();
    expect((await rereviewOf(new AgentError('process crashed; stdout tail: rate_limit_error status code 429'))).stoppedBy).toBeUndefined();
  });
});

describe('executeIssueRun: verdict publishing', () => {
  it('fills the narrow verify instruction into the simplifier prompt of the first delivery', async () => {
    const f = fakes(true);
    await dirtyTree(f);
    const { agent, calls } = scriptedAgent();
    const stages: PipelineStage[] = [STAGES[0]!, { name: 'simplifier', promptTemplate: 'SIMPLIFY {{NARROW_VERIFY_INSTRUCTION}}', maxTurns: 20 }, STAGES[1]!];
    await run(f, verifyDeps, [], { stages, agent });
    expect(calls.find((c) => c.prompt.startsWith('SIMPLIFY'))?.prompt).toContain(reviseVerifyInstruction('pnpm test'));
  });

  it('posts one verdict on the opened PR: the pushed head, the reviewer\'s outcome, its provider and the gate flag', async () => {
    const f = fakes(true);
    await dirtyTree(f);
    const { agent } = scriptedAgent((input) => (isReview(input) ? { finalText: 'No blocking issues.' } : {}));
    await run(f, { reviewGate: true }, [], { stages: STAGES, agent });
    expect(f.host.publishVerdict).toHaveBeenCalledTimes(1);
    expect(f.host.publishVerdict).toHaveBeenCalledWith(expect.objectContaining({ prUrl: PR_URL, attribution: 'claude', gate: true, reviewerOutcome: expect.objectContaining({ name: 'reviewer' }) }));
    const body = bodyOf(f);
    expect(body.match(/^Review: PASS \(0 findings\)$/gm)).toHaveLength(1);
    expect(body.indexOf('## Proof of work')).toBeGreaterThan(-1);
    expect(body.indexOf('Review:')).toBeGreaterThan(body.indexOf('## Proof of work'));
    expect(f.tracker.linkPr).toHaveBeenCalledWith('group/project#1', task, PR_URL);
  });

  it('snapshots a blocked draft before publication and labels it afterwards', async () => {
    const f = fakes(true);
    await dirtyTree(f);
    const order: string[] = [];
    f.host.prepareBlockedHandoff = vi.fn(async () => {
      order.push('snapshot');
      return async () => { order.push('edit'); return true; };
    });
    f.host.publishVerdict = async () => { order.push('publish'); };
    const { agent } = scriptedAgent((input) => isReview(input) ? { finalText: BLOCKING + '\n<promise>COMPLETE</promise>' } : {});
    await run(f, {}, [], { stages: STAGES, agent });
    expect(f.targets[0]).toMatchObject({ draft: true });
    expect(f.host.prepareBlockedHandoff).toHaveBeenCalledWith(PR_URL, expect.stringContaining('unchecked null deref'));
    expect(order).toEqual(['snapshot', 'publish', 'edit']);
  });

  it('a reviewer that still blocks after the repairs puts CHANGES with its finding count below the proof of work', async () => {
    const f = fakes(true);
    await dirtyTree(f);
    const { agent } = scriptedAgent((input) => (isReview(input) ? { finalText: BLOCKING + '\n<promise>COMPLETE</promise>' } : {}));
    await run(f, verifyDeps, [], { stages: STAGES, agent });
    const body = bodyOf(f);
    // A completed review that still blocks ships as a draft and is handed to revise, even with verification green;
    // 'factory': only when the App opens it, a PR opened as a human keeps its ready state.
    expect(f.targets[0]).toMatchObject({ draft: 'factory' });
    expect(f.host.prepareBlockedHandoff).toHaveBeenCalledWith(PR_URL, expect.stringContaining('unchecked null deref'));
    expect(body.match(/^Review: CHANGES \(1 finding\)$/gm)).toHaveLength(1);
    expect(body.indexOf('Review:')).toBeGreaterThan(body.indexOf('## Proof of work'));
  });

  it.each([
    ['a host without the revise hand-off (GitLab)', {}],
    ['a white-label run', { commitAuthor: { name: 'A', email: 'a@x' } }],
    ['a PAT-only GitHub setup (the PR opens as the human)', {}],
  ])('keeps a still-blocking, verification-green PR ready for review on %s', async (name, extra) => {
    const f = fakes(true);
    if (name.includes('GitLab')) delete f.host.prepareBlockedHandoff;
    if (name.includes('PAT-only')) f.host.blockedHandoffReady = () => false;
    await dirtyTree(f);
    const { agent } = scriptedAgent((input) => (isReview(input) ? { finalText: BLOCKING + '\n<promise>COMPLETE</promise>' } : {}));
    await run(f, { ...verifyDeps, ...extra }, [], { stages: STAGES, agent });
    expect(f.targets[0]).toMatchObject({ draft: false });
    if (f.host.prepareBlockedHandoff) expect(f.host.prepareBlockedHandoff).not.toHaveBeenCalled();
  });

  it('a white-label run posts no verdict and no link-back', async () => {
    const f = fakes(true);
    await dirtyTree(f);
    await run(f, { commitAuthor: { name: 'A', email: 'a@x' } }, [], { stages: STAGES, agent: scriptedAgent().agent });
    expect(f.host.publishVerdict).not.toHaveBeenCalled();
    expect(f.tracker.linkPr).not.toHaveBeenCalled();
  });

  it('a flow without a reviewer has no verdict to post', async () => {
    const f = fakes(true);
    await dirtyTree(f);
    await run(f, {}, [], { stages: [STAGES[0]!], agent: scriptedAgent().agent });
    expect(f.host.publishVerdict).not.toHaveBeenCalled();
    expect(bodyOf(f)).not.toContain('Review:');
    expect(f.tracker.linkPr).toHaveBeenCalledTimes(1);
  });
});

describe('executeIssueRun: model pool limits', () => {
  const POOL = 'claude/sonnet:1, claude/opus:1';
  const limitAgent = (): ReturnType<typeof scriptedAgent> => scriptedAgent(() => new ProviderLimitError("You've hit your usage limit"));

  it('a limit on the picked entry cools it and asks for a re-run; the re-run lands on the next entry', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pool-retry-'));
    try {
      const exhausted = new Set<string>();
      const first = limitAgent();
      const stopped = run(fakes(), { repoPath: dir, providerModel: POOL }, [], { stages: [STAGES[0]!], agent: first.agent, exhausted });
      await expect(stopped).rejects.toBeInstanceOf(PoolEntryLimited);
      expect(exhausted.size).toBe(1);
      const out = [...exhausted][0]!;
      expect([...(await readCooldowns(dir)).keys()]).toEqual([out]);

      const f = fakes();
      const second = scriptedAgent();
      await run(f, { repoPath: dir, providerModel: POOL }, [], { stages: [STAGES[0]!], agent: second.agent, exhausted });
      const models = [first.calls[0]!.model, second.calls[0]!.model];
      expect(models.sort()).toEqual(['opus', 'sonnet']);
      expect(`claude/${first.calls[0]!.model}`).toBe(out);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('the limit escapes (not a retry) once the only entry is out', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pool-out-'));
    try {
      const run1 = run(fakes(), { repoPath: dir, providerModel: 'claude/sonnet:1' }, [], { stages: [STAGES[0]!], agent: limitAgent().agent });
      await expect(run1).rejects.toBeInstanceOf(ProviderLimitError);
      await expect(run1).rejects.not.toBeInstanceOf(PoolEntryLimited);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('a simplifier limit cools the run-level entry, not the flow implementer pool named like the tier', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pool-flow-'));
    try {
      const stages: PipelineStage[] = [
        { ...STAGES[0]!, model: 'codex/gpt-6-sol:1, claude/sonnet:1' },
        { name: 'simplifier', promptTemplate: 'SIMPLIFY', maxTurns: 10 },
        STAGES[1]!,
      ];
      const f = fakes();
      await dirtyTree(f);
      const { agent } = scriptedAgent((input) => (input.prompt.includes('SIMPLIFY') ? new ProviderLimitError("You've hit your usage limit") : {}));
      const stopped = run(f, { repoPath: dir, provider: 'claude', providerModel: 'claude/opus:1' }, [], { stages, agent });
      await expect(stopped).rejects.toBeInstanceOf(ProviderLimitError);
      // The run-level pool is out, so no restart on a flow-pool re-route.
      await expect(stopped).rejects.not.toBeInstanceOf(PoolEntryLimited);
      expect([...(await readCooldowns(dir)).keys()]).toEqual(['claude/opus']);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('planIssueRun ordering', () => {
  it('the model pool resolves to one entry before agent selection reads the options', async () => {
    const plan = await planIssueRun({
      fetchedTask: task,
      deps: { repoPath: repo, providerModel: 'claude/sonnet:1, claude/opus:1' },
      baseStages: STAGES,
      tracker: fakes().tracker,
      skillIds: [],
      cooldowns: new Map(),
      exhausted: new Set(),
    });
    // `choice` is what selectAgents receives: a single resolved entry, never the pool spec.
    expect(['sonnet', 'opus']).toContain(plan.choice.providerModel);
    expect(plan.choice.provider).toBe('claude');
    expect(plan.routing.pooled).toBe(true);
  });
});

describe('stagePicks: the entries a limit moved the stage past', () => {
  const res = { taskId: 't', completed: true, exitReason: 'completed', turns: 1, worktreePath: '/w', worktreePreserved: false, finalText: '' } as const;

  it('an in-run fallback names the primary that hit its limit, with its reset time', () => {
    const picks = { implementer: { provider: 'claude', model: 'sonnet', pick: 'config' as const }, fallback: { provider: 'codex', pick: 'fallback' as const } };
    const out = stagePicks([{ name: 'implementer', result: res, providerName: 'codex', primaryLimitResetAt: '2026-06-06T11:00:00.000Z' }], picks, 'claude');
    expect(out.implementer).toEqual({ provider: 'codex', pick: 'fallback', skipped: [{ entry: 'claude/sonnet', until: '2026-06-06T11:00:00.000Z' }] });
  });

  it('a re-routed implementer keeps the skipped entries; a stage on its own plain pick has none', () => {
    const skipped = [{ entry: 'claude/', until: '2026-06-06T11:00:00.000Z' }];
    const picks = { implementer: { provider: 'cursor', pick: 'skip-limit' as const, skipped } };
    const out = stagePicks([{ name: 'implementer', result: res, providerName: 'cursor' }, { name: 'reviewer', result: res, providerName: 'codex' }], picks, 'cursor');
    expect(out.implementer).toEqual({ provider: 'cursor', pick: 'skip-limit', skipped });
    expect(out.reviewer).toEqual({ provider: 'codex', pick: 'config' });
  });
});

describe('executeIssueRun: conformance needs a trusted spec', () => {
  const isConformance = (i: AgentRunInput): boolean => i.prompt.includes('independent conformance reviewer');
  const withComments = (f: Fakes, comments: Task['comments']): void => {
    f.tracker.prepare = vi.fn(async () => ({ task: { ...task, comments } }));
  };

  it('with --conformance and no trusted spec, no conformance agent runs and the skip is noted', async () => {
    const f = fakes(true);
    withComments(f, [{ author: 'mallory', authorAssociation: 'NONE', body: '<tech_spec>x</tech_spec>' }]);
    await dirtyTree(f);
    const { agent, calls } = scriptedAgent();
    const log = vi.mocked(console.log);
    const dir = await mkdtemp(join(tmpdir(), 'vg-conf-summary-'));
    const summaryPath = join(dir, 'summary.md');
    vi.stubEnv('GITHUB_STEP_SUMMARY', summaryPath);
    try {
      await run(f, { conformance: true }, [], { stages: STAGES, agent });
      expect(await readFile(summaryPath, 'utf8')).toContain('conformance skipped: no spec');
    } finally {
      vi.unstubAllEnvs();
      await rm(dir, { recursive: true, force: true });
    }
    expect(calls.some(isConformance)).toBe(false);
    expect(log.mock.calls.some(([m]) => String(m).includes('conformance skipped: no spec'))).toBe(true);
  });

  it('with a trusted spec, the conformance stage runs', async () => {
    const f = fakes(true);
    withComments(f, [{ author: 'owner', authorAssociation: 'OWNER', body: '<tech_spec>x</tech_spec>' }]);
    await dirtyTree(f);
    const { agent, calls } = scriptedAgent();
    await run(f, { conformance: true }, [], { stages: STAGES, agent });
    expect(calls.some(isConformance)).toBe(true);
  });
});

describe('executeIssueRun: gate scope from the host diff', () => {
  const CMD = 'pnpm install --frozen-lockfile && pnpm test';
  const gc = (...a: string[]): void => { execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...a], { cwd: worktree }); };
  const tsx = join(process.cwd(), 'node_modules/.bin/tsx');
  const script = join(process.cwd(), 'scripts/verify-gate.ts');
  let bin: string;
  beforeAll(async () => {
    gc('commit', '-q', '--allow-empty', '-m', 'base');
    gc('update-ref', 'refs/remotes/origin/main', 'HEAD');
    // A `pnpm` that only records its arguments: the real scripts/verify-gate.ts decides which apps it is asked to verify.
    bin = await mkdtemp(join(tmpdir(), 'gate-bin-'));
    await writeFile(join(bin, 'pnpm'), '#!/bin/sh\necho "$@" >> "$GATE_LOG"\n', { mode: 0o755 });
  });
  afterAll(() => rm(bin, { recursive: true, force: true }));

  const touch = async (file: string): Promise<void> => {
    await mkdir(join(worktree, file, '..'), { recursive: true });
    await writeFile(join(worktree, file), 'x\n');
  };

  /**
   * Runs one task whose verify command is executed by the real `scripts/verify-gate.ts` with the env the
   * pipeline hands the sandbox. `onRepair` runs when the implementer is resumed to repair a red gate, i.e. between gates of one run.
   * Returns, per gate, the apps the script verified.
   */
  async function gates(files: string[], opts: { execExits?: number[]; onRepair?: () => void } = {}): Promise<string[][]> {
    const f = fakes(true);
    await dirtyTree(f);
    // A green baseline is cached by SHA across tests: drop it so the baseline gate (gate 0) always runs.
    await rm(join(repo, '.taskcell', 'baseline-verify'), { recursive: true, force: true });
    f.state.execExits = opts.execExits ?? [];
    const cwd = await mkdtemp(join(tmpdir(), 'gate-cwd-'));
    const seen: string[][] = [];
    f.exec.mockImplementation(async (cmd: string, o?: { env?: Record<string, string> }) => {
      if (String(cmd) !== CMD) return { exitCode: 0, stdout: '', stderr: '' };
      const n = seen.length;
      const log = join(cwd, `gate-${n}.log`);
      await writeFile(log, '');
      // cwd has no git repo: without the host's list the script would have to fail safe to both apps.
      const r = await execa(tsx, [script], { reject: false, cwd, env: { ...process.env, ...o?.env, GATE_LOG: log, PATH: `${bin}:${process.env.PATH}`, GIT_CEILING_DIRECTORIES: tmpdir() } });
      seen.push((await readFile(log, 'utf8')).split('\n').filter((l) => l.startsWith('verify:')));
      return { exitCode: r.exitCode === 0 ? (f.state.execExits.shift() ?? 0) : (r.exitCode ?? 1), stdout: r.stdout, stderr: r.stderr };
    });
    try {
      for (const file of files) await touch(file);
      const { agent } = scriptedAgent((input) => { if (input.resumeSessionId !== undefined && !isReview(input)) { opts.onRepair?.(); f.state.diff += '+'; } return {}; });
      await run(f, { verifyCmd: CMD }, [], { stages: STAGES, agent });
    } finally {
      for (const file of new Set(files.map((x) => x.split('/')[0]!))) await rm(join(worktree, file), { recursive: true, force: true });
      await rm(cwd, { recursive: true, force: true });
    }
    return seen;
  }

  it('a docs-only task skips desktop and mobile in the real gate script', async () => {
    const seen = await gates(['docs/new.md']);
    expect(seen.length).toBeGreaterThan(0);
    for (const apps of seen) expect(apps).toEqual([]);
  });
  it('a change under apps/desktop runs desktop only; one under packages runs both', async () => {
    expect((await gates(['apps/desktop/a.ts']))[0]).toEqual(['verify:desktop']);
    expect((await gates(['packages/x/a.ts']))[0]).toEqual(['verify:desktop', 'verify:mobile']);
  });
  it('recomputes the list before each gate of one run (a repair adds a file)', async () => {
    // Gate 0 is the baseline, gate 1 is red, the repair round runs, and the repair adds a file under apps/mobile.
    const seen = await gates(['docs/one.md'], { execExits: [0, 1, 0], onRepair: () => { mkdirSync(join(worktree, 'apps/mobile'), { recursive: true }); writeFileSync(join(worktree, 'apps/mobile/repaired.ts'), 'x\n'); } });
    try {
      expect(seen).toEqual([[], [], ['verify:mobile']]);
    } finally {
      await rm(join(worktree, 'apps'), { recursive: true, force: true });
    }
  });
});

describe('executeIssueRun: test-weakening gate', () => {
  const SKIP_DIFF = "diff --git a/src/a.test.ts b/src/a.test.ts\n--- a/src/a.test.ts\n+++ b/src/a.test.ts\n@@ -1,2 +1,2 @@\n a\n+it.skip('x', () => {});\n";

  it('a skipped test fails the gate, is fed back with file and line, and ships a partial draft', async () => {
    const f = fakes(true);
    await dirtyTree(f);
    f.state.diff = SKIP_DIFF;
    const { agent, calls } = scriptedAgent();
    const result = await run(f, { maxRepairIterations: 1 }, [], { stages: STAGES, agent });
    expect(result.prUrl).toBe(PR_URL);
    expect(calls[1]).toMatchObject({ resumeSessionId: 'sess-0' });
    expect(calls[1]!.prompt).toContain('src/a.test.ts:2');
    expect(f.targets[0]).toMatchObject({ draft: true });
    expect(bodyOf(f)).toContain('Tests weakened');
    expect(bodyOf(f)).not.toContain(`Closes ${task.id}`);
  });

  const RM_DIFF = 'diff --git a/src/a.test.ts b/src/a.test.ts\n--- a/src/a.test.ts\n+++ b/src/a.test.ts\n@@ -1,2 +1 @@\n a\n-expect(1).toBe(1);\n';

  it('an in-run justified line clears that file and is carried into the PR body', async () => {
    const f = fakes(true);
    await dirtyTree(f);
    f.state.diff = RM_DIFF;
    const { agent, calls } = scriptedAgent((i) => (isReview(i) ? {} : { finalText: 'Test removal justified: src/a.test.ts — obsolete <promise>COMPLETE</promise>' }));
    await run(f, {}, [], { stages: STAGES, agent });
    expect(calls.filter((c) => !isReview(c))).toHaveLength(1);
    expect(bodyOf(f)).not.toContain('Tests weakened');
    expect(bodyOf(f)).toContain('> Test removal justified: src/a.test.ts — obsolete');
  });

  it('the in-run reviewer is given the final-report justification to judge', async () => {
    const f = fakes(true);
    await dirtyTree(f);
    f.state.diff = RM_DIFF;
    const stages: PipelineStage[] = [STAGES[0]!, { name: 'reviewer', promptTemplate: 'REVIEW\n{{TEST_WEAKENING_JUSTIFICATION}}', maxTurns: 20 }];
    const { agent, calls } = scriptedAgent((i) => (isReview(i) ? {} : { finalText: 'Test removal justified: src/a.test.ts — obsolete <promise>COMPLETE</promise>' }));
    await run(f, {}, [], { stages, agent });
    const rev = calls.find(isReview)!.prompt;
    expect(rev).toContain('<test_removal_justification>\nTest removal justified: src/a.test.ts — obsolete');
    expect(rev).toContain('Judge each');
  });

  it('a justification line that trips the secret scan is not accepted and never reaches the PR body', async () => {
    const f = fakes(true);
    await dirtyTree(f);
    f.state.diff = RM_DIFF;
    const token = `ghp_${'a'.repeat(36)}`;
    const { agent } = scriptedAgent((i) => (isReview(i) ? {} : { finalText: `Test removal justified: src/a.test.ts — ${token} <promise>COMPLETE</promise>` }));
    await run(f, { maxRepairIterations: 1 }, [], { stages: STAGES, agent });
    expect(bodyOf(f)).not.toContain(token);
    expect(bodyOf(f)).toContain('Tests weakened');
  });

  it('a resume that leaves the diff unchanged ends the repair loop and ships the warning', async () => {
    const f = fakes(true);
    await dirtyTree(f);
    f.state.diff = RM_DIFF;
    const { agent, calls } = scriptedAgent();
    await run(f, { maxRepairIterations: 5, ...verifyDeps }, [], { stages: STAGES, agent });
    expect(calls.filter((c) => !isReview(c))).toHaveLength(2);
    // Both gates fail the cheap test-weakening check and skip verify; only the delivery-time verify runs.
    expect(verifyRuns(f)).toBe(1);
    expect(f.targets[0]).toMatchObject({ draft: true });
    expect(bodyOf(f)).toContain('Tests weakened');
  });

  it('a diff that only adds a test does not trigger it', async () => {
    const f = fakes(true);
    await dirtyTree(f);
    f.state.diff = SKIP_DIFF.replace('it.skip', 'it');
    const { agent, calls } = scriptedAgent();
    await run(f, {}, [], { stages: STAGES, agent });
    expect(calls.filter((c) => !isReview(c))).toHaveLength(1);
    expect(bodyOf(f)).not.toContain('Tests weakened');
  });
});

describe('executeIssueRun: <pr_notes>', () => {
  const NOTES = '<pr_notes>Add this workflow by hand: `name: gate`</pr_notes>';
  const implementerSays = (finalText: string) => scriptedAgent((input) => (input.prompt.includes('REVIEW') ? {} : { finalText: `${finalText} <promise>COMPLETE</promise>` })).agent;

  it('puts the implementer notes in the PR body under the heading', async () => {
    const f = fakes(true);
    await dirtyTree(f);
    await run(f, {}, [], { stages: STAGES, agent: implementerSays(NOTES) });
    const body = bodyOf(f);
    expect(body).toContain('## Notes from the run');
    expect(body).toContain('name: gate');
    expect(body).toContain(`Closes ${task.id}`);
  });

  it('reaches a GitLab MR description through mr create, quick actions defused', async () => {
    const f = fakes(true, 'glab');
    await dirtyTree(f);
    await run(f, {}, [], { stages: STAGES, agent: implementerSays('<pr_notes>\n/merge\nname: gate\n</pr_notes>') });
    const create = f.prCreates.find((a) => a[0] === 'mr' && a[1] === 'create');
    const description = create?.[create.indexOf('--description') + 1] ?? '';
    expect(description).toContain('## Notes from the run');
    expect(description).toContain('name: gate');
    expect(description).toContain('\\/merge');
  });

  it('also lands in a white-label body, without attribution', async () => {
    const f = fakes(true);
    await dirtyTree(f);
    await run(f, { commitAuthor: { name: 'A', email: 'a@x' } }, [], { stages: STAGES, agent: implementerSays(NOTES) });
    const body = bodyOf(f);
    expect(body).toContain('## Notes from the run');
    expect(body).not.toMatch(/Taskcell|Vanguard/);
  });

  it('withholds notes that trip the secret scan and says so', async () => {
    const f = fakes(true);
    await dirtyTree(f);
    const token = `ghp_${'a'.repeat(36)}`;
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    await run(f, {}, [], { stages: STAGES, agent: implementerSays(`<pr_notes>${token}</pr_notes>`) });
    const body = bodyOf(f);
    expect(body).not.toContain(token);
    expect(body).toContain('withheld');
    expect(err.mock.calls.some((c) => String(c[0]).includes('<pr_notes>'))).toBe(true);
    err.mockRestore();
  });
});

describe('egress refusals on the run (real sidecar proxy, enclave reader and per-run scoping)', () => {
  const SECRET = 'zq7k3m9p2x8v4w6t1r5n';
  const latestDetail = async (taskId: string): Promise<Awaited<ReturnType<typeof readRun>>> => {
    const root = runsRoot(repo);
    const latest = (await listRuns(root)).filter((r) => r.taskId === taskId).sort((a, b) => b.timestamp.localeCompare(a.timestamp))[0]!;
    return readRun(root, latest.taskId, latest.timestamp);
  };
  const sorted = <T extends { target: string }>(xs: readonly T[] | undefined): T[] => [...(xs ?? [])].sort((a, b) => a.target.localeCompare(b.target));

  it('records CONNECT and HTTP refusals (the last one still in flight), masked, in the record, the console and the job summary', async () => {
    const egress = await localEgressEnclave();
    const summaryFile = join(await mkdtemp(join(tmpdir(), 'run-exec-summary-')), 'summary.md');
    vi.stubEnv('GITHUB_STEP_SUMMARY', summaryFile);
    registerInjectedSecretValue(SECRET);
    try {
      const sandboxContext = scopeToRun(egress.wiring);
      const auth = proxyAuthOf(sandboxContext.proxyUrl!);
      // The agent's traffic, through the run's own proxy URL; the last request is not waited for.
      const agent = scriptedAgent(() => ({})).agent;
      const run0 = agent.run.bind(agent);
      agent.run = async function* (input) {
        await rawProxyRequest(egress.port, 'CONNECT evil.example:443', auth);
        await rawProxyRequest(egress.port, `CONNECT ${SECRET}.leak.example:443`, auth);
        await rawProxyRequest(egress.port, `GET ${noisyHttpUrl('plain.example')}`, auth, false);
        return yield* run0(input);
      };
      const f = fakes();
      await dirtyTree(f);
      await run(f, { sandboxContext }, [], { stages: STAGES.slice(0, 1), agent });
      const detail = await latestDetail('gl-1');
      expect(sorted(detail.egressRefused).map((r) => r.target)).toEqual([expect.stringMatching(/\.leak\.example:443$/), 'evil.example:443', 'plain.example:80']);
      const summary = await readFile(summaryFile, 'utf8');
      expect(summary).toContain('evil.example:443 (1x)');
      expect(summary).toContain('plain.example:80 (1x)');
      const printed = vi.mocked(console.log).mock.calls.flat().join('\n');
      expect(printed).toContain('egress: refused');
      for (const out of [JSON.stringify(detail), summary, printed]) {
        expect(out).not.toContain(SECRET);
        expect(out).not.toMatch(/secret\/path|token=1|pw1/);
      }
    } finally {
      forgetInjectedSecretValue(SECRET);
      vi.unstubAllEnvs();
      await egress.stop();
    }
  });

  it('the job summary shows the same refusal snapshot as the record the exit wrote (one proxy read per exit)', async () => {
    const summaryFile = join(await mkdtemp(join(tmpdir(), 'run-exec-summary-')), 'summary.md');
    vi.stubEnv('GITHUB_STEP_SUMMARY', summaryFile);
    try {
      // The first read is incomplete; a second read would be complete. Both outputs must carry the first.
      let reads = 0;
      const runRefusals = async (): Promise<Array<{ target: string; count: number }>> => {
        if (++reads === 1) throw Object.assign(new Error('still deciding'), { partial: [{ target: 'early.example:443', count: 1 }] });
        return [{ target: 'early.example:443', count: 1 }, { target: 'late.example:443', count: 1 }];
      };
      const f = fakes();
      await dirtyTree(f);
      await run(f, { sandboxContext: { proxyMode: false, runRefusals } }, [], { stages: STAGES.slice(0, 1), agent: scriptedAgent(() => ({})).agent });
      expect(reads).toBe(1);
      const detail = await latestDetail('gl-1');
      expect(detail.egressRefused).toEqual([{ target: 'early.example:443', count: 1 }]);
      expect(detail.egressRefusedIncomplete).toBe(true);
      const summary = await readFile(summaryFile, 'utf8');
      expect(summary).toContain('the list may be incomplete');
      expect(summary).toContain('early.example:443 (1x)');
      expect(summary).not.toContain('late.example');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('two runs a watch worker serves at once on one proxy each report only their own refusals', async () => {
    const egress = await localEgressEnclave();
    try {
      // Both runs are inside their implementer stage before either sends: no ordering separates their traffic.
      let arrived = 0;
      let release!: () => void;
      const together = new Promise<void>((r) => { release = r; });
      const agentFor = (host: string, ctx: { proxyUrl?: string }): AgentProvider => {
        const agent = scriptedAgent(() => ({})).agent;
        const run0 = agent.run.bind(agent);
        agent.run = async function* (input) {
          if (++arrived === 2) release();
          await together;
          await rawProxyRequest(egress.port, `CONNECT ${host}:443`, proxyAuthOf(ctx.proxyUrl!));
          return yield* run0(input);
        };
        return agent;
      };
      const ctxA = scopeToRun(egress.wiring);
      const ctxB = scopeToRun(egress.wiring);
      const fA = fakes();
      const fB = fakes();
      fA.tracker.taskId = () => 'watch-a';
      fB.tracker.taskId = () => 'watch-b';
      await Promise.all([
        run(fA, { sandboxContext: ctxA }, [], { stages: STAGES.slice(0, 1), agent: agentFor('a-only.example', ctxA) }),
        run(fB, { sandboxContext: ctxB }, [], { stages: STAGES.slice(0, 1), agent: agentFor('b-only.example', ctxB) }),
      ]);
      expect((await latestDetail('watch-a')).egressRefused).toEqual([{ target: 'a-only.example:443', count: 1 }]);
      expect((await latestDetail('watch-b')).egressRefused).toEqual([{ target: 'b-only.example:443', count: 1 }]);
    } finally {
      await egress.stop();
    }
  });

  it('refusals of a red baseline verify reach the hub run detail', async () => {
    const egress = await localEgressEnclave();
    try {
      const sandboxContext = scopeToRun(egress.wiring);
      const f = fakes();
      f.tracker.taskId = () => 'base-red-egress';
      // The baseline verify (a pnpm command in the sandbox) hits a host off the allowlist.
      f.exec.mockImplementation(async (cmd: string) => {
        if (!String(cmd).startsWith('pnpm ')) return { exitCode: 0, stdout: '', stderr: '' };
        await rawProxyRequest(egress.port, 'CONNECT registry.blocked.example:443', proxyAuthOf(sandboxContext.proxyUrl!));
        return { exitCode: 1, stdout: 'boom', stderr: '' };
      });
      const result = await run(f, { sandboxContext, verifyCmd: 'pnpm install --frozen-lockfile && pnpm test' });
      expect(result.baseRed).toBe(true);
      const detail = await latestDetail('base-red-egress');
      expect(detail.egressRefused).toEqual([{ target: 'registry.blocked.example:443', count: 1 }]);
      expect(detail.proof?.passed).toBe(false);
      // The synthetic baseline record carries the refusals only: no run_complete metric line, so stats are unchanged.
      const metrics = (await readFile(join(runsRoot(repo), 'metrics.jsonl'), 'utf8')).split('\n').filter((l) => l.includes('"base-red-egress"'));
      expect(metrics.some((l) => l.includes('"evt":"base_red"'))).toBe(true);
      expect(metrics.some((l) => l.includes('"evt":"run_complete"'))).toBe(false);
    } finally {
      await egress.stop();
    }
  });
});

describe('executeIssueRun with a stage gate', () => {
  const GATED: PipelineStage[] = [{ ...STAGES[0]!, gate: { approve: true } }, STAGES[1]!];
  beforeAll(() => {
    execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'base'], { cwd: worktree });
  });

  const gatedFakes = (): Fakes & { records: GateRecord[] } => {
    const f = fakes();
    const records: GateRecord[] = [];
    f.tracker.gate = { read: async () => undefined, pause: async (_ref, record) => { records.push(record); }, mark: async () => {}, restart: async () => {}, close: async () => {} };
    return { ...f, records };
  };

  it('stops after the gated stage without delivering, then resumes at the next one with the answer', async () => {
    const f = gatedFakes();
    const first = scriptedAgent(() => ({ finalText: 'THE PLAN <promise>COMPLETE</promise>' }));
    expect(await run(f, {}, [], { stages: GATED, agent: first.agent })).toEqual({ task, parked: true });
    expect(first.calls).toHaveLength(1);
    expect(f.targets).toEqual([]);
    expect(f.records[0]).toMatchObject({ stage: 'implementer', kind: 'approve' });

    const second = scriptedAgent(() => ({ finalText: 'No blocking issues. <promise>COMPLETE</promise>' }));
    const resume = { record: f.records[0]!, answers: [{ stage: 'implementer', text: 'approve THE-ANSWER' }], approved: true };
    await run(f, {}, [], { stages: GATED, agent: second.agent, resume });
    expect(second.calls.map(isReview)).toEqual([true]);
    expect(second.calls[0]!.prompt).toContain('THE-ANSWER');
    expect(f.records).toHaveLength(1);
  });

  it('runs the gated stage again on a rejection, with the feedback', async () => {
    const f = gatedFakes();
    await run(f, {}, [], { stages: GATED, agent: scriptedAgent().agent });
    const again = scriptedAgent();
    const resume = { record: f.records[0]!, answers: [{ stage: 'implementer', text: 'SPLIT-STEP-2' }], approved: false };
    expect(await run(f, {}, [], { stages: GATED, agent: again.agent, resume })).toEqual({ task, parked: true });
    expect(again.calls.map(isReview)).toEqual([false]);
    expect(again.calls[0]!.prompt).toContain('SPLIT-STEP-2');
  });

  it('scans the text of the tree, so a secret in a file git shows as binary is not posted', async () => {
    const f = gatedFakes();
    f.state.diff = SECRET_DIFF;
    expect(await run(f, {}, [], { stages: GATED, agent: scriptedAgent().agent })).toMatchObject({ secretBlocked: true });
    expect(f.records).toEqual([]);
  });

  it('repairs a red verify after an approval, in a fresh session', async () => {
    const f = gatedFakes();
    await run(f, {}, [], { stages: GATED, agent: scriptedAgent().agent });
    f.state.execExits = [1];
    const after = scriptedAgent();
    const resume = { record: f.records[0]!, answers: [{ stage: 'implementer', text: 'approve' }], approved: true };
    await run(f, { verifyCmd: 'pnpm test' }, [], { stages: GATED, agent: after.agent, resume });
    const repair = after.calls.find((c) => !isReview(c))!;
    expect(repair.prompt).toContain('IMPLEMENT');
    expect(repair.resumeSessionId).toBeUndefined();
  });

  describe('that recorded file changes', () => {
    const DIFF = 'diff --git a/gated.txt b/gated.txt\nnew file mode 100644\n--- /dev/null\n+++ b/gated.txt\n@@ -0,0 +1 @@\n+from the paused run\n';
    /** Resume from a recorded diff; reports whether the first stage saw the change on the worktree and in the sandbox. */
    const resumeWith = async (record: Partial<GateRecord>): Promise<{ onTree: boolean; inSandbox: boolean; firstIsReview: boolean; restart: ReturnType<typeof vi.fn> }> => {
      const f = gatedFakes();
      const restart = vi.fn(async () => {});
      f.tracker.gate!.restart = restart;
      await run(f, {}, [], { stages: GATED, agent: scriptedAgent().agent });
      f.exec.mockClear();
      const seen: boolean[] = [];
      const second = scriptedAgent(() => { seen.push(existsSync(join(worktree, 'gated.txt'))); return {}; });
      const resume = { record: { ...f.records[0]!, diff: DIFF, ...record }, answers: [{ stage: 'implementer', text: 'approve' }], approved: true };
      try {
        await run(f, {}, [], { stages: GATED, agent: second.agent, resume });
      } finally {
        execFileSync('git', ['reset', '-q', '--hard'], { cwd: worktree });
        await rm(join(worktree, 'gated.txt'), { force: true });
      }
      return { onTree: seen[0]!, inSandbox: f.exec.mock.calls.some(([cmd]) => String(cmd).includes('git apply')), firstIsReview: isReview(second.calls[0]!), restart };
    };

    it('puts them back on the worktree and in the sandbox when it resumes', async () => {
      const r = await resumeWith({});
      expect(r).toMatchObject({ onTree: true, inSandbox: true, firstIsReview: true });
      expect(r.restart).not.toHaveBeenCalled();
    });

    it('puts them nowhere when the flow changed: the run starts from the first stage on the clean base', async () => {
      const r = await resumeWith({ flow: 'renamed' });
      expect(r).toMatchObject({ onTree: false, inSandbox: false, firstIsReview: false });
      expect(r.restart).toHaveBeenCalledWith('group/project#1', 'the flow changed since the gate');
    });

    it('puts them nowhere when they no longer apply', async () => {
      const r = await resumeWith({ diff: DIFF.replace('new file mode 100644\n--- /dev/null', '--- a/gated.txt').replace('-0,0 +1', '-1 +1').replace('+from', '-gone\n+from') });
      expect(r).toMatchObject({ onTree: false, inSandbox: false, firstIsReview: false });
      expect(r.restart).toHaveBeenCalledWith('group/project#1', 'the recorded changes no longer apply to the base branch');
    });
  });

  describe('on a hub card', () => {
    let hubRepo: string;
    let cfg: string;
    beforeEach(async () => {
      hubRepo = await mkdtemp(join(tmpdir(), 'gate-hub-repo-'));
      cfg = await mkdtemp(join(tmpdir(), 'gate-hub-cfg-'));
      await mkdir(join(hubRepo, '.taskcell'));
      await writeFile(join(hubRepo, '.taskcell/app.json'), JSON.stringify({ taskSource: 'hub' }));
      const owner = { actor: { login: 'token', admin: true }, caller: OWNER };
      const card = await createHubTask(cfg, hubRepo, { title: 'T', body: 'D', owner });
      await editHubTask(cfg, hubRepo, card.id, (t) => { t.status = 'failed'; });
    });
    afterEach(async () => {
      await rm(hubRepo, { recursive: true, force: true });
      await rm(cfg, { recursive: true, force: true });
    });
    const hubFakes = (): ReturnType<typeof gatedFakes> => {
      const f = gatedFakes();
      f.tracker.taskId = () => 'hub-1';
      f.tracker.gate!.asksOnRecord = true;
      return f;
    };

    it('asks the second gate\'s question after resuming past the first, under the card\'s id', async () => {
      const f = hubFakes();
      const pipeline: PipelineStage[] = [GATED[0]!, { name: 'simplifier', promptTemplate: 'SIMPLIFY', gate: { approve: true } }];
      await run(f, { repoPath: hubRepo }, [], { stages: pipeline, agent: scriptedAgent().agent });
      expect((await askingCards(cfg, hubRepo))[0]!.lastComment!.body).toContain('stage "implementer"');
      const resume = { record: f.records[0]!, answers: [{ stage: 'implementer', text: 'approve' }], approved: true };
      await run(f, { repoPath: hubRepo }, [], { stages: pipeline, agent: scriptedAgent().agent, resume });
      expect((await listRuns(runsRoot(hubRepo))).map((r) => [r.taskId, r.stages])).toEqual([['hub-1', ['implementer', 'simplifier']], ['hub-1', ['implementer']]]);
      expect((await askingCards(cfg, hubRepo)).map((c) => [c.id, c.lastComment!.body])).toEqual([['hub-1', expect.stringContaining('stage "simplifier"')]]);
    });

    it('says on the card that a stale gate was not resumed', async () => {
      await run(hubFakes(), { repoPath: hubRepo }, [], { stages: GATED, agent: scriptedAgent().agent, gateRestart: 'the task changed since the gate' });
      expect((await askingCards(cfg, hubRepo))[0]!.lastComment!.body).toContain('Started again from the first stage: the task changed since the gate.');
    });
  });

  it('writes no second metric line for a stage replayed from the paused run', async () => {
    const f = gatedFakes();
    await run(f, {}, [], { stages: GATED, agent: scriptedAgent().agent });
    const metricStages = async (): Promise<unknown[]> => (await readFile(join(runsRoot(repo), 'metrics.jsonl'), 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>).filter((m) => m.evt === 'run_complete').map((m) => m.stage);
    const before = await metricStages();
    const resume = { record: f.records[0]!, answers: [{ stage: 'implementer', text: 'approve' }], approved: true };
    await run(f, {}, [], { stages: GATED, agent: scriptedAgent().agent, resume });
    expect((await metricStages()).slice(before.length)).toEqual(['reviewer']);
  });

  it('refuses a gated flow where nothing can hold the question', async () => {
    await expect(run(fakes(), {}, [], { stages: GATED })).rejects.toThrow('stage gate');
  });
});

describe('flow transitions (next)', () => {
  const branching: PipelineStage[] = [
    { name: 'planner', promptTemplate: 'TRIAGE', next: [{ to: 'implementer', when: 'the task is clear' }, { to: 'end', when: 'it is a <duplicate>' }, { to: 'spec', when: 'it needs a spec' }] },
    { name: 'spec', promptTemplate: 'SPEC' },
    { name: 'implementer', promptTemplate: 'IMPLEMENT' },
    { name: 'reviewer', promptTemplate: 'REVIEW' },
  ];
  const choose = (to: string, reason = 'because'): Reply => ({ finalText: `<next_stage>${to}</next_stage><next_reason>${reason}</next_reason> <promise>COMPLETE</promise>` });

  it('follows a declared branch: the jumped stage does not run, the gate and reviewer still do', async () => {
    const f = fakes(true);
    await dirtyTree(f);
    const { agent, calls } = scriptedAgent((input) => (input.prompt.startsWith('TRIAGE') ? choose('implementer') : {}));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    const result = await run(f, { verifyCmd: 'pnpm verify' }, [], { stages: branching, agent });

    expect(calls.map((c) => c.prompt.split('\n')[0])).toEqual(['TRIAGE', 'IMPLEMENT', 'REVIEW']);
    expect(calls[0]!.prompt).toContain('- end: it is a &lt;duplicate&gt;');
    expect(f.exec.mock.calls.some(([cmd]) => String(cmd).startsWith('pnpm verify'))).toBe(true);
    expect(result.prUrl).toBe(PR_URL);
    expect(log.mock.calls.flat()).toEqual(expect.arrayContaining([
      expect.stringContaining('path: planner → implementer → reviewer'),
      expect.stringContaining('planner chose implementer: because'),
    ]));
    log.mockRestore();
  });

  it('fails the stage on a target outside the list and runs nothing else', async () => {
    const f = fakes(true);
    await dirtyTree(f);
    const { agent, calls } = scriptedAgent(() => choose('reviewer'));

    await expect(run(f, {}, [], { stages: branching, agent })).rejects.toThrow('stage "planner" chose "reviewer", which is not an allowed next stage');

    expect(calls).toHaveLength(1);
    expect(f.prCreates).toEqual([]);
    expect(f.tracker.signalFlowEnd).not.toHaveBeenCalled();
  });

  it('end opens no PR and posts the reason on the task, made safe to publish', async () => {
    const f = fakes(true);
    const { agent, calls } = scriptedAgent(() => choose('end', 'duplicate of #7, ask @someone <!-- x -->'));

    const result = await run(f, {}, [], { stages: branching, agent });

    expect(calls).toHaveLength(1);
    expect(f.prCreates).toEqual([]);
    expect(result.prUrl).toBeUndefined();
    expect(result.ended).toContain('duplicate of #7');
    const body = vi.mocked(f.tracker.signalFlowEnd).mock.calls[0]![2];
    expect(body).toContain('duplicate of #7');
    expect(body).not.toContain('<!--');
    expect(body).not.toContain('@someone');
  });
});

describe('executeIssueRun on a branching flow', () => {
  const next = [{ to: 'reviewer', when: 'needs a look' }, { to: 'end', when: 'nothing to do' }];
  const BRANCHING: PipelineStage[] = [{ ...STAGES[0]!, next }, STAGES[1]!];
  const CHOOSE_END = '<next_stage>end</next_stage><next_reason>duplicate</next_reason>';
  const latest = async (): Promise<Awaited<ReturnType<typeof readRun>>> => {
    const root = runsRoot(repo);
    const [newest] = (await listRuns(root)).filter((r) => r.taskId === 'gl-1').sort((a, b) => b.timestamp.localeCompare(a.timestamp));
    return readRun(root, newest!.taskId, newest!.timestamp);
  };

  it('asks once more for a missing choice, and records an ended run as not-scanned', async () => {
    const f = fakes();
    const s = scriptedAgent((_input, n) => (n === 0 ? {} : { finalText: CHOOSE_END }));
    expect(await run(f, {}, [], { stages: BRANCHING, agent: s.agent })).toEqual({ task, ended: 'duplicate' });
    expect(s.calls).toHaveLength(2);
    expect(s.calls[1]!.resumeSessionId).toBe('sess-0');
    expect(s.calls[1]!.prompt).toContain('nothing to do');
    expect(f.tracker.signalFlowEnd).toHaveBeenCalledTimes(1);
    const record = JSON.stringify(await latest());
    expect(record).toContain('not-scanned');
    expect(record).not.toContain('secret-blocked');
  });

  it('fails after one nudge, keeping the diff in the run record', async () => {
    const f = fakes();
    await dirtyTree(f);
    const s = scriptedAgent();
    await expect(run(f, {}, [], { stages: BRANCHING, agent: s.agent })).rejects.toThrow('named no next stage');
    expect(s.calls).toHaveLength(2);
    const record = JSON.stringify(await latest());
    expect(record).toContain('+hello');
    expect(record).not.toContain('diffOmitted');
    execFileSync('git', ['clean', '-qfd'], { cwd: worktree });
  });

  it('records a failed choice without a diff as not-scanned', async () => {
    const f = fakes();
    await expect(run(f, {}, [], { stages: BRANCHING, agent: scriptedAgent().agent })).rejects.toThrow('named no next stage');
    expect(JSON.stringify(await latest())).toContain('not-scanned');
  });

  it('reads the answer to the nudge on its own, and keeps both transcripts', async () => {
    const f = fakes();
    await dirtyTree(f);
    const choose = '<next_stage>reviewer</next_stage><next_reason>risky</next_reason>';
    const s = scriptedAgent((input, n) => {
      if (isReview(input)) return {};
      return n === 0 ? { finalText: 'I will name <next_stage> later <promise>COMPLETE</promise>', transcript: 'the work' } : { finalText: choose, transcript: 'the nudge' };
    });
    await run(f, {}, [], { stages: BRANCHING, agent: s.agent });
    expect(s.calls.map(isReview)).toEqual([false, false, true]);
    const dir = join(runsRoot(repo), 'gl-1');
    const logs = (await readdir(dir)).filter((n) => n.endsWith('-implementer.transcript.log')).sort();
    expect(await readFile(join(dir, logs.at(-1)!), 'utf8')).toBe('the work\nthe nudge');
    execFileSync('git', ['clean', '-qfd'], { cwd: worktree });
  });

  it('ends an aborted nudge as cancelled, not as a missing choice', async () => {
    const f = fakes();
    const abort = new AbortController();
    const s = scriptedAgent((_input, n) => {
      if (n === 0) return {};
      abort.abort();
      return new Error('run aborted');
    });
    await expect(run(f, { signal: abort.signal }, [], { stages: BRANCHING, agent: s.agent })).rejects.toThrow('run aborted');
  });

  it.each([
    ['a secret in the diff', 'secret-blocked', (f: Fakes): void => { f.state.diff = SECRET_DIFF; }],
    ['a scan that throws', 'not-scanned', (f: Fakes): void => { f.state.scanError = new Error('scan broke'); }],
  ])('stores no diff of a failed choice with %s', async (_name, omitted, arrange) => {
    const f = fakes();
    await dirtyTree(f);
    arrange(f);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(run(f, {}, [], { stages: BRANCHING, agent: scriptedAgent().agent })).rejects.toThrow('named no next stage');
    const record = JSON.stringify(await latest());
    expect(record).toContain(omitted);
    expect(record).not.toContain('+hello');
    expect(record).not.toContain('ghp_');
    execFileSync('git', ['clean', '-qfd'], { cwd: worktree });
  });

  it('puts the path and the earlier reasons in the summary of a failed choice', async () => {
    const f = fakes();
    const summary = join(repo, 'failed-choice-summary.md');
    vi.stubEnv('GITHUB_STEP_SUMMARY', summary);
    try {
      const stages: PipelineStage[] = [{ name: 'planner', promptTemplate: 'PLAN', maxTurns: 5, next: [{ to: 'implementer', when: 'always' }] }, ...BRANCHING];
      const s = scriptedAgent((_input, n) => (n === 0 ? { finalText: '<next_stage>implementer</next_stage><next_reason>clear task</next_reason>' } : {}));
      await expect(run(f, {}, [], { stages, agent: s.agent })).rejects.toThrow('named no next stage');
      const text = await readFile(summary, 'utf8');
      expect(text).toContain('path: planner → implementer');
      expect(text).toContain('planner chose implementer: clear task');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('stops at a gate after the choice, then resumes on the chosen path', async () => {
    const f = fakes();
    const records: GateRecord[] = [];
    f.tracker.gate = { read: async () => undefined, pause: async (_ref, record) => { records.push(record); }, mark: async () => {}, restart: async () => {}, close: async () => {} };
    const stages: PipelineStage[] = [{ ...BRANCHING[0]!, gate: { approve: true } }, STAGES[1]!];
    const first = scriptedAgent(() => ({ finalText: '<next_stage>reviewer</next_stage><next_reason>risky</next_reason> <promise>COMPLETE</promise>' }));
    expect(await run(f, {}, [], { stages, agent: first.agent })).toEqual({ task, parked: true });
    const second = scriptedAgent();
    await run(f, {}, [], { stages, agent: second.agent, resume: { record: records[0]!, answers: [{ stage: 'implementer', text: 'approve' }], approved: true } });
    expect(second.calls.map(isReview)).toEqual([true]);
  });
});
