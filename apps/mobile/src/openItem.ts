import type { Card } from './board';
import type { RunRow } from './runs';

// The row or card a list screen just opened, keyed by id: a pushed detail route carries only the id, and resolves it here
// (the list's own already-validated data), never from the URL and never by another hub read.
const runs = new Map<string, RunRow>();
const cards = new Map<string, Card>();

export const openRun = (row: RunRow): string => (runs.set(row.id, row), row.id);
export const openCard = (card: Card): string => (cards.set(card.id, card), card.id);
export const openedRun = (id: string | undefined): RunRow | undefined => (id === undefined ? undefined : runs.get(id));
export const openedCard = (id: string | undefined): Card | undefined => (id === undefined ? undefined : cards.get(id));
