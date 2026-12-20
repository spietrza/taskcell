import { useEffect, useState, type ReactElement } from 'react';
import { test, expect, afterEach, vi } from 'vitest';
import { cleanup, render, screen, fireEvent } from '@testing-library/react';
import { needsYouItems } from '../../dev/fixtures';
import { listNeedsYouAll } from '../../ipc';
import type { NeedsYouItem, RepoReadFailure, RepoStamp } from '../../wire';
import { NeedsYou, boardCardId } from './NeedsYou';

/** What the app does: it owns the read and passes the list down; a reply or merge asks it to read again. */
function Host({ project = '/repo', teamId, onOpenBoard }: { project?: string; teamId?: string; onOpenBoard?: () => void }) {
  const [state, setState] = useState<{ items: (NeedsYouItem & Partial<RepoStamp>)[]; failures: RepoReadFailure[] } | null>(null);
  const [nonce, setNonce] = useState(0);
  useEffect(() => void listNeedsYouAll(teamId).then(setState), [nonce, teamId]);
  return <NeedsYou project={project} items={state?.items ?? null} failures={state?.failures ?? []} error={null} repoCount={1} onReload={() => setNonce((n) => n + 1)} onOpenBoard={onOpenBoard} />;
}

const open = (item: NeedsYouItem): void => {
  fireEvent.click(screen.getByRole('button', { name: new RegExp(`^(Review|Answer) ${item.title}$`) }));
};

afterEach(() => {
  cleanup(); // unmount while the hub stub still stands
  vi.unstubAllGlobals();
  delete window.__TASKCELL_HUB__;
});

/** A hub stub: a reply hands the item back to the factory, so it leaves the next list (issue or PR). */
function stubHub(initial: NeedsYouItem[], failReply = false, failMerge = false, comment: unknown = {}, caps: unknown = { project: { canStartTask: { allowed: true } } }): { cmd: string; body: unknown }[] {
  let items = initial;
  const calls: { cmd: string; body: unknown }[] = [];
  window.__TASKCELL_HUB__ = true;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const cmd = url.slice(url.indexOf('/rpc/') + 5);
      const body = (init?.body ? JSON.parse(String(init.body)) : undefined) as { id?: string } | undefined;
      calls.push({ cmd, body });
      if (cmd === 'reply_needs_you' && failReply) {
        return new Response(JSON.stringify({ error: { kind: 'internal', message: 'not waiting' } }), { status: 500 });
      }
      if (cmd === 'merge_needs_you' && failMerge) {
        return new Response(JSON.stringify({ error: { kind: 'internal', message: 'has failing or pending required checks' } }), { status: 500 });
      }
      if (cmd === 'reply_needs_you' || cmd === 'merge_needs_you') items = items.filter((i) => i.id !== body?.id);
      const result = cmd === 'list_needs_you_all' ? { items, failures: [] } : cmd === 'needs_you_comment' ? comment : cmd === 'caller_capabilities' ? caps : null;
      return new Response(JSON.stringify({ result }), { status: 200, headers: { 'content-type': 'application/json' } });
    }),
  );
  return calls;
}

/** A finished action re-reads the list from an effect; wait for that read so it is not first sent after the test's hub stub is gone. */
async function reloaded(calls: { cmd: string }[]): Promise<void> {
  await vi.waitFor(() => expect(calls.filter((c) => c.cmd === 'list_needs_you_all').length).toBeGreaterThan(1));
}

function reply(item: NeedsYouItem, text: string): void {
  fireEvent.change(screen.getByLabelText(`reply to ${item.id}`), { target: { value: text } });
  const box = screen.getByLabelText(`reply to ${item.id}`).closest('div')!.parentElement!;
  fireEvent.click(Array.from(box.querySelectorAll('button')).find((b) => b.textContent === 'Reply')!);
}

