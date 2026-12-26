import { stat } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { claudeCliKeyEnv, makeProvider } from '../agents/registry.js';
import type { CustomProviderEntry } from '../agents/registry.js';
import { STAGE, type PipelineStage } from '../pipeline/pipeline.js';
import { STAGE_LIBRARY } from './library.js';
import { loopError, type LoopUntil } from './loop.js';
import { FLOW_END, nextError } from './next.js';
import type { FlowDoc, StageDecl, StageOverrides } from './types.js';
import { assertStatePath, stateDir } from '../core/state-path.js';

/**
 * Lower a parsed FlowDoc to `PipelineStage[]` — the array the runner consumes. Each stage's base
 * record comes from the library (by name) or a `ref =` TS export (Layer 2), then HCL overrides are
 * spread on top (last-writer-wins, mirroring resolveRouting). `ref` paths are resolved and confined
 * to `<repoPath>/.taskcell/` (no escape, no symlink). Source order is preserved.
 *
 * A `ref` is `import()`ed into the controller, with its tokens, so refs are off unless the operator
 * enabled them outside the repository (`allowRefs`: `--allow-flow-refs`, or the hub run option
 * `allowFlowRefs`); never from a repo file. With refs on, everything the ref module imports is the
 * operator's trust decision (docs/flows.md).
 */
export async function lowerFlow(
  doc: FlowDoc,
  opts: { repoPath: string; customProviders?: readonly CustomProviderEntry[]; allowRefs?: boolean },
): Promise<PipelineStage[]> {
  const problem = loopError(doc.stages, doc.loops);
  if (problem !== undefined) throw new Error(problem);
  const loop = doc.loops[0];
  // Loop stages are matched in declared order (loopError checked the list is a subsequence).
  let looped = 0;
  const out: PipelineStage[] = [];
  // Transitions name HCL blocks; the run knows stages by their lowered names (a `ref` export's own).
  const lowered = new Map<string, string>([[FLOW_END, FLOW_END]]);
  for (const decl of doc.stages) {
    const base = await resolveBase(decl, opts.repoPath, opts.allowRefs === true);
    // The run records a stage under its lowered name (a `ref` export's own `name`, not the HCL block's), and
    // `after-<stage>` names the provider-stop record of a step after its stage (persistProviderStop).
    if (base.name.startsWith('after-')) {
      throw new Error(`stage name "${base.name}" is reserved: the "after-" prefix is used for records of steps after a stage`);
    }
    const overridden = applyOverrides(base, decl.overrides, opts.customProviders);
    const gated = decl.gate !== undefined ? { ...overridden, gate: decl.gate } : overridden;
    const stage = decl.next !== undefined ? { ...gated, next: decl.next } : gated;
    lowered.set(decl.name, stage.name);
    if (loop !== undefined && loop.stages[looped] === decl.name) {
      looped += 1;
      out.push({ ...stage, loop: { until: loop.until as LoopUntil, max: loop.max } });
    } else out.push(stage);
  }
  // loopError cannot see a `ref` stage's name; the lowered one is known here.
  const repeatedWhere = (match: (s: (typeof out)[number]) => boolean): (typeof out)[number] | undefined =>
    out.find((s) => match(s) && out.some((o) => o !== s && o.name === s.name));
  const repeated = repeatedWhere((s) => s.loop !== undefined);
  if (repeated !== undefined) throw new Error(`loop stage "${repeated.name}" is declared more than once in the flow`);
  // A paused run is resumed by stage name, so a gated stage must not share its lowered name.
  const twin = repeatedWhere((s) => s.gate !== undefined);
  if (twin !== undefined) throw new Error(`gated stage "${twin.name}" is declared more than once in the flow`);
  if (loop?.until === 'review_clean' && !out.some((s) => s.loop !== undefined && s.name === STAGE.REVIEWER)) {
    throw new Error('a loop with until = "review_clean" must list the reviewer stage');
  }
  const named = out.map((s) => s.next === undefined ? s : { ...s, next: s.next.map((n) => ({ ...n, to: lowered.get(n.to)! })) });
  // Again on the lowered names: a `ref` stage may turn out to be a reviewer, or to share a name.
  const unfollowable = nextError(named, named.filter((s) => s.loop !== undefined).map((s) => s.name));
  if (unfollowable !== undefined) throw new Error(unfollowable);
  return named;
}

async function resolveBase(decl: StageDecl, repoPath: string, allowRefs: boolean): Promise<PipelineStage> {
  if (decl.ref !== undefined) {
    if (!allowRefs) {
      throw new Error(
        `stage "${decl.name}" has ref "${decl.ref}", but flow refs are off: a ref runs repository code in the controller, with its tokens. ` +
          'Enable them for this run with --allow-flow-refs (or the hub run option allowFlowRefs).',
      );
    }
    return resolveRef(decl.ref, repoPath);
  }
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
  // A symlink below the state dir (e.g. `.taskcell/scripts -> ../src`) would point the ref at factory-writable code.
  await assertStatePath(repoPath, abs).catch((e: unknown) => {
    throw new Error(`ref "${ref}": ${(e as Error).message} — a ref must be a plain file inside ${root}`);
  });
  const mod = (await import(`${pathToFileURL(abs).href}?v=${version}`)) as Record<string, unknown>;
  const value = mod[exportName];
  if (value === undefined) throw new Error(`ref "${ref}": export "${exportName}" not found`);
  const record = typeof value === 'function' ? (value as () => PipelineStage)() : (value as PipelineStage);
  if (record === null || typeof record !== 'object' || typeof record.name !== 'string') {
    throw new Error(`ref "${ref}": export "${exportName}" is not a PipelineStage`);
  }
  return record;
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
