import { readFile, stat } from 'node:fs/promises';
import { isBuiltin } from 'node:module';
import { dirname, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { claudeCliKeyEnv, makeProvider } from '../agents/registry.js';
import type { CustomProviderEntry } from '../agents/registry.js';
import type { PipelineStage } from '../pipeline/pipeline.js';
import { STAGE_LIBRARY } from './library.js';
import type { FlowDoc, StageDecl, StageOverrides } from './types.js';
import { assertStatePath, stateDir } from '../core/state-path.js';

/**
 * Lower a parsed FlowDoc to `PipelineStage[]` — the array the runner consumes. Each stage's base
 * record comes from the library (by name) or a `ref =` TS export (Layer 2), then HCL overrides are
 * spread on top (last-writer-wins, mirroring resolveRouting). `ref` paths are resolved and confined
 * to `<repoPath>/.taskcell/` (no escape). Source order is preserved.
 */
export async function lowerFlow(
  doc: FlowDoc,
  opts: { repoPath: string; customProviders?: readonly CustomProviderEntry[] },
): Promise<PipelineStage[]> {
  const out: PipelineStage[] = [];
  for (const decl of doc.stages) {
    const base = await resolveBase(decl, opts.repoPath);
    // The run records a stage under its lowered name (a `ref` export's own `name`, not the HCL block's), and
    // `after-<stage>` names the provider-stop record of a step after its stage (persistProviderStop).
    if (base.name.startsWith('after-')) {
      throw new Error(`stage name "${base.name}" is reserved: the "after-" prefix is used for records of steps after a stage`);
    }
    out.push(applyOverrides(base, decl.overrides, opts.customProviders));
  }
  return out;
}

async function resolveBase(decl: StageDecl, repoPath: string): Promise<PipelineStage> {
  if (decl.ref !== undefined) return resolveRef(decl.ref, repoPath);
  // Object.hasOwn: STAGE_LIBRARY inherits Object.prototype, so a plain lookup on a stage named
  // "toString" would return the inherited function and spread it into a corrupt PipelineStage.
  const record = Object.hasOwn(STAGE_LIBRARY, decl.name) ? STAGE_LIBRARY[decl.name] : undefined;
  if (record === undefined) {
    throw new Error(`unknown stage "${decl.name}": not in the stage library and no ref given`);
  }
  // applyOverrides always spreads into a fresh object, so returning the shared record is safe.
  return record;
}

async function resolveRef(ref: string, repoPath: string): Promise<PipelineStage> {
  const hash = ref.indexOf('#');
  if (hash <= 0 || hash === ref.length - 1) {
    throw new Error(`invalid ref "${ref}": expected "relpath#export"`);
  }
  const rel = ref.slice(0, hash);
  const exportName = ref.slice(hash + 1);
  const root = resolve(stateDir(repoPath));
  const abs = resolve(root, rel);
  if (abs !== root && !abs.startsWith(root + sep)) {
    throw new Error(`ref "${ref}" resolves outside ${stateDir(repoPath)} — refs must stay inside the repo's .taskcell/ (or legacy .vanguard/)`);
  }
  // Cache-bust by mtime (integer — a fractional query breaks vite's transform in tests): the
  // sidecar child is long-lived and ESM caches by URL, so without this an edited ref TS silently
  // runs its stale cached version on the next app run. Also turns a missing file into a clear
  // error instead of ERR_MODULE_NOT_FOUND.
  let version: number;
  try {
    version = Math.trunc((await stat(abs)).mtimeMs);
  } catch {
    throw new Error(`ref "${ref}": no file at ${abs}`);
  }
  await assertRefGraphConfined(ref, abs, root, repoPath);
  const mod = (await import(`${pathToFileURL(abs).href}?v=${version}`)) as Record<string, unknown>;
  const value = mod[exportName];
  if (value === undefined) throw new Error(`ref "${ref}": export "${exportName}" not found`);
  const record = typeof value === 'function' ? (value as () => PipelineStage)() : (value as PipelineStage);
  if (record === null || typeof record !== 'object' || typeof record.name !== 'string') {
    throw new Error(`ref "${ref}": export "${exportName}" is not a PipelineStage`);
  }
  return record;
}

/** JS/TS module extensions: exactly the ones copy-back holds under the state dir (CI_CONFIG_RULE). */
const MODULE_EXT_RE = /\.[cm]?[jt]sx?$/i;
const MODULE_EXTS = ['.ts', '.mts', '.cts', '.tsx', '.js', '.mjs', '.cjs', '.jsx'];
// `import … from 'x'`, `export … from 'x'`, `import 'x'`; group 1 marks `import type`/`export type`, which TS erases.
const STATIC_IMPORT_RE = /\b(?:import|export)\s*(type\b)?(?:[^'"`;()]*?\bfrom)?\s*(['"])([^'"\n]*)\2/g;
// `import(…)` / `require(…)`; group 2 is the specifier when it is a plain string literal.
const CALL_IMPORT_RE = /\b(?:import|require)\s*\(\s*(?:(['"])([^'"\n]*)\1\s*\))?/g;

/**
 * A ref is `import()`ed into the controller (with its tokens), so its whole runtime import graph must
 * be human-applied code: copy-back holds JS/TS under the state dir only (docs/flows.md). Walks the graph
 * statically before anything is imported: every module must sit under the state dir with no symlink on
 * its path (assertStatePath), and every runtime import must be a Node builtin or a relative path that
 * stays there. A bare package, a non-literal `import()`/`require()`, or a path leaving the state dir
 * refuses the ref. Type-only imports are erased and skipped. Fails closed: a match inside a comment or
 * string counts too.
 */
async function assertRefGraphConfined(ref: string, entry: string, root: string, repoPath: string): Promise<void> {
  const refuse = (file: string, why: string): Error => new Error(`ref "${ref}": ${file} ${why} — a ref and everything it imports must stay inside ${root}`);
  const confine = async (file: string): Promise<void> => {
    if (!file.startsWith(root + sep)) throw refuse(file, 'is outside the state dir');
    await assertStatePath(repoPath, file).catch((e: unknown) => {
      throw refuse(file, `is not a plain path (${(e as Error).message})`);
    });
  };
  const seen = new Set<string>();
  const queue = [entry];
  for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
    if (seen.has(file)) continue;
    seen.add(file);
    await confine(file);
    if (!MODULE_EXT_RE.test(file)) throw refuse(file, 'is not a JS/TS module');
    const src = await readFile(file, 'utf8');
    const specs: string[] = [];
    for (const m of src.matchAll(STATIC_IMPORT_RE)) if (m[1] === undefined) specs.push(m[3] as string);
    for (const m of src.matchAll(CALL_IMPORT_RE)) {
      if (m[2] === undefined) throw refuse(file, 'has a non-literal import()/require()');
      specs.push(m[2]);
    }
    for (const spec of specs) {
      if (isBuiltin(spec)) continue;
      if (!spec.startsWith('./') && !spec.startsWith('../')) throw refuse(file, `imports "${spec}" (only node builtins and relative paths are allowed)`);
      const targets = await moduleCandidates(resolve(dirname(file), spec.replace(/[?#].*$/, '')));
      if (targets.length === 0) throw refuse(file, `imports "${spec}", which does not exist`);
      for (const target of targets) {
        if (/\.json$/i.test(target)) await confine(target);
        else queue.push(target);
      }
    }
  }
}

/** Every existing file a relative specifier could load (as written, a `.ts` source behind a `.js`
 * specifier, or extensionless): which one wins depends on the loader, so all are checked. */
async function moduleCandidates(abs: string): Promise<string[]> {
  const candidates = [...new Set([abs, abs.replace(/\.([cm]?)js(x?)$/i, '.$1ts$2'), ...MODULE_EXTS.map((ext) => abs + ext)])];
  const isFile = await Promise.all(candidates.map(async (c) => (await stat(c).catch(() => undefined))?.isFile() === true));
  return candidates.filter((_, i) => isFile[i]);
}

function applyOverrides(
  base: PipelineStage,
  o: StageOverrides,
  customs?: readonly CustomProviderEntry[],
): PipelineStage {
  // Every StageOverrides key is a PipelineStage field except `provider`, a name that resolves to an
  // AgentProvider. So spread the rest through and resolve provider on top.
  const { provider, ...rest } = o;
  return {
    ...base,
    ...rest,
    ...(rest.model !== undefined ? { modelFromFlow: true } : {}),
    ...(provider !== undefined ? { provider: resolveProvider(provider, base.name, customs) } : {}),
  };
}

function resolveProvider(
  name: string,
  stageName: string,
  customs?: readonly CustomProviderEntry[],
): ReturnType<typeof makeProvider> {
  // A stage pin only swaps the AGENT for that stage; the sandbox transport env (ANTHROPIC_BASE_URL
  // + token) is fixed per-run by selectAgents from the run's --provider. A pinned provider that
  // owns the Claude CLI transport (zai, openrouter, meridian, customs) would therefore silently run
  // against the RUN provider's endpoint with the pin's forced model — reject loudly instead.
  // (claudeCliKeyEnv doubles as the unknown-name check: it throws the listing error.)
  if (claudeCliKeyEnv(name, customs) !== undefined) {
    throw new Error(
      `unknown provider configuration: stage "${stageName}" pins provider "${name}", which owns the ` +
        `Claude CLI transport — per-stage transport rerouting is not supported; set it as the run's --provider instead`,
    );
  }
  return makeProvider(name, customs);
}
