import { expect, test } from 'vitest';
import { accountRows, aggregate, clock, ringLabel, windowText } from './planUsage';
import { demoAccounts } from './dev/demoData';
import type { CredentialAccountView } from './wire';

const NOW = Date.parse('2026-07-06T15:00:00Z');
const iso = (min: number): string => new Date(NOW + min * 60_000).toISOString();
const acct = (id: string, over: Partial<CredentialAccountView> = {}): CredentialAccountView => ({ id, provider: 'claude', name: id, type: 'subscription', enabled: true, ...over });
const live = (pct: number, resetMin = 60) => ({ pct, resetsAt: iso(resetMin), observedAt: iso(-5) });
const row = (a: CredentialAccountView, cap?: number, others: CredentialAccountView[] = []) => accountRows([a, ...others], cap, NOW)[0]!;

test('only enabled subscription accounts get a row', () => {
  const rows = accountRows([acct('a'), acct('k', { type: 'api-key' }), acct('d', { enabled: false })], undefined, NOW);
  expect(rows.map((r) => r.id)).toEqual(['a']);
});

test('never observed is "no data yet", not 0%', () => {
  const r = row(acct('a'));
  expect(r.pct).toBeUndefined();
  expect(windowText(r.windows.five_hour, NOW)).toBe('no data yet');
  expect(ringLabel(r, 'five_hour', NOW)).toMatch(/no data yet/);
});

test('an observation past its reset reads 0% and "reset"', () => {
  const r = row(acct('a', { usage: { five_hour: { pct: 97, resetsAt: iso(-1), observedAt: iso(-200) } } }));
  expect(r.pct).toBe(0);
  expect(windowText(r.windows.five_hour, NOW)).toBe('0%, reset');
  expect(r.tone).toBe('neutral');
});

test('a live window shows pct and reset time, and names the ring', () => {
  const r = row(acct('seba', { usage: { five_hour: live(73) } }));
  expect(ringLabel(r, 'five_hour', NOW)).toBe(`Claude, seba: 73% of 5-hour window, resets ${clock(NOW + 60 * 60_000, NOW)}`);
});

test('tone: neutral under 80% with no cap, warning at the threshold', () => {
  expect(row(acct('a', { usage: { five_hour: live(79) } })).tone).toBe('neutral');
  expect(row(acct('a', { usage: { five_hour: live(80) } })).tone).toBe('warning');
});

test('tone follows the user cap when set, and the weekly window counts', () => {
  expect(row(acct('a', { usage: { five_hour: live(60) } }), 50).tone).toBe('warning');
  expect(row(acct('a', { usage: { five_hour: live(60) } }), 90).tone).toBe('neutral');
  expect(row(acct('a', { usage: { five_hour: live(10), weekly: live(95) } })).tone).toBe('warning');
});

test('cooling is warning while another account of the provider is free, destructive when all are cooling', () => {
  const cooling = acct('c', { coolingUntil: iso(30) });
  expect(row(cooling, undefined, [acct('free')]).tone).toBe('warning');
  expect(row(cooling, undefined, [acct('c2', { coolingUntil: iso(90) })]).tone).toBe('destructive');
  // another provider's free account does not rescue it
  expect(row(cooling, undefined, [acct('x', { provider: 'codex' })]).tone).toBe('destructive');
  // an expired cooling mark is not cooling
  expect(row(acct('e', { coolingUntil: iso(-1) })).tone).toBe('neutral');
});

test('aggregate is the highest usage', () => {
  const rows = accountRows([acct('a', { usage: { five_hour: live(20) } }), acct('b', { usage: { five_hour: live(70) } }), acct('c')], undefined, NOW);
  expect(aggregate(rows)?.id).toBe('b');
});

test('demo fixtures cover every state', () => {
  const rows = accountRows(demoAccounts(NOW), 90, NOW);
  const tones = new Set(rows.map((r) => r.tone));
  expect(tones).toEqual(new Set(['neutral', 'warning', 'destructive']));
  expect(rows.some((r) => r.pct === undefined)).toBe(true);
  expect(rows.some((r) => r.windows.five_hour.kind === 'reset')).toBe(true);
  expect(rows.some((r) => r.windows.weekly.kind === 'live')).toBe(true);
  expect(rows.some((r) => r.coolingUntil !== undefined)).toBe(true);
});

test('a free API-key account keeps the provider out of destructive', () => {
  const cooling = acct('c', { coolingUntil: iso(30) });
  const key = acct('k', { type: 'api-key' });
  expect(row(cooling, undefined, [key]).tone).toBe('warning');
  expect(row(cooling, undefined, [acct('g', { type: 'auth-token' })]).tone).toBe('destructive');
});
