import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { addEgressHost, describeEgressHosts, egressHostError, parseEgressHost, parseEgressReport, projectEgressHosts, recordEgressUse, removeEgressHost } from './egress-hosts.js';

const repo = (): Promise<string> => mkdtemp(join(tmpdir(), 'egress-hosts-'));

describe('egressHostError', () => {
  test.each(['mirror.example.com', 'Docs.Example.COM', '203.0.113.9'])('accepts %s', (h) => {
    expect(egressHostError(h)).toBeUndefined();
  });
  test.each([
    '*.example.com', 'user:pw@example.com', 'https://example.com', 'example.com/path', 'example.com?x=1', 'example.com:8080',
    'localhost', '127.0.0.1', '10.0.0.5', '192.168.1.1', '169.254.169.254', '::1', '[::1]', '2130706433', '0x7f.1', '', '  ', 'a b.com', '-bad.example.com',
  ])('refuses %j', (h) => {
    expect(egressHostError(h)).toBeDefined();
  });
  test('normalises case and whitespace', () => {
    expect(parseEgressHost('  Mirror.Example.com ')).toEqual({ host: 'mirror.example.com' });
    expect(parseEgressHost(7)).toHaveProperty('error');
  });
});

describe('project egress store', () => {
  test('a copy committed to git is not honoured', async () => {
    const { execa } = await import('execa');
    const r = await repo();
    await execa('git', ['init', '-q'], { cwd: r });
    await addEgressHost(r, 'mirror.example.com', 'o');
    expect(await projectEgressHosts(r)).toEqual(['mirror.example.com']);
    await execa('git', ['add', '-f', '.taskcell/egress-hosts.json'], { cwd: r });
    expect(await projectEgressHosts(r)).toEqual([]);
  });

  test('a host is scoped to the project it was added to', async () => {
    const a = await repo();
    const b = await repo();
    await addEgressHost(a, 'mirror.example.com', 'owner@x.test');
    await addEgressHost(a, 'mirror.example.com', 'owner@x.test');
    expect(await projectEgressHosts(a)).toEqual(['mirror.example.com']);
    expect(await projectEgressHosts(b)).toEqual([]);
  });

  test('flags a host unused after the period and only a human removal drops it', async () => {
    const r = await repo();
    const t0 = new Date('2026-01-01T00:00:00Z');
    await addEgressHost(r, 'mirror.example.com', 'o', t0);
    const later = new Date('2026-02-15T00:00:00Z');
    expect((await describeEgressHosts(r, 30, new Date('2026-01-20T00:00:00Z'))).hosts[0]?.unused).toBe(false);
    expect((await describeEgressHosts(r, 30, later)).hosts[0]?.unused).toBe(true);
    // A run using a subdomain refreshes the entry.
    await recordEgressUse(r, { refused: [], used: ['cdn.mirror.example.com'] }, new Date('2026-02-10T00:00:00Z'));
    expect((await describeEgressHosts(r, 30, later)).hosts[0]).toMatchObject({ unused: false, lastUsed: '2026-02-10T00:00:00.000Z' });
    // Flagging alone never removes.
    expect(await projectEgressHosts(r)).toEqual(['mirror.example.com']);
    await removeEgressHost(r, 'mirror.example.com');
    expect(await projectEgressHosts(r)).toEqual([]);
  });

  test('a hand-edited file with an invalid host is not honoured', async () => {
    const r = await repo();
    await addEgressHost(r, 'ok.example.com', 'o');
    const { writeFile } = await import('node:fs/promises');
    const file = join(r, '.taskcell', 'egress-hosts.json');
    const store = JSON.parse(await readFile(file, 'utf8')) as { hosts: unknown[] };
    store.hosts.push({ host: '*.evil.com', addedAt: 'x', addedBy: 'x' }, { host: '10.0.0.1', addedAt: 'x', addedBy: 'x' });
    await writeFile(file, JSON.stringify(store));
    expect(await projectEgressHosts(r)).toEqual(['ok.example.com']);
  });
});

test('parseEgressReport keeps only well-formed host:port entries', () => {
  const text = JSON.stringify({ refused: [{ host: 'a.example.com', port: 443, count: 2 }, { host: 'a/b?c', port: 443, count: 1 }, { host: 'x.com', port: 'q', count: 1 }], used: ['ok.com', 5, 'bad host'] });
  expect(parseEgressReport(text)).toEqual({ refused: [{ host: 'a.example.com', port: 443, count: 2 }], used: ['ok.com'] });
  expect(parseEgressReport('nope')).toEqual({ refused: [], used: [] });
});