test('shows the factory question as text; a reply to an issue and to a PR each refresh the list', async () => {
  const question = '<img src=x onerror=alert(1)> Which browser?';
  const [issue, pr] = [{ ...needsYouItems[0], lastComment: { author: 'vanguard[bot]', body: question } }, needsYouItems[1]];
  const calls = stubHub([issue, pr]);
  const { container } = render(<Host />);

  await screen.findByText(issue.title);
  expect(screen.getByRole('status')).toHaveTextContent('2 waiting');
  open(issue);
  // Untrusted text renders verbatim as a text node, never as markup.
  expect(await screen.findByText(question)).toBeInTheDocument();
  expect(container.querySelector('img')).toBeNull();

  reply(issue, 'Safari on macOS');
  await vi.waitFor(() => expect(screen.queryByText(question)).not.toBeInTheDocument());
  expect(calls.find((c) => c.cmd === 'reply_needs_you')?.body).toEqual(
    expect.objectContaining({ repoPath: '/repo', id: issue.id, kind: 'issue', body: 'Safari on macOS' }),
  );

  open(pr);
  reply(pr, 'Keep the scope as is');
  expect(await screen.findByText(/Nothing needs you/)).toBeInTheDocument();
  expect(calls.filter((c) => c.cmd === 'reply_needs_you').at(-1)?.body).toEqual(expect.objectContaining({ id: pr.id, kind: 'pr' }));
  expect(calls.filter((c) => c.cmd === 'list_needs_you_all')).toHaveLength(3);
});

test('a refused reply keeps the item and says why', async () => {
  const item = needsYouItems[0];
  const calls = stubHub([item], true);
  render(<Host />);
  await screen.findByText(item.title);
  open(item);
  const before = calls.filter((c) => c.cmd === 'list_needs_you_all').length;
  reply(item, 'late answer');
  expect(await screen.findByRole('alert')).toHaveTextContent('Reply not sent');
  expect(screen.getByText(item.title)).toBeInTheDocument();
  await vi.waitFor(() => expect(calls.filter((c) => c.cmd === 'list_needs_you_all').length).toBeGreaterThan(before));
});

test('each waiting item has a caption naming what it is', async () => {
  stubHub([needsYouItems[0], needsYouItems[1], { ...needsYouItems[1], id: 'acme/my-app#58', number: 58, title: 'Broken one', reason: 'taskcell:verify-failed' }, { ...needsYouItems[1], id: 'acme/my-app#59', number: 59, title: 'Needs edits', reason: 'changes requested' }]);
  render(<Host />);
  await screen.findByText(needsYouItems[0].title);
  expect(screen.getByText('Question')).toBeInTheDocument();
  expect(screen.getByText('PR ready')).toBeInTheDocument();
  expect(screen.getByText('Verify failed')).toBeInTheDocument();
  expect(screen.getByText('Changes requested')).toBeInTheDocument();
  // Review / Answer opens the row; nothing else of the row is on screen before.
  expect(screen.queryByRole('button', { name: /^Merge/ })).toBeNull();
  expect(screen.getByRole('button', { name: `Review ${needsYouItems[1].title}` })).toHaveAttribute('aria-expanded', 'false');
});

test('under "All repositories" an item names its repository and a reply targets that repository', async () => {
  const item = { ...needsYouItems[0], repoPath: '/r/beta', repoName: 'beta' };
  const calls = stubHub([item]);
  render(<Host project="/r/alpha" />);
  await screen.findByText(item.title);
  expect(screen.getByText('beta')).toBeInTheDocument();
  open(item);
  reply(item, 'go ahead');
  await vi.waitFor(() => expect(calls.some((c) => c.cmd === 'reply_needs_you')).toBe(true));
  expect(calls.find((c) => c.cmd === 'reply_needs_you')?.body).toEqual(expect.objectContaining({ repoPath: '/r/beta' }));
  expect(calls.some((c) => c.cmd === 'list_needs_you_all')).toBe(true);
});

test('Merge names the PR base branch, merges, and the item leaves the list', async () => {
  const pr = { ...needsYouItems[1], baseRef: 'release/2' };
  const calls = stubHub([pr]);
  render(<Host />);
  await screen.findByText(pr.title);
  open(pr);
  fireEvent.click(await screen.findByRole('button', { name: 'Merge into release/2' }));
  fireEvent.click(screen.getByRole('button', { name: 'Confirm merge into release/2' }));
  expect(await screen.findByText(/Nothing needs you/)).toBeInTheDocument();
  expect(calls.find((c) => c.cmd === 'merge_needs_you')?.body).toEqual({ repoPath: '/repo', id: pr.id });
});

