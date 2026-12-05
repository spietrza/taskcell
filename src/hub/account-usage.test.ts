import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { createAccountUsageStore, withAccountUsage } from './account-usage.js';
import { parseClaudeUtilization, parseCodexWindows, recordUtilization, resetUtilization, withUtilizationObserver } from '../core/usage-cap.js';

const now = new Date('2026-07-06T15:00:00Z');

test('stores per account and window, survives a restart', async () => {
  const file = join(await mkdtemp(join(tmpdir(), 'usage-')), 'account-usage.json');
  const store = createAccountUsageStore(file);
  store.record('a1', 'five_hour', { pct: 40, resetsAt: new Date(now.getTime() + 3_600_000), observedAt: now });
  store.record('a1', 'weekly', { pct: 10, observedAt: now });
  store.record('a2', 'five_hour', { pct: 90, observedAt: now });
  await store.flush();
  const again = createAccountUsageStore(file);
  expect((await again.usage('a1'))?.five_hour?.pct).toBe(40);
  expect((await again.usage('a1'))?.weekly?.pct).toBe(10);
  expect((await again.usage('a2'))?.five_hour?.pct).toBe(90);
  expect(await again.usage('a3')).toBeUndefined();
  expect(JSON.parse(await readFile(file, 'utf8'))).toHaveProperty('a2');
});

test('an observer wraps a run: values are bounded and keyed by window', async () => {
  resetUtilization();
  const seen: Array<[string, number, boolean]> = [];
  await withUtilizationObserver((w, o) => seen.push([w, o.pct, o.resetsAt !== undefined]), async () => {
    await Promise.resolve();
    recordUtilization('claude', { pct: 250, window: 'five_hour', resetsAt: new Date(now.getTime() + 30 * 86_400_000) }, now);
    recordUtilization('claude', { pct: Number.NaN, window: 'weekly' }, now);
    recordUtilization('claude', { pct: 5 }, now); // no window: cap state only
  });
  expect(seen).toEqual([['five_hour', 100, true]]);
  recordUtilization('claude', { pct: 1, window: 'weekly' }, now); // outside a run: no observer
  expect(seen).toHaveLength(1);
});

test('parsers name the window', () => {
  expect(parseClaudeUtilization({ type: 'rate_limit_event', rate_limit_info: { utilization: 0.5, rateLimitType: 'seven_day' } })?.window).toBe('weekly');
  expect(parseClaudeUtilization({ type: 'rate_limit_event', rate_limit_info: { utilization: 0.5, rateLimitType: 'five_hour' } })?.window).toBe('five_hour');
  const w = parseCodexWindows({ msg: { rate_limits: { primary: { used_percent: 30 }, secondary: { used_percent: 60 } } } });
  expect(w.map((u) => [u.window, u.pct])).toEqual([['five_hour', 30], ['weekly', 60]]);
});

test('run attribution: the account the attempt runs on gets the provider\'s observations; a fallback provider\'s are ignored', async () => {
  const file = join(await mkdtemp(join(tmpdir(), 'usage-')), 'account-usage.json');
  const store = createAccountUsageStore(file);
  const rotation = { provider: 'claude', recordUsage: (id: string, w: 'five_hour' | 'weekly', o: Parameters<typeof store.record>[2]) => store.record(id, w, o) };
  await withAccountUsage(rotation, 'acct-A', async () => {
    await Promise.resolve();
    recordUtilization('claude-code', { pct: 30, window: 'five_hour' }, now); // ClaudeCodeProvider's adapter name
    recordUtilization('codex', { pct: 77, window: 'five_hour' }, now); // fallback chain provider
  });
  await withAccountUsage(rotation, 'acct-B', async () => recordUtilization('claude-code', { pct: 55, window: 'weekly' }, now));
  await store.flush();
  expect((await store.usage('acct-A'))?.five_hour?.pct).toBe(30);
  expect((await store.usage('acct-A'))?.weekly).toBeUndefined();
  expect((await store.usage('acct-B'))?.weekly?.pct).toBe(55);
  expect((await store.usage('acct-B'))?.five_hour).toBeUndefined();
});

test('a repeat observation with the same value still moves observedAt', async () => {
  const store = createAccountUsageStore(join(await mkdtemp(join(tmpdir(), 'usage-')), 'u.json'));
  store.record('a', 'five_hour', { pct: 40, observedAt: now });
  store.record('a', 'five_hour', { pct: 40, observedAt: new Date(now.getTime() + 5_000) });
  await store.flush();
  expect((await store.usage('a'))?.five_hour?.observedAt).toBe(new Date(now.getTime() + 5_000).toISOString());
});

test('a repeat observation\'s observedAt survives a restart', async () => {
  const file = join(await mkdtemp(join(tmpdir(), 'usage-')), 'u.json');
  const store = createAccountUsageStore(file);
  store.record('a', 'five_hour', { pct: 40, observedAt: now });
  await store.flush();
  store.record('a', 'five_hour', { pct: 40, observedAt: new Date(now.getTime() + 5_000) });
  await store.flush();
  const again = createAccountUsageStore(file);
  expect((await again.usage('a'))?.five_hour?.observedAt).toBe(new Date(now.getTime() + 5_000).toISOString());
});
