import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { cn } from '@/ui';
import { hub } from './transport';
import {
  WINDOW_LABEL,
  accountRows,
  aggregate,
  clock,
  providerLabel,
  ringLabel,
  seenAgo,
  windowPct,
  windowText,
  type AccountRow,
  type Tone,
  type WindowKey,
} from './planUsage';
import type { CredentialAccountView } from './wire';

const REFRESH_MS = 60_000;
const TONE_CLASS: Record<Tone, string> = { neutral: 'text-foreground', warning: 'text-warning-text', destructive: 'text-destructive-text' };

/** One ring: outer = 5-hour window, inner = weekly window (only when the provider reported one). The provider's initial is the mark. */
export function Ring({ row, now, hideLabel }: { row: AccountRow; now: number; hideLabel?: boolean }): ReactNode {
  const circ = (r: number): number => 2 * Math.PI * r;
  const arc = (r: number, pct: number | undefined): ReactNode => (
    <>
      <circle cx="12" cy="12" r={r} fill="none" strokeWidth="2" className="stroke-current opacity-20" />
      {pct !== undefined && pct > 0 && (
        <circle
          cx="12"
          cy="12"
          r={r}
          fill="none"
          strokeWidth="2"
          strokeLinecap="round"
          strokeDasharray={`${(circ(r) * Math.min(100, pct)) / 100} ${circ(r)}`}
          transform="rotate(-90 12 12)"
          className="stroke-current"
        />
      )}
    </>
  );
  const weekly = row.windows.weekly.kind !== 'none';
  const label = [ringLabel(row, 'five_hour', now), ...(weekly ? [ringLabel(row, 'weekly', now)] : [])].join('; ');
  return (
    <svg viewBox="0 0 24 24" className={cn('size-6', TONE_CLASS[row.tone])} {...(hideLabel ? { 'aria-hidden': true } : { role: 'img', 'aria-label': label })}>
      {arc(10, windowPct(row.windows.five_hour))}
      {weekly && arc(6, windowPct(row.windows.weekly))}
      <text x="12" y="12" textAnchor="middle" dominantBaseline="central" fontSize="7" className="fill-current font-semibold">
        {providerLabel(row.provider)[0]}
      </text>
    </svg>
  );
}

function UsageList({ rows, now }: { rows: AccountRow[]; now: number }): ReactNode {
  return (
    <ul className="space-y-2">
      {rows.map((r) => (
        <li key={r.id} className="flex items-start gap-3 text-sm">
          <Ring row={r} now={now} hideLabel />
          <div className="min-w-0 flex-1">
            <div className="truncate font-medium">{providerLabel(r.provider)} · {r.name}</div>
            {(['five_hour', 'weekly'] as WindowKey[]).map((k) =>
              k === 'weekly' && r.windows.weekly.kind === 'none' && r.windows.five_hour.kind !== 'none' ? null : (
                <div key={k} className="text-xs text-muted-foreground">
                  {WINDOW_LABEL[k]}: {windowText(r.windows[k], now)}
                </div>
              ),
            )}
            {r.seenAt !== undefined && <div className="text-xs text-muted-foreground">{seenAgo(r.seenAt, now)}</div>}
            {r.coolingUntil !== undefined && <div className="text-xs text-warning-text">cooling until {clock(r.coolingUntil, now)}</div>}
          </div>
        </li>
      ))}
    </ul>
  );
}

/** In the top bar: one ring per connected subscription account (a single aggregate ring on a phone), with the list behind a click. */
export function UsageRings(): ReactNode {
  const [data, setData] = useState<{ accounts: CredentialAccountView[]; capPct?: number } | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [open, setOpen] = useState<'popover' | 'drawer' | null>(null);
  const [pos, setPos] = useState({ left: 0, top: 0 });
  const trigger = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    let alive = true;
    const load = (): void => {
      hub().call('account_usage').then(
        (d) => {
          if (alive) {
            setData(d);
            setNow(Date.now());
          }
        },
        () => undefined,
      );
    };
    load();
    const t = setInterval(load, REFRESH_MS);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, []);
  useEffect(() => {
    if (open === null) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setOpen(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);

  const rows = data === null ? [] : accountRows(data.accounts, data.capPct, now);
  const top = aggregate(rows);
  if (top === undefined) return null;
  const toggle = (mode: 'popover' | 'drawer', el: HTMLButtonElement): void => {
    const r = el.getBoundingClientRect();
    setPos({ left: Math.max(8, Math.min(r.left, window.innerWidth - 328)), top: r.bottom + 4 });
    setNow(Date.now());
    setOpen((o) => (o === mode ? null : mode));
  };
  return (
    <>
      <button
        ref={trigger}
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open === 'popover'}
        onClick={(e) => toggle('popover', e.currentTarget)}
        className="flex items-center gap-1 rounded border border-border px-1.5 py-0.5 hover:bg-muted max-md:hidden"
      >
        {rows.map((r) => (
          <Ring key={r.id} row={r} now={now} />
        ))}
      </button>
      <button
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open === 'drawer'}
        aria-label="Plan usage"
        onClick={(e) => toggle('drawer', e.currentTarget)}
        className="flex items-center rounded border border-border px-1.5 py-0.5 hover:bg-muted md:hidden"
      >
        <Ring row={top} now={now} hideLabel />
        <span className="sr-only">{ringLabel(top, 'five_hour', now)}</span>
      </button>
      {open !== null &&
        createPortal(
          <>
            <div className="fixed inset-0 z-40" aria-hidden="true" onClick={() => setOpen(null)} />
            {open === 'popover' ? (
              <div role="dialog" aria-label="Plan usage" style={{ left: pos.left, top: pos.top }} className="fixed z-50 w-80 rounded-md border border-border bg-background p-3 shadow-lg">
                <UsageList rows={rows} now={now} />
              </div>
            ) : (
              <div role="dialog" aria-label="Plan usage" className="fixed inset-x-0 bottom-0 z-50 max-h-[80vh] overflow-y-auto rounded-t-xl border border-border bg-background p-4 shadow-lg">
                <UsageList rows={rows} now={now} />
              </div>
            )}
          </>,
          document.body,
        )}
    </>
  );
}
