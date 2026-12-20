import { describe, expect, it } from 'vitest';
import { TIMING_JSON_MAX, TRACE_EVENT_CAP, TRACE_PENDING_CAP, TRACE_LABEL_MAX, buildTrace, clipLabel, redactTiming } from './run-trace.js';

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
      { tool: 'Bash', label: 'pnpm', ms: 5000 },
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

  it('counts a call on its start, so a stream cut before the result still counts it; only failed results are errors', () => {
    const r = buildTrace([{ ts: 10, line: use('a', 'ls') }, { ts: 20, line: result('a', true) }, { ts: 30, line: use('b', 'pnpm test') }], 0)!;
    expect(r.timing).toMatchObject({ toolCalls: 2, toolErrors: 1 });
  });

  it('labels from an allowlist: a command name, a URL host, a file path; never arguments, patterns or queries', () => {
    const call = (id: string, name: string, input: Record<string, unknown>): string =>
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } });
    const inputs: Array<[string, Record<string, unknown>, string]> = [
      ['Bash', { command: 'pnpm test --watch' }, 'pnpm'],
      ['Bash', { command: 'echo Ab7xQ9mT4qF2 | credential-helper' }, 'echo'],
      ['Bash', { command: 'cd /repo && NODE_ENV=test TOKEN=abc git status -s' }, 'git'],
      ['Bash', { command: 'curl -u service:Ab7xQ9mT4qF2 https://api.example.test/' }, 'curl'],
      ['Bash', { command: './scripts/run.sh secret' }, ''],
      ['WebFetch', { url: 'https://u:pw-123@api.example.test/a?token=t0k3n' }, 'api.example.test'],
      ['Grep', { pattern: 'sk-live-abc', path: 'src' }, 'src'],
      ['WebSearch', { query: 'password hunter2' }, ''],
      ['Read', { file_path: '/repo/src/a.ts' }, '/repo/src/a.ts'],
    ];
    const lines = inputs.flatMap(([name, input], i) => [{ ts: i * 10 + 1, line: call(`l${i}`, name, input) }, { ts: i * 10 + 5, line: result(`l${i}`) }]);
    const labels = buildTrace(lines, 0)!.trace.events.filter((e) => e.kind === 'tool').map((e) => e.label);
    expect(labels).toEqual(inputs.map(([, , label]) => label));
  });

  it('keeps open calls across an unrelated oversized line and marks the trace incomplete', () => {
    const r = buildTrace([
      { ts: 10, line: use('a', 'pnpm test') }, // 10ms model
      { ts: 20, line: 'x'.repeat(2_000_001) },
      { ts: 50, line: JSON.stringify({ type: 'system', subtype: 'progress', data: 'x'.repeat(2_000_001) }) },
    ], 0, undefined, 70)!;
    expect(r.timing).toMatchObject({ modelMs: 10, toolMs: 60, toolCalls: 1, stalledTool: { tool: 'Bash', ms: 60 } });
    expect(r.trace.truncated).toBe(true);
  });

  it('closes an oversized result only from a tool_result content block, not a nested tool_use_id', () => {
    const big = 'x'.repeat(2_000_001);
    const nested = JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: big }] }, tool_use_result: { tool_use_id: 'a', nested: { tool_use_id: 'a' } } });
    const r = buildTrace([{ ts: 10, line: use('a', 'pnpm test') }, { ts: 20, line: nested }], 0, undefined, 50)!;
    expect(r.timing.stalledTool).toMatchObject({ tool: 'Bash', ms: 40 });
    // A result-shaped object in an array outside `message.content` (or nested inside a block) does not close the call.
    const resultShaped = { type: 'tool_result', tool_use_id: 'a' };
    const outside = JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: big, extra: [resultShaped] }], meta: [resultShaped] }, tool_use_result: { items: [resultShaped] } });
    expect(buildTrace([{ ts: 10, line: use('a', 'pnpm test') }, { ts: 20, line: outside }], 0, undefined, 50)!.timing.stalledTool).toMatchObject({ tool: 'Bash', ms: 40 });
    const cliOrder = `{"type":"user","message":{"content":[{"tool_use_id":"a","type":"tool_result","content":"${big}"}]}}`;
    expect(buildTrace([{ ts: 10, line: use('a', 'pnpm test') }, { ts: 20, line: cliOrder }], 0, undefined, 50)!.timing.stalledTool).toBeUndefined();
  });

  it('scans oversized lines for tool ids without parsing: a large start opens a call, a large result closes it', () => {
    const big = 'x'.repeat(2_000_001);
    const start = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'w', name: 'Write', input: { content: big } }, { type: 'tool_use', id: 'b', name: 'Bash', input: { command: `"tool_use_id":"w"` } }] } });
    const open = buildTrace([{ ts: 10, line: start }], 0, undefined, 50)!;
    expect(open.timing).toMatchObject({ toolCalls: 2, stalledTool: { tool: 'Write', label: '', ms: 40 } });
    const closed = buildTrace([
      { ts: 10, line: start },
      { ts: 30, line: JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'w', content: big }] } }) },
    ], 0, undefined, 50)!;
    expect(closed.timing.stalledTool).toMatchObject({ tool: 'Bash', ms: 40 });
    expect(closed.trace.truncated).toBe(true);
  });

  it("masks the run's secret values exactly before any pattern, so no part of a credential in a path survives", () => {
    const secret = 'sk-abc:opaqueSuffix123';
    const line = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'a', name: 'Read', input: { file_path: `/tmp/${secret}/x.txt` } }] } });
    const r = buildTrace([{ ts: 10, line }, { ts: 20, line: result('a') }], 0, [secret])!;
    const published = JSON.stringify([r.trace, r.timing, redactTiming(r.timing, [secret])]);
    for (const part of ['sk-abc', 'opaqueSuffix123', 'opaque']) expect(published).not.toContain(part);
  });

  it('caps open calls: later starts are counted, not tracked, and the trace is marked incomplete', () => {
    const lines = Array.from({ length: TRACE_PENDING_CAP + 10 }, (_, i) => ({ ts: i + 1, line: use(`p${i}`, 'ls') }));
    lines.push({ ts: 10_000, line: result(`p${TRACE_PENDING_CAP + 5}`) }, { ts: 10_001, line: result('p0') });
    const r = buildTrace(lines, 0)!;
    expect(r.timing.toolCalls).toBe(TRACE_PENDING_CAP + 10);
    expect(r.trace.truncated).toBe(true);
    // Only the tracked call's result is timed; the untracked one is ignored.
    expect(r.trace.events.filter((e) => e.kind === 'tool')).toHaveLength(1);
  });

  it('keeps only the three longest calls while counting every one', () => {
    const lines: Array<{ ts: number; line: string }> = [];
    const durations = [5, 50, 1, 40, 60, 2, 50];
    durations.forEach((d, i) => lines.push({ ts: i * 100, line: use(`c${i}`, `cmd${i}`) }, { ts: i * 100 + d, line: result(`c${i}`) }));
    const r = buildTrace(lines, 0)!;
    expect(r.timing.toolCalls).toBe(durations.length);
    expect(r.timing.slowest).toEqual([
      { tool: 'Bash', label: 'cmd4', ms: 60 },
      { tool: 'Bash', label: 'cmd1', ms: 50 },
      { tool: 'Bash', label: 'cmd6', ms: 50 },
    ]);
  });
});

