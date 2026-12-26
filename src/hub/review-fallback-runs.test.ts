import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { beginRun, listRuns, runsRoot } from '../core/run-store.js';
import { ciRunSummaries } from './ci-metrics.js';
import { parseMetrics } from '../core/stats.js';
import { credentialItems } from './asking.js';

const result = (taskId: string) => ({ taskId, finalText: 'Verdict: clean', completed: true, turns: 1, durationMs: 1, costUsd: 0.01, exitReason: 'completed' }) as never;

describe('a review-pr run the fallback reviewed', () => {
  it('flags the run locally and on the metrics branch, and feeds one attention item', async () => {
    const repo = await mkdtemp(join(tmpdir(), 'vg-rf-runs-'));
    try {
      for (const [i, ts] of ['2026-12-05T13:00:00.000Z', '2026-12-05T14:00:00.000Z'].entries()) {
        await beginRun(repo, `pr-review-o-r-${i}`, ts).writeStages([{ name: 'pr-review', result: result(`pr-review-o-r-${i}`), primaryFailed: 'codex', primaryAuthRefused: 'codex' }]);
      }
      const local = await listRuns(runsRoot(repo));
      expect(local.map((r) => r.reviewFallback)).toEqual([{ provider: 'codex', auth: true }, { provider: 'codex', auth: true }]);
      expect(credentialItems(local)).toHaveLength(1);
      // The same lines pushed to the metrics branch reach the hub as CI runs.
      const text = await readFile(join(runsRoot(repo), 'metrics.jsonl'), 'utf8');
      const ci = ciRunSummaries(parseMetrics(text).map((record) => ({ record, costKnown: true })));
      expect(ci.map((r) => r.reviewFallback)).toEqual([{ provider: 'codex', auth: true }, { provider: 'codex', auth: true }]);
      expect(credentialItems(ci)).toHaveLength(1);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  it('names the refused provider, not the skipped primary', async () => {
    const repo = await mkdtemp(join(tmpdir(), 'vg-rf-skip-'));
    try {
      const taskId = 'pr-review-o-r-1';
      await beginRun(repo, taskId, '2026-12-05T13:00:00.000Z').writeStages([{ name: 'reviewer', result: result(taskId), primaryFailed: 'claude', primaryAuthRefused: 'codex' }]);
      const text = await readFile(join(runsRoot(repo), 'metrics.jsonl'), 'utf8');
      const ci = ciRunSummaries(parseMetrics(text).map((record) => ({ record, costKnown: true })));
      for (const runs of [await listRuns(runsRoot(repo)), ci]) {
        expect(runs.map((r) => r.reviewFallback)).toEqual([{ provider: 'codex', auth: true }]);
      }
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  it('counts CI reviews of the same PR as separate runs, so repeated refusals show and a recovery clears them', async () => {
    const repo = await mkdtemp(join(tmpdir(), 'vg-rf-same-'));
    try {
      const taskId = 'pr-review-o-r-12';
      const write = (ts: string, failed: boolean) =>
        beginRun(repo, taskId, ts).writeStages([{ name: 'pr-review', result: result(taskId), ...(failed ? { primaryFailed: 'codex', primaryAuthRefused: 'codex' } : {}) }]);
      await write('2026-12-05T13:00:00.000Z', true);
      await write('2026-12-05T14:00:00.000Z', true);
      const ci = async (): Promise<ReturnType<typeof ciRunSummaries>> => {
        const text = await readFile(join(runsRoot(repo), 'metrics.jsonl'), 'utf8');
        return ciRunSummaries(parseMetrics(text).map((record) => ({ record, costKnown: true }))).sort((a, b) => b.timestamp.localeCompare(a.timestamp));
      };
      const failing = await ci();
      expect(failing).toHaveLength(2);
      expect(credentialItems(failing)).toHaveLength(1);
      // The primary reviews again: the newest run carries no fallback flag, and enough of them clear the item.
      for (const h of [15, 16, 17, 18, 19]) await write(`2026-12-05T${h}:00:00.000Z`, false);
      const recovered = await ci();
      expect(recovered).toHaveLength(7);
      expect(recovered[0]!.reviewFallback).toBeUndefined();
      expect(credentialItems(recovered)).toEqual([]);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });
});
