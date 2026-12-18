import { afterEach, expect, test, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { stubHubCalls } from '../../testHub';
import { CardAnswer } from './CardAnswer';

afterEach(() => vi.restoreAllMocks());

const asked = { kind: 'card' as const, id: 'hub-4', number: 4, repoSlug: '', title: 'T', url: '', reason: 'question', lastComment: { author: 'agent', body: 'Which file?' } };

test('answers a waiting card in place and says what happens next', async () => {
  const hubCall = stubHubCalls({ list_needs_you: async () => ({ items: [asked] }), reply_needs_you: async () => undefined });
  render(<CardAnswer project="/r" taskId="hub-4" showQuestion />);
  expect(await screen.findByText('Which file?')).toBeInTheDocument();
  fireEvent.change(screen.getByRole('textbox', { name: 'reply to hub-4' }), { target: { value: 'config.json' } });
  fireEvent.click(screen.getByRole('button', { name: 'Reply' }));
  expect(await screen.findByRole('status')).toHaveTextContent(/Answer sent\. Your answer is added to the card/);
  expect(hubCall).toHaveBeenCalledWith('reply_needs_you', { repoPath: '/r', id: 'hub-4', kind: 'card', body: 'config.json' });
});

test('nothing for a card that does not wait on an answer', async () => {
  const hubCall = stubHubCalls({ list_needs_you: async () => ({ items: [] }) });
  const { container } = render(<CardAnswer project="/r" taskId="hub-3" />);
  await vi.waitFor(() => expect(hubCall).toHaveBeenCalledWith('list_needs_you', { repoPath: '/r' }));
  expect(container).toBeEmptyDOMElement();
});

test('a refused answer keeps the box and its alert while the card still waits', async () => {
  const hubCall = stubHubCalls({ list_needs_you: async () => ({ items: [asked] }), reply_needs_you: async () => { throw new Error('not waiting'); } });
  const onReplied = vi.fn();
  render(<CardAnswer project="/r" taskId="hub-4" onReplied={onReplied} />);
  fireEvent.change(await screen.findByRole('textbox', { name: 'reply to hub-4' }), { target: { value: 'late' } });
  fireEvent.click(screen.getByRole('button', { name: 'Reply' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Reply not sent');
  await vi.waitFor(() => expect(hubCall.mock.calls.filter(([c]) => c === 'list_needs_you')).toHaveLength(2));
  expect(screen.queryByRole('status')).toBeNull();
  expect(screen.getByRole('alert')).toBeInTheDocument();
  expect(onReplied).not.toHaveBeenCalled();
});


test('a refused answer locks the box, keeping its alert and draft, once the card no longer waits', async () => {
  let items = [asked];
  stubHubCalls({ list_needs_you: async () => ({ items }), reply_needs_you: async () => { items = []; throw new Error('not waiting'); } });
  render(<CardAnswer project="/r" taskId="hub-4" />);
  fireEvent.change(await screen.findByRole('textbox', { name: 'reply to hub-4' }), { target: { value: 'late' } });
  fireEvent.click(screen.getByRole('button', { name: 'Reply' }));
  expect(await screen.findByText('This card no longer waits for an answer.')).toBeInTheDocument();
  expect(screen.getByRole('textbox', { name: 'reply to hub-4' })).toBeDisabled();
  expect(screen.getByRole('textbox', { name: 'reply to hub-4' })).toHaveValue('late');
  expect(screen.getByRole('alert')).toHaveTextContent('Reply not sent');
});

test('a refused answer keeps the box, alert and draft when the cards could not be read', async () => {
  let read: { items: typeof asked[]; cardsUnread?: true } = { items: [asked] };
  const hubCall = stubHubCalls({ list_needs_you: async () => read, reply_needs_you: async () => { read = { items: [], cardsUnread: true }; throw new Error('not waiting'); } });
  render(<CardAnswer project="/r" taskId="hub-4" />);
  fireEvent.change(await screen.findByRole('textbox', { name: 'reply to hub-4' }), { target: { value: 'late' } });
  fireEvent.click(screen.getByRole('button', { name: 'Reply' }));
  await vi.waitFor(() => expect(hubCall.mock.calls.filter(([c]) => c === 'list_needs_you')).toHaveLength(2));
  expect(screen.getByRole('alert')).toHaveTextContent('Reply not sent');
  expect(screen.getByRole('textbox', { name: 'reply to hub-4' })).toHaveValue('late');
});

test('a reply rejected after the selection moved leaves the next card alone', async () => {
  const other = { ...asked, id: 'hub-5', number: 5 };
  let reject: (e: Error) => void = () => {};
  const hubCall = stubHubCalls({
    list_needs_you: async () => ({ items: [other] }),
    reply_needs_you: () => new Promise((_, r) => { reject = r; }),
  });
  hubCall.mockImplementationOnce(async () => ({ items: [asked, other] }));
  const { rerender } = render(<CardAnswer project="/r" taskId="hub-4" />);
  fireEvent.change(await screen.findByRole('textbox', { name: 'reply to hub-4' }), { target: { value: 'late' } });
  fireEvent.click(screen.getByRole('button', { name: 'Reply' }));
  rerender(<CardAnswer project="/r" taskId="hub-5" />);
  expect(await screen.findByRole('textbox', { name: 'reply to hub-5' })).toBeEnabled();
  reject(new Error('not waiting'));
  await new Promise((r) => setTimeout(r, 20));
  expect(screen.getByRole('textbox', { name: 'reply to hub-5' })).toBeEnabled();
  expect(screen.queryByText('This card no longer waits for an answer.')).toBeNull();
  expect(hubCall.mock.calls.filter(([c]) => c === 'list_needs_you')).toHaveLength(2);
});