describe('buildTrace long input', () => {
  const labelOfCommand = (command: string): { label: string; ms: number } => {
    const t0 = Date.now();
    const r = buildTrace([{ ts: 10, line: use('a', command) }, { ts: 20, line: result('a') }], 0)!;
    return { label: r.trace.events.find((e) => e.kind === 'tool')!.label ?? '', ms: Date.now() - t0 };
  };

  it('withholds a multi-megabyte UTF-8 Bash command quickly, without parsing it', () => {
    // 3-byte chars: > 2 MB of UTF-8 yet < 2,000,000 UTF-16 units, so the line is still parsed; the leading cd/spaces/; is the quadratic shape.
    const command = `cd ${' '.repeat(100_000)};${'€'.repeat(900_000)}`;
    expect(Buffer.byteLength(command)).toBeGreaterThan(2_000_000);
    expect(use('a', command).length).toBeLessThan(2_000_000);
    const { label, ms } = labelOfCommand(command);
    expect(label).toBe('[long input withheld]');
    expect(ms).toBeLessThan(1000);
  });

  it('labels a just-under-cap cd + spaces + ; command quickly', () => {
    const { ms } = labelOfCommand(`cd ${' '.repeat(99_000)};`);
    expect(ms).toBeLessThan(1000);
  });

  it('still skips a leading cd … && and keeps the host of a very long URL', () => {
    expect(labelOfCommand('cd /tmp && git status').label).toBe('git');
    const url = `https://example.com/${'a'.repeat(200_000)}`;
    const line = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'u', name: 'WebFetch', input: { url } }] } });
    const r = buildTrace([{ ts: 10, line }, { ts: 20, line: result('u') }], 0)!;
    expect(r.trace.events.find((e) => e.kind === 'tool')!.label).toBe('example.com');
  });
});

