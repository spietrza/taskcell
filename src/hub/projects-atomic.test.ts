import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

const renames: [string, string][] = [];
vi.mock('node:fs/promises', async (orig) => {
  const actual = await orig<typeof import('node:fs/promises')>();
  return { ...actual, rename: async (from: string, to: string) => { renames.push([from, to]); return actual.rename(from, to); } };
});

const { savePaths } = await import('./projects.js');

describe('savePaths', () => {
  it('writes a tmp file and renames it over projects.json', async () => {
    const cfg = await mkdtemp(join(tmpdir(), 'vanguard-hub-projects-atomic-'));
    await savePaths(cfg, ['/a']);
    expect(renames).toHaveLength(1);
    expect(renames[0]![0]).toMatch(/projects\.json\..+\.tmp$/);
    expect(renames[0]![1]).toBe(join(cfg, 'projects.json'));
    expect(JSON.parse(await readFile(join(cfg, 'projects.json'), 'utf8'))).toEqual(['/a']);
  });
});
