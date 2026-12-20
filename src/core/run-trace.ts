import { redactForPublish } from './secret-scan.js';
import { MCP_TOOL_NAMES } from '../mcp/config.js';

/** Longest tool label kept (the label is agent-controlled text: a command name, a URL host, a file path). */
export const TRACE_LABEL_MAX = 200;
/** Most events kept in a `<ts>.trace.json`; the aggregate still covers every line. */
export const TRACE_EVENT_CAP = 2000;
/** A stream line longer than this is scanned for tool ids, not parsed (an oversized line cannot stall the host). */
const MAX_PARSE_BYTES = 2_000_000;
const SLOWEST_N = 3;
/** Most tool calls tracked open at once; later starts are counted but not timed. */
export const TRACE_PENDING_CAP = 256;

/** One tool call (name + clipped label + wall ms), as recorded on the stage record and metric line. */
export interface SlowStep {
  tool: string;
  label: string;
  ms: number;
}

/** Per-stage timing aggregate; every field optional so old records still parse. */
export interface StageTiming {
  modelMs?: number;
  toolMs?: number;
  toolCalls?: number;
  toolErrors?: number;
  slowest?: SlowStep[];
  /** Oldest call still running at the idle cut, independent of the top three. */
  stalledTool?: SlowStep;
}

export interface TraceEvent {
  kind: 'model' | 'tool';
  /** Ms since the stream started. */
  at: number;
  ms: number;
  /** Tool events only. Agent-controlled: render as text, never as a path or link. */
  tool?: string;
  label?: string;
  error?: true;
}

/** The persisted `<ts>.trace.json` body. */
export interface RunTrace {
  events: TraceEvent[];
  totalMs: number;
  truncated: boolean;
}

export interface TraceResult {
  trace: RunTrace;
  timing: Required<Omit<StageTiming, 'stalledTool'>> & Pick<StageTiming, 'stalledTool'>;
}

interface Block {
  type?: string;
  name?: string;
  id?: string;
  input?: Record<string, unknown>;
  tool_use_id?: string;
  is_error?: boolean;
}

/** A program or subcommand name; anything else (a flag, path, URL, `user:pass`, `KEY=value`) may carry a secret. */
const COMMAND_WORD = /^[A-Za-z][A-Za-z0-9._-]*$/;

/**
 * The command's executable name only (`pnpm`, `git`, `curl`): no argument is ever published, since any positional
 * word may be a credential no secret pattern recognises. Leading `KEY=value` assignments and a `cd … &&` are skipped.
 */
function commandLabel(command: string): string {
  // Linear scan (a single regex for the `cd … &&` prefix backtracks quadratically on a long run of spaces).
  let rest = command;
  if (/^\s*cd\s/.test(command)) {
    const end = command.search(/[;&|]/);
    if (end >= 0 && command.startsWith('&&', end)) rest = command.slice(end + 2);
  }
  const words = rest.trim().split(/\s+/);
  let i = 0;
  while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]!)) i++;
  const first = words[i] ?? '';
  return COMMAND_WORD.test(first) ? first : '';
}

/** A URL's host only: its userinfo, path and query may carry credentials. */
function urlHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}

/**
 * What the call was about, from an allowlist: a Bash command's name (commandLabel), a URL's host, else a file path.
 * Search patterns, queries and free-text descriptions are never labels (an agent may grep for the very secret).
 */
function labelOf(input: Record<string, unknown> | undefined): string {
  if (input === undefined || input === null || typeof input !== 'object') return '';
  // Capped before any parsing, so the label work is bounded whatever the input size.
  const capped = (v: string, label: (s: string) => string): string => (v.length > LABEL_INPUT_MAX ? LONG_LABEL : label(v));
  if (typeof input.command === 'string') return capped(input.command, commandLabel);
  if (typeof input.url === 'string') return urlHost(input.url);
  for (const key of ['file_path', 'path']) {
    const v = input[key];
    if (typeof v === 'string') return v;
  }
  return '';
}

/**
 * Longest label (or tool name) masked at all: the pattern pass is superlinear on long input (a 2 MB command line
 * would stall the host), and cutting before the mask could split a secret out of its pattern's reach. Longer
 * input is withheld whole, as LONG_LABEL.
 */
const MASK_SCAN_MAX = 4000;
export const LONG_LABEL = '[long input withheld]';

/** Longest tool input a label is derived from; larger input is withheld whole (LONG_LABEL) before any parsing, bounding the work. */
const LABEL_INPUT_MAX = 100_000;