test('a refused merge keeps the item and says why; an issue has no Merge button', async () => {
  const [issue, pr] = [needsYouItems[0], needsYouItems[1]];
  const calls = stubHub([issue, pr], false, true);
  render(<Host />);
  await screen.findByText(pr.title);
  open(issue);
  expect(screen.queryByRole('button', { name: /^Merge/ })).toBeNull();
  open(pr);
  expect(screen.getAllByRole('button').filter((b) => b.textContent?.startsWith('Merge'))).toHaveLength(1);
  const before = calls.filter((c) => c.cmd === 'list_needs_you_all').length;
  fireEvent.click(screen.getByRole('button', { name: /^Merge/ }));
  fireEvent.click(screen.getByRole('button', { name: /^Confirm merge/ }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Not merged');
  expect(screen.getByText(pr.title)).toBeInTheDocument();
  await vi.waitFor(() => expect(calls.filter((c) => c.cmd === 'list_needs_you_all').length).toBeGreaterThan(before));
});

test('the section says how many items wait', async () => {
  stubHub([needsYouItems[0], needsYouItems[1]]);
  render(<Host />);
  expect(await screen.findByRole('heading', { name: 'Waiting for you' })).toBeInTheDocument();
  await screen.findByText(needsYouItems[0].title);
  expect(screen.getByRole('status')).toHaveTextContent('2 waiting');
});

test('under "All repositories" the selected team is sent to the hub, so a second team is not read as the first', async () => {
  const item = { ...needsYouItems[0], repoPath: '/r/beta', repoName: 'beta' };
  const calls = stubHub([item]);
  render(<Host project="/r/beta" teamId="b" />);
  await screen.findByText(item.title);
  expect(calls.find((c) => c.cmd === 'list_needs_you_all')?.body).toEqual({ teamId: 'b' });
});

test('the empty state links to the Board', async () => {
  stubHub([]);
  const onOpenBoard = vi.fn();
  render(<Host onOpenBoard={onOpenBoard} />);
  await screen.findByText(/Nothing needs you/);
  fireEvent.click(screen.getByRole('button', { name: 'Board' }));
  expect(onOpenBoard).toHaveBeenCalled();
});

test('a PR whose verify failed keeps its Merge button, disabled, with the reason beside it', async () => {
  const pr = { ...needsYouItems[1], reason: 'taskcell:verify-failed', baseRef: 'main', mergeBlocked: 'Verify failed on this PR: fix it before merging.' };
  const calls = stubHub([pr]);
  render(<Host />);
  await screen.findByText(pr.title);
  open(pr);
  const merge = await screen.findByRole('button', { name: 'Merge into main' });
  expect(merge).toBeDisabled();
  expect(screen.getByText('Verify failed on this PR: fix it before merging.')).toBeInTheDocument();
  fireEvent.click(merge);
  expect(screen.queryByRole('button', { name: /^Confirm merge/ })).toBeNull();
  expect(calls.some((c) => c.cmd === 'merge_needs_you')).toBe(false);
});

const stopOf = (code: 'human-review' | 'revise-cap' | 'run-failed', actions: ('requeue' | 'revise' | 'rereview' | 'close')[], noteRequired?: true): NeedsYouItem['stop'] => ({ code, caption: 'x', sentence: 'It stopped.', actions, ...(noteRequired ? { noteRequired } : {}) });

test('a PR row offers one button per allowed action; Review again calls unstick_item and says "Requested"', async () => {
  const pr: NeedsYouItem = { ...needsYouItems[1]!, stop: stopOf('human-review', ['revise', 'rereview', 'close']) };
  const calls = stubHub([pr]);
  render(<Host />);
  await screen.findByText(pr.title);
  open(pr);
  expect(await screen.findByRole('button', { name: 'Send to revise' })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Queue again' })).toBeNull();
  fireEvent.change(screen.getByLabelText(`note for ${pr.id}`), { target: { value: ' look at the tests ' } });
  fireEvent.click(screen.getByRole('button', { name: 'Review again' }));
  expect(await screen.findByText('Requested')).toBeInTheDocument();
  await reloaded(calls);
  expect(calls.find((c) => c.cmd === 'unstick_item')?.body).toEqual({ repoPath: '/repo', id: pr.id, kind: 'pr', action: 'rereview', note: 'look at the tests' });
  expect(calls.some((c) => c.cmd === 'rereview_pr')).toBe(false);
});

test('an issue row offers Queue again and Close; Close asks for a second click', async () => {
  const issue: NeedsYouItem = { ...needsYouItems[0]!, stop: stopOf('run-failed', ['requeue', 'close']) };
  const calls = stubHub([issue]);
  render(<Host />);
  await screen.findByText(issue.title);
  open(issue);
  const close = await screen.findByRole('button', { name: 'Close' });
  expect(screen.queryByRole('button', { name: 'Review again' })).toBeNull();
  fireEvent.click(close);
  expect(calls.some((c) => c.cmd === 'unstick_item')).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: 'Confirm close' }));
  expect(await screen.findByText('Requested')).toBeInTheDocument();
  await reloaded(calls);
  expect(calls.find((c) => c.cmd === 'unstick_item')?.body).toEqual({ repoPath: '/repo', id: issue.id, kind: 'issue', action: 'close' });
});

