import { describe, expect, it } from 'vitest';
import { cleanEntry, nextOpen, notesFor, parseChangelog, readPrefs, versionsDiffer } from './whatsNewModel';

const head = (v: string, d: string): string => `## [${v}](https://github.com/o/r/compare/v0...v${v}) (${d})\n\n`;
const feats = (n: number): string => `### Features\n\n${Array.from({ length: n }, (_, i) => `* feat ${i} ([#${i}](https://x/${i})) ([abc123${i}](https://x/c))`).join('\n')}\n\n`;
const md = `# Changelog\n\n${head('1.3.0', '2026-03-01')}${feats(5)}### Bug Fixes\n\n* **ui:** fix one ([#9](u)) ([abcdef1](u))\n* fix two\n\n### Documentation\n\n* docs\n\n${head('1.2.0', '2026-02-01')}${feats(1)}${head('1.1.0', '2026-01-01')}${feats(1)}${head('1.0.0', '2025-12-01')}${feats(1)}`;

describe('parseChangelog', () => {
  it('lists every release, features before fixes, at most 6 entries, no refs', () => {
    const r = parseChangelog(md);
    expect(r.map((n) => n.version)).toEqual(['1.3.0', '1.2.0', '1.1.0', '1.0.0']);
    expect(r[0]).toMatchObject({ date: '2026-03-01', url: 'https://github.com/o/r/releases/tag/v1.3.0' });
    expect(r[0]!.entries).toEqual(['feat 0', 'feat 1', 'feat 2', 'feat 3', 'feat 4', 'ui: fix one']);
  });
  it('cleans references and ignores docs', () => {
    expect(cleanEntry('* Review cap (spietrza/taskcell[#1785](u)) ([#1800](u)) ([a7a87fb](u))')).toBe('Review cap');
    expect(parseChangelog(md)[0]!.entries).not.toContain('docs');
  });
});

describe('notesFor', () => {
  const all = parseChangelog(md);
  it('is the current version and the two before it', () => {
    expect(notesFor(all, '1.3.0').map((n) => n.version)).toEqual(['1.3.0', '1.2.0', '1.1.0']);
    expect(notesFor(all, '1.2.0').map((n) => n.version)).toEqual(['1.2.0', '1.1.0', '1.0.0']);
  });
  it('is the newest three for a version not in the changelog', () => {
    expect(notesFor(all, '9.9.9').map((n) => n.version)).toEqual(['1.3.0', '1.2.0', '1.1.0']);
  });
});

describe('once per version', () => {
  it('opens on the first launch of a version only', () => {
    const first = nextOpen({ afterUpdate: true }, '1.0.0');
    expect(first).toEqual({ open: true, prefs: { seen: '1.0.0', afterUpdate: true } });
    expect(nextOpen(first.prefs, '1.0.0').open).toBe(false);
    expect(nextOpen(first.prefs, '1.1.0').open).toBe(true);
  });
  it('stays closed when the setting is off, but still records the version', () => {
    expect(nextOpen({ afterUpdate: false }, '1.0.0')).toEqual({ open: false, prefs: { seen: '1.0.0', afterUpdate: false } });
  });
  it('reads a stored file defensively', () => {
    expect(readPrefs(null)).toEqual({ afterUpdate: false });
    expect(readPrefs({ seen: 3, afterUpdate: 'yes' })).toEqual({ afterUpdate: false });
    expect(readPrefs({ seen: '1.0.0', afterUpdate: true })).toEqual({ seen: '1.0.0', afterUpdate: true });
  });
});

describe('versionsDiffer', () => {
  it('compares major and minor only', () => {
    expect(versionsDiffer('1.17.1', '1.17.9')).toBe(false);
    expect(versionsDiffer('1.17.1', '1.18.0')).toBe(true);
    expect(versionsDiffer('1.17.1', '2.17.1')).toBe(true);
  });
});