/** Largest JSON-encoded size (bytes) of a clipped label, so three of them stay well inside the metric line's ~1 KB budget. */
const LABEL_JSON_MAX = 280;

/**
 * Mask the whole text first (token shapes and, when known, the run's secret values), only then strip control
 * characters and clip: clipping before an exact-value mask would leave an unmatchable secret fragment. The
 * result is at most TRACE_LABEL_MAX chars and LABEL_JSON_MAX JSON bytes (escapes and multi-byte chars count).
 */
export function clipLabel(label: string, secretValues?: readonly string[], max: number = TRACE_LABEL_MAX): string {
  if (label.length > MASK_SCAN_MAX) return LONG_LABEL.slice(0, max);
  let out = redactForPublish(label, secretValues).replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, max);
  while (out !== '' && Buffer.byteLength(JSON.stringify(out)) > LABEL_JSON_MAX) out = out.slice(0, -1);
  return out;
}

/** In-memory form: the run's secret values (exact, before any pattern could alter them) and token shapes masked, never clipped (over MASK_SCAN_MAX: withheld). */
function maskLabel(label: string, secretValues?: readonly string[]): string {
  return label.length > MASK_SCAN_MAX ? LONG_LABEL : redactForPublish(label, secretValues);
}

/**
 * Derive the model/tool split from stream lines stamped with their host arrival time. The CLI emits
 * nothing while a tool runs, so time between a `tool_use` and its `tool_result` is tool time, and the
 * rest (result → next assistant line, or stream start → first line) is model time. Never throws.
 */
export function buildTrace(lines: ReadonlyArray<{ ts: number; line: string }>, startTs: number, secretValues?: readonly string[], endTs?: number): TraceResult | undefined {
  const trace = createTrace(startTs, secretValues);
  for (const { ts, line } of lines) trace.add(ts, line);
  return trace.finish(endTs);
}

type PendingCall = { tool: string; label: string; ts: number };

/** A `tool_result` block header at a given offset (either key order). */
const RESULT_AT = /\{(?:"type":"tool_result","tool_use_id":"([^"\\]*)"|"tool_use_id":"([^"\\]*)","type":"tool_result")/y;

/**
 * Offsets of the objects directly inside the top-level `message.content` array of a JSON line, found by one linear
 * structural scan (strings skipped, no values built), so a result-shaped object anywhere else never counts as a block.
 */
function* contentBlockOffsets(line: string): Generator<number> {
  const stack: { key: string | undefined; arr: boolean }[] = [];
  let key: string | undefined;
  let lastStr: string | undefined;
  let strStart = -1;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (strStart >= 0) {
      if (c === '\\') i++;
      else if (c === '"') {
        // Only short strings can be the keys checked below.
        lastStr = i - strStart <= 16 ? line.slice(strStart, i) : '';
        strStart = -1;
      }
      continue;
    }
    if (c === '"') strStart = i + 1;
    else if (c === ':') key = lastStr;
    else if (c === ',') key = undefined;
    else if (c === '{' || c === '[') {
      const [, message, content] = stack;
      if (c === '{' && stack.length === 3 && message!.key === 'message' && !message!.arr && content!.key === 'content' && content!.arr) yield i;
      stack.push({ key, arr: c === '[' });
      key = undefined;
    } else if (c === '}' || c === ']') stack.pop();
  }
}