test('a revise-cap row needs a note before Send to revise', async () => {
  const pr: NeedsYouItem = { ...needsYouItems[1]!, stop: stopOf('revise-cap', ['revise', 'rereview', 'close'], true) };
  stubHub([pr]);
  render(<Host />);
  await screen.findByText(pr.title);
  open(pr);
  expect(await screen.findByRole('button', { name: 'Send to revise' })).toBeDisabled();
  fireEvent.change(screen.getByLabelText(`note for ${pr.id}`), { target: { value: 'try again' } });
  expect(screen.getByRole('button', { name: 'Send to revise' })).toBeEnabled();
});

test('the unstick buttons are hidden without canStartTask', async () => {
  const pr: NeedsYouItem = { ...needsYouItems[1]!, stop: stopOf('human-review', ['revise', 'rereview', 'close']) };
  stubHub([pr], false, false, {}, { project: { canStartTask: { allowed: false } } });
  render(<Host />);
  await screen.findByText(pr.title);
  open(pr);
  await screen.findByText('It stopped.');
  await vi.waitFor(() => expect(screen.queryByRole('button', { name: 'Review again' })).toBeNull());
  expect(screen.queryByLabelText(`note for ${pr.id}`)).toBeNull();
});

test('boardCardId: a hub card is its id, a tracker issue its Board id, a PR none', () => {
  expect(boardCardId({ kind: 'card', id: 'hub-4', number: 4, url: '' })).toBe('hub-4');
  expect(boardCardId({ kind: 'issue', id: 'o/r#12', number: 12, url: 'https://github.com/o/r/issues/12' })).toBe('gh-12');
  expect(boardCardId({ kind: 'issue', id: 'g/p#7', number: 7, url: 'https://gitlab.com/g/p/-/issues/7' })).toBe('gl-7');
  expect(boardCardId({ kind: 'pr', id: 'o/r#5', number: 5, url: 'https://github.com/o/r/pull/5' })).toBeUndefined();
});

test('a hub card title opens it on the Board; a tracker issue or PR title links to where it lives', () => {
  const card: NeedsYouItem = { ...needsYouItems[0], kind: 'card', id: 'hub-4', number: 4, url: '' };
  // The Board may use another source (hub, Linear) and lack a GitHub issue, so the issue keeps its link.
  const issue: NeedsYouItem = { ...needsYouItems[0], kind: 'issue', id: 'o/r#12', title: 'Tracker issue', number: 12, url: 'https://github.com/o/r/issues/12' };
  const pr: NeedsYouItem = { ...needsYouItems[1], kind: 'pr', number: 5, url: 'https://github.com/o/r/pull/5' };
  const onOpenCard = vi.fn();
  render(<NeedsYou project="/repo" items={[card, issue, pr]} failures={[]} error={null} repoCount={1} onReload={() => {}} onOpenCard={onOpenCard} />);
  fireEvent.click(screen.getByText(card.title));
  expect(onOpenCard).toHaveBeenCalledWith(expect.objectContaining({ id: 'hub-4' }));
  expect(screen.getByText(issue.title).closest('a')?.getAttribute('href')).toBe(issue.url);
  expect(screen.getByText(pr.title).closest('a')?.getAttribute('href')).toBe(pr.url);
  expect(screen.queryByText('Open in GitHub')).toBeNull();
});

