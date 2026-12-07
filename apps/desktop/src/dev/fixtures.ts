import type {
  RunSummary,
  RunDetail,
  Project,
  ActiveRun,
  SessionRead,
  AppConfig,
  RemoteRun,
  RunRecord,
  DirListing,
  RemoteImport,
} from '../taskcell-output';
import type {
  Capabilities,
  BoardTask,
  RepoFlowInfo,
  RepoProviderInfo,
  FlowDoc,
  CreatedTask,
  NeedsYouItem,
  FactoryApplyResult,
  FactoryPlan,
  FactoryState,
  FactorySecretStep,
  FactoryVerifyResult,
} from '../wire';

/** Fixture times are relative to now, so they never age into "489d ago". */
export const minsAgo = (m: number): string => new Date(Date.now() - m * 60_000).toISOString();

const REPO_PATH = '/home/user/projects/my-app';
const REPO_PATH_2 = '/home/user/projects/api-service';

export const projects: Project[] = [
  {
    path: REPO_PATH,
    name: 'my-app',
    runCount: 42,
    taskCount: 7,
    totalCostUsd: 12.34,
    failedCount: 3,
    lastRun: minsAgo(5),
    runningCount: 1,
    runsLast24h: 5,
    color: '#4f46e5',
  },
  {
    path: REPO_PATH_2,
    name: 'api-service',
    runCount: 18,
    taskCount: 2,
    totalCostUsd: 4.56,
    failedCount: 0,
    lastRun: minsAgo(1200),
    runningCount: 0,
    runsLast24h: 2,
    color: '#059669',
    taskSource: 'gitlab',
    runLocation: 'gitlab-ci',
  },
];

export const runs: RunSummary[] = [
  {
    taskId: 'task-001',
    timestamp: minsAgo(5),
    stages: ['planner', 'implement', 'reviewer'],
    totalCostUsd: 0.28,
    anyFailed: false,
    prUrl: 'https://github.com/org/my-app/pull/123',
  },
  {
    taskId: 'task-002',
    timestamp: minsAgo(90),
    stages: ['implement'],
    totalCostUsd: 0.12,
    anyFailed: false,
  },
  {
    taskId: 'task-003',
    timestamp: minsAgo(1000),
    stages: ['planner', 'implement'],
    totalCostUsd: 0.35,
    anyFailed: true,
  },
];

const baseRecord: RunRecord = {
  taskId: 'task-001',
  completed: true,
  exitReason: 'complete',
  turns: 12,
  sessionId: 'sess-abc123',
  worktreePath: `${REPO_PATH}/.taskcell/worktrees/task-001`,
  worktreePreserved: false,
  finalText: 'Implemented the requested feature successfully.',
  usage: { inputTokens: 45000, outputTokens: 8200, cacheReadInputTokens: 12000 },
  costUsd: 0.28,
  cacheEfficiency: 0.27,
  durationMs: 180000,
  model: 'claude-sonnet-4-6',
  timestamp: minsAgo(5),
  prUrl: 'https://github.com/org/my-app/pull/123',
};

const lines = (...entries: object[]): string => entries.map((e) => JSON.stringify(e)).join('\n');

const PLANNER_TRANSCRIPT = lines(
  { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: "I'll plan the implementation. Let me read the relevant files first." }] } },
  { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Read', input: { file_path: 'src/App.tsx' } }] } },
  { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: "import React from 'react';\n// ... file contents ..." }] } },
  { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Here is my plan:\n1. Add the new endpoint\n2. Update type definitions\n3. Write tests\n4. Open a pull request' }] } },
  { type: 'result', subtype: 'success', total_cost_usd: 0.04 },
);

const IMPLEMENT_TRANSCRIPT = lines(
  { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Implementing the changes per the plan.' }] } },
  { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Edit', input: { file_path: 'src/App.tsx', description: 'Add new feature' } }] } },
  { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'Edit applied successfully.' }] } },
  { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash', input: { command: 'pnpm test' } }] } },
  { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: '✓ 42 tests passed' }] } },
  { type: 'result', subtype: 'success', total_cost_usd: 0.18 },
);

const REVIEWER_TRANSCRIPT = lines(
  { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Reviewing the changes for correctness and style.' }] } },
  { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'The implementation looks correct. Tests pass. Opening a pull request.' }] } },
  { type: 'result', subtype: 'success', total_cost_usd: 0.06 },
);

export const runDetail: RunDetail = {
  taskId: 'task-001',
  timestamp: minsAgo(5),
  egressRefused: [{ target: 'registry.yarnpkg.com:443', count: 2 }],
  stages: [
    {
      record: { ...baseRecord, stage: 'planner', turns: 4, costUsd: 0.04 },
      transcript: PLANNER_TRANSCRIPT,
    },
    {
      record: { ...baseRecord, stage: 'implement', turns: 6, costUsd: 0.18 },
      diff: `--- a/src/App.tsx\n+++ b/src/App.tsx\n@@ -1,4 +1,5 @@\n import React from 'react';\n+import { useState } from 'react';\n \n export default function App() {\n`,
      transcript: IMPLEMENT_TRANSCRIPT,
    },
    {
      record: { ...baseRecord, stage: 'reviewer', turns: 2, costUsd: 0.06 },
      transcript: REVIEWER_TRANSCRIPT,
    },
  ],
  proof: {
    command: 'pnpm test',
    exitCode: 0,
    passed: true,
    sha256: 'abc123def456789012345678901234567890abcd',
    outputTail: '✓ 42 tests passed in 3.2s',
  },
};

