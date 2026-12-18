import { useEffect, useRef, useState } from 'react';
import type { NeedsYouItem } from '../../ipc';
import { hub } from '../../transport';
import { taskRefKey } from '../board/taskref';
import { AgentQuestion } from '../../components/AgentQuestion';
import { ReplyBox } from './NeedsYou';

/** What an answer does, said where it is sent: the next step is not on screen. */
export function answerEffect(item: Pick<NeedsYouItem, 'id'>): string {
  return /^gh-\d+$/.test(item.id)
    ? 'Your answer is posted on the issue, which goes back to the factory (ready for agent).'
    : 'Your answer is added to the card, which goes back to To do: it runs again when you start it, or on its own with auto-run on.';
}

/**
 * The reply box for a card whose agent stopped to ask, wherever that question is shown (a run, the card's page), so
 * the answer never needs a trip back to Home. Renders nothing while the card does not wait on an answer.
 */
export function CardAnswer({ project, taskId, onReplied, showQuestion = false }: { project: string; taskId: string; onReplied?: () => void; showQuestion?: boolean }) {
  const [item, setItem] = useState<NeedsYouItem | null>(null);
  const [sent, setSent] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);
  const [gone, setGone] = useState(false);
  // The selection this render shows; a callback made here acts only while it is still the one on screen.
  const mine = `${project}\0${taskId}`;
  const shown = useRef(mine);
  shown.current = mine;
  useEffect(() => {
    let alive = true;
    setItem(null);
    setGone(false);
    const key = taskRefKey(taskId);
    hub().call('list_needs_you', { repoPath: project })
      .then((r) => alive && setItem(r.items.find((i) => i.kind === 'card' && i.id === key) ?? null))
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [project, taskId, nonce]);

  if (sent !== null) return <p role="status" className="text-sm text-muted-foreground">Answer sent. {sent}</p>;
  if (item === null) return null;
  return (
    <div className="space-y-1.5">
      {showQuestion && item.lastComment && (
        <div className="space-y-1 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-sm">
          <div className="font-medium text-warning-text">The agent stopped to ask you</div>
          <div className="break-words"><AgentQuestion>{item.lastComment.body}</AgentQuestion></div>
        </div>
      )}
      {/* A card confirmed no longer waiting keeps its alert and draft, locked: a wrong read never loses what was typed. */}
      <fieldset disabled={gone} className="contents">
        <ReplyBox
          project={project}
          item={item}
          onReplied={() => {
            if (shown.current !== mine) return;
            setSent(answerEffect(item));
            setNonce((n) => n + 1);
            onReplied?.();
          }}
          // A refusal is not an answer: re-read, and lock the box only when this same card is confirmed no longer waiting.
          onRefused={() => {
            if (shown.current !== mine) return;
            hub().call('list_needs_you', { repoPath: project })
              .then((r) => {
                if (shown.current !== mine || r.cardsUnread) return;
                if (!r.items.some((i) => i.kind === 'card' && i.id === item.id)) setGone(true);
              })
              .catch(() => {});
          }}
        />
      </fieldset>
      {gone && <p className="text-xs text-muted-foreground">This card no longer waits for an answer.</p>}
      <p className="text-xs text-muted-foreground">{answerEffect(item)}</p>
    </div>
  );
}
