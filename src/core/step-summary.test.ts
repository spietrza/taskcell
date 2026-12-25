import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendStepSummary, renderStepSummary } from './step-summary.js';
import type { StepSummary } from './step-summary.js';
import type { RunResult } from './types.js';

const baseResult: RunResult = {
  taskId: 'gh-o-r-7',
  completed: true,
  exitReason: 'completed',
  turns: 0,
  worktreePath: '/tmp/wt',
  worktreePreserved: false,
  finalText: 'done',
};

const summary: StepSummary = {
  taskId: 'o/r#7',
  flow: 'default',
  provider: 'claude',
  model: 'claude-sonnet-5-5',
  outcomes: [
    { name: 'implementer', result: { ...baseResult, turns: 12, costUsd: 1.25, durationMs: 90_000 } },
    { name: 'reviewer', result: { ...baseResult, exitReason: 'maxTurns', turns: 3, costUsd: 0.5, durationMs: 15_500 } },
  ],
  exit: 'completed',
  prUrl: 'https://github.com/o/r/pull/8',
  verdict: 'clean',
};

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'vg-step-summary-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('renderStepSummary', () => {
  it('renders the run header, one table row per stage, the cost total and the trailer', () => {
    const md = renderStepSummary(summary);
    expect(md).toContain('### Taskcell run `o/r#7` — completed');
    expect(md).toContain('flow `default` · provider `claude` · model `claude-sonnet-5-5`');
    expect(md).toContain('| stage | exit | turns | time | $cost |');
    expect(md).toContain('| implementer | completed | 12 | 90.0s | 1.2500 |');
    expect(md).toContain('| reviewer | maxTurns | 3 | 15.5s | 0.5000 |');
    expect(md).toContain('| **total** | | | | **1.7500** |');
    expect(md).toContain('- PR: https://github.com/o/r/pull/8');
    expect(md).toContain('- Verdict: clean');
  });

  it('lists refused egress hosts, and says the list may be incomplete rather than showing none', () => {
    const base = { taskId: 't', flow: 'default', provider: 'claude', outcomes: [], exit: 'completed' } as const;
    expect(renderStepSummary({ ...base, egressRefused: [{ target: 'evil.example:443', count: 2 }] })).toContain('- Egress refused (not on the allowlist): evil.example:443 (2x)');
    expect(renderStepSummary({ ...base, egressRefusedIncomplete: 'no verdict yet' })).toContain('- Egress refused (not on the allowlist; the list may be incomplete: no verdict yet): none read');
    expect(renderStepSummary(base)).not.toContain('Egress refused');
  });

  it('names a fallback limit after a skipped primary as a limit, with the reset only when known', () => {
    const rescued = (fallbackLimit: { resetAt?: string }): string =>
      renderStepSummary({ ...summary, outcomes: [{ name: 'reviewer', result: baseResult, providerName: 'codex', primaryFailed: 'codex', fallbackLimit }] });
    expect(rescued({ resetAt: '2030-01-01T12:02:00.000Z' })).toContain('codex hit a usage or rate limit; it recovers when the limit resets (2030-01-01T12:02:00.000Z).');
    expect(rescued({})).toContain('codex hit a usage or rate limit; it recovers when the limit resets.');
  });

  it('says so when no stage ran and carries the error on an error exit', () => {
    const md = renderStepSummary({ taskId: 't', flow: 'default', provider: 'claude', outcomes: [], exit: 'error', error: 'boom' });
    expect(md).toContain('### Taskcell run `t` — error');
    expect(md).toContain('_no stage ran_');
    expect(md).toContain('- Error: boom');
    expect(md).not.toContain('model');
    expect(md).not.toContain('PR:');
  });

  it('T13: notes extend the trailer without altering summaries that omit them', () => {
    const plain = renderStepSummary(summary);
    expect(renderStepSummary({ ...summary, notes: [] })).toBe(plain);
    const noted = renderStepSummary({ ...summary, notes: ['ignored feedback from @mallory (NONE)'] });
    expect(noted.replace('- Note: ignored feedback from @mallory (NONE)\n', '')).toBe(plain);
  });

  it('adds a Notice line for a stage that ran on its fallback because the primary credential was refused', () => {
    const plain = renderStepSummary(summary);
    const md = renderStepSummary({
      ...summary,
      outcomes: [summary.outcomes[0]!, { ...summary.outcomes[1]!, primaryAuthRefused: 'claude', providerName: 'codex' }],
    });
    expect(md).toContain("- Notice: ran on codex because claude's credential was refused — refresh it");
    expect(md.split('\n').filter((l) => l.startsWith('- Notice:'))).toHaveLength(1);
    expect(plain).not.toContain('- Notice:');
  });
});

describe('appendStepSummary', () => {
  it('appends — a second run in the same job stacks under the first', async () => {
    const file = join(dir, 'summary.md');
    await appendStepSummary(file, summary);
    await appendStepSummary(file, { ...summary, taskId: 'o/r#9', exit: 'secret-blocked' });
    const text = await readFile(file, 'utf8');
    expect(text.startsWith(renderStepSummary(summary))).toBe(true);
    expect(text.indexOf('`o/r#9` — secret-blocked')).toBeGreaterThan(text.indexOf('`o/r#7` — completed'));
  });

  it('writes nothing when GITHUB_STEP_SUMMARY is unset or empty', async () => {
    await appendStepSummary(undefined, summary);
    await appendStepSummary('', summary);
    expect(await readdir(dir)).toEqual([]);
  });
});