export const activeRuns: ActiveRun[] = [
  {
    taskId: 'task-active-001',
    sessionFile: `${REPO_PATH}/.taskcell/sessions/task-active-001.jsonl`,
    lastActivityMs: Date.now(),
  },
];

/** Hub-only: runs waiting behind the active one — a dev-build fixture for the queued-runs list. */
export const queuedRuns: { runId: string; repoPath: string; position: number }[] = [
  { runId: 'run-queued-001', repoPath: '/home/user/projects/demo', position: 1 },
  { runId: 'run-queued-002', repoPath: '/home/user/projects/demo', position: 2 },
];

export const session: SessionRead = {
  entries: [
    { role: 'assistant', text: 'I will help you implement this feature. Let me start by reading the relevant files.' },
    { role: 'tool', text: 'Read file: src/index.ts\n---\nexport default {};\n' },
    { role: 'assistant', text: 'Here is my plan:\n1. Add the new endpoint\n2. Update types\n3. Write tests' },
  ],
  inputTokens: 15000,
  outputTokens: 3200,
  cacheReadTokens: 4000,
  estCostUsd: 0.09,
};

export const appConfig: AppConfig = {
  source: 'github',
  label: 'my-app',
  team: 'platform',
  color: '#4f46e5',
  provider: 'claude',
  reviewProvider: 'claude',
  verifyCmd: 'pnpm test',
  concurrency: 2,
  budgetUsd: 10,
  runCommand: 'pnpm dev',
  chatModel: 'claude-sonnet-4-6',
};

export const remoteRuns: RemoteRun[] = [
  {
    id: 12345,
    status: 'completed',
    conclusion: 'success',
    title: 'Fix login bug [LINEAR-123]',
    branch: 'feat/fix-login',
    workflow: 'taskcell.yml',
    createdAt: minsAgo(180),
    event: 'workflow_dispatch',
    url: 'https://github.com/org/my-app/actions/runs/12345',
    cached: false,
  },
  {
    id: 12344,
    status: 'completed',
    conclusion: 'failure',
    title: 'Add dark mode [LINEAR-456]',
    branch: 'feat/dark-mode',
    workflow: 'taskcell.yml',
    createdAt: minsAgo(1300),
    event: 'workflow_dispatch',
    url: 'https://github.com/org/my-app/actions/runs/12344',
    cached: true,
  },
];

/** Specs by board task id, so each card opens its own. */
export const taskSpecs: Record<string, string> = {
  'LINEAR-123': '## Task\n\nFix the login bug when the JWT token expires after inactivity.\n\n**Acceptance criteria:**\n- [ ] Login still works after token refresh\n- [ ] Tests pass\n- [ ] No regressions in the auth flow\n',
  'LINEAR-124': '## Task\n\nAdd dark mode support with a theme toggle that follows the system setting.\n\n**Acceptance criteria:**\n- [ ] Toggle switches between light and dark\n- [ ] Choice persists across reloads\n- [ ] Tests pass\n',
  'LINEAR-125': '## Task\n\nImprove search performance for large workspaces.\n\n**Acceptance criteria:**\n- [ ] Search returns in under 200ms for 10k items\n- [ ] Results stay correct\n- [ ] Tests pass\n',
  'LINEAR-126': '## Task\n\nRefactor the auth middleware into smaller, testable functions.\n\n**Acceptance criteria:**\n- [ ] Behaviour unchanged\n- [ ] Each function has a unit test\n',
};

export const boardTasks: BoardTask[] = [
  { id: 'LINEAR-123', title: 'Fix login bug when token expires', column: 'done', state: 'Done' },
  { id: 'LINEAR-124', title: 'Add dark mode support', column: 'running', state: 'In Progress' },
  { id: 'LINEAR-125', title: 'Improve search performance', column: 'queued', state: 'Backlog' },
  { id: 'LINEAR-126', title: 'Refactor auth middleware', column: 'review', state: 'In Review' },
];

export const capabilities: Capabilities = {
  providers: ['claude', 'codex', 'cursor'],
  flows: [
    { name: 'default', label: 'Default' },
    { name: 'plan-implement-review', label: 'Plan → Implement → Review' },
    { name: 'quick-fix', label: 'Quick Fix' },
  ],
  stages: ['planner', 'implement', 'reviewer', 'adversary', 'verify'],
  transports: ['github', 'linear'],
  defaults: {
    provider: 'claude',
    maxTurns: 30,
    maxCostUsd: 5,
    baseBranch: 'main',
  },
};

export const repoFlows: RepoFlowInfo[] = [
  { file: 'plan-implement-review.hcl', name: 'plan-implement-review', label: 'Plan → Implement → Review' },
  { file: 'quick-fix.hcl', name: 'quick-fix', label: 'Quick Fix' },
];