describe('buildTrace on an idle cut', () => {
  it('keeps the open call even when three completed calls took longer', () => {
    const lines = ['a', 'b', 'c'].flatMap((id, i) => [
      { ts: i * 100, line: use(id, 'ls') },
      { ts: i * 100 + 90, line: result(id) },
    ]);
    lines.push({ ts: 300, line: use('d', 'pnpm test') });
    const timing = buildTrace(lines, 0, undefined, 350)!.timing;
    expect(timing.slowest.map((s) => s.ms)).toEqual([90, 90, 90]);
    expect(timing.stalledTool).toEqual({ tool: 'Bash', label: 'pnpm', ms: 50 });
  });

  it('counts a call still open at the cut as a slow call up to the cut', () => {
    const use = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'pnpm verify' } }] } });
    const lines = [{ ts: 1_000, line: use }];
    expect(buildTrace(lines, 0)?.timing.slowest).toEqual([]);
    const cut = buildTrace(lines, 0, undefined, 601_000);
    expect(cut?.timing.slowest).toEqual([expect.objectContaining({ tool: 'Bash', ms: 600_000 })]);
    expect(cut?.timing.toolMs).toBe(600_000);
  });
});

describe('redactTiming', () => {
  const big = { modelMs: 123456789, toolMs: 987654321, toolCalls: 99999, toolErrors: 9999 };
  const bytes = (t: object): number => Buffer.byteLength(JSON.stringify(t));

  it('fits the whole serialised timing payload in the byte budget with multibyte names and labels', () => {
    const slowest = [0, 1, 2].map((i) => ({ tool: '\u{1F600}工具"\\'.repeat(10), label: `ząb 🙂 "\\\\" ${i} `.repeat(40), ms: 1000 - i }));
    const t = redactTiming({ ...big, slowest });
    expect(bytes(t)).toBeLessThanOrEqual(TIMING_JSON_MAX);
    expect(t.slowest.map((s) => s.ms)).toEqual([1000, 999, 998]);
    // Labels are shortened first, not dropped outright, while the names fit.
    expect(t.slowest.some((s) => s.label !== '')).toBe(true);
  });

  it('keeps short labels untouched', () => {
    const t = redactTiming({ ...big, slowest: [{ tool: 'Bash', label: 'pnpm test', ms: 5 }] });
    expect(t.slowest).toEqual([{ tool: 'Bash', label: 'pnpm test', ms: 5 }]);
  });

  it('publishes only the numbers when the run is withheld', () => {
    const t = redactTiming({ ...big, slowest: [{ tool: 'Bash', label: 'echo s3cr3t', ms: 5 }] }, undefined, true);
    expect(t).toEqual({ ...big, slowest: [{ tool: '', label: '', ms: 5 }] });
  });

  it('names a withheld stalled call only for a built-in or bundled MCP tool', () => {
    const stalled = (tool: string): string | undefined => redactTiming({ stalledTool: { tool, label: 'x', ms: 5 } }, undefined, true).stalledTool?.tool;
    expect(stalled('mcp__vanguard__run_tests')).toBe('mcp__vanguard__run_tests');
    expect(stalled('mcp__other__leak')).toBe('');
  });
});
