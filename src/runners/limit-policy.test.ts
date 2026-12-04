import { describe, it, expect, vi } from 'vitest';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { limitPolicy, CredentialLimited, PoolEntryLimited } from './limit-policy.js';
import { ProviderLimitError, AgentError } from '../core/errors.js';
import { readCooldowns } from '../core/model-pool.js';
import type { StagePick } from './model-pool-routing.js';

const pick = (provider: string, model: string): StagePick => ({ provider, model, pick: 'config' }) as StagePick;
const implementer = pick('claude', 'a');
const fallback = pick('codex', 'b');
const limit = new ProviderLimitError('claude exited 1: You have hit your limit, resets in 1 hour');

const make = async (over: Partial<Parameters<typeof limitPolicy>[0]> = {}): Promise<{ policy: ReturnType<typeof limitPolicy>; repoPath: string; exhausted: Set<string> }> => {
  const repoPath = await mkdtemp(join(tmpdir(), 'limit-policy-'));
  const exhausted = new Set<string>();
  const policy = limitPolicy({
    repoPath,
    picks: { stage: () => implementer, implementer, fallback },
    stageProvider: () => 'claude',
    exhausted,
    ...over,
  });
  return { policy, repoPath, exhausted };
};

describe('limitPolicy', () => {
  it('rotates the credential while another one has quota', async () => {
    const { policy } = await make({ rotation: { provider: 'claude', hasNext: async () => true } });
    await expect(policy.onRunError(limit, 'implementer')).rejects.toBeInstanceOf(CredentialLimited);
  });

  it('cools the entry and its fallback, then re-routes while a tier has another entry', async () => {
    const { policy, repoPath, exhausted } = await make({ reroute: () => [pick('claude', 'c')] });
    await expect(policy.onRunError(limit, 'implementer')).rejects.toBeInstanceOf(PoolEntryLimited);
    expect([...exhausted]).toEqual(['claude/a', 'codex/b']);
    expect([...(await readCooldowns(repoPath)).keys()].sort()).toEqual(['claude/a', 'codex/b']);
  });

  it('throws the original error once every entry is out, or for a non-limit error', async () => {
    const { policy } = await make({ reroute: () => [implementer] });
    await expect(policy.onRunError(limit, 'implementer')).resolves.toBeUndefined();
    await expect(policy.onRunError(new AgentError('boom'), 'implementer')).resolves.toBeUndefined();
  });

  it('a reviewer limit rotates on the reviewer provider and cools the reviewer entry, not the implementer', async () => {
    const reviewer = pick('claude', 'r');
    const stageProvider = (stage: string): string => (stage === 'reviewer' ? 'claude' : 'codex');
    const stage = (s: string): StagePick => (s === 'reviewer' ? reviewer : implementer);
    const rotating = await make({ picks: { stage, implementer, fallback }, stageProvider, rotation: { provider: 'claude', hasNext: async () => true } });
    await expect(rotating.policy.onRunError(limit, 'reviewer')).rejects.toBeInstanceOf(CredentialLimited);
    await expect(rotating.policy.onRunError(limit, 'implementer')).resolves.toBeUndefined();
    const plain = await make({ picks: { stage, implementer, fallback }, stageProvider });
    await expect(plain.policy.onRunError(limit, 'reviewer')).resolves.toBeUndefined();
    expect([...(await readCooldowns(plain.repoPath)).keys()]).toEqual(['claude/r']);
  });

  it('afterRun cools a rescued stage entry and the credential', async () => {
    const onCredentialCooled = vi.fn(async () => undefined);
    const { policy, repoPath } = await make({ rotation: { provider: 'claude', hasNext: async () => false }, onCredentialCooled });
    await policy.afterRun([{ name: 'implementer', primaryLimitResetAt: new Date(Date.now() + 3_600_000).toISOString() }]);
    expect([...(await readCooldowns(repoPath)).keys()]).toEqual(['claude/a']);
    expect(onCredentialCooled).toHaveBeenCalledOnce();
  });
});