export const repoProviders: RepoProviderInfo[] = [
  { index: 0, name: 'my-openrouter' },
];

export const flowDoc: FlowDoc = {
  name: 'plan-implement-review',
  label: 'Plan → Implement → Review',
  stages: [
    { name: 'planner', overrides: {} },
    { name: 'implement', overrides: { maxTurns: 40 } },
    { name: 'reviewer', overrides: {} },
  ],
  loops: [],
};

export const needsYouItems: NeedsYouItem[] = [
  {
    id: 'acme/my-app#42',
    kind: 'issue',
    number: 42,
    repoSlug: 'acme/my-app',
    title: 'Dark mode toggle flickers on load',
    url: 'https://github.com/acme/my-app/issues/42',
    reason: 'needs info',
    lastComment: { author: 'taskcell[bot]', body: 'Which browser and OS does this reproduce on?' },
  },
  {
    id: 'acme/my-app#57',
    kind: 'pr',
    number: 57,
    repoSlug: 'acme/my-app',
    title: 'Refactor auth middleware',
    url: 'https://github.com/acme/my-app/pull/57',
    reason: 'taskcell:needs-human-review',
    baseRef: 'main',
    lastComment: { author: 'taskcell[bot]', body: 'Review complete — one finding needs a human call on scope.' },
  },
];

export const createdTask: CreatedTask = {
  id: 'LINEAR-999',
  url: 'https://linear.app/org/issue/LINEAR-999',
};

/** RepoPicker (hub mode): one `browse_dirs` page — a mix of plain, git-only and git+.taskcell dirs. */
export const dirListing: DirListing = {
  path: '/home/user/projects',
  parent: '/home/user',
  entries: [
    { name: 'my-app', path: '/home/user/projects/my-app', isGitRepo: true, hasTaskcell: true },
    { name: 'api-service', path: '/home/user/projects/api-service', isGitRepo: true, hasTaskcell: false },
    { name: 'scratch', path: '/home/user/projects/scratch', isGitRepo: false, hasTaskcell: false },
  ],
};

/** An `import_remote_run` import of a CI run's `taskcell-runs` artifact. */
export const remoteImport: RemoteImport = {
  runId: 12345,
  taskIds: [...new Set(runs.map((r) => r.taskId))],
  runs,
  cachedAt: minsAgo(175),
};

/** Enable factory (hub mode): a plan for a pnpm repo, the PR it opens, the secret command, and a verify run. */
export const factoryPlan: FactoryPlan = {
  provider: 'github',
  repoSlug: 'acme/my-app',
  defaultBranch: 'main',
  login: 'octocat',
  packageManager: 'pnpm',
  verifyCommand: 'pnpm typecheck && pnpm lint && pnpm test',
  scripts: { typecheck: true, lint: true, test: true, build: true },
  callerFiles: ['implement', 'doctor', 'pr-review', 'revise', 'resume'].map((n) => `.github/workflows/taskcell-${n}.yml`),
  labels: ['ready for agent', 'needs revision', 'needs info', 'ready for spec', 'ready for taskcell review'],
};

export const gitlabFactoryPlan: FactoryPlan = {
  provider: 'gitlab',
  repoSlug: 'acme/my-app',
  defaultBranch: 'main',
  login: 'tanuki',
  packageManager: 'pnpm',
  scripts: { typecheck: true, lint: true, test: true, build: true },
  callerFiles: ['.gitlab-ci.yml', '.gitlab/taskcell.yml'],
  gitlabHost: 'gitlab.com',
  gitlabProjectId: 42,
  gitlabCiPath: '.gitlab-ci.yml',
  labels: factoryPlan.labels,
};

export const factoryApplyResult: FactoryApplyResult = {
  branch: 'taskcell/enable-factory',
  prUrl: 'https://github.com/acme/my-app/pull/42',
  labelsCreated: factoryPlan.labels,
};

export const factorySecret: FactorySecretStep = {
  secretName: 'CLAUDE_CODE_OAUTH_TOKEN',
  command: 'gh secret set CLAUDE_CODE_OAUTH_TOKEN --repo acme/my-app',
};

/** A project with the callers PR open and the secret not yet set. */
export const factoryStateSettingUp: FactoryState = {
  state: 'setting-up',
  step: 'secret',
  reason: 'waiting to set the secret',
  steps: [
    { id: 'pr', status: 'done' },
    { id: 'secret', status: 'current' },
    { id: 'merged', status: 'pending' },
    { id: 'doctor', status: 'pending' },
  ],
  plan: factoryPlan,
  prUrl: 'https://github.com/acme/my-app/pull/42',
  secret: factorySecret,
};

export const factoryStateNone: FactoryState = {
  state: 'none',
  steps: (['pr', 'secret', 'merged', 'doctor'] as const).map((id) => ({ id, status: 'pending' as const })),
};

export const factoryVerify: FactoryVerifyResult = {
  dispatched: true,
  run: { url: 'https://github.com/acme/my-app/actions/runs/123456', status: 'queued', conclusion: '' },
};
