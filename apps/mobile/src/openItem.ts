import { useEffect, useState } from 'react';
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

/** The snapshot a detail route shows, for this session only; released when the route goes away. */
function useOpened<T>(map: Map<string, Snapshot<T>>, id: string | undefined, credentials: Credentials | null): T | undefined {
  // Kept in state so a re-render after the release still shows it; the session check still applies on every render.
  const [snapshot] = useState(() => (id === undefined ? undefined : map.get(id)));
  useEffect(
    () => () => {
      if (id !== undefined && map.get(id) === snapshot) map.delete(id);
    },
    [map, id, snapshot],
  );
  return snapshot && credentials && snapshot.session === sessionOf(credentials) ? snapshot.item : undefined;
}
export const useOpenedRun = (id: string | undefined, credentials: Credentials | null): RunRow | undefined => useOpened(runs, id, credentials);
export const useOpenedCard = (id: string | undefined, credentials: Credentials | null): Card | undefined => useOpened(cards, id, credentials);
