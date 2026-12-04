import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Box, FileText, GitPullRequest, ListChecks, Lock, ScanEye, Tag, type LucideIcon } from 'lucide-react';
import { Button, CodeBlock, Input, cn } from '@/ui';
import { gateProps, usePhone } from '../../hooks';
import { apiCapabilitiesCached } from '../../ipc';
import { hub } from '../../transport';
import { STATIONS, STATION_LABEL, STATION_SHORT, type Station } from '../../stations';
import { effectiveRunLocation, resolveTaskSource, runLocationLabel, taskSourceLabel } from '../../platform';
import { errorClause } from '../../errors';
import { appConfigRangeErrors, DEFAULT_RUN_MAX_COST_USD, fallbackChainErrors, MAX_RUN_BUDGET_USD, type FallbackEntry } from '../../wire';
import { Field, Select } from '../settings/fields';
import { useConfigForm } from '../settings/configForm';
import { PROVIDER_CHOICES, providerLabel } from '../settings/customProviders';
import { AutoMerge } from '../settings/AutoMerge';
import { FallbackChain } from '../settings/FallbackChain';
import { WorkflowEditor } from '../workflow/WorkflowEditor';
import { setUrlParam, urlParam } from '../../screenUrl';
import { AutoRun } from './AutoRun';
import { asCode } from './asCode';
import { LineHistory } from './LineHistory';
import { stationSummary } from './stationSummary';

const ICON: Record<Station, LucideIcon> = { card: Tag, spec: FileText, cell: Box, gates: ListChecks, review: ScanEye, pr: GitPullRequest };

/** A read-only line in a station editor: a fact the hub cannot change here (`locked`: nothing can change it). */
function FactRow({ label, value, note, locked }: { label: string; value: string; note?: string; locked?: boolean }) {
  return (
    <div className="space-y-1 p-4">
      <div className="caption flex items-center gap-1.5">
        {locked && <Lock className="size-3" aria-hidden />}
        {label}
      </div>
      <div className="font-mono text-sm">{value}</div>
      {note !== undefined && <p className="text-xs text-muted-foreground">{note}</p>}
    </div>
  );
}

/** The cell that holds one editor field of a station. */
const Cell = ({ children }: { children: ReactNode }) => <div className="p-4">{children}</div>;

/**
 * Settings → Line: the factory as six stations. Each station edits the app.json fields it owns; Publish is
 * the same save as General (it writes `.taskcell/app.json`, it does not commit it).
 */
