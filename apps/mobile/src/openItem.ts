import { useEffect, useRef, useState } from 'react';
import type { Card } from './board';
import type { Credentials } from './credentials';
import type { RunRow } from './runs';

// The row or card a list screen just opened, keyed by id: a pushed detail route carries only the id, and resolves it here
// (the list's own already-validated data), never from the URL and never by another hub read. Each snapshot belongs to
// the session that opened it: another session (or none) never sees it, and a credential change drops them all.
interface Snapshot<T> {
  session: string;
  item: T;
}
const runs = new Map<string, Snapshot<RunRow>>();
const cards = new Map<string, Snapshot<Card>>();
let current: string | null = null;
const listeners = new Set<() => void>();

const sessionOf = (credentials: Credentials): string => `${credentials.kind}|${credentials.url}|${credentials.token}`;

/** Drops every snapshot when the signed-in session changes (SessionProvider calls it on each credential change). */
export function switchSession(credentials: Credentials | null): void {
  const next = credentials ? sessionOf(credentials) : null;
  if (next === current) return;
  current = next;
  runs.clear();
  cards.clear();
}

const open = <T extends { id: string }>(map: Map<string, Snapshot<T>>, item: T, credentials: Credentials): string => {
  switchSession(credentials);
  map.set(item.id, { session: sessionOf(credentials), item });
  return item.id;
};
export const openRun = (row: RunRow, credentials: Credentials): string => open(runs, row, credentials);
export const openCard = (card: Card, credentials: Credentials): string => open(cards, card, credentials);

/** The board's newest read: each opened card of this session follows its card by id, so hub updates show while it is open. */
export function followCards(list: readonly Card[], credentials: Credentials): void {
  const session = sessionOf(credentials);
  let changed = false;
  // As on the inline detail before: a read without the open card closes it (the hub removed it from the board).
  const present = new Set(list.map((c) => c.id));
  for (const [id, opened] of cards) {
    if (opened.session === session && !present.has(id)) {
      cards.delete(id);
      changed = true;
    }
  }
  for (const card of list) {
    const opened = cards.get(card.id);
    if (opened === undefined || opened.session !== session || opened.item === card) continue;
    cards.set(card.id, { session, item: card });
    changed = true;
  }
  if (changed) listeners.forEach((l) => l());
}

/** The snapshot a detail route shows, for this session only; released when the route goes away. */
function useOpened<T>(map: Map<string, Snapshot<T>>, id: string | undefined, credentials: Credentials | null): T | undefined {
  // Kept in state so a re-render after the release still shows it; the session check still applies on every render.
  const [snapshot, setSnapshot] = useState(() => (id === undefined ? undefined : map.get(id)));
  const shown = useRef(snapshot);
  shown.current = snapshot;
  useEffect(() => {
    if (id === undefined) return;
    // The list's next read of the same session replaces the shown snapshot.
    const follow = (): void => {
      const next = map.get(id);
      if (!shown.current) return;
      if (next === undefined) setSnapshot(undefined);
      else if (next.session === shown.current.session) setSnapshot(next);
    };
    listeners.add(follow);
    follow();
    return () => {
      listeners.delete(follow);
      if (map.get(id) === shown.current) map.delete(id);
    };
  }, [map, id]);
  return snapshot && credentials && snapshot.session === sessionOf(credentials) ? snapshot.item : undefined;
}
export const useOpenedRun = (id: string | undefined, credentials: Credentials | null): RunRow | undefined => useOpened(runs, id, credentials);
export const useOpenedCard = (id: string | undefined, credentials: Credentials | null): Card | undefined => useOpened(cards, id, credentials);
