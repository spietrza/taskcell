import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, expectTypeOf, it } from 'vitest';
import { WIRE_PROVIDER_NAMES, appConfigRangeErrors, isModelOrPool, fallbackChainErrors, accountWriteErrors, MAX_ACCOUNTS_PER_PROVIDER, fallbackSlot, FALLBACK_CHAIN_MAX, MAX_RUN_BUDGET_USD } from './wire.js';
import { HUB_POLICY, type Commands } from './hub/commands/index.js';
import { commandIndexSource, desktopCommandsSource, readCommandModules } from './hub/command-codegen.js';
import type { AppConfig, CredentialAccountView, BoardChip, BoardTask, CompleteCallArgs, Finding, Project, ReviewVerdict, RunRecord } from './wire.js';
import { PROVIDER_NAMES, validateProviderChoice } from './agents/registry.js';
import { isCoreMethod, type SidecarDeps } from './sidecar/sidecar.js';

/** Read a source file these contracts pin, by path relative to src/. */
function readSource(relPath: string): string {
  return readFileSync(join(__dirname, relPath), 'utf8');
}

// Mirrors scripts/gen-desktop-wire.ts (which cannot be imported from src/ — rootDir). The
// duplication is self-checking: if either side changes header or paths, the byte compare fails.
function assertByteIdenticalCopy(file: string, tail = ''): void {
  const header = `// GENERATED from src/${file} — do not edit; run pnpm gen:wire\n`;
  const core = join(__dirname, file);
  const desktop = join(__dirname, '..', 'packages', 'hub-client', 'src', file);
  expect(readFileSync(desktop, 'utf8')).toBe(header + readFileSync(core, 'utf8') + tail);
}

const commandModules = (): ReturnType<typeof readCommandModules> => readCommandModules(join(__dirname, 'hub', 'commands'));

