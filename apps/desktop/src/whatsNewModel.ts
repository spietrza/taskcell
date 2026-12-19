/** "What's new": the release notes of the current and previous versions, parsed from the bundled CHANGELOG.md. */

export interface ReleaseNotes {
  version: string;
  date: string;
  entries: string[];
  /** The GitHub release page. */
  url: string;
}

export const MAX_ENTRIES = 6;
export const MAX_VERSIONS = 3;

const HEADING = /^## \[([^\]]+)\]\(([^)]*)\) \((\d{4}-\d{2}-\d{2})\)/;
const REF = /^(?:[\w.-]+\/[\w.-]+)?#\d+$|^[0-9a-f]{7,40}$/;

/** One changelog bullet as a plain line: links keep their text, trailing (issue)/(commit) references and the bold scope markers go. */
export function cleanEntry(line: string): string {
  let s = line.replace(/^\*\s+/, '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/\*\*/g, '');
  for (;;) {
    const m = /\s*\(([^()]*)\)\s*$/.exec(s);
    if (!m || !REF.test(m[1]!)) break;
    s = s.slice(0, m.index);
  }
  return s.trim();
}

/** Every release in the changelog, each with up to `MAX_ENTRIES` entries: features first, then fixes. Other sections are left out. */
export function parseChangelog(md: string): ReleaseNotes[] {
  const out: ReleaseNotes[] = [];
  let cur: { notes: ReleaseNotes; features: string[]; fixes: string[] } | undefined;
  let section: 'features' | 'fixes' | undefined;
  const flush = (): void => {
    if (cur) cur.notes.entries = [...cur.features, ...cur.fixes].slice(0, MAX_ENTRIES);
  };
  for (const line of md.split('\n')) {
    const h = HEADING.exec(line);
    if (h) {
      flush();
      const base = h[2]!.replace(/\/compare\/.*$/, '');
      const notes: ReleaseNotes = { version: h[1]!, date: h[3]!, entries: [], url: `${base}/releases/tag/v${h[1]}` };
      out.push(notes);
      cur = { notes, features: [], fixes: [] };
      section = undefined;
    } else if (line.startsWith('### ')) {
      section = line === '### Features' ? 'features' : line === '### Bug Fixes' ? 'fixes' : undefined;
    } else if (cur && section && line.startsWith('* ')) {
      const e = cleanEntry(line);
      if (e) cur[section].push(e);
    }
  }
  flush();
  return out;
}

/** The notes to show for `version`: it and the two before it; when the changelog has no such version, the newest three. */
export function notesFor(all: ReleaseNotes[], version: string): ReleaseNotes[] {
  const start = Math.max(all.findIndex((n) => n.version === version), 0);
  return all.slice(start, start + MAX_VERSIONS);
}

export const OPEN_EVENT = 'taskcell:whats-new';

/**
 * What the app remembers: the last version whose notes were offered and whether to open them after updates. The desktop
 * shell keeps it in a file (src-tauri/src/lib.rs) because the local hub's port, hence the page's origin and its localStorage,
 * changes on every launch. "Don't show after updates" is on by default, so `afterUpdate` is opt-in.
 */
export interface Prefs {
  seen?: string;
  afterUpdate: boolean;
}

export const DEFAULT_PREFS: Prefs = { afterUpdate: false };

/** The stored value is a hand-editable file: anything unexpected falls back to the default. */
export function readPrefs(raw: unknown): Prefs {
  const o = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
  return { ...(typeof o.seen === 'string' ? { seen: o.seen } : {}), afterUpdate: o.afterUpdate === true };
}

/** Once per version: the first launch of `version` opens the dialog (when opted in) and records it; later launches do not. */
export function nextOpen(prefs: Prefs, version: string): { open: boolean; prefs: Prefs } {
  if (prefs.seen === version) return { open: false, prefs };
  return { open: prefs.afterUpdate, prefs: { ...prefs, seen: version } };
}

const majorMinor = (v: string): string => v.split('.').slice(0, 2).join('.');

/** True when the app and the hub differ in major or minor version. */
export const versionsDiffer = (app: string, hub: string): boolean => majorMinor(app) !== majorMinor(hub);
