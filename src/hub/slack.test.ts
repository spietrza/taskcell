import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test, vi } from 'vitest';
import { notifyNewItems, type WaitingItem } from './push.js';
import { findSlackThread, MAX_NOTICES_PER_PASS, slackText, takeSlackConfig } from './slack.js';
import type { NeedsYouStop } from '../wire.js';

const q = (n: number, body: string, extra: Partial<WaitingItem> = {}): WaitingItem => ({
  id: `hub-${n}`, kind: 'card', number: n, repoSlug: 'o/r', title: `T${n}`, url: '', reason: 'asking', ask: 'question', repoPath: '/r', repoName: 'r', lastComment: { author: 'a', body }, ...extra,
});

function fakeSlack(ok = true) {
  const calls: { auth: string; body: Record<string, unknown> }[] = [];
  const fetchImpl = (async (_u: string, init: RequestInit) => {
    calls.push({ auth: (init.headers as Record<string, string>).authorization!, body: JSON.parse(String(init.body)) });
    return new Response(JSON.stringify(ok ? { ok: true, ts: '1.2', channel: 'C1' } : { ok: false, error: 'no' }), { status: 200 });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

describe('slack questions', () => {
  test('posts a new question once, escaped, only ask=question, and not again after restart', async () => {
    const configDir = await mkdtemp(join(tmpdir(), 'slack-'));
    const s = fakeSlack();
    const items = [q(1, '<!channel> <@U1> <http://x|y> a&b'), q(2, 'vague', { ask: 'too-vague' }), { ...q(4, 'n'), ask: undefined } as unknown as WaitingItem];
    const listWaiting = vi.fn(async () => items);
    const deps = { configDir, listWaiting, callerOf: async () => undefined, slack: { token: 'xoxb-secret', channel: 'C1', fetchImpl: s.fetchImpl } };
    expect(await notifyNewItems(deps)).toBe(0);
    await notifyNewItems(deps);
    expect(listWaiting).toHaveBeenCalledTimes(2);
    expect(s.calls).toHaveLength(1);
    const { body, auth } = s.calls[0]!;
    expect(auth).toBe('Bearer xoxb-secret');
    expect(body).toMatchObject({ channel: 'C1', mrkdwn: false, link_names: false });
    expect(body.text).toContain('&lt;!channel&gt; &lt;@U1&gt; &lt;http://x|y&gt; a&amp;b');
    expect(body.text).not.toContain('<');
    expect(JSON.parse(await readFile(join(configDir, 'slack-threads.json'), 'utf8'))['/r|hub-1|asking']).toEqual({ channel: 'C1', ts: '1.2', repoPath: '/r', id: 'hub-1', kind: 'card' });
  });

  test('a rejected call logs one warning without the token and does not throw', async () => {
    const configDir = await mkdtemp(join(tmpdir(), 'slack-'));
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const s = fakeSlack(false);
    await expect(notifyNewItems({ configDir, listWaiting: async () => [q(1, 'x'), q(2, 'y')], callerOf: async () => undefined, slack: { token: 'xoxb-secret', channel: 'C1', fetchImpl: s.fetchImpl } })).resolves.toBe(0);
    expect(err).toHaveBeenCalledTimes(1);
    expect(String(err.mock.calls[0])).not.toContain('xoxb-secret');
    err.mockRestore();
  });

  test('an ok:false reply is retried on the next pass; a timeout is not', async () => {
    const configDir = await mkdtemp(join(tmpdir(), 'slack-'));
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const s = fakeSlack(false);
    const deps = (fetchImpl: typeof fetch) => ({ configDir, listWaiting: async () => [q(1, 'x')], callerOf: async () => undefined, slack: { token: 't', channel: 'C1', fetchImpl } });
    await notifyNewItems(deps(s.fetchImpl));
    expect(String(err.mock.calls[0])).toContain('no');
    await notifyNewItems(deps(s.fetchImpl));
    expect(s.calls).toHaveLength(2);
    const timeout = (async () => {
      throw new DOMException('timeout', 'TimeoutError');
    }) as unknown as typeof fetch;
    const dir2 = await mkdtemp(join(tmpdir(), 'slack-'));
    const d2 = (fetchImpl: typeof fetch) => ({ ...deps(fetchImpl), configDir: dir2 });
    await notifyNewItems(d2(timeout));
    await notifyNewItems(d2(fakeSlack().fetchImpl));
    expect(JSON.parse(await readFile(join(dir2, 'slack-threads.json'), 'utf8'))['/r|hub-1|asking'].ts).toBe('');
    err.mockRestore();
  });

  test('takeSlackConfig removes the token from env; off when either is missing', () => {
    const env: NodeJS.ProcessEnv = { TASKCELL_SLACK_BOT_TOKEN: 't' };
    expect(takeSlackConfig(env)).toBeUndefined();
    expect(env.TASKCELL_SLACK_BOT_TOKEN).toBeUndefined();
    const both: NodeJS.ProcessEnv = { TASKCELL_SLACK_BOT_TOKEN: 't', TASKCELL_SLACK_CHANNEL: 'C' };
    expect(takeSlackConfig(both)).toEqual({ token: 't', channel: 'C' });
    expect(both.TASKCELL_SLACK_BOT_TOKEN).toBeUndefined();
    const legacy: NodeJS.ProcessEnv = { VANGUARD_SLACK_BOT_TOKEN: 't', TASKCELL_SLACK_CHANNEL: 'C' };
    expect(takeSlackConfig(legacy)).toBeUndefined();
    expect(legacy.VANGUARD_SLACK_BOT_TOKEN).toBeUndefined();
  });

  test('posts a stop once as a notice through notifyNewItems: not a question thread, never a human-review PR', async () => {
    const configDir = await mkdtemp(join(tmpdir(), 'slack-'));
    const s = fakeSlack();
    const stalled = { ...q(3, 'Taskcell run failed: x', { kind: 'pr', id: 'o/r#3', reason: 'changes requested', stop: { code: 'run-failed', caption: 'Run failed', sentence: 'The run failed and left the item marked as running.', actions: ['revise', 'close'] } }), ask: undefined } as unknown as WaitingItem;
    const ready = { ...q(4, 'r', { kind: 'pr', id: 'o/r#4', reason: 'taskcell:needs-human-review', stop: { code: 'human-review', caption: 'PR ready', sentence: 's', actions: ['close'] } }), ask: undefined } as unknown as WaitingItem;
    const deps = { configDir, listWaiting: async () => [stalled, ready], callerOf: async () => undefined, slack: { token: 't', channel: 'C1', fetchImpl: s.fetchImpl } };
    await notifyNewItems(deps);
    await notifyNewItems(deps);
    expect(s.calls).toHaveLength(1);
    expect(s.calls[0]!.body.text).toContain('Changes requested: The run failed and left the item marked as running.');
    expect(s.calls[0]!.body.text).not.toContain('Taskcell run failed: x'); // a stop-only item's comment never reaches the channel
    expect(JSON.parse(await readFile(join(configDir, 'slack-threads.json'), 'utf8'))['/r|o/r#3|changes requested|stop:run-failed']).toMatchObject({ ts: '1.2', notice: true });
    expect(await findSlackThread(configDir, 'C1', '1.2')).toBeUndefined();
  });

  const secret: NeedsYouStop = { code: 'secret-blocked', caption: 'Secret scan', sentence: 'The secret scan withheld this change; nothing was pushed.', actions: ['requeue', 'close'] };
  const numbered = () => {
    const calls: string[] = [];
    const fetchImpl = (async (_u: string, init: RequestInit) => {
      calls.push(String(JSON.parse(String(init.body)).text));
      return new Response(JSON.stringify({ ok: true, ts: `${calls.length}.0`, channel: 'C1' }), { status: 200 });
    }) as unknown as typeof fetch;
    return { calls, fetchImpl };
  };

  test('a question already posted does not hold back a later stop notice, and the notice thread takes no replies', async () => {
    const configDir = await mkdtemp(join(tmpdir(), 'slack-'));
    const s = numbered();
    const issue = q(5, 'which db?', { kind: 'issue', id: 'o/r#5', reason: 'needs info' });
    let items = [issue];
    const deps = { configDir, listWaiting: async () => items, callerOf: async () => undefined, slack: { token: 't', channel: 'C1', fetchImpl: s.fetchImpl } };
    await notifyNewItems(deps);
    items = [{ ...issue, stop: secret }];
    await notifyNewItems(deps);
    await notifyNewItems(deps);
    expect(s.calls).toHaveLength(2);
    expect(s.calls[1]).toContain('The secret scan withheld this change');
    expect(await findSlackThread(configDir, 'C1', '1.0')).toMatchObject({ id: 'o/r#5' });
    expect(await findSlackThread(configDir, 'C1', '2.0')).toBeUndefined();
  });

  test('stop notices are capped per pass: the rest are stored as posted and summarised once', async () => {
    const configDir = await mkdtemp(join(tmpdir(), 'slack-'));
    const s = numbered();
    const n = 5; // pinned apart from the constant
    expect(MAX_NOTICES_PER_PASS).toBe(5);
    const items = Array.from({ length: n + 3 }, (_, i) => ({ ...q(i, 'x', { kind: 'issue', id: `o/r#${i}`, reason: 'taskcell:secret-blocked', stop: secret }), ask: undefined }) as unknown as WaitingItem);
    const deps = { configDir, listWaiting: async () => items, callerOf: async () => undefined, slack: { token: 't', channel: 'C1', hubUrl: 'https://hub.example', fetchImpl: s.fetchImpl } };
    await notifyNewItems(deps);
    expect(s.calls).toHaveLength(n + 1);
    expect(s.calls.at(-1)).toContain('3 more');
    expect(s.calls.at(-1)).toContain('https://hub.example/');
    const stored = JSON.parse(await readFile(join(configDir, 'slack-threads.json'), 'utf8')) as Record<string, unknown>;
    for (const i of items) expect(stored[`/r|${i.id}|taskcell:secret-blocked|stop:secret-blocked`]).toBeDefined();
    await notifyNewItems(deps);
    expect(s.calls).toHaveLength(n + 1);
  });

  test('a restart before the summary is sent leaves the overflow notices eligible', async () => {
    const configDir = await mkdtemp(join(tmpdir(), 'slack-'));
    const file = join(configDir, 'slack-threads.json');
    const s = numbered();
    const snapshots: string[] = [];
    const fetchImpl = (async (...args: Parameters<typeof fetch>) => {
      snapshots.push(await readFile(file, 'utf8'));
      return s.fetchImpl(...args);
    }) as typeof fetch;
    const items = Array.from({ length: 8 }, (_, i) => ({ ...q(i, 'x', { kind: 'issue', id: `o/r#${i}`, reason: 'taskcell:secret-blocked', stop: secret }), ask: undefined }) as unknown as WaitingItem);
    const deps = { configDir, listWaiting: async () => items, callerOf: async () => undefined, slack: { token: 't', channel: 'C1', fetchImpl } };
    await notifyNewItems(deps);
    expect(s.calls).toHaveLength(6);
    // Up to and during the summary request, no overflow notice is stored as posted.
    for (const snap of snapshots) for (const i of items.slice(5)) expect(snap).not.toContain(`|${i.id}|`);
    // The hub restarts during the first post: the stored state is what was saved before that request.
    await writeFile(file, snapshots[0]!);
    await notifyNewItems(deps);
    expect(s.calls).toHaveLength(12); // notices 1-5 under the cap, then a summary of the other 2
    expect(s.calls.at(-1)).toContain('2 more');
  });

  test('a rejected summary leaves the overflow notices to be summarised on the next pass', async () => {
    const configDir = await mkdtemp(join(tmpdir(), 'slack-'));
    const err = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let sent = 0;
    const fetchImpl = (async () => {
      sent += 1;
      return new Response(JSON.stringify(sent === 6 ? { ok: false, error: 'no' } : { ok: true, ts: `${sent}.0`, channel: 'C1' }), { status: 200 });
    }) as unknown as typeof fetch;
    const items = Array.from({ length: 8 }, (_, i) => ({ ...q(i, 'x', { kind: 'issue', id: `o/r#${i}`, reason: 'taskcell:secret-blocked', stop: secret }), ask: undefined }) as unknown as WaitingItem);
    const deps = { configDir, listWaiting: async () => items, callerOf: async () => undefined, slack: { token: 't', channel: 'C1', fetchImpl } };
    await notifyNewItems(deps);
    expect(sent).toBe(6);
    await notifyNewItems(deps);
    expect(sent).toBe(9); // 3 notices, the 3 rejected ones, posted now (the cap is not hit again)
    err.mockRestore();
  });

  test('an accepted summary keeps a full thread store within its limit', async () => {
    const configDir = await mkdtemp(join(tmpdir(), 'slack-'));
    const file = join(configDir, 'slack-threads.json');
    const max = 5000; // pinned apart from the constant
    const full = Object.fromEntries(Array.from({ length: max }, (_, i) => [`old|${i}`, { channel: 'C1', ts: `0.${i}`, repoPath: '/r', id: `old-${i}`, kind: 'card' }]));
    await writeFile(file, JSON.stringify(full));
    const s = numbered();
    const items = Array.from({ length: 105 }, (_, i) => ({ ...q(i, 'x', { kind: 'issue', id: `o/r#${i}`, reason: 'taskcell:secret-blocked', stop: secret }), ask: undefined }) as unknown as WaitingItem);
    await notifyNewItems({ configDir, listWaiting: async () => items, callerOf: async () => undefined, slack: { token: 't', channel: 'C1', fetchImpl: s.fetchImpl } });
    expect(s.calls.at(-1)).toContain('100 more');
    const stored = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
    expect(Object.keys(stored)).toHaveLength(max);
    for (const i of items) expect(stored[`/r|${i.id}|taskcell:secret-blocked|stop:secret-blocked`]).toBeDefined();
    // Exactly the 105 oldest records are evicted: the question at the boundary still routes its replies.
    expect(await findSlackThread(configDir, 'C1', '0.104')).toBeUndefined();
    expect(await findSlackThread(configDir, 'C1', '0.105')).toMatchObject({ id: 'old-105' });
  });

  test('a first delivery with both a question and a stop posts a replyable question without the stop, and a separate notice', async () => {
    const configDir = await mkdtemp(join(tmpdir(), 'slack-'));
    const s = numbered();
    const items = [q(6, 'which db?', { kind: 'issue', id: 'o/r#6', reason: 'needs info', stop: secret })];
    const deps = { configDir, listWaiting: async () => items, callerOf: async () => undefined, slack: { token: 't', channel: 'C1', fetchImpl: s.fetchImpl } };
    await notifyNewItems(deps);
    await notifyNewItems(deps);
    expect(s.calls).toHaveLength(2);
    expect(s.calls[0]).not.toContain('secret scan');
    expect(s.calls[1]).toContain('The secret scan withheld this change');
    expect(await findSlackThread(configDir, 'C1', '1.0')).toMatchObject({ id: 'o/r#6', kind: 'issue' });
    expect(await findSlackThread(configDir, 'C1', '2.0')).toBeUndefined();
  });

  test('a notice names the stop reason and leaves the tracker comment out', () => {
    const text = slackText(q(1, 'private discussion', { stop: { code: 'stale-run', caption: 'Stalled', sentence: 'Marked as running, but no run has been active for 5h.', actions: ['requeue', 'close'] } }), 'https://hub.example', true);
    expect(text).toContain('Stalled: Marked as running');
    expect(text).toContain('https://hub.example/');
    expect(text).not.toContain('private discussion');
  });

  test('truncates the question to 3000 characters', () => {
    expect(slackText(q(1, 'a'.repeat(5000))).length).toBeLessThan(3100);
  });
});

describe('hub start', () => {
  test('removes the Slack bot token from process.env and childEnv()', async () => {
    const { createHubServer } = await import('./server.js');
    const { createCredentialService } = await import('./credentials.js');
    const d = await mkdtemp(join(tmpdir(), 'slack-hub-'));
    process.env.TASKCELL_SLACK_BOT_TOKEN = 'xoxb-secret';
    process.env.TASKCELL_SLACK_CHANNEL = 'C1';
    const h = createHubServer({ uiDir: d, configDir: d, browseRoot: d, bind: { isLoopback: true, allowAdd: false }, seedRepoPath: d, deps: {} as never, token: 't'.repeat(64) });
    try {
      expect(process.env.TASKCELL_SLACK_BOT_TOKEN).toBeUndefined();
      expect(createCredentialService(d).childEnv().TASKCELL_SLACK_BOT_TOKEN).toBeUndefined();
      expect(createCredentialService(d).childEnv('claude').TASKCELL_SLACK_BOT_TOKEN).toBeUndefined();
    } finally {
      delete process.env.TASKCELL_SLACK_CHANNEL;
      await h.close();
    }
  });
});

describe('slack text redaction', () => {
  test('title and project are redacted like the question body', () => {
    const tok = `ghp_${'a1B2c3D4e5'.repeat(4)}`;
    const text = slackText(q(1, 'x', { title: `T ${tok}`, repoSlug: `o/${tok}` }));
    expect(text).not.toContain(tok);
  });
});

describe('slack and the push lock', () => {
  test('a slow Slack post does not hold the push lock', async () => {
    const configDir = await mkdtemp(join(tmpdir(), 'slack-'));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const fetchImpl = (async () => {
      await gate;
      return new Response(JSON.stringify({ ok: true, ts: '1.2', channel: 'C1' }), { status: 200 });
    }) as unknown as typeof fetch;
    const listWaiting = vi.fn(async () => [q(1, 'hi')]);
    const deps = { configDir, listWaiting, callerOf: async () => undefined, slack: { token: 't', channel: 'C1', fetchImpl } };
    const slow = notifyNewItems(deps);
    await new Promise((r) => setTimeout(r, 20));
    await notifyNewItems(deps); // would return 0 without listing if the lock were still held
    expect(listWaiting).toHaveBeenCalledTimes(2);
    release();
    await slow;
    await rm(configDir, { recursive: true, force: true });
  });
});
