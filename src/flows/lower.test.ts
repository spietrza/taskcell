import { describe, test, expect } from 'vitest';
import { mkdir, mkdtemp, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { lowerFlow } from './lower.js';
import type { FlowDoc } from './types.js';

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
  const stages = await lowerFlow(doc([{ name: 'x', ref: 'scripts/custom.ts#myStage', overrides: {} }]), { repoPath: REPO });
  expect(stages[0]?.name).toBe('custom');
  expect(stages[0]?.promptTemplate).toMatch(/custom way/);
});

test('resolves a factory-form ref export', async () => {
  const stages = await lowerFlow(doc([{ name: 'x', ref: 'scripts/custom.ts#myFactoryStage', overrides: {} }]), { repoPath: REPO });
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
    lowerFlow(doc([{ name: 'x', ref: '../../etc/passwd#x', overrides: {} }]), { repoPath: REPO }),
  ).rejects.toThrow(/outside|inside .vanguard/i);
});

test('rejects a ref whose export is missing', async () => {
  await expect(
    lowerFlow(doc([{ name: 'x', ref: 'scripts/custom.ts#nope', overrides: {} }]), { repoPath: REPO }),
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
    const first = await lowerFlow(doc([{ name: 'x', ref: 'scripts/gen.mjs#stage', overrides: {} }]), { repoPath: repo });
    expect(first[0]?.promptTemplate).toBe('v1');

    await writeFile(mod, "export const stage = { name: 'gen', promptTemplate: 'v2' };\n", 'utf8');
    // guarantee a distinct integer mtime even on coarse filesystem clocks
    await utimes(mod, new Date(), new Date(Date.now() + 5000));
    const second = await lowerFlow(doc([{ name: 'x', ref: 'scripts/gen.mjs#stage', overrides: {} }]), { repoPath: repo });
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
    await expect(lowerFlow(doc([{ name: 'x', ref: 'scripts/after.mjs#stage', overrides: {} }]), { repoPath: repo })).rejects.toThrow(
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

describe('ref confinement (a ref runs in the controller, so its code must all be human-applied)', () => {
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
  const lower = (repo: string, ref = 'scripts/s.mjs#stage'): Promise<unknown> =>
    lowerFlow(doc([{ name: 'x', ref, overrides: {} }]), { repoPath: repo });

  test('refuses a ref reached through a symlinked directory (.taskcell/scripts -> ../src)', async () => {
    await withRepo({ 'src/s.mjs': "export const stage = { name: 's', promptTemplate: 'x' };\n", '.taskcell/flows/f.hcl': '' }, async (repo) => {
      await symlink(join(repo, 'src'), join(repo, '.taskcell', 'scripts'));
      await expect(lower(repo)).rejects.toThrow(/symlink/);
    });
  });

  test('refuses a ref that imports a module outside the state dir, statically or dynamically', async () => {
    const helper = { 'src/x.mjs': "export const name = 's';\n" };
    await withRepo({ ...helper, '.taskcell/scripts/s.mjs': "import { name } from '../../src/x.mjs';\nexport const stage = { name, promptTemplate: 'x' };\n" }, async (repo) => {
      await expect(lower(repo)).rejects.toThrow(/is outside the state dir/);
    });
    await withRepo({ ...helper, '.taskcell/scripts/s.mjs': "const { name } = await import('../../src/x.mjs');\nexport const stage = { name, promptTemplate: 'x' };\n" }, async (repo) => {
      await expect(lower(repo)).rejects.toThrow(/is outside the state dir/);
    });
  });

  test('refuses a transitive escape, a bare package import and a non-literal import()', async () => {
    await withRepo(
      {
        'src/x.mjs': "export const name = 's';\n",
        '.taskcell/scripts/s.mjs': "export { stage } from './lib/a.mjs';\n",
        '.taskcell/scripts/lib/a.mjs': "export * from '../../../src/x.mjs';\nexport const stage = { name: 's', promptTemplate: 'x' };\n",
      },
      async (repo) => {
        await expect(lower(repo)).rejects.toThrow(/src[\\/]x\.mjs is outside the state dir/);
      },
    );
    await withRepo({ '.taskcell/scripts/s.mjs': "import { z } from 'zod';\nexport const stage = { name: String(z), promptTemplate: 'x' };\n" }, async (repo) => {
      await expect(lower(repo)).rejects.toThrow(/imports "zod"/);
    });
    await withRepo({ '.taskcell/scripts/s.mjs': "const p = '../../src/x.mjs';\nawait import(p);\nexport const stage = { name: 's', promptTemplate: 'x' };\n" }, async (repo) => {
      await expect(lower(repo)).rejects.toThrow(/non-literal import/);
    });
  });

  test('allows node builtins, type-only imports and relative imports that stay in the state dir', async () => {
    await withRepo(
      {
        '.taskcell/scripts/s.ts': "import type { PipelineStage } from '../../src/types.js';\nimport { join } from 'node:path';\nimport { name } from './lib/name.js';\nexport const stage: PipelineStage = { name: join(name), promptTemplate: 'x' };\n",
        '.taskcell/scripts/lib/name.ts': "export const name = 'confined';\n",
      },
      async (repo) => {
        const stages = (await lower(repo, 'scripts/s.ts#stage')) as { name: string }[];
        expect(stages[0]?.name).toBe('confined');
      },
    );
  });
});
