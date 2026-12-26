import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import { useDiscardGuard } from '../../navGuard';
import { Button, CodeBlock, Input } from '@/ui';
import { AlertTriangle, Pencil, Plus, Trash2 } from 'lucide-react';
import { apiCapabilitiesCached } from '../../ipc';
import { hub } from '../../transport';
import type { Capabilities, RepoFlowInfo } from '../../ipc';
import { FlowCanvas } from './FlowCanvas';
import { StageInspector } from './StageInspector';
import { FLOW_NAME_RE, flowEditorReducer, initialFlowEditor } from './flowEditorReducer';

/**
 * The visual flow editor (S5 §18-20): reads and writes real `.taskcell/flows/*.hcl` through the
 * sidecar. Rail = discovered flows (unparseable entries disabled; parsed-but-invalid entries
 * selectable with an error badge — fixing them is what this screen is for). Canvas = stage blocks
 * in source order. Inspector = overrides for the selected stage. The doc's `meta` and `loop`
 * blocks survive every edit verbatim (reducer invariant). AppConfig editing moved out entirely —
 * Settings owns every one of those fields.
 */
export function WorkflowEditor({ project }: { project: string }) {
  const [flows, setFlows] = useState<RepoFlowInfo[] | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [caps, setCaps] = useState<Capabilities | null>(null);
  const [capsError, setCapsError] = useState<string | null>(null);
  const [tab, setTab] = useState<'canvas' | 'source'>('canvas');
  const [newName, setNewName] = useState('');
  // A built-in flow shown read-only (not a file): the one selected, the flow this project runs on, and the copy's name.
  const [builtin, setBuiltin] = useState<string | null>(null);
  const [inUse, setInUse] = useState<string | undefined>(undefined);
  const [dupName, setDupName] = useState('');
  const [state, dispatch] = useReducer(flowEditorReducer, initialFlowEditor);
  // Bumped on every project switch; an in-flight list/read whose generation is stale is dropped
  // so a resolved response can never land on another project's editor (async-per-context rule).
  const gen = useRef(0);
  const saving = useRef(false);

  // Unsaved edits must never vanish on a stray click — the same discipline saveFailed follows.
  const confirmDiscard = (): boolean =>
    !state.dirty || window.confirm(`Discard unsaved changes to ${state.doc?.name ?? state.file}?`);

  // Shell-level navigation unmounts/remounts this whole component — the local confirmDiscard above
  // never fires for them. See useDiscardGuard (S8, #339).
  useDiscardGuard(state.dirty, confirmDiscard);

  const refreshList = useCallback(async (): Promise<void> => {
    const issued = gen.current;
    try {
      const { flows: next } = await hub().call('api_list_flows', { repoPath: project });
      if (issued === gen.current) {
        setFlows(next);
        setListError(null);
      }
    } catch (err) {
      if (issued === gen.current) {
        setFlows([]);
        setListError(String(err));
      }
    }
  }, [project]);

  useEffect(() => {
    gen.current += 1;
    dispatch({ type: 'reset' });
    setFlows(null);
    setListError(null);
    // caps/capsError deliberately NOT reset here: capabilities are global + session-cached (see
    // the fetch below). If they ever become project-scoped, reset them with the rest.
    void refreshList();
    // A swallowed failure here would silently disable the built-in collision guard AND empty the
    // palette (review #338 r2) — surface it, and gate create on caps being loaded.
    // Deliberately NOT gen-guarded (unlike every other async path here): caps are session-cached
    // and context-FREE — and gen also bumps on every flow open, so a guard would drop the caps of
    // anyone who clicks a flow before they resolve, leaving the palette empty for the session.
    // Guard only what is scoped to a context; caps aren't. (Review r3 asked for the guard; this is
    // the reasoned refusal.)
    setBuiltin(null);
    // Best effort: the "in use" mark is a hint, so a failed read just leaves it off.
    // Not `gen`: it also bumps when a flow is opened, which must not drop this mark.
    let current = true;
    setInUse(undefined);
    void Promise.resolve()
      .then(() => hub().call('read_app_config', { repoPath: project }))
      .then((c) => current && setInUse(c.flow ?? 'default'))
      .catch(() => undefined);
    apiCapabilitiesCached()
      .then((c) => {
        setCaps(c);
        setCapsError(null);
      })
      .catch((err) => setCapsError(String(err)));
    return () => {
      current = false;
    };
  }, [project, refreshList]);

  const open = (file: string): void => {
    // Re-clicking the open flow is a no-op — reloading would silently replace dirty edits with the
    // on-disk content, the one discard path the confirm below wouldn't cover. Only when a doc is
    // actually loaded: after loadFailed the same click must RETRY, not dead-end (error recovery is
    // what this editor is for).
    if (file === state.file && state.doc !== null) return;
    if (!confirmDiscard()) return;
    setBuiltin(null);
    setOpError(null); // a stale rename/delete message must not linger across navigation (r3 minor)
    // Bump, don't just read: opening a flow invalidates every in-flight read AND save for the one
    // we're leaving — a slower earlier read must not clobber this selection, and a late saveOk
    // must not overwrite this flow's source/dirty (saveOk is not file-keyed).
    const issued = ++gen.current;
    // The old save's result is gen-guarded now, so release its lock too — a hung save on the flow
    // we're leaving must not silently block saving this one (review #338 r2).
    saving.current = false;
    hub().call('api_read_flow', { repoPath: project, file })
      .then(({ doc, source }) => {
        if (issued === gen.current) dispatch({ type: 'loaded', file, doc, source });
      })
      .catch((err) => {
        if (issued === gen.current) dispatch({ type: 'loadFailed', file, error: String(err) });
      });
  };

  const save = async (): Promise<void> => {
    // ref, not state: reducer state only updates on the next render — a double-click slips through.
    if (saving.current || state.file === null || state.doc === null) return;
    saving.current = true;
    const issued = gen.current;
    const savedDoc = state.doc; // the exact snapshot shipped — saveOk clears dirty only if still current
    try {
      const { source } = await hub().call('api_write_flow', { repoPath: project, file: state.file, doc: savedDoc });
      if (issued === gen.current) {
        dispatch({ type: 'saveOk', source, savedDoc });
        void refreshList();
      }
    } catch (err) {
      if (issued === gen.current) dispatch({ type: 'saveFailed', error: String(err) });
    } finally {
      // Only release the CURRENT flow's lock: after a switch, open() already released it for the
      // new flow, and a save may be in flight there — this stale finally must not unlock it.
      if (issued === gen.current) saving.current = false;
    }
  };

  // Built-ins are absent from listFlows, so the create-form must check capabilities too — a
  // collision with "plan" would otherwise surface only at Save (S5 §19). FILE basenames are in the
  // set as well as names: an unparseable file has no name, but `created` writes to <name>.hcl and
  // would silently clobber it (review r4).
  const takenNames = (excludeFile?: string): Set<string> =>
    new Set([
      ...(caps?.flows.map((f) => f.name) ?? []),
      ...(flows ?? [])
        .filter((f) => f.file !== excludeFile)
        .flatMap((f) => [...(f.name !== undefined ? [f.name] : []), f.file.replace(/\.hcl$/, '')]),
    ]);
  const nameProblem = (name: string, excludeFile?: string): string | null =>
    name === ''
      ? null
      : !FLOW_NAME_RE.test(name)
        ? 'lowercase letters, digits, . _ - only'
        : takenNames(excludeFile).has(name)
          ? `"${name}" is taken`
          : null;
  const newNameProblem = nameProblem(newName);

  // Rename/delete (S8 item 6). Rename is COMPOSITION, not protocol: write the new file first,
  // delete the old second — a failure between the two leaves both files (messy, never lossy).
  const [renaming, setRenaming] = useState<string | null>(null); // file being renamed
  const [renameTo, setRenameTo] = useState('');
  const [opError, setOpError] = useState<string | null>(null);
  // ref, not state (reducer-state lag lets a double-click slip through — the save() lesson):
  // rename/delete are destructive IPC sequences; exactly one may be in flight.
  const opBusy = useRef(false);
  const renameProblem = renaming !== null ? nameProblem(renameTo, renaming) : null;

  const removeFlow = async (file: string): Promise<void> => {
    if (opBusy.current) return;
    if (!window.confirm(`Delete ${file} from .taskcell/flows/?`)) return;
    opBusy.current = true;
    try {
      await hub().call('api_delete_flow', { repoPath: project, file });
      setOpError(null);
      if (state.file === file) {
        gen.current += 1; // invalidate in-flight reads/saves of the deleted flow
        saving.current = false;
        dispatch({ type: 'reset' });
      }
      void refreshList();
    } catch (err) {
      setOpError(String(err));
    } finally {
      opBusy.current = false;
    }
  };

  const renameFlow = async (file: string, to: string): Promise<void> => {
    if (opBusy.current) return;
    if (state.file === file && state.dirty) {
      setOpError('save or discard the unsaved changes before renaming this flow');
      return;
    }
    opBusy.current = true;
    try {
      const { doc } = await hub().call('api_read_flow', { repoPath: project, file }); // the ON-DISK doc — rename never invents content
      const targetFile = `${to}.hcl`;
      await hub().call('api_write_flow', { repoPath: project, file: targetFile, doc: { ...doc, name: to } });
      setOpError(null);
      // SAME-PATH rename (a hand-authored y.hcl declaring name "x", renamed to "y" — aligning the
      // name with the basename): the write above IS the whole operation. Deleting here would
      // remove the file just written — the flow would be GONE (review #345 r2, blocking).
      if (targetFile !== file) {
        try {
          await hub().call('api_delete_flow', { repoPath: project, file });
        } catch (err) {
          // write-before-delete: the flow now exists under both names — say so, lose nothing.
          setOpError(`renamed to ${targetFile} but could not remove ${file}: ${String(err)} — both files exist`);
        }
      }
      setRenaming(null);
      if (state.file === file) {
        // Gen-guarded like open(): a stale reload landing after another open/delete bumped gen
        // must not clobber the newer selection (review #345 — the S5 async-context class again).
        const issued = ++gen.current;
        saving.current = false;
        hub().call('api_read_flow', { repoPath: project, file: `${to}.hcl` })
          .then(({ doc: d, source }) => {
            if (issued === gen.current) dispatch({ type: 'loaded', file: `${to}.hcl`, doc: d, source });
          })
          .catch((err) => {
            if (issued === gen.current) dispatch({ type: 'loadFailed', file: `${to}.hcl`, error: String(err) });
          });
      }
      void refreshList();
    } catch (err) {
      setOpError(String(err));
    } finally {
      opBusy.current = false; // success OR failure — a latched lock would dead-button the session
    }
  };

  const selectBuiltin = (name: string): void => {
    if (builtin === name || !confirmDiscard()) return;
    gen.current += 1; // a late read/save of the file we leave must not land here
    saving.current = false;
    dispatch({ type: 'reset' });
    setOpError(null);
    setDupName('');
    setBuiltin(name);
  };

  const builtinInfo = builtin !== null ? caps?.flows.find((f) => f.name === builtin) : undefined;
  const dupProblem = nameProblem(dupName);

  const duplicateBuiltin = async (): Promise<void> => {
    if (builtinInfo?.doc === undefined || flows === null || dupName === '' || dupProblem !== null || opBusy.current) return;
    opBusy.current = true;
    try {
      await hub().call('api_write_flow', { repoPath: project, file: `${dupName}.hcl`, doc: { ...builtinInfo.doc, name: dupName } });
      setOpError(null);
      await refreshList();
      setBuiltin(null);
      open(`${dupName}.hcl`);
    } catch (err) {
      setOpError(String(err));
    } finally {
      opBusy.current = false;
    }
  };

  const palette = caps?.stages ?? [];
  const selectedStage = state.doc !== null && state.selected !== null ? state.doc.stages[state.selected] : undefined;
  const saveDisabled = !state.dirty || state.doc === null || state.doc.stages.length === 0;

  return (
    <div className="flex h-full min-h-0 flex-col gap-4">
      <div className="flex shrink-0 flex-wrap items-center gap-3">
        <h2 className="text-xl font-semibold">Flows</h2>
        {state.file !== null && <code className="min-w-0 truncate text-xs text-muted-foreground">.taskcell/flows/{state.file}</code>}
        {state.dirty && (
          <span className="rounded bg-warning/15 px-1.5 py-0.5 text-[11px] text-warning-text">unsaved</span>
        )}
        <div className="ml-auto flex items-center gap-2">
          <div className="flex rounded border border-border p-0.5 text-xs">
            {(['canvas', 'source'] as const).map((t) => (
              <button
                key={t}
                onClick={() => setTab(t)}
                className={`rounded px-2 py-0.5 capitalize ${tab === t ? 'bg-muted font-medium' : 'text-muted-foreground'}`}
              >
                {t}
              </button>
            ))}
          </div>
          <Button onClick={() => void save()} disabled={saveDisabled}>
            Save
          </Button>
        </div>
      </div>

      {state.error !== null && (
        <div className="flex shrink-0 items-center gap-2 rounded border border-destructive/40 bg-destructive/10 px-2 py-1.5 text-xs text-destructive">
          <AlertTriangle className="size-3.5 shrink-0" aria-hidden />
          {state.error}
        </div>
      )}
      {opError !== null && (
        <div className="flex shrink-0 items-center gap-2 rounded border border-destructive/40 bg-destructive/10 px-2 py-1.5 text-xs text-destructive">
          <AlertTriangle className="size-3.5 shrink-0" aria-hidden />
          {opError}
        </div>
      )}
      {capsError !== null && (
        <div className="flex shrink-0 items-center gap-2 rounded border border-warning/40 bg-warning/10 px-2 py-1.5 text-xs text-warning-text">
          <AlertTriangle className="size-3.5 shrink-0" aria-hidden />
          stage palette unavailable — {capsError}. Creating flows and adding library stages need it.
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto">
        {tab === 'source' ? (
          state.source !== null ? (
            <div>
              {state.dirty && (
                <div className="mb-2 text-xs text-muted-foreground">
                  stale — reflects the last save, not your unsaved edits (Save regenerates it)
                </div>
              )}
              <CodeBlock code={state.source} lang="hcl" />
            </div>
          ) : (
            <div className="p-4 text-sm text-muted-foreground">
              {state.doc !== null ? 'Not saved yet — the canonical HCL appears after the first save.' : 'Select a flow.'}
            </div>
          )
        ) : (
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-[200px_1fr_280px]">
            <div className="rounded-lg border border-border p-2">
              {(caps?.flows.length ?? 0) > 0 && (
                <>
                  <div className="mb-2 px-1 caption">Built-in</div>
                  <div className="mb-3 space-y-1">
                    {caps?.flows.map((f) => (
                      <button
                        key={f.name}
                        onClick={() => selectBuiltin(f.name)}
                        aria-label={`built-in ${f.name}`}
                        className={`flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-sm ${builtin === f.name ? 'bg-muted font-medium' : 'hover:bg-muted/60'}`}
                      >
                        <span className="truncate">{f.name}</span>
                        {inUse === f.name && <span className="ml-auto shrink-0 rounded bg-success/15 px-1.5 py-0.5 text-[11px] text-success-text">in use</span>}
                      </button>
                    ))}
                  </div>
                </>
              )}
              <div className="mb-2 px-1 caption">In this repository</div>
              {listError !== null && <div className="px-1 pb-2 text-xs text-destructive">{listError}</div>}
              {flows !== null && flows.length === 0 && listError === null && (
                <div className="px-1 pb-2 text-xs text-muted-foreground">No custom flows yet. Duplicate a built-in or create one below.</div>
              )}
              <div className="space-y-1">
                {(flows ?? []).map((f) => {
                  const openable = f.name !== undefined;
                  if (renaming === f.file) {
                    return (
                      <div key={f.file} className="space-y-1 rounded bg-muted/60 px-2 py-1.5">
                        <div className="flex items-center gap-1">
                          <Input
                            value={renameTo}
                            onChange={(e) => setRenameTo(e.target.value)}
                            aria-label={`rename ${f.name ?? f.file}`}
                            className="w-full text-xs"
                          />
                          <Button
                            aria-label="confirm rename"
                            disabled={renameTo === '' || renameProblem !== null || renameTo === f.name}
                            onClick={() => void renameFlow(f.file, renameTo)}
                          >
                            <Pencil className="size-3.5" aria-hidden />
                          </Button>
                          <Button variant="text" color="secondary" aria-label="cancel rename" onClick={() => setRenaming(null)}>
                            ✕
                          </Button>
                        </div>
                        {renameProblem !== null && <div className="px-1 text-[11px] text-destructive">{renameProblem}</div>}
                      </div>
                    );
                  }
                  return (
                    <div
                      key={f.file}
                      className={`group flex w-full items-center gap-2 rounded px-2 py-1.5 text-sm ${
                        state.file === f.file ? 'bg-muted font-medium' : openable ? 'hover:bg-muted/60' : 'opacity-50'
                      }`}
                    >
                      <button
                        disabled={!openable}
                        onClick={() => open(f.file)}
                        title={f.error}
                        aria-label={`open ${f.name ?? f.file}`}
                        className="flex min-w-0 flex-1 items-center gap-2 text-left"
                      >
                        <span className="truncate">{f.name ?? f.file}</span>
                        {f.error !== undefined && <AlertTriangle className="ml-auto size-3.5 shrink-0 text-warning-text" aria-hidden />}
                      </button>
                      {openable && (
                        <button
                          aria-label={`rename ${f.name}`}
                          onClick={() => {
                            setRenaming(f.file);
                            setRenameTo(f.name ?? '');
                          }}
                          className="hidden shrink-0 text-muted-foreground hover:text-foreground group-hover:block"
                        >
                          <Pencil className="size-3.5" aria-hidden />
                        </button>
                      )}
                      <button
                        aria-label={`delete ${f.name ?? f.file}`}
                        onClick={() => void removeFlow(f.file)}
                        className="hidden shrink-0 text-muted-foreground hover:text-destructive group-hover:block"
                      >
                        <Trash2 className="size-3.5" aria-hidden />
                      </button>
                    </div>
                  );
                })}
              </div>
              <div className="mt-3 space-y-1 border-t border-border pt-2">
                <div className="flex items-center gap-1">
                  <Input
                    value={newName}
                    onChange={(e) => setNewName(e.target.value)}
                    placeholder="new-flow-name"
                    className="w-full text-xs"
                  />
                  <Button
                    aria-label="create flow"
                    // caps gate: without the built-in flow names the collision check can't run, and a
                    // "plan" collision would surface first at Save — exactly what the form exists to prevent
                    disabled={newName === '' || newNameProblem !== null || caps === null || flows === null}
                    onClick={() => {
                      if (!confirmDiscard()) return;
                      gen.current += 1; // same invalidation as open(): a late read/save must not land on the new doc
                      saving.current = false;
                      setBuiltin(null);
                      dispatch({ type: 'created', name: newName });
                      setNewName('');
                    }}
                  >
                    <Plus className="size-4" aria-hidden />
                  </Button>
                </div>
                {newNameProblem !== null && <div className="px-1 text-[11px] text-destructive">{newNameProblem}</div>}
              </div>
            </div>

            {builtinInfo !== undefined ? (
              <div className="min-h-[24rem] space-y-3 rounded-lg border border-border p-4">
                <div className="text-sm font-medium">
                  {builtinInfo.name} <span className="font-normal text-muted-foreground">— {builtinInfo.label} (built-in, read-only)</span>
                </div>
                <ol className="flex flex-wrap items-center gap-2 text-sm">
                  {(builtinInfo.stages ?? []).map((stage, i) => (
                    <li key={i} className="rounded border border-border px-2 py-1">
                      {stage}
                    </li>
                  ))}
                </ol>
                {builtinInfo.doc !== undefined ? (
                  <div className="space-y-1">
                    <div className="flex items-center gap-1">
                      <Input value={dupName} onChange={(e) => setDupName(e.target.value)} placeholder="name of your copy" aria-label="name of the copy" className="w-56 text-xs" />
                      <Button disabled={dupName === '' || dupProblem !== null || caps === null || flows === null} onClick={() => void duplicateBuiltin()}>
                        Duplicate to edit
                      </Button>
                    </div>
                    {dupProblem !== null && <div className="px-1 text-[11px] text-destructive">{dupProblem}</div>}
                  </div>
                ) : (
                  <div className="text-xs text-muted-foreground">This built-in can&apos;t be copied yet.</div>
                )}
              </div>
            ) : state.doc !== null ? (
              <FlowCanvas
                doc={state.doc}
                palette={palette}
                selected={state.selected}
                onSelect={(index) => dispatch({ type: 'select', index })}
                onMove={(from, to) => dispatch({ type: 'moveStage', from, to })}
              />
            ) : (
              <div className="flex min-h-[24rem] items-center justify-center rounded-lg border border-border text-sm text-muted-foreground">
                Select a flow or create one.
              </div>
            )}

            <div className="rounded-lg border border-border p-4">
              <div className="mb-3 caption">
                {selectedStage !== undefined ? `Stage — ${selectedStage.name}` : 'Palette'}
              </div>
              {selectedStage !== undefined && state.selected !== null ? (
                <StageInspector
                  key={state.selected}
                  project={project}
                  stage={selectedStage}
                  palette={palette}
                  providers={caps?.providers ?? []}
                  onSetName={(name) => dispatch({ type: 'setStageName', index: state.selected!, name })}
                  onSetRef={(ref) => dispatch({ type: 'setRef', index: state.selected!, ref })}
                  onSetOverride={(key, value) => dispatch({ type: 'setOverride', index: state.selected!, key, value })}
                  onRemove={() => dispatch({ type: 'removeStage', index: state.selected! })}
                />
              ) : state.doc !== null ? (
                <div className="space-y-1">
                  {palette.map((s) => (
                    <button
                      key={s}
                      onClick={() => dispatch({ type: 'addStage', name: s })}
                      className="flex w-full items-center gap-2 rounded border border-border px-2 py-1.5 text-left text-sm hover:border-foreground/40"
                    >
                      <Plus className="size-3.5 text-muted-foreground" aria-hidden />
                      {s}
                    </button>
                  ))}
                  {/* no ref yet on purpose: the block renders with the "add a ref" warning until the
                      inspector's ref field is filled — an empty ref must never save as healthy */}
                  <button
                    onClick={() => dispatch({ type: 'addStage', name: 'custom' })}
                    className="flex w-full items-center gap-2 rounded border border-dashed border-border px-2 py-1.5 text-left text-sm text-muted-foreground hover:border-foreground/40"
                  >
                    <Plus className="size-3.5" aria-hidden />
                    custom ref stage…
                  </button>
                </div>
              ) : (
                <div className="text-xs text-muted-foreground">Stages appear here once a flow is open.</div>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
