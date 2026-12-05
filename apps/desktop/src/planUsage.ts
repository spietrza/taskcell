import type { AccountUsage, CredentialAccountView, WindowUsage } from './wire';

/** The default threshold for a warning when the user set no usage cap. */
export const DEFAULT_WARN_PCT = 80;

export type WindowKey = 'five_hour' | 'weekly';
export const WINDOW_LABEL: Record<WindowKey, string> = { five_hour: '5-hour', weekly: 'weekly' };
const PROVIDER_LABEL: Record<string, string> = { claude: 'Claude', codex: 'Codex' };
export const providerLabel = (provider: string): string => PROVIDER_LABEL[provider] ?? provider;

export type Tone = 'neutral' | 'warning' | 'destructive';

/** One window as shown: never seen, seen and its reset has passed, or a live percentage. */
export type WindowState =
  | { kind: 'none' }
  | { kind: 'reset'; observedAt: number }
  | { kind: 'live'; pct: number; resetsAt?: number; observedAt: number };

export function windowState(w: WindowUsage | undefined, now: number): WindowState {
  if (w === undefined) return { kind: 'none' };
  const observedAt = Date.parse(w.observedAt);
  const resetsAt = w.resetsAt === undefined ? undefined : Date.parse(w.resetsAt);
  if (resetsAt !== undefined && resetsAt <= now) return { kind: 'reset', observedAt };
  return { kind: 'live', pct: w.pct, ...(resetsAt !== undefined ? { resetsAt } : {}), observedAt };
}

/** The percentage a window shows: a reset window reads 0, a window never seen has none. */
export const windowPct = (s: WindowState): number | undefined => (s.kind === 'live' ? s.pct : s.kind === 'reset' ? 0 : undefined);

export interface AccountRow {
  id: string;
  provider: string;
  name: string;
  windows: Record<WindowKey, WindowState>;
  /** The highest percentage over the windows; undefined when never observed. */
  pct: number | undefined;
  /** When a run last reported either window. */
  seenAt?: number;
  coolingUntil?: number;
  tone: Tone;
}

/** The accounts that get a ring: enabled subscription accounts. */
export const ringAccounts = (accounts: readonly CredentialAccountView[]): CredentialAccountView[] => accounts.filter((a) => a.enabled && a.type === 'subscription');

const coolingAt = (a: CredentialAccountView, now: number): number | undefined => {
  const t = a.coolingUntil === undefined ? undefined : Date.parse(a.coolingUntil);
  return t !== undefined && t > now ? t : undefined;
};

/**
 * Per-account display rows. Tone: neutral below the usage cap (80% with none); `warning` at or above it and while
 * the account is cooling; `destructive` only when every account of its provider is cooling.
 */
export function accountRows(accounts: readonly CredentialAccountView[], capPct: number | undefined, now: number): AccountRow[] {
  const subs = ringAccounts(accounts);
  // The factory can start on any enabled account the pool may pick (API keys too, not gateway tokens), so all of those must be cooling.
  const usable = accounts.filter((a) => a.enabled && a.type !== 'auth-token');
  const allCooling = new Set(
    [...new Set(subs.map((a) => a.provider))].filter((p) => usable.filter((a) => a.provider === p).every((a) => coolingAt(a, now) !== undefined)),
  );
  const threshold = capPct ?? DEFAULT_WARN_PCT;
  return subs.map((a) => {
    const usage: AccountUsage = a.usage ?? {};
    const windows = { five_hour: windowState(usage.five_hour, now), weekly: windowState(usage.weekly, now) };
    const pcts = [windowPct(windows.five_hour), windowPct(windows.weekly)].filter((p): p is number => p !== undefined);
    const pct = pcts.length === 0 ? undefined : Math.max(...pcts);
    const cooling = coolingAt(a, now);
    const tone: Tone = allCooling.has(a.provider) ? 'destructive' : cooling !== undefined || (pct !== undefined && pct >= threshold) ? 'warning' : 'neutral';
    const seen = [windows.five_hour, windows.weekly].flatMap((w) => (w.kind === 'none' ? [] : [w.observedAt]));
    return { id: a.id, provider: a.provider, name: a.name, windows, pct, ...(seen.length > 0 ? { seenAt: Math.max(...seen) } : {}), ...(cooling !== undefined ? { coolingUntil: cooling } : {}), tone };
  });
}

const TONE_RANK: Record<Tone, number> = { neutral: 0, warning: 1, destructive: 2 };
/** The row the phone's single ring stands for: the highest usage (a worse tone breaks no ties: usage decides). */
export function aggregate(rows: readonly AccountRow[]): AccountRow | undefined {
  return rows.reduce<AccountRow | undefined>((best, r) => (best === undefined || (r.pct ?? -1) > (best.pct ?? -1) || ((r.pct ?? -1) === (best.pct ?? -1) && TONE_RANK[r.tone] > TONE_RANK[best.tone]) ? r : best), undefined);
}

/** `HH:MM`, 24-hour local; a time more than a day away carries its weekday. */
export function clock(ms: number, now: number): string {
  const d = new Date(ms);
  const hhmm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return ms - now > 24 * 60 * 60 * 1000 ? `${d.toLocaleDateString([], { weekday: 'short' })} ${hhmm}` : hhmm;
}

/** "seen N min ago" wording for an observation time. */
export function seenAgo(observedAt: number, now: number): string {
  const min = Math.max(0, Math.floor((now - observedAt) / 60_000));
  if (min < 1) return 'seen just now';
  if (min < 60) return `seen ${min} min ago`;
  const h = Math.floor(min / 60);
  return h < 48 ? `seen ${h} h ago` : `seen ${Math.floor(h / 24)} d ago`;
}

/** The text for one window of one account: "73%, resets 17:40", "0%, reset" or "no data yet". */
export function windowText(s: WindowState, now: number): string {
  if (s.kind === 'none') return 'no data yet';
  if (s.kind === 'reset') return '0%, reset';
  return `${Math.round(s.pct)}%${s.resetsAt !== undefined ? `, resets ${clock(s.resetsAt, now)}` : ''}`;
}

/** The accessible name of one ring: "Claude, seba: 73% of 5-hour window, resets 17:40". */
export function ringLabel(r: AccountRow, key: WindowKey, now: number): string {
  const s = r.windows[key];
  const head = `${providerLabel(r.provider)}, ${r.name}: `;
  const cool = r.coolingUntil !== undefined ? `, cooling until ${clock(r.coolingUntil, now)}` : '';
  if (s.kind === 'none') return `${head}no data yet for ${WINDOW_LABEL[key]} window${cool}`;
  if (s.kind === 'reset') return `${head}0% of ${WINDOW_LABEL[key]} window, reset${cool}`;
  return `${head}${Math.round(s.pct)}% of ${WINDOW_LABEL[key]} window${s.resetsAt !== undefined ? `, resets ${clock(s.resetsAt, now)}` : ''}${cool}`;
}
