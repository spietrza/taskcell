import { describe, it, expect } from 'vitest';
import { assignmentReport } from './assignment-stats.js';

const text = [
  '{"evt":"assigned","ts":"2026-06-01T10:00:00Z","taskId":"o/r#1","issue":"1","trigger":"ready for agent"}',
  '{"evt":"assigned","ts":"2026-06-02T10:00:00Z","taskId":"o/r#2"}',
  '{"evt":"assignment_stopped","ts":"2026-06-02T10:01:00Z","taskId":"o/r#2","reason":"triage needs info"}',
  '{"evt":"run_complete","ts":"2026-06-02T10:01:00Z","taskId":"o/r#1"}',
  'not json',
].join('\n');

describe('assignment stats', () => {
  it('counts assigned and stopped runs per reason and week', () => {
    const stats = assignmentReport(text);
    expect(stats).toEqual({
      assigned: 2,
      stopped: 1,
      byReason: [{ reason: 'triage needs info', runs: 1 }],
      weeks: [{ week: '2026-06-01', assigned: 2, stopped: 1 }],
    });
  });

  it('keeps only the window', () => {
    const now = Date.parse('2026-06-02T12:00:00Z');
    expect(assignmentReport(text, 86_400_000, now).assigned).toBe(1);
  });
});