test('an opened row shows why it stopped, as plain text, above the factory comment; the closed row only its caption', async () => {
  const sentence = '<b>The run failed</b> and left the item marked as running.';
  const item: NeedsYouItem = {
    ...needsYouItems[0]!,
    // Listed for its stale claim: a `needs info` issue keeps its "Question" caption.
    reason: 'taskcell:running',
    lastComment: { author: 'taskcell[bot]', body: 'Taskcell run failed: boom' },
    stop: { code: 'run-failed', caption: 'Run failed', sentence, actions: ['requeue', 'close'] },
  };
  const calls = stubHub([item]);
  const { container } = render(<Host />);
  await screen.findByText('Run failed');
  expect(screen.queryByText(sentence)).toBeNull();
  open(item);
  const shown = await screen.findByText(sentence);
  expect(container.querySelector('b')).toBeNull();
  expect(shown.compareDocumentPosition(screen.getByText('Taskcell run failed: boom')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(calls.some((c) => c.cmd === 'needs_you_comment')).toBe(false);
});

test('a row the list carried no comment for reads it on open, as the quick view does', async () => {
  const item: NeedsYouItem = { ...needsYouItems[1]!, lastComment: undefined, stop: { code: 'human-review', caption: 'PR ready', sentence: 'Review finished; it waits for your decision.', actions: ['revise', 'rereview', 'close'] } };
  const calls = stubHub([item]);
  render(<Host />);
  await screen.findByText(item.title);
  open(item);
  expect(await screen.findByText('Review finished; it waits for your decision.')).toBeInTheDocument();
  await vi.waitFor(() => expect(calls.some((c) => c.cmd === 'needs_you_comment')).toBe(true));
});

test('a stop read on open replaces the listed caption: a stalled row refined to a failed run reads Run failed', async () => {
  const item: NeedsYouItem = { ...needsYouItems[1]!, reason: 'taskcell:running', lastComment: undefined, stop: { code: 'stale-run', caption: 'Stalled', sentence: 'Marked as running, but no run has been active for 5h.', actions: ['requeue', 'close'] } };
  const failed = { code: 'run-failed', caption: 'Run failed', sentence: 'The run failed and left the item marked as running.', actions: ['requeue', 'close'] };
  stubHub([item], false, false, { lastComment: { author: 'taskcell[bot]', body: 'Taskcell run failed: boom' }, stop: failed });
  render(<Host />);
  await screen.findByText('Stalled');
  open(item);
  expect(await screen.findByText(failed.sentence)).toBeInTheDocument();
  expect(screen.getByText('Run failed')).toBeInTheDocument();
  expect(screen.queryByText('Stalled')).toBeNull();
});

test('a reopened row keeps its refined caption and sentence together, even when the second read fails', async () => {
  const item: NeedsYouItem = { ...needsYouItems[1]!, reason: 'taskcell:running', lastComment: undefined, stop: { code: 'stale-run', caption: 'Stalled', sentence: 'Marked as running, but no run has been active for 5h.', actions: ['requeue', 'close'] } };
  const failed = { code: 'run-failed', caption: 'Run failed', sentence: 'The run failed and left the item marked as running.', actions: ['requeue', 'close'] };
  stubHub([item], false, false, { lastComment: { author: 'taskcell[bot]', body: 'Taskcell run failed: boom' }, stop: failed });
  render(<Host />);
  await screen.findByText('Stalled');
  open(item);
  expect(await screen.findByText(failed.sentence)).toBeInTheDocument();
  open(item); // close
  // The next comment read fails: the reopened row still reads the stop its caption shows.
  const ok = globalThis.fetch;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => (url.endsWith('/rpc/needs_you_comment') ? new Response(JSON.stringify({ error: { kind: 'internal', message: 'boom' } }), { status: 500 }) : ok(url, init))));
  open(item);
  expect(screen.getByText(failed.sentence)).toBeInTheDocument();
  expect(screen.getByText('Run failed')).toBeInTheDocument();
  await vi.waitFor(() => expect(vi.mocked(globalThis.fetch).mock.calls.some(([u]) => String(u).endsWith('/rpc/needs_you_comment'))).toBe(true));
  expect(screen.getByText(failed.sentence)).toBeInTheDocument();
  expect(screen.queryByText(item.stop!.sentence)).toBeNull();
  expect(screen.queryByText('Stalled')).toBeNull();
});