describe('renderStepSummary timing', () => {
  it('shows the model/tool split and slowest steps as text', () => {
    const result = { taskId: 't', completed: true, exitReason: 'completed', turns: 1, worktreePath: '/w', worktreePreserved: false, finalText: '', modelMs: 1000, toolMs: 2000, toolCalls: 1, toolErrors: 0, slowest: [{ tool: 'Bash', label: 'see https://evil.example/x | `b`', ms: 2000 }] } as never;
    const out = renderStepSummary({ taskId: 't', flow: 'f', provider: 'p', outcomes: [{ name: 'implementer', result }], exit: 'completed' } as never);
    expect(out).toContain('- implementer: model 1.0s · tool 2.0s (1 call); slowest: `Bash` 2.0s `see https://evil.example/x | \'b\'`');
  });

  it('folds a multiline label onto one line, so a blank line cannot start a block with a link', () => {
    const result = { taskId: 't', completed: true, exitReason: 'completed', turns: 1, worktreePath: '/w', worktreePreserved: false, finalText: '', modelMs: 1000, toolMs: 2000, toolCalls: 1, toolErrors: 0, slowest: [{ tool: 'Ba\nsh', label: 'echo a\n\n[x](https://e.com)\r\n', ms: 2000 }] } as never;
    const out = renderStepSummary({ taskId: 't', flow: 'f', provider: 'p', outcomes: [{ name: 'implementer', result }], exit: 'completed' } as never);
    const line = out.split('\n').find((l) => l.startsWith('- implementer:'));
    expect(line).toContain('slowest: `Ba sh` 2.0s `echo a [x](https://e.com)`');
    expect(out).not.toMatch(/\n\s*\n\[x\]/);
  });

  it('publishes only the numbers on a secret-blocked run', () => {
    const result = { taskId: 't', completed: true, exitReason: 'completed', turns: 1, worktreePath: '/w', worktreePreserved: false, finalText: '', modelMs: 1000, toolMs: 2000, toolCalls: 1, toolErrors: 0, slowest: [{ tool: 'Bash', label: 'curl -H hunter2-secret', ms: 2000 }] } as never;
    const out = renderStepSummary({ taskId: 't', flow: 'f', provider: 'p', outcomes: [{ name: 'implementer', result }], exit: 'secret-blocked' } as never);
    expect(out).toContain('- implementer: model 1.0s · tool 2.0s (1 call); slowest: 2.0s');
    expect(out).not.toContain('hunter2');
    expect(out).not.toContain('Bash');
  });

  it('withholds labels by the record rule: an error exit whose records were written without a diff, or a stage diff the scan flags', () => {
    const timed = { taskId: 't', completed: true, exitReason: 'completed', turns: 1, worktreePath: '/w', worktreePreserved: false, finalText: '', modelMs: 1000, toolMs: 2000, toolCalls: 1, toolErrors: 0, slowest: [{ tool: 'Bash', label: 'echo opaque-label-77', ms: 2000 }] };
    const notScanned = renderStepSummary({ taskId: 't', flow: 'f', provider: 'p', outcomes: [{ name: 'implementer', result: timed as never }], exit: 'error', error: 'boom', omitDiff: 'not-scanned' });
    expect(notScanned).toContain('- implementer: model 1.0s · tool 2.0s (1 call); slowest: 2.0s');
    expect(notScanned).not.toContain('opaque-label-77');
    const secret = 'acme-opaque-key-5532719';
    const scanHit = renderStepSummary({ taskId: 't', flow: 'f', provider: 'p', outcomes: [{ name: 'implementer', result: { ...timed, diff: `diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -0,0 +1 @@\n+const key = "${secret}";\n` } as never }], exit: 'error', secretValues: [secret] });
    expect(scanHit).not.toContain('opaque-label-77');
  });

  it('clips tool names and withholds a too-long label as on the metric line, so a 2 MB label stays out of the summary', () => {
    const result = { taskId: 't', completed: true, exitReason: 'completed', turns: 1, worktreePath: '/w', worktreePreserved: false, finalText: '', modelMs: 1000, toolMs: 2000, toolCalls: 1, toolErrors: 0, slowest: [{ tool: 'T'.repeat(500), label: 'x'.repeat(2_000_000), ms: 2000 }] };
    const out = renderStepSummary({ taskId: 't', flow: 'f', provider: 'p', outcomes: [{ name: 'implementer', result: result as never }], exit: 'completed' });
    expect(out.length).toBeLessThan(2000);
    expect(out).toContain(`\`${'T'.repeat(40)}\` 2.0s \`[long input withheld]\``);
  });

  it("masks the run's secret values in published labels", () => {
    const secret = 'acme-opaque-key-5532719';
    const result = { taskId: 't', completed: true, exitReason: 'completed', turns: 1, worktreePath: '/w', worktreePreserved: false, finalText: '', modelMs: 1000, toolMs: 2000, toolCalls: 1, toolErrors: 0, slowest: [{ tool: 'Bash', label: `curl -u ${secret} host`, ms: 2000 }] };
    const out = renderStepSummary({ taskId: 't', flow: 'f', provider: 'p', outcomes: [{ name: 'implementer', result: result as never }], exit: 'completed', secretValues: [secret] });
    expect(out).toContain('`Bash` 2.0s `curl -u');
    expect(out).not.toContain(secret);
  });
});
