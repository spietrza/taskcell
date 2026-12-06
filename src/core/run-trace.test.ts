import { describe, expect, it } from 'vitest';
import { TRACE_EVENT_CAP, TRACE_LABEL_MAX, buildTrace, clipLabel, redactTiming } from './run-trace.js';

const use = (id: string, command: string, name = 'Bash'): string =>
  JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input: { command } }] } });
const result = (id: string, isError = false): string =>
  JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: isError }] } });
const text = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'hi' }] } });

describe('buildTrace', () => {
  it('splits model from tool time and ranks the slowest calls (fake clock)', () => {
    const r = buildTrace(
      [
        { ts: 1000, line: use('a', 'pnpm test') }, // 1s model
        { ts: 6000, line: result('a') }, // 5s tool
        { ts: 8000, line: use('b', 'ls') }, // 2s model
        { ts: 8500, line: result('b', true) }, // 0.5s tool, failed
        { ts: 9000, line: text }, // 0.5s model
      ],
      0,
    )!;
    expect(r.timing).toMatchObject({ modelMs: 3500, toolMs: 5500, toolCalls: 2, toolErrors: 1 });
    expect(r.timing.slowest).toEqual([
      { tool: 'Bash', label: 'pnpm test', ms: 5000 },
      { tool: 'Bash', label: 'ls', ms: 500 },
    ]);
    expect(r.trace.totalMs).toBe(9000);
    expect(r.trace.truncated).toBe(false);
  });

  it('masks a secret in a Bash label and clips it', () => {
    const r = buildTrace([{ ts: 10, line: use('a', `curl -H "Authorization: Bearer ghp_${'a'.repeat(36)}" ${'x'.repeat(500)}`) }, { ts: 20, line: result('a') }], 0)!;
    const label = redactTiming(r.timing).slowest[0]!.label;
    expect(label).not.toContain('ghp_');
    expect(label.length).toBeLessThanOrEqual(TRACE_LABEL_MAX);
    expect(clipLabel('tok-SECRETVALUE-1', ['tok-SECRETVALUE-1'])).not.toContain('SECRETVALUE');
    // A secret straddling the 200-char boundary is masked before the clip, so no fragment survives.
    const edge = `${'x'.repeat(190)}SECRETVALUE-123456`;
    expect(clipLabel(edge, ['SECRETVALUE-123456'])).not.toContain('SECRET');
    // Control characters (6 JSON bytes each) cannot blow the metric line budget.
    expect(JSON.stringify(clipLabel('\u0000'.repeat(500))).length).toBeLessThanOrEqual(282);
  });

  it('caps events and survives malformed lines', () => {
    const lines = [{ ts: 1, line: 'not json' }, { ts: 2, line: '{"type":"assistant","message":{"content":"x"}}' }, { ts: 3, line: result('ghost') }];
    for (let i = 0; i < TRACE_EVENT_CAP + 50; i++) lines.push({ ts: 10 + i * 10, line: use(`t${i}`, 'x') }, { ts: 15 + i * 10, line: result(`t${i}`) });
    lines.push({ ts: 1e9, line: 'x'.repeat(3_000_000) });
    const r = buildTrace(lines, 0)!;
    expect(r.trace.events.length).toBe(TRACE_EVENT_CAP);
    expect(r.trace.truncated).toBe(true);
    expect(r.timing.toolCalls).toBe(TRACE_EVENT_CAP + 50);
    expect(buildTrace([], 0)).toBeUndefined();
  });
});
