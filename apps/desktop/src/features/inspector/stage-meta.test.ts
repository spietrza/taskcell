import { test, expect } from 'vitest'
import { buildStageMeta } from './stage-meta'
import type { RunRecord } from '../../taskcell-output'

const base: RunRecord = {
  taskId: 'task-1',
  completed: true,
  exitReason: 'success',
  turns: 3,
  worktreePath: '/tmp/wt',
  worktreePreserved: false,
  finalText: 'done',
  timestamp: '2026-07-06T19:12:02.123Z',
}

test('formats duration, usage, cost, and model when present', () => {
  const meta = buildStageMeta({
    ...base,
    durationMs: 4500,
    usage: { inputTokens: 100, outputTokens: 20, cacheReadInputTokens: 0 },
    costUsd: 0.5,
    model: 'sonnet',
  })
  expect(meta).toEqual(['3 turns', '5s', '100/20 tok', '$0.50', 'sonnet'])
})

test('omits usage and cost when absent, falls back to unknown model', () => {
  const meta = buildStageMeta(base)
  expect(meta).toEqual(['3 turns', '0s', 'unknown model'])
})

test('shows zero cost when costUsd is 0', () => {
  const meta = buildStageMeta({ ...base, costUsd: 0 })
  expect(meta).toContain('$0.00')
})

test('shows an estimate marked ≈ when there is no reported cost, but not a zero estimate', () => {
  expect(buildStageMeta({ ...base, estCostUsd: 0.5 })).toContain('≈$0.50')
  expect(buildStageMeta({ ...base, estCostUsd: 0 }).some((m) => m.startsWith('≈'))).toBe(false)
  // An imported record is not trusted to hold a number there.
  expect(buildStageMeta({ ...base, estCostUsd: '5' as unknown as number }).some((m) => m.startsWith('≈'))).toBe(false)
})

import { timingLine } from './stage-meta'

test('timingLine', () => {
  expect(timingLine({} as never)).toBeUndefined()
  expect(timingLine({ modelMs: 12000, toolMs: 20000, toolCalls: 5, toolErrors: 1, slowest: [{ tool: 'Bash', label: 'pnpm test', ms: 9000 }] } as never)).toBe(
    'model 12.0s · tool 20.0s (5 calls, 1 failed) · slowest: Bash 9.0s pnpm test',
  )
  expect(timingLine({ modelMs: 1000, toolMs: 2000, toolCalls: 1, toolErrors: 0, slowest: [{ tool: '', label: '', ms: 2000 }] })).toBe(
    'model 1.0s · tool 2.0s (1 call) · slowest: 2.0s',
  )
})
