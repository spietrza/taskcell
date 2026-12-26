import { describe, test, expect } from 'vitest';
import { mkdir, mkdtemp, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { lowerFlow } from './lower.js';
import type { FlowDoc } from './types.js';
import { parseFlowHcl } from './parse.js';

const REPO = fileURLToPath(new URL('./__fixtures__/repo', import.meta.url));

function doc(stages: FlowDoc['stages']): FlowDoc {
  return { name: 'f', label: 'l', stages, loops: [] };
}

test('resolves library stages, applies overrides, preserves order', async () => {
  const stages = await lowerFlow(
    doc([
      { name: 'planner', overrides: { model: 'sonnet', maxTurns: 3 } },
      { name: 'implementer', overrides: {} },
    ]),
    { repoPath: REPO },
  );
  expect(stages.map((s) => s.name)).toEqual(['planner', 'implementer']);
  expect(stages[0]?.model).toBe('sonnet'); // override wins over the library's 'opus'
  expect(stages[0]?.maxTurns).toBe(3);
  expect((stages[0]?.promptTemplate.length ?? 0) > 0).toBe(true); // identity from the library
});

test('resolves a ref stage to a custom TS export', async () => {
  const stages = await lowerFlow(doc([{ name: 'x', ref: 'scripts/custom.ts#myStage', overrides: {} }]), { repoPath: REPO, allowRefs: true });
  expect(stages[0]?.name).toBe('custom');
  expect(stages[0]?.promptTemplate).toMatch(/custom way/);
});

test('resolves a factory-form ref export', async () => {
  const stages = await lowerFlow(doc([{ name: 'x', ref: 'scripts/custom.ts#myFactoryStage', overrides: {} }]), { repoPath: REPO, allowRefs: true });
  expect(stages[0]?.name).toBe('custom-factory');
});

test('applies a provider override as an AgentProvider', async () => {
  const stages = await lowerFlow(doc([{ name: 'planner', overrides: { provider: 'codex' } }]), { repoPath: REPO });
  expect(stages[0]?.provider?.name).toBe('codex');
});

test('rejects an unknown stage with no ref', async () => {
  await expect(lowerFlow(doc([{ name: 'nope', overrides: {} }]), { repoPath: REPO })).rejects.toThrow(/unknown stage "nope"/);
});

test('rejects a ref that escapes .vanguard/', async () => {
  await expect(
    lowerFlow(doc([{ name: 'x', ref: '../../etc/passwd#x', overrides: {} }]), { repoPath: REPO, allowRefs: true }),
  ).rejects.toThrow(/outside|inside .vanguard/i);
});

test('rejects a ref whose export is missing', async () => {
  await expect(
    lowerFlow(doc([{ name: 'x', ref: 'scripts/custom.ts#nope', overrides: {} }]), { repoPath: REPO, allowRefs: true }),
  ).rejects.toThrow(/not found/);
});

test('rejects an unknown provider override', async () => {
  await expect(lowerFlow(doc([{ name: 'planner', overrides: { provider: 'bogus' } }]), { repoPath: REPO })).rejects.toThrow(
    /[Uu]nknown provider "bogus"/,
  );
});

// S6 gate 4: a stage pin only swaps the agent — the sandbox transport env stays the RUN provider's.
// A transport-owning pin (zai, openrouter, meridian, customs) would silently hit the wrong endpoint
// (latent trap for `provider = "zai"` before S6), so lowering rejects it loudly.
test('rejects a stage pinned to a transport-owning provider (zai) with a named error', async () => {
  await expect(lowerFlow(doc([{ name: 'planner', overrides: { provider: 'zai' } }]), { repoPath: REPO })).rejects.toThrow(
    /stage "planner" pins provider "zai".*owns the Claude CLI transport/s,
  );
});

test('rejects a stage pinned to a custom provider; allows a cross-slot pin (codex)', async () => {
  const customs = [
    { index: 0, name: 'my-proxy', spec: { name: 'my-proxy', baseUrl: 'https://llm.example.com', keyEnv: 'K' } },
  ];
  await expect(
    lowerFlow(doc([{ name: 'planner', overrides: { provider: 'my-proxy' } }]), { repoPath: REPO, customProviders: customs }),
  ).rejects.toThrow(/owns the Claude CLI transport/);
  const stages = await lowerFlow(doc([{ name: 'planner', overrides: { provider: 'codex' } }]), { repoPath: REPO });
  expect(stages[0]?.provider?.name).toBe('codex');
});

test('re-imports an edited ref module (mtime cache-bust) — the long-lived sidecar must not run stale code', async () => {
  const repo = await mkdtemp(join(tmpdir(), 'vg-ref-'));
  try {
    const dir = join(repo, '.vanguard', 'scripts');
    await mkdir(dir, { recursive: true });
    const mod = join(dir, 'gen.mjs');
    await writeFile(mod, "export const stage = { name: 'gen', promptTemplate: 'v1' };\n", 'utf8');
    const first = await lowerFlow(doc([{ name: 'x', ref: 'scripts/gen.mjs#stage', overrides: {} }]), { repoPath: repo, allowRefs: true });
    expect(first[0]?.promptTemplate).toBe('v1');

    await writeFile(mod, "export const stage = { name: 'gen', promptTemplate: 'v2' };\n", 'utf8');
    // guarantee a distinct integer mtime even on coarse filesystem clocks
    await utimes(mod, new Date(), new Date(Date.now() + 5000));
    const second = await lowerFlow(doc([{ name: 'x', ref: 'scripts/gen.mjs#stage', overrides: {} }]), { repoPath: repo, allowRefs: true });
    expect(second[0]?.promptTemplate).toBe('v2');
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test('rejects a prototype-key stage name instead of lowering Object.prototype into a stage', async () => {
  await expect(lowerFlow(doc([{ name: 'toString', overrides: {} }]), { repoPath: REPO })).rejects.toThrow(
    /unknown stage "toString"/,
  );
});

test('rejects a ref export whose own name takes the reserved "after-" prefix, whatever the HCL block is called', async () => {
  const repo = await mkdtemp(join(tmpdir(), 'vg-ref-'));
  try {
    const dir = join(repo, '.vanguard', 'scripts');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'after.mjs'), "export const stage = { name: 'after-planner', promptTemplate: 'x' };\n", 'utf8');
    await expect(lowerFlow(doc([{ name: 'x', ref: 'scripts/after.mjs#stage', overrides: {} }]), { repoPath: repo, allowRefs: true })).rejects.toThrow(
      /stage name "after-planner" is reserved/,
    );
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});

test('marks a stage whose model the flow sets (modelFromFlow), not a library default', async () => {
  const stages = await lowerFlow(
    doc([{ name: 'planner', overrides: { model: 'sonnet' } }, { name: 'implementer', overrides: {} }]),
    { repoPath: REPO },
  );
  expect(stages[0]?.modelFromFlow).toBe(true);
  expect(stages[1]?.modelFromFlow).toBeUndefined();
});

describe('flow refs (a ref runs repository code in the controller, so the operator must opt in)', () => {
  async function withRepo(files: Record<string, string>, fn: (repo: string) => Promise<void>): Promise<void> {
    const repo = await mkdtemp(join(tmpdir(), 'vg-ref-'));
    try {
      for (const [rel, content] of Object.entries(files)) {
        await mkdir(dirname(join(repo, rel)), { recursive: true });
        await writeFile(join(repo, rel), content, 'utf8');
      }
      await fn(repo);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  }
  const stageFile = { '.taskcell/scripts/s.mjs': "export const stage = { name: 's', promptTemplate: 'x' };\n" };
  const lower = (repo: string, allowRefs?: boolean): Promise<{ name: string }[]> =>
    lowerFlow(doc([{ name: 'x', ref: 'scripts/s.mjs#stage', overrides: {} }]), { repoPath: repo, ...(allowRefs !== undefined ? { allowRefs } : {}) });

  test('refuses a ref without the operator flag, naming --allow-flow-refs', async () => {
    await withRepo(stageFile, async (repo) => {
      await expect(lower(repo)).rejects.toThrow(/flow refs are off.*--allow-flow-refs/);
      await expect(lower(repo, false)).rejects.toThrow(/--allow-flow-refs/);
    });
  });

  test('accepts a ref with the operator flag', async () => {
    await withRepo(stageFile, async (repo) => {
      expect((await lower(repo, true))[0]?.name).toBe('s');
    });
  });

  test('still refuses a ref reached through a symlinked directory (.taskcell/scripts -> ../src) with the flag', async () => {
    await withRepo({ 'src/s.mjs': "export const stage = { name: 's', promptTemplate: 'x' };\n", '.taskcell/flows/f.hcl': '' }, async (repo) => {
      await symlink(join(repo, 'src'), join(repo, '.taskcell', 'scripts'));
      await expect(lower(repo, true)).rejects.toThrow(/symlink/);
    });
  });
});

test('tags only the loop stages with the loop', async () => {
  const doc = await parseFlowHcl('flow "f" {\n label = "l"\n stage {\n name = "planner"\n }\n stage {\n name = "implementer"\n }\n loop {\n stages = ["implementer"]\n until = "verify_pass"\n max = 2\n }\n}');
  const stages = await lowerFlow(doc, { repoPath: '/nonexistent' });
  expect(stages.map((s) => s.loop)).toEqual([undefined, { until: 'verify_pass', max: 2 }]);
});

test('refuses review_clean when the looped ref stage is not a reviewer', async () => {
  const repoPath = await mkdtemp(join(tmpdir(), 'vg-loop-'));
  await mkdir(join(repoPath, '.taskcell'));
  await writeFile(join(repoPath, '.taskcell', 's.mjs'), "export const s = { name: 'custom', promptTemplate: 'p' };");
  const doc = await parseFlowHcl('flow "f" {\n label = "l"\n stage {\n name = "x"\n ref = "s.mjs#s"\n }\n loop {\n stages = ["x"]\n until = "review_clean"\n max = 2\n }\n}');
  await expect(lowerFlow(doc, { repoPath, allowRefs: true })).rejects.toThrow(/must list the reviewer stage/);
  await rm(repoPath, { recursive: true, force: true });
});

test('refuses a loop stage whose name a ref stage repeats', async () => {
  const repoPath = await mkdtemp(join(tmpdir(), 'vg-loop-'));
  await mkdir(join(repoPath, '.taskcell'), { recursive: true });
  await writeFile(join(repoPath, '.taskcell', 's.mjs'), "export const s = { name: 'implementer', promptTemplate: 'p' };\n");
  const doc = await parseFlowHcl('flow "f" {\n label = "l"\n stage {\n name = "implementer"\n }\n stage {\n name = "x"\n ref = "s.mjs#s"\n }\n loop {\n stages = ["implementer"]\n until = "verify_pass"\n max = 2\n }\n}');
  await expect(lowerFlow(doc, { repoPath, allowRefs: true })).rejects.toThrow(/"implementer" is declared more than once/);
  await rm(repoPath, { recursive: true, force: true });
});

test('refuses a gated ref stage whose lowered name another stage has', async () => {
  const repo = await mkdtemp(join(tmpdir(), 'lower-twin-'));
  try {
    await mkdir(join(repo, '.taskcell/scripts'), { recursive: true });
    await writeFile(join(repo, '.taskcell/scripts/twin.mjs'), "export const stage = { name: 'implementer', promptTemplate: 'x' };\n");
    const twin = { name: 'x', ref: 'scripts/twin.mjs#stage', overrides: {} };
    const gate = { approve: true as const };
    const lower = (stages: FlowDoc['stages']): Promise<unknown> => lowerFlow(doc(stages), { repoPath: repo, allowRefs: true });
    for (const stages of [[{ name: 'implementer', overrides: {} }, { ...twin, gate }], [{ name: 'implementer', overrides: {}, gate }, twin]]) {
      await expect(lower(stages)).rejects.toThrow('gated stage "implementer" is declared more than once in the flow');
    }
  } finally {
    await rm(repo, { recursive: true, force: true });
  }
});
