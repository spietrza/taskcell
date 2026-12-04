import { useState } from 'react';
import { Button } from '@/ui';
import { hub } from '../../transport';
import { gateProps, useAsync, useCallerCapabilities } from '../../hooks';
import type { BoardTask, PausedState } from '../../wire';

const clock = (ms: number): string => new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const day = (ms: number): string => new Date(ms).toLocaleDateString([], { month: 'short', day: 'numeric' });
const sameLocalDay = (a: number, b: number): boolean => {
  const x = new Date(a);
  const y = new Date(b);
  return x.getFullYear() === y.getFullYear() && x.getMonth() === y.getMonth() && x.getDate() === y.getDate();
};

/** The default `resume-rate-limited` schedule: a card still paused longer than this after its retry time was not picked up. */
const RESUME_INTERVAL_MS = 30 * 60 * 1000;

const untilMs = (paused: PausedState): number => (paused.until === undefined ? NaN : Date.parse(paused.until));

export type RetryKind = 'waiting' | 'overdue' | 'not-retried';

/** `not-retried`: the hub sees no resume path for the repo; `overdue`: the retry time passed by more than one resume interval; else `waiting`. */
export function retryKind(paused: PausedState, now: number = Date.now()): RetryKind {
  if (paused.autoRetry !== true) return 'not-retried';
  const ms = untilMs(paused);
  return !Number.isNaN(ms) && now - ms > RESUME_INTERVAL_MS ? 'overdue' : 'waiting';
}

const stamp = (ms: number, now: number): string => `${sameLocalDay(ms, now) ? '' : `${day(ms)}, `}${clock(ms)}`;

/** When the scheduled resume retries, in local time: "after HH:MM", "soon" just after that time, "overdue since HH:MM" past one resume interval, nothing when the marker is missing. */
export function retryWords(paused: PausedState, now: number = Date.now()): string | undefined {
  const ms = untilMs(paused);
  return Number.isNaN(ms) ? undefined : whenWords(ms, now);
}

const whenWords = (ms: number, now: number): string => (ms > now ? `after ${stamp(ms, now)}` : now - ms > RESUME_INTERVAL_MS ? `overdue since ${stamp(ms, now)}` : 'soon');

/** The retry state in words: "retries automatically after 18:30", "retries automatically overdue since 18:30", or "will not be retried on its own". */
export function retryLine(paused: PausedState, now?: number): string {
  if (retryKind(paused, now) === 'not-retried') return 'will not be retried on its own';
  const when = retryWords(paused, now);
  return when === undefined ? 'retries automatically' : `retries automatically ${when}`;
}

/** A Home row's hint: "retries after 18:30", "overdue since 18:30", "not retried automatically"; nothing for a scheduled card with no time. */
export function retryHint(paused: PausedState, now?: number): string | undefined {
  if (retryKind(paused, now) === 'not-retried') return 'not retried automatically';
  const when = retryWords(paused, now);
  return when === undefined ? undefined : when.startsWith('overdue') ? when : `retries ${when}`;
}

/** The card's state line. */
export function PausedLine({ paused }: { paused: PausedState }) {
  return (
    <div className="text-[11px] text-warning-text" data-paused>
      <div className="font-medium">Paused: provider limit</div>
      <div>{retryLine(paused)}</div>
    </div>
  );
}

/** One banner for the paused tasks of the shown repositories; nothing when none is paused. Waiting, overdue and not-retried cards are counted apart. */
export function PausedBanner({ tasks }: { tasks: Pick<BoardTask, 'paused'>[] }) {
  const paused = tasks.flatMap((t) => (t.paused === undefined ? [] : [t.paused]));
  if (paused.length === 0) return null;
  const now = Date.now();
  const kinds = paused.map((p) => retryKind(p, now));
  const overdue = kinds.filter((k) => k === 'overdue').length;
  const notRetried = kinds.filter((k) => k === 'not-retried').length;
  const times = paused.map((p, i) => (kinds[i] === 'waiting' ? untilMs(p) : NaN)).filter((n) => !Number.isNaN(n));
  const when = times.length > 0 ? whenWords(Math.max(...times), now) : undefined;
  const waiting = paused.length - overdue - notRetried;
  return (
    <div role="status" data-paused-banner className="mb-3 shrink-0 rounded-lg border border-warning/40 bg-warning/10 p-3 text-sm">
      <div className="font-medium">
        {paused.length === 1 ? '1 card is' : `${paused.length} cards are`} paused by a provider limit
        {waiting > 0 && <span className="font-normal"> · {waiting} waiting{when !== undefined && `, latest retry ${when}`}</span>}
        {overdue > 0 && <span className="font-normal"> · {overdue} overdue</span>}
        {notRetried > 0 && <span className="font-normal"> · {notRetried} not retried automatically</span>}
      </div>
      <p className="mt-1 text-muted-foreground">
        {waiting > 0 && 'Waiting cards retry automatically. '}
        {overdue > 0 && 'Overdue cards should have retried by now: check the resume workflow, or use Retry now. '}
        {notRetried > 0 && 'Cards not retried automatically have no resume path the hub can see (the resume workflow, the local hub worker or a watch worker): use Retry now, or set one up in Enable factory. '}
        You can also add credit or switch the model in Settings.
      </p>
    </div>
  );
}

/** "Retry now": removes the limit hold and re-applies the recorded trigger, as `Start` would. A refusal shows inline. */
export function RetryNowButton({ repoPath, task, onRetried }: { repoPath: string; task: Pick<BoardTask, 'id'>; onRetried?: () => void }) {
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const gate = useCallerCapabilities(repoPath)?.project?.canStartTask;
  const number = /^gh-(?:pr-)?(\d+)$/.exec(task.id)?.[1];
  if (number === undefined) return null;
  const retry = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      await hub().call('retry_paused_task', { repoPath, number: Number(number) });
      setDone(true);
      onRetried?.();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button variant="outlined" {...gateProps(gate)} disabled={busy || done || gate?.allowed === false} onClick={() => void retry()}>
        {busy ? 'Retrying…' : done ? 'Retry requested' : 'Retry now'}
      </Button>
      {error && (
        <span role="alert" className="text-xs text-destructive-text">
          Not retried: {error}
        </span>
      )}
    </div>
  );
}

/** The paused state with its retry time and the "Retry now" action (task detail and quick view). */
export function PausedPanel({ repoPath, task, onRetried }: { repoPath: string; task: Pick<BoardTask, 'id' | 'paused'>; onRetried?: () => void }) {
  if (task.paused === undefined) return null;
  return (
    <section aria-label="Paused" className="space-y-2 rounded-lg border border-warning/40 bg-warning/10 p-3 text-sm">
      <div>
        <div className="font-medium">Paused: provider limit</div>
        <div className="text-muted-foreground">{retryLine(task.paused)}</div>
      </div>
      <RetryNowButton repoPath={repoPath} task={task} onRetried={onRetried} />
    </section>
  );
}

/** The full-page detail has only the task id: read its card to show the paused state. */
export function TaskDetailPaused({ project, taskId }: { project: string; taskId: string }) {
  const [nonce, setNonce] = useState(0);
  const { data } = useAsync(async (): Promise<BoardTask | undefined> => (await hub().call('list_tasks', { repoPath: project }).catch(() => ({ tasks: [] as BoardTask[] }))).tasks.find((t) => t.id === taskId), [project, taskId, nonce]);
  return data == null ? null : <PausedPanel repoPath={project} task={data} onRetried={() => setNonce((n) => n + 1)} />;
}