export function createTrace(startTs: number, secretValues?: readonly string[]) {
  let sawLine = false;
  const events: TraceEvent[] = [];
  const pending = new Map<string, PendingCall>();
  const slow: SlowStep[] = [];
  let modelMs = 0;
  let toolMs = 0;
  let toolCalls = 0;
  let toolErrors = 0;
  let truncated = false;
  let prev = startTs;
  const push = (e: TraceEvent): void => {
    if (events.length >= TRACE_EVENT_CAP) truncated = true;
    else events.push(e);
  };

  function recordStep(call: PendingCall, endTs: number): SlowStep {
    const step = { tool: call.tool, label: call.label, ms: Math.max(0, endTs - call.ts) };
    if (slow.length < SLOWEST_N || step.ms > slow[slow.length - 1]!.ms) {
      slow.push(step);
      slow.sort((a, b) => b.ms - a.ms);
      if (slow.length > SLOWEST_N) slow.pop();
    }
    return step;
  }

  /** Returns whether any tool is still running after this line. */
  function add(ts: number, line: string): boolean {
    sawLine = true;
    const gap = Math.max(0, ts - prev);
    const toolRunning = pending.size > 0;
    const open = (b: Block, i: number): void => {
      if (b.type !== 'tool_use') return;
      // Counted at the start: a stream cut before the result still made the call.
      toolCalls += 1;
      // Open calls are capped: a stream of starts without results cannot grow the map without bound.
      if (pending.size >= TRACE_PENDING_CAP) {
        truncated = true;
        return;
      }
      pending.set(typeof b.id === 'string' ? b.id : `#${ts}:${i}`, {
        tool: typeof b.name === 'string' ? maskLabel(b.name, secretValues) : '?',
        label: maskLabel(labelOf(b.input), secretValues),
        ts,
      });
    };
    const close = (b: Block): void => {
      if (b.type !== 'tool_result' || typeof b.tool_use_id !== 'string') return;
      const call = pending.get(b.tool_use_id);
      if (call === undefined) return;
      pending.delete(b.tool_use_id);
      const step = recordStep(call, ts);
      if (b.is_error === true) toolErrors += 1;
      push({ kind: 'tool', at: call.ts - startTs, ...step, ...(b.is_error === true ? { error: true as const } : {}) });
    };
    if (line.length > MAX_PARSE_BYTES) {
      // Not parsed, so a huge line cannot delay the watchdog. A scan for the event type and tool ids still opens a
      // large call (a big `Write`) and closes one of several parallel calls by id, one match at a time. JSON escapes
      // quotes inside strings, so these patterns only match structural keys; a result counts only as a direct block
      // of `message.content` of type `tool_result`. Any other oversized line leaves the open calls open.
      truncated = true;
      const type = /"type":"(\w+)"/.exec(line.slice(0, 256))?.[1];
      let i = 0;
      if (type === 'assistant') {
        for (const m of line.matchAll(/\{"type":"tool_use","id":"([^"\\]*)","name":"([^"\\]*)"/g)) open({ type: 'tool_use', id: m[1]!, name: m[2]! }, i++);
      } else if (type === 'user') {
        for (const at of contentBlockOffsets(line)) {
          if (pending.size === 0) break;
          RESULT_AT.lastIndex = at;
          const m = RESULT_AT.exec(line);
          if (m !== null) close({ type: 'tool_result', tool_use_id: m[1] ?? m[2]! });
        }
      }
    } else {
      let blocks: Block[] = [];
      let type: unknown;
      try {
        const msg = JSON.parse(line) as { type?: unknown; message?: { content?: unknown } };
        type = msg?.type;
        if (Array.isArray(msg?.message?.content)) blocks = (msg.message.content as unknown[]).filter((b): b is Block => typeof b === 'object' && b !== null);
      } catch {
        // non-JSON diagnostic line: its gap is still counted
      }
      if (type === 'assistant') blocks.forEach(open);
      if (type === 'user') blocks.forEach(close);
    }
    if (gap > 0) {
      if (toolRunning) toolMs += gap;
      else {
        modelMs += gap;
        push({ kind: 'model', at: prev - startTs, ms: gap });
      }
    }
    prev = ts;
    return pending.size > 0;
  }

  function finish(endTs?: number): TraceResult | undefined {
    if (!sawLine) return undefined;
    // `endTs`: the stream was cut (idle watchdog) while calls were still open. They ran at least until then, so each
    // counts as a slow call up to the cut (labels and names follow the usual withheld rules when published).
    let stalledTool: SlowStep | undefined;
    if (endTs !== undefined && pending.size > 0) {
      toolMs += Math.max(0, endTs - prev);
      for (const call of pending.values()) {
        const step = recordStep(call, endTs);
        stalledTool ??= step;
      }
      prev = Math.max(prev, endTs);
    }
    return {
      trace: { events, totalMs: prev - startTs, truncated },
      timing: { modelMs, toolMs, toolCalls, toolErrors, slowest: slow, ...(stalledTool && { stalledTool }) },
    };
  }
  return { add, finish };
}

/** Sum two attempts' aggregates (a resumed/repaired stage); either side may be absent. */
export function mergeTiming(a: StageTiming, b: StageTiming): StageTiming {
  const sum = (x?: number, y?: number): number | undefined => (x === undefined && y === undefined ? undefined : (x ?? 0) + (y ?? 0));
  const slowest = [...(a.slowest ?? []), ...(b.slowest ?? [])].sort((p, q) => q.ms - p.ms).slice(0, SLOWEST_N);
  const stalledTool = b.stalledTool ?? a.stalledTool;
  const fields = { modelMs: sum(a.modelMs, b.modelMs), toolMs: sum(a.toolMs, b.toolMs), toolCalls: sum(a.toolCalls, b.toolCalls), toolErrors: sum(a.toolErrors, b.toolErrors) };
  return {
    ...(stalledTool && { stalledTool }),
    ...Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined)),
    ...(slowest.length > 0 || a.slowest !== undefined || b.slowest !== undefined ? { slowest } : {}),
  };
}

