import { useEffect, useMemo, useRef, useState } from 'react';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { getVersion } from '@tauri-apps/api/app';
import { listen } from '@tauri-apps/api/event';
import { Button, useFocusTrap } from '@/ui';
import { ExternalLink } from './components/ExternalLink';
import changelog from '../../../CHANGELOG.md?raw';
import { DEFAULT_PREFS, OPEN_EVENT, nextOpen, notesFor, parseChangelog, readPrefs, type Prefs, type ReleaseNotes } from './whatsNewModel';

/** The prefs the desktop shell keeps (src-tauri/src/lib.rs); rejects if the IPC call is denied or fails. */
const loadPrefs = async (): Promise<Prefs> => readPrefs(await invoke('whats_new_load'));

/** Best effort: a failed save only means the dialog may open again on the next launch. */
const savePrefs = (p: Prefs): void => void invoke('whats_new_save', { prefs: p }).catch(() => undefined);

/**
 * Owns the "What's new" dialog: opened from the app menu (Tauri event), from Settings (window event, which is
 * the only way in a browser) and, in the app, once on the first launch of a new version.
 */
export function WhatsNewHost() {
  const [open, setOpen] = useState(false);
  const [prefs, setPrefs] = useState<Prefs>(DEFAULT_PREFS);
  const [version, setVersion] = useState(__APP_VERSION__);
  const notes = useMemo(() => notesFor(parseChangelog(changelog), version), [version]);
  useEffect(() => {
    let alive = true;
    const show = (): void => setOpen(true);
    window.addEventListener(OPEN_EVENT, show);
    const un = isTauri() ? listen('whats-new', show) : undefined;
    if (isTauri()) {
      void (async () => {
        // The installed app's version (what About shows), not the one this UI bundle was built with.
        const v = await getVersion().catch(() => __APP_VERSION__);
        if (!alive) return;
        setVersion(v);
        // Unreadable prefs: no automatic opening and nothing saved over them; the menu still opens the dialog.
        const saved = await loadPrefs();
        if (!alive) return;
        const next = nextOpen(saved, v);
        setPrefs(next.prefs);
        if (next.prefs !== saved) savePrefs(next.prefs);
        if (next.open) setOpen(true);
      })().catch(() => undefined);
    }
    return () => {
      alive = false;
      window.removeEventListener(OPEN_EVENT, show);
      void un?.then((f) => f());
    };
  }, []);
  if (!open) return null;
  return (
    <WhatsNew
      notes={notes}
      {...(isTauri() ? { afterUpdate: prefs.afterUpdate } : {})}
      onAfterUpdate={(on) => {
        const next = { ...prefs, afterUpdate: on };
        setPrefs(next);
        savePrefs(next);
      }}
      onClose={() => setOpen(false)}
    />
  );
}

/** The current version's changes and the two before it, from the bundled CHANGELOG.md. `afterUpdate` backs the "Don't show after updates" checkbox, inverted (app only). */
export function WhatsNew({ notes, afterUpdate, onAfterUpdate, onClose }: { notes: ReleaseNotes[]; afterUpdate?: boolean; onAfterUpdate?: (on: boolean) => void; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useFocusTrap(ref);
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40">
      <div ref={ref} role="dialog" aria-modal="true" aria-labelledby="whats-new-title" tabIndex={-1} className="max-h-[90vh] w-[36rem] max-w-[95vw] space-y-3 overflow-y-auto rounded-lg border border-border bg-background p-4 shadow-lg outline-none">
        <h2 id="whats-new-title" className="text-sm font-medium">What's new</h2>
        {notes.length === 0 && <p className="text-sm text-muted-foreground">No release notes in this build.</p>}
        {notes.map((n) => (
          <section key={n.version} aria-label={`Version ${n.version}`} className="space-y-1">
            <h3 className="text-sm font-semibold">
              {n.version} <span className="font-normal text-muted-foreground">{n.date}</span>
            </h3>
            <ul className="list-disc space-y-0.5 pl-5 text-sm">
              {n.entries.map((e) => (
                <li key={e}>{e}</li>
              ))}
            </ul>
            {n === notes[0] && <ExternalLink href={n.url}>Full release notes</ExternalLink>}
          </section>
        ))}
        {afterUpdate !== undefined && (
          <label className="flex items-center gap-2 text-xs text-muted-foreground">
            <input type="checkbox" checked={!afterUpdate} onChange={(e) => onAfterUpdate?.(!e.target.checked)} />
            Don't show after updates
          </label>
        )}
        <div className="flex justify-end">
          <Button onClick={onClose}>Close</Button>
        </div>
      </div>
    </div>
  );
}