function assertZeroImports(file: string): void {
  const source = readSource(file);
  expect(source).not.toMatch(/^\s*import\b/m);
  expect(source).not.toMatch(/\bfrom\s+['"]/);
  expect(source).not.toMatch(/\bimport\s*\(/);
  expect(source).not.toMatch(/\brequire\s*\(/);
}

describe('wire contract (S7)', () => {
  it('models nullable Rust options and opaque config without widening completion permissions', () => {
    expectTypeOf<null>().toExtend<Project['lastRun']>();
    expectTypeOf<null>().toExtend<Project['color']>();
    expectTypeOf<null>().toExtend<AppConfig['source']>();
    expectTypeOf<null>().toExtend<AppConfig['concurrency']>();
    expectTypeOf<AppConfig['customProviders']>().toEqualTypeOf<unknown>();
    expectTypeOf<keyof CompleteCallArgs>().toEqualTypeOf<'system' | 'messages' | 'model' | 'attachments'>();
  });

  it('hub-client copy is byte-identical to header + core source (codegen drift guard — run pnpm gen:wire)', () => {
    assertByteIdenticalCopy('wire.ts', desktopCommandsSource(commandModules(), HUB_POLICY));
  });

  it('the hub command index is the generated one (run pnpm gen:wire)', () => {
    expect(readSource('hub/commands/index.ts')).toBe(commandIndexSource(commandModules()));
  });

  it('BoardTask.waiting is an optional boolean, present in both core and the regenerated hub-client copy (T11)', () => {
    expectTypeOf<BoardTask['waiting']>().toEqualTypeOf<boolean | undefined>();
    expectTypeOf<{ id: string; title: string; column: 'queued'; state: string }>().toExtend<BoardTask>();
    const desktop = readSource('../packages/hub-client/src/wire.ts');
    expect(desktop).toMatch(/^\s*waiting\?: boolean;$/m);
  });

  it('RunRecord.verdict/findings and BoardTask.stage/chips are optional, present in the regenerated hub-client copy (T23)', () => {
    expectTypeOf<RunRecord['verdict']>().toEqualTypeOf<ReviewVerdict | undefined>();
    expectTypeOf<RunRecord['findings']>().toEqualTypeOf<Finding[] | undefined>();
    expectTypeOf<BoardTask['stage']>().toEqualTypeOf<string | undefined>();
    expectTypeOf<BoardTask['chips']>().toEqualTypeOf<BoardChip[] | undefined>();
    expectTypeOf<{ id: string; title: string; column: 'queued'; state: string }>().toExtend<BoardTask>();
    const desktop = readFileSync(join(__dirname, '..', 'packages', 'hub-client', 'src', 'wire.ts'), 'utf8');
    expect(desktop).toMatch(/^\s*stage\?: string;$/m);
    expect(desktop).toMatch(/^\s*chips\?: BoardChip\[\];$/m);
    expect(desktop).toMatch(/^\s*verdict\?: ReviewVerdict;$/m);
  });

  it('wire.ts imports nothing — static, dynamic, or require (webview-safe by construction)', () => {
    assertZeroImports('wire.ts');
  });

  it('WIRE_PROVIDER_NAMES mirrors the registry, including order (the one underivable wire value)', () => {
    expect([...WIRE_PROVIDER_NAMES]).toEqual(PROVIDER_NAMES);
  });
});

// T9: the run-record read path has ONE producer — src/core/run-store.ts — and wire.ts is the contract
// for it: the hub's list_runs/read_run return exactly the core method shapes.
describe('run-record read path (T9)', () => {
  it('the hub forwards both commands to core methods typed by the wire shapes', () => {
    for (const method of ['listRuns', 'readRun'] as const) expect(isCoreMethod(method)).toBe(true);
    expectTypeOf<Awaited<ReturnType<SidecarDeps['listRuns']>>>().toEqualTypeOf<Commands['list_runs']['result']>();
    expectTypeOf<Awaited<ReturnType<SidecarDeps['readRun']>>>().toEqualTypeOf<Commands['read_run']['result']>();
  });
});

describe('hub wire contract', () => {
  it('hub-client copy is byte-identical to header + core source (codegen drift guard — run pnpm gen:wire)', () => {
    assertByteIdenticalCopy('hub-wire.ts');
  });

  it('hub-wire.ts imports nothing — static, dynamic, or require (browser-safe by construction)', () => {
    assertZeroImports('hub-wire.ts');
  });
});

describe('needs-you caption contract', () => {
  it('hub-client copy is byte-identical to header + core source (codegen drift guard — run pnpm gen:wire)', () => {
    assertByteIdenticalCopy('needs-you-caption.ts');
  });

  it('needs-you-caption.ts imports nothing (shared with the browser and React Native)', () => {
    assertZeroImports('needs-you-caption.ts');
  });
});

describe('stations and run labels (the card view\'s shared vocabulary)', () => {
  it.each(['stations.ts', 'run-labels.ts'])('hub-client copy of %s is byte-identical to header + core source (run pnpm gen:wire)', (file) => {
    assertByteIdenticalCopy(file);
  });
});

describe('credential account commands', () => {
  it('are in the wire contract and never return a stored value', () => {
    for (const name of ['save_instance_account', 'delete_instance_account', 'reorder_instance_accounts', 'save_user_account', 'delete_user_account', 'reorder_user_accounts'] as const) {
      expect(HUB_POLICY[name]?.write, name).toBe(true);
    }
    expectTypeOf<Commands['save_instance_account']['result']>().toEqualTypeOf<{ id: string }>();
    expectTypeOf<import('./wire.js').CredentialAccountView>().not.toHaveProperty('value');
    expect(readSource('wire.ts')).not.toMatch(/interface CredentialAccountView \{[^}]*\bvalue\b/);
  });
});

describe('codex account wire contract', () => {
  it('accepts a codex provider on the account RPCs and a provider-scoped reorder', () => {
    expectTypeOf<Commands['save_user_account']['args']['provider']>().toEqualTypeOf<'claude' | 'codex'>();
    expectTypeOf<Commands['reorder_user_accounts']['args']>().toHaveProperty('provider');
    expectTypeOf<import('./wire.js').CredentialRotation>().toHaveProperty('release');
    expectTypeOf<import('./wire.js').CredentialRotation>().toHaveProperty('saveRotated');
  });
});

describe('fallbackChainErrors (shared by write_app_config and the Settings form)', () => {
  const opts = { primary: 'claude', providers: ['claude', 'codex', 'cursor', 'meridian'] };
  it('a valid chain passes; absent means none', () => {
    expect(fallbackChainErrors([{ provider: 'codex', model: 'gpt-6-sol' }, { provider: 'claude', model: 'sonnet' }], opts)).toEqual({ rows: [undefined, undefined] });
    expect(fallbackChainErrors(undefined, opts)).toEqual({ rows: [] });
  });
  it('flags an unknown provider, a bad model, a duplicate, the Engine itself and meridian per row', () => {
    const { rows } = fallbackChainErrors([{ provider: 'nope' }, { provider: 'codex', model: 'a,b' }, { provider: 'cursor' }, { provider: 'cursor' }, { provider: 'claude' }, { provider: 'meridian' }], opts);
    expect(rows[0]).toMatch(/Unknown provider/);
    expect(rows[1]).toMatch(/Invalid model/);
    expect(rows[2]).toBeUndefined();
    expect(rows[3]).toMatch(/Already/);
    expect(rows[4]).toMatch(/Engine itself/);
    expect(rows[5]).toMatch(/meridian/);
  });
  it('refuses a single entry on the Engine\'s provider and a chain over the cap', () => {
    expect(fallbackChainErrors([{ provider: 'claude', model: 'sonnet' }], opts).list).toMatch(/add a second entry/);
    // A lone entry on the Engine's transport slot (claude → zai / openrouter) is refused too; with a second entry it is fine.
    expect(fallbackChainErrors([{ provider: 'zai' }], { ...opts, providers: [...opts.providers, 'zai'] }).list).toMatch(/provider or transport/);
    expect(fallbackChainErrors([{ provider: 'zai' }, { provider: 'codex' }], { ...opts, providers: [...opts.providers, 'zai'] }).list).toBeUndefined();
    expect(fallbackChainErrors([{ provider: 'codex' }], opts).list).toBeUndefined();
    // A team default has no Engine yet: a lone zai is the project's call.
    expect(fallbackChainErrors([{ provider: 'zai' }], { primary: '' }).list).toBeUndefined();
    const long = Array.from({ length: FALLBACK_CHAIN_MAX + 1 }, (_, i) => ({ provider: 'codex', model: `m${i}` }));
    expect(fallbackChainErrors(long, opts).list).toMatch(/at most 8/);
  });
});

describe('fallbackSlot', () => {
  it('agrees with the registry: two built-ins share a slot exactly when the registry says their transports collide', () => {
    for (const a of PROVIDER_NAMES) {
      for (const b of PROVIDER_NAMES) {
        if (a === b) continue;
        let collide = false;
        try {
          validateProviderChoice({ provider: a, fallbackProvider: b });
        } catch {
          collide = true;
        }
        expect(fallbackSlot(a) === fallbackSlot(b), `${a} / ${b}`).toBe(collide);
      }
    }
  });
});

describe('appConfigRangeErrors budgetUsd', () => {
  it('rejects a budget above the run ceiling, accepts the ceiling and 0', () => {
    expect(appConfigRangeErrors({ budgetUsd: MAX_RUN_BUDGET_USD + 1 }).budgetUsd).toMatch(/from 0 to 25/);
    expect(appConfigRangeErrors({ budgetUsd: MAX_RUN_BUDGET_USD }).budgetUsd).toBeUndefined();
    expect(appConfigRangeErrors({ budgetUsd: 0 }).budgetUsd).toBeUndefined();
  });
});

describe('escalate model grammar (--escalate-model)', () => {
  it('accepts a plain model and a provider/model[:weight] pool', () => {
    for (const v of ['opus', 'openrouter/auto', 'claude/opus:2, codex/gpt-5:1', 'claude/opus,codex/gpt-5', 'codex/gpt-5:1']) expect(isModelOrPool(v)).toBe(true);
  });
  it('rejects a malformed pool or model, as parseModelPool does at run start', () => {
    for (const v of ['opus,', 'opus, sonnet', 'claude/opus:0', '/opus:1', 'claude/:1', 'Bad/opus:1', 'x; id', 'claude/opus:2,,codex/gpt-5']) expect(isModelOrPool(v)).toBe(false);
  });
  it('is an appConfigRangeErrors field, blank is unset', () => {
    expect(appConfigRangeErrors({ escalateModel: 'opus, sonnet' }).escalateModel).toMatch(/Escalate model must be/);
    expect(appConfigRangeErrors({ escalateModel: ' claude/opus:2, codex/gpt-5:1 ' }).escalateModel).toBeUndefined();
    expect(appConfigRangeErrors({ escalateModel: ' ' }).escalateModel).toBeUndefined();
  });
});

describe('accountWriteErrors', () => {
  const acct = (i: number, over: Partial<CredentialAccountView> = {}): CredentialAccountView => ({ id: `a${i}`, provider: 'claude', name: `Key ${i}`, type: 'api-key', enabled: true, ...over });
  const draft = (name: string, over: Partial<Parameters<typeof accountWriteErrors>[2]> = {}): Parameters<typeof accountWriteErrors>[2] => ({ provider: 'claude', name, type: 'api-key', enabled: true, ...over });

  it('accepts a fresh valid name', () => {
    expect(accountWriteErrors([acct(1)], undefined, draft('Work'))).toEqual({ needsTermsAck: false });
  });
  it('rejects empty, over-long and control-character names', () => {
    for (const n of ['', 'x'.repeat(65), 'a\nb', 'a\x7fb']) expect(accountWriteErrors([], undefined, draft(n)).name).toMatch(/1-64/);
  });
  it('rejects a case-insensitive duplicate, but not the account itself', () => {
    expect(accountWriteErrors([acct(1)], undefined, draft('KEY 1')).name).toMatch(/already has that name/);
    expect(accountWriteErrors([acct(1)], acct(1), draft('KEY 1', { id: 'a1' })).name).toBeUndefined();
  });
  it('caps new accounts only', () => {
    const full = Array.from({ length: MAX_ACCOUNTS_PER_PROVIDER }, (_, i) => acct(i));
    expect(accountWriteErrors(full, undefined, draft('New')).cap).toMatch(/at most 20 claude/);
    expect(accountWriteErrors(full, full[0], draft('Renamed', { id: 'a0' })).cap).toBeUndefined();
  });
  it('needs the terms acknowledgement only when enabling a second subscription token', () => {
    const sub = acct(1, { type: 'subscription' });
    expect(accountWriteErrors([sub], undefined, draft('S2', { type: 'subscription' })).needsTermsAck).toBe(true);
    expect(accountWriteErrors([sub], undefined, draft('S2', { type: 'subscription', enabled: false })).needsTermsAck).toBe(false);
    expect(accountWriteErrors([sub], undefined, draft('K', { type: 'api-key' })).needsTermsAck).toBe(false);
    expect(accountWriteErrors([], undefined, draft('S1', { type: 'subscription' })).needsTermsAck).toBe(false);
    const off = acct(2, { type: 'subscription', enabled: false });
    expect(accountWriteErrors([sub, off], off, draft(off.name, { id: 'a2', type: 'subscription' })).needsTermsAck).toBe(true);
    expect(accountWriteErrors([sub, acct(2, { type: 'subscription' })], acct(2, { type: 'subscription' }), draft('Key 2', { id: 'a2', type: 'subscription' })).needsTermsAck).toBe(false);
  });
});