export function LineEditor({ project }: { project: string }) {
  const form = useConfigForm(project);
  const { cfg, cfgStatus, dirty, saved, saveError, saveGate, lastSaved, set, customs, customErrors, customsValid, rangeErrors, savable, save, discard } = form;
  // A deep link names its station (`…&section=line&station=card`, the Home tile's Auto-run); else Gates. A phone
  // preselects nothing: the station's panel sits below six tiles, off-screen, so it opens on a tap and scrolls in.
  const phone = usePhone();
  const [station, setStation] = useState<Station | null>(() => STATIONS.find((s) => s === urlParam('station')) ?? (phone ? null : 'gates'));
  const panelRef = useRef<HTMLElement>(null);
  const tapped = useRef(false);
  useEffect(() => {
    if (!tapped.current || !phone) return;
    tapped.current = false;
    panelRef.current?.scrollIntoView?.({ block: 'start', behavior: 'smooth' });
  }, [station, phone]);
  const [flowNames, setFlowNames] = useState<string[]>([]);
  const [published, setPublished] = useState(0);
  // The team default a project without its own chain inherits (the team that lists this repository and sets one).
  const [teamChain, setTeamChain] = useState<FallbackEntry[] | undefined>();
  useEffect(() => {
    let live = true;
    void hub()
      .call('list_teams', undefined)
      .then((teams) => {
        const held = (Array.isArray(teams) ? teams : []).filter((t) => t.repositories.includes(project) && t.fallbackChain !== undefined);
        if (live) setTeamChain(held.length === 1 ? held[0]!.fallbackChain : undefined);
      })
      .catch(() => undefined);
    return () => { live = false; };
  }, [project]);

  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const [caps, repo] = await Promise.all([apiCapabilitiesCached(), hub().call('api_list_flows', { repoPath: project })]);
        const names = [...caps.flows.map((f) => f.name), ...repo.flows.flatMap((f) => (f.name !== undefined && f.error === undefined ? [f.name] : []))];
        if (live) setFlowNames([...new Set(names)]);
      } catch {
        /* keep the empty list: the picker still shows the stored value */
      }
    })();
    return () => { live = false; };
  }, [project]);

  const publish = async (): Promise<void> => {
    await save();
    setPublished((n) => n + 1);
  };

  const healthyCustomNames = customs.filter((_, i) => customErrors[i] === undefined).map((r) => r.name);
  const providerOptions = [...PROVIDER_CHOICES, ...healthyCustomNames];
  const taskSource = resolveTaskSource(cfg);
  const engine = cfg.provider || 'claude';
  // An entry must run on a stored credential: meridian and keyless customs cannot, and the Engine itself is row 0.
  const chainProviders = [...PROVIDER_CHOICES, ...healthyCustomNames].filter((p) => p !== 'meridian');
  const chainErrors = fallbackChainErrors(cfg.fallbackChain, { primary: engine, providers: chainProviders });
  const chainValid = chainErrors.list === undefined && chainErrors.rows.every((r) => r === undefined);
  const runner = runLocationLabel(effectiveRunLocation(taskSource, cfg.runLocation));
  // Errors in fields only General edits still block Publish: say where to fix them.
  const generalErrors = [
    ...(customsValid ? [] : ['custom providers']),
    ...(chainValid ? [] : ['fallback chain']),
    ...(['concurrency', 'usageCapPct'] as const).filter((k) => appConfigRangeErrors(cfg)[k] !== undefined),
  ];

  const flowNote = cfg.flow ? `Custom flow "${cfg.flow}" overrides this: it runs its own stages and models.` : undefined;

  const editor: ReactNode = (() => {
    switch (station) {
      case 'card':
        return (
          <>
            <Cell>
              <Field label="Trigger label" help="The label that hands an issue to the factory. The Board lists only issues that carry it, New card adds it, and a hub that runs cards itself starts the ones that get it. Empty: the Board lists every issue and the hub starts on the ready for agent label.">
                <Input value={cfg.label ?? ''} onChange={(e) => set('label', e.target.value || undefined)} className="w-full" placeholder="ready for agent" />
              </Field>
            </Cell>
            <FactRow label="Card source" value={taskSource === undefined ? 'not chosen' : taskSourceLabel(taskSource)} note="Chosen in General." />
          </>
        );
      case 'spec':
        return (
          <>
            <Cell>
              <Field label="Plan first" hint="— run a planner stage before implement (--plan)" help={flowNote ?? 'Default: off, the standard flow implements first.'}>
                <label className="flex items-center gap-2 text-sm">
                  <input type="checkbox" checked={cfg.plan === true} disabled={Boolean(cfg.flow)} onChange={(e) => set('plan', e.target.checked ? true : undefined)} />
                  Plan before implementing
                </label>
              </Field>
            </Cell>
            <Cell>
              <Field label="Tech-spec model" hint="— the model of the tech-spec stage (--spec-model, `taskcell watch` only)" help="Default when empty: haiku on Claude, or the provider's own model. Applies to the watch command the Fleet starts; a hub-started run has no tech-spec stage.">
                <Input value={cfg.specModel ?? ''} onChange={(e) => set('specModel', e.target.value || undefined)} className="w-full font-mono text-xs" placeholder="haiku" />
              </Field>
            </Cell>
            <FactRow label="Runs with flow" value={cfg.flow || 'Standard (no custom flow)'} note="Pick the flow under Custom flows." />
          </>
        );
      case 'cell':
        return (
          <>
            <Cell>
              <Field label="Engine" hint="— which model service runs the stages">
                <Select value={cfg.provider ?? ''} onChange={(v) => set('provider', v || undefined)} options={providerOptions} danglingLabel={(v) => (providerLabel(v) !== v ? providerLabel(v) : `${v} (not configured)`)} />
              </Field>
            </Cell>
            <Cell>
              <Field label="Fallback chain" hint="— where a run continues when the Engine hits a provider limit">
                <FallbackChain engine={engine} chain={cfg.fallbackChain} providers={chainProviders} inherited={teamChain} onChange={(c) => set('fallbackChain', c)} />
              </Field>
            </Cell>
            <Cell>
              <Field label="Budget cap per run" error={rangeErrors.budgetUsd}>
                <Input type="number" min={0} max={MAX_RUN_BUDGET_USD} value={cfg.budgetUsd || ''} onChange={(e) => set('budgetUsd', e.target.value ? Number(e.target.value) : undefined)} className="w-full" placeholder={`$${DEFAULT_RUN_MAX_COST_USD} per repair call (default)`} />
              </Field>
            </Cell>
            <FactRow label="Runner" value={runner} note="Chosen in General (Runs on)." />
          </>
        );
      case 'gates':
        return (
          <>
            <Cell>
              <Field label="Verify command" hint="— the Proof of Work; runs inside the cell, exit 0 is green">
                <Input value={cfg.verifyCmd ?? ''} onChange={(e) => set('verifyCmd', e.target.value || undefined)} className="w-full font-mono text-xs" placeholder="pnpm typecheck && pnpm test" />
              </Field>
            </Cell>
            <Cell>
              <Field label="Repair rounds" hint="— how many times a red gate sends the work back (--max-repair-iterations)" error={rangeErrors.maxRepairIterations} help="Default when empty: 2.">
                <Input type="number" min={1} step={1} value={cfg.maxRepairIterations ?? ''} onChange={(e) => set('maxRepairIterations', e.target.value ? Number(e.target.value) : undefined)} className="w-full" placeholder="2" />
              </Field>
            </Cell>
            <Cell>
              <Field label="Escalate model" hint="— the model for the 2nd and later repairs (--escalate-model)" error={rangeErrors.escalateModel} help={cfg.flow ? `Flow "${cfg.flow}" is set: an implementer whose model the flow sets is never escalated.` : 'Default when empty: it stays on the implementer model.'}>
                <Input value={cfg.escalateModel ?? ''} onChange={(e) => set('escalateModel', e.target.value || undefined)} className="w-full font-mono text-xs" placeholder="implementer model" />
              </Field>
            </Cell>
            <FactRow label="Secret scan" value="always on · host side" note="A hit pushes nothing. Can't be turned off." locked />
            <FactRow label="CI config edits" value="dropped" note="Changes under the CI config paths never leave the cell. Can't be turned off." locked />
          </>
        );
      case 'review':
        return (
          <>
            <Cell>
              <Field label="Review engine" hint="— optional; a different built-in provider reviews the work (custom providers cannot review)">
                <Select value={cfg.reviewProvider ?? ''} onChange={(v) => set('reviewProvider', v || undefined)} options={[...PROVIDER_CHOICES, ...(cfg.reviewProvider === 'meridian' ? ['meridian'] : [])]} danglingLabel={(v) => (providerLabel(v) !== v ? providerLabel(v) : `${v} (not supported)`)} />
              </Field>
            </Cell>
            <FactRow label="Review model" value="set by --review-model, or the reviewer stage in Custom flows (the flow wins)" />
          </>
        );
      case 'pr':
        return (
          <Cell>
            <Field label="Default target branch" hint="— where pull requests go when a card names none (default main)">
              <Input value={cfg.baseBranch ?? ''} onChange={(e) => set('baseBranch', e.target.value || undefined)} className="w-full font-mono text-xs" placeholder="main" />
            </Field>
          </Cell>
        );
    }
  })();

  const canEdit = dirty && lastSaved !== null;

  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_21rem]">
      <div className="min-w-0 space-y-5">
        {/* Sticky: Publish stays reachable however far the page scrolls. */}
        <header className="sticky top-0 z-10 flex flex-wrap items-end gap-3 bg-background py-1">
          <div className="min-w-0">
            <div className="caption">.taskcell/app.json</div>
            <h2 className="text-2xl font-semibold tracking-tight sm:text-3xl">Your line, station by station.</h2>
          </div>
          <div className="ml-auto flex items-center gap-2">
            {canEdit && (
              <Button variant="text" color="secondary" onClick={discard}>
                Discard
              </Button>
            )}
            <Button {...gateProps(saveGate)} onClick={publish} disabled={!savable || saveGate?.allowed === false}>
              {saved ? 'Published' : 'Publish'}
            </Button>
          </div>
        </header>
        {saveError !== null && (
          <p role="alert" className="text-sm text-destructive-text">
            Settings were not saved: {errorClause(saveError)}. Fix it and publish again.
          </p>
        )}
        {dirty && generalErrors.length > 0 && (
          <p role="alert" className="text-sm text-destructive-text">
            Publish is blocked: fix {generalErrors.join(' and ')} in General.
          </p>
        )}
        {cfgStatus === 'error' && (
          <div role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-muted-foreground">
            <span className="font-semibold text-destructive-text">.taskcell/app.json is unreadable</span> — fix its JSON by hand before editing here; publishing now would replace the whole file.
          </div>
        )}

        {cfgStatus === 'loading' ? (
          <div className="rounded-lg border border-border p-5 text-sm text-muted-foreground">Loading…</div>
        ) : (
          <>
            <div role="group" aria-label="Stations" className="grid grid-cols-1 gap-2 sm:grid-cols-3 xl:grid-cols-6">
              {STATIONS.map((key, i) => {
                const Icon = ICON[key];
                const on = station === key;
                return (
                  <button
                    key={key}
                    type="button"
                    aria-pressed={on}
                    onClick={() => {
                      tapped.current = true;
                      setStation(key);
                      setUrlParam('station', key);
                    }}
                    className={cn(
                      'flex min-w-0 flex-col items-stretch justify-start self-stretch rounded-lg border p-3 text-left transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary',
                      on ? 'border-foreground bg-muted/40' : 'border-border hover:bg-muted/40',
                    )}
                  >
                    <span className="flex items-center justify-between text-muted-foreground">
                      <Icon className="size-4" aria-hidden />
                      <span className="text-xs tabular-nums">{String(i + 1).padStart(2, '0')}</span>
                    </span>
                    <span className="mt-2 block font-semibold">{STATION_SHORT[key]}</span>
                    <span className="mt-1 block space-y-0.5 text-xs text-muted-foreground">
                      {stationSummary(key, cfg).map((l) => (
                        <span key={l} className="block break-words">· {l}</span>
                      ))}
                    </span>
                  </button>
                );
              })}
            </div>

            {station === null ? (
              <p className="text-sm text-muted-foreground">Pick a station to see and edit its settings.</p>
            ) : (
            <section ref={panelRef} aria-label={`${STATION_LABEL[station]} settings`} className="scroll-mt-16 overflow-hidden rounded-lg border border-border">
              <div className="caption border-b border-border px-4 py-3">
                {STATION_LABEL[station]} <span className="font-normal">· {String(STATIONS.indexOf(station) + 1).padStart(2, '0')}</span>
              </div>
              <div
                className="grid grid-cols-1 divide-y divide-border sm:grid-cols-2 sm:[&>*:nth-child(even)]:border-l sm:[&>*:nth-child(even)]:border-border [&>*]:min-w-0"
                // Enter in a single-line field publishes, as General's form does; a select or a button keeps its own Enter.
                onKeyDown={(e) => {
                  if (e.key !== 'Enter' || e.nativeEvent.isComposing || !(e.target instanceof HTMLInputElement) || !savable) return;
                  e.preventDefault();
                  void publish();
                }}
              >
                {editor}
              </div>
              {station === 'card' && (
                <div className="border-t border-border p-4">
                  <AutoRun project={project} taskSource={taskSource} />
                </div>
              )}
              {station === 'pr' && (
                <div className="border-t border-border p-4">
                  <p className="mb-2 text-xs text-muted-foreground">Auto-merge has its own save: changing the mode opens a pull request, separate from Publish.</p>
                  <AutoMerge project={project} />
                </div>
              )}
            </section>
            )}

            <details className="rounded-lg border border-border">
              <summary className="cursor-pointer px-4 py-3 text-sm font-semibold">Custom flows (advanced)</summary>
              <div className="space-y-3 border-t border-border p-4">
                <Field label="Runs with flow" hint="— runs the Hub starts for this project use it, so the models set below apply; — = the standard flow">
                  <Select value={cfg.flow ?? ''} onChange={(v) => set('flow', v || undefined)} options={flowNames} danglingLabel={(v) => `${v} (not found)`} />
                </Field>
                <div className="h-[40rem] overflow-x-auto">
                  <WorkflowEditor project={project} />
                </div>
              </div>
            </details>
          </>
        )}
      </div>
      <aside className="min-w-0 space-y-5">
        <LineHistory project={project} version={published} />
        <section aria-label="What Publish writes" className="rounded-lg border border-dashed border-border">
          <h3 className="caption border-b border-dashed border-border px-4 py-3">
            What Publish writes {dirty && <span className="ml-1 font-normal normal-case">· draft, not published</span>}
          </h3>
          <div className="px-3">
            <CodeBlock code={asCode(cfg)} lang="json" />
          </div>
        </section>
      </aside>
    </div>
  );
}
