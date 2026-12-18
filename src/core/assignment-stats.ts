import { weekOf } from './conflict-stats.js';
import { parseJsonlLines } from './stats.js';

/** One `assigned` line: the factory took an issue on (see persistAssigned). */
export interface AssignedEvent {
  ts: string;
  taskId: string;
  issue?: string;
  trigger?: string;
}

/** One `assignment_stopped` line: that run ended before the implementer started, and why. */
export interface AssignmentStoppedEvent {
  ts: string;
  taskId: string;
  reason: string;
}

export interface AssignmentWeek {
  /** ISO date (UTC) of the Monday the week starts on. */
  week: string;
  assigned: number;
  stopped: number;
}

export interface AssignmentStats {
  assigned: number;
  /** Assigned runs that ended before the implementer. */
  stopped: number;
  byReason: Array<{ reason: string; runs: number }>;
  weeks: AssignmentWeek[];
}

/** Assigned tasks and early stops, in total, per stop reason and per week. `windowMs` keeps only lines at or after `now - windowMs`. */
export function aggregateAssignments(
  assigned: readonly AssignedEvent[],
  stops: readonly AssignmentStoppedEvent[],
  windowMs?: number,
  now: number = Date.now(),
): AssignmentStats {
  const inWindow = (e: { ts: string }): boolean => windowMs === undefined || Date.parse(e.ts) >= now - windowMs;
  const weeks = new Map<string, AssignmentWeek>();
  const week = (ts: string): AssignmentWeek => {
    const key = weekOf(ts);
    const w = weeks.get(key) ?? { week: key, assigned: 0, stopped: 0 };
    weeks.set(key, w);
    return w;
  };
  const reasons = new Map<string, number>();
  const a = assigned.filter(inWindow);
  const s = stops.filter(inWindow);
  for (const e of a) week(e.ts).assigned += 1;
  for (const e of s) {
    week(e.ts).stopped += 1;
    reasons.set(e.reason, (reasons.get(e.reason) ?? 0) + 1);
  }
  return {
    assigned: a.length,
    stopped: s.length,
    byReason: [...reasons.entries()].map(([reason, runs]) => ({ reason, runs })).sort((x, y) => y.runs - x.runs || x.reason.localeCompare(y.reason)),
    weeks: [...weeks.values()].sort((x, y) => x.week.localeCompare(y.week)),
  };
}

/** The assignment rollup of metrics.jsonl `text`, parsed in one pass. */
export function assignmentReport(text: string, windowMs?: number, now?: number): AssignmentStats {
  const lines = parseJsonlLines(text);
  const assigned: AssignedEvent[] = [];
  const stops: AssignmentStoppedEvent[] = [];
  for (const p of lines) {
    if (typeof p.ts !== 'string' || typeof p.taskId !== 'string') continue;
    if (p.evt === 'assigned') assigned.push({ ts: p.ts, taskId: p.taskId, ...(typeof p.issue === 'string' ? { issue: p.issue } : {}), ...(typeof p.trigger === 'string' ? { trigger: p.trigger } : {}) });
    else if (p.evt === 'assignment_stopped' && typeof p.reason === 'string') stops.push({ ts: p.ts, taskId: p.taskId, reason: p.reason });
  }
  return aggregateAssignments(assigned, stops, windowMs, now);
}