test('a refresh to a new version of an open row shows its listed stop, not the one read for the old version, while the next read is pending', async () => {
  const item: NeedsYouItem = { ...needsYouItems[1]!, reason: 'taskcell:running', updatedAt: '1', lastComment: undefined, stop: { code: 'stale-run', caption: 'Stalled', sentence: 'Marked as running, but no run has been active for 5h.', actions: ['requeue', 'close'] } };
  const failed = { code: 'run-failed', caption: 'Run failed', sentence: 'The run failed and left the item marked as running.', actions: ['requeue', 'close'] };
  stubHub([item], false, false, { lastComment: { author: 'taskcell[bot]', body: 'Taskcell run failed: boom' }, stop: failed });
  const ui = (items: NeedsYouItem[]): ReactElement => <NeedsYou project="/repo" items={items} failures={[]} error={null} repoCount={1} onReload={() => {}} />;
  const { rerender } = render(ui([item]));
  open(item);
  expect(await screen.findByText(failed.sentence)).toBeInTheDocument();
  // The same PR moves on to Verify failed; the read for that version never settles.
  const ok = globalThis.fetch;
  vi.stubGlobal('fetch', vi.fn((url: string, init?: RequestInit) => (url.endsWith('/rpc/needs_you_comment') ? new Promise<Response>(() => {}) : ok(url, init))));
  const next: NeedsYouItem = { ...item, reason: 'taskcell:verify-failed', updatedAt: '2', stop: { code: 'verify-failed', caption: 'Verify failed', sentence: 'The checks failed after the change was made.', actions: ['revise', 'close'] } };
  rerender(ui([next]));
  await vi.waitFor(() => expect(vi.mocked(globalThis.fetch).mock.calls.some(([u]) => String(u).endsWith('/rpc/needs_you_comment'))).toBe(true));
  expect(screen.getByText('Verify failed')).toBeInTheDocument();
  expect(screen.getByText(next.stop!.sentence)).toBeInTheDocument();
  expect(screen.queryByText(failed.sentence)).toBeNull();
  expect(screen.queryByText('Run failed')).toBeNull();
});

test('Queue again calls unstick_item with the note', async () => {
  const issue: NeedsYouItem = { ...needsYouItems[0]!, stop: stopOf('run-failed', ['requeue', 'close']) };
  const calls = stubHub([issue]);
  render(<Host />);
  await screen.findByText(issue.title);
  open(issue);
  fireEvent.change(await screen.findByLabelText(`note for ${issue.id}`), { target: { value: 'use the new API' } });
  fireEvent.click(screen.getByRole('button', { name: 'Queue again' }));
  expect(await screen.findByText('Requested')).toBeInTheDocument();
  await reloaded(calls);
  expect(calls.find((c) => c.cmd === 'unstick_item')?.body).toEqual({ repoPath: '/repo', id: issue.id, kind: 'issue', action: 'requeue', note: 'use the new API' });
});

test('a PR with no stop reason keeps Review again, through rereview_pr', async () => {
  const pr: NeedsYouItem = { ...needsYouItems[1]!, stop: undefined };
  const calls = stubHub([pr]);
  render(<Host />);
  await screen.findByText(pr.title);
  open(pr);
  fireEvent.click(await screen.findByRole('button', { name: 'Review again' }));
  expect(await screen.findByText('Requested')).toBeInTheDocument();
  await reloaded(calls);
  expect(calls.find((c) => c.cmd === 'rereview_pr')?.body).toEqual({ repoPath: '/repo', id: pr.id });
});

test('the unstick buttons stay hidden while the capabilities are unresolved', async () => {
  const pr: NeedsYouItem = { ...needsYouItems[1]!, stop: stopOf('human-review', ['revise', 'rereview', 'close']) };
  stubHub([pr], false, false, {}, null);
  render(<Host />);
  await screen.findByText(pr.title);
  open(pr);
  await screen.findByText('It stopped.');
  expect(screen.queryByRole('button', { name: 'Review again' })).toBeNull();
});