/** The metric line's growth budget for the whole serialised timing payload (UTF-8 bytes). */
export const TIMING_JSON_MAX = 1024;

const timingBytes = (t: StageTiming): number =>
  Buffer.byteLength(JSON.stringify({ modelMs: t.modelMs, toolMs: t.toolMs, toolCalls: t.toolCalls, toolErrors: t.toolErrors, slowest: t.slowest, stalledTool: t.stalledTool }));

/** Halve the longest label until the serialised timing fits TIMING_JSON_MAX; with every label gone, drop the tool names too. */
function fitTiming(t: StageTiming, slowest: SlowStep[]): SlowStep[] {
  let out = slowest;
  while (timingBytes({ ...t, slowest: out }) > TIMING_JSON_MAX) {
    const i = out.reduce((best, s, j) => (s.label.length > out[best]!.label.length ? j : best), 0);
    if (out[i]!.label === '') return out.map((s) => ({ ...s, tool: '' }));
    const chars = [...out[i]!.label];
    out = out.map((s, j) => (j === i ? { ...s, label: chars.slice(0, Math.floor(chars.length / 2)).join('') } : s));
  }
  return out;
}

/**
 * Mask (with the run's secret values) then clip a timing aggregate's labels, at record/metric write time, within
 * TIMING_JSON_MAX. `withheld` (the stage's diff is withheld): blank labels and arbitrary tool names.
 */
export function redactTiming<T extends StageTiming>(t: T, secretValues?: readonly string[], withheld = false): T {
  const clean = (s: SlowStep): SlowStep => ({
    tool: clipLabel(s.tool, secretValues, 40),
    label: withheld ? '' : clipLabel(s.label, secretValues),
    ms: s.ms,
  });
  const out = { ...t };
  if (t.stalledTool) {
    const step = clean(t.stalledTool);
    // Unscanned revisions may identify a built-in operation or a bundled MCP tool, never arbitrary provider text.
    if (withheld && !/^(Bash|Read|Write|Edit|Glob|Grep|Skill|Agent|WebFetch|WebSearch)$/.test(step.tool) && !MCP_TOOL_NAMES.includes(step.tool)) step.tool = '';
    out.stalledTool = step;
  }
  if (t.slowest) out.slowest = withheld
    ? t.slowest.map((s) => ({ tool: '', label: '', ms: s.ms }))
    : fitTiming(out, t.slowest.map(clean));
  return out;
}

/** The timing fields of an untrusted metric line (the metrics branch): finite non-negative numbers, at most three text steps. */
export function parseTiming(line: { [K in keyof StageTiming]?: unknown }): StageTiming {
  const ms = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
  const out: StageTiming = {};
  for (const key of ['modelMs', 'toolMs', 'toolCalls', 'toolErrors'] as const) if (ms(line[key])) out[key] = line[key];
  const parseStep = (s: unknown): SlowStep[] => {
    const x = s as Partial<SlowStep> | null;
    return typeof x === 'object' && x !== null && typeof x.tool === 'string' && typeof x.label === 'string' && ms(x.ms)
      ? [{ tool: x.tool.slice(0, 40), label: x.label.slice(0, TRACE_LABEL_MAX), ms: x.ms }]
      : [];
  };
  if (Array.isArray(line.slowest)) out.slowest = line.slowest.flatMap(parseStep).slice(0, SLOWEST_N);
  const [stalled] = parseStep(line.stalledTool);
  if (stalled) out.stalledTool = stalled;
  return out;
}

/** `model 12.0s · tool 20.0s (5 calls, 1 failed)` plus the slowest steps; undefined when no timing was recorded. */
export function describeTiming(t: StageTiming): string | undefined {
  if (t.modelMs === undefined && t.toolMs === undefined) return undefined;
  const s = (ms: number | undefined): string => `${((ms ?? 0) / 1000).toFixed(1)}s`;
  const calls = t.toolCalls ?? 0;
  const failed = t.toolErrors ?? 0;
  return `model ${s(t.modelMs)} · tool ${s(t.toolMs)} (${calls} call${calls === 1 ? '' : 's'}${failed > 0 ? `, ${failed} failed` : ''})`;
}
