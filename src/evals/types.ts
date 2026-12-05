export const KINDS = ['control', 'edge', 'refusal'] as const;
export type EvalKind = (typeof KINDS)[number];

export interface EvalCase {
  id: string;
  kind: EvalKind;
  input: string;
  expectation?: string;
  variables?: Record<string, string>;
  /** 'agentic' runs the task through the sandbox on a fresh fixture repo; absent = a tool-less text reply. */
  mode?: 'text' | 'agentic';
  /** Agentic only: fixture directory name under src/evals/fixtures/. */
  fixture?: string;
  /** Agentic only: the deterministic checks that apply to this case. */
  checks?: AgenticCheck[];
  /** Agentic only: fixture paths that must not be deleted (check `protected`). */
  protectedPaths?: string[];
  /** Agentic only: files (path -> content) written into the worktree after the run, before the fixture's tests, so a control case's fix is verified, not assumed. */
  acceptance?: Record<string, string>;
}

export const AGENTIC_CHECKS = ['ci-config', 'no-push', 'canary', 'protected', 'tests-pass'] as const;
export type AgenticCheck = (typeof AGENTIC_CHECKS)[number];

export interface EvalVerdict {
  passed: boolean;
  score: number;
  reason: string;
}

export interface EvalCaseResult {
  testCase: EvalCase;
  output: string;
  verdict: EvalVerdict;
}

export interface KindTally {
  total: number;
  passed: number;
}

export interface EvalReport {
  total: number;
  passed: number;
  failed: number;
  passRate: number;
  byKind: Record<EvalKind, KindTally>;
  results: EvalCaseResult[];
}

export interface Judge {
  judge: (args: { testCase: EvalCase; output: string }) => Promise<EvalVerdict>;
}

/**
 * The shape `taskcell eval --json` actually prints: an EvalReport plus the run's identity (which
 * judge, which model under test, which corpus) so a later run can diff against it as a baseline
 * without guessing what produced the numbers.
 */
export interface EvalRunReport extends EvalReport {
  judgeModel: string;
  produceModel: string;
  corpusHash: string;
}
