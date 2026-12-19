import { useContext, useRef, useState, type ReactNode } from 'react';
import { Linking, Pressable, StyleSheet, Text, View } from 'react-native';
import type { ApproverMode as Mode, ApproverScorecard } from '../../../packages/hub-client/src/wire';
import { HubContext, useHub } from './hubContext';
import { useTheme } from './useTheme';
import { useHubQuery } from './useHubQuery';

/** What each mode does, as on the desktop's Auto-merge settings. */
const MODES: { mode: Mode; label: string; does: string }[] = [
  { mode: 'off', label: 'Off', does: 'Factory pull requests wait for you. Nothing is judged or recorded.' },
  { mode: 'shadow', label: 'Shadow', does: 'Judges each factory pull request and records whether it would merge it, so the scorecard fills up. Merges nothing.' },
  { mode: 'act', label: 'Act', does: 'Merges the factory pull requests it approves, without you. The rest still wait for you.' },
];

const barWords = (c: ApproverScorecard): string =>
  c.status === 'no-data' ? (c.hint ?? 'No approver data yet.') : `${c.approves} of ${c.judged} pull requests would have been merged automatically; the bar is ${c.threshold} correct in a row.`;

function ProjectMode({ repoPath, name }: { repoPath: string; name: string }): ReactNode {
  const theme = useTheme();
  const { client } = useHub();
  const { state: capsState } = useHubQuery(async (c) => ({ caps: (await c.call('caller_capabilities', { repoPath })).project }));
  const { state } = useHubQuery(async (c) => ({ card: await c.call('read_approver_scorecard', { repoPath, period: '90d' }) }));
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [prUrl, setPrUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);
  const group = [styles.group, { backgroundColor: theme.card, borderColor: theme.border }];
  const capsError = capsState.status !== 'loading' && capsState.error ? <Text accessibilityRole="alert" style={[styles.row, { color: theme.destructive }]}>{capsState.error}</Text> : null;

  if (state.status !== 'ready') {
    return (
      <View style={group}>
        <Text style={[styles.row, { color: theme.foreground }]}>{name}</Text>
        {state.status === 'error' ? (
          <Text accessibilityRole="alert" style={[styles.row, { color: theme.destructive }]}>{state.error}</Text>
        ) : (
          <Text style={[styles.row, { color: theme.caption }]}>Loading…</Text>
        )}
        {capsError}
      </View>
    );
  }
  const { card } = state;
  // Read-only until the hub has said the caller may write; a failed capability read or refresh stays read-only and shows its error.
  const canChange = capsState.status === 'ready' && !capsState.error && capsState.caps?.canChangeSettings.allowed === true;
  const send = async (mode: Mode, confirmBelowBar = false): Promise<void> => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    try {
      const out = await client.call('set_approver_mode', { repoPath, mode, ...(confirmBelowBar ? { confirmBelowBar: true } : {}) });
      setPrUrl(out.prUrl);
      setConfirming(false);
    } catch (e) {
      setError(String(e instanceof Error ? e.message : e));
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };
  const choose = (mode: Mode): void => {
    setPrUrl(null);
    setError(null);
    if (mode === 'act' && !card.barMet) setConfirming(true);
    else void send(mode);
  };
  return (
    <View style={group}>
      <Text style={[styles.row, { color: theme.foreground, fontWeight: '600' }]}>{name}</Text>
      {MODES.map(({ mode, label, does }) => (
        <View key={mode} style={[styles.row, { borderTopColor: theme.border, borderTopWidth: StyleSheet.hairlineWidth }]}>
          {canChange && card.policyFound && mode !== card.mode && (mode !== 'act' || card.actOffered) ? (
            <Pressable accessibilityRole="button" accessibilityLabel={`${name}: set ${label}`} disabled={busy} onPress={() => choose(mode)}>
              <Text style={{ color: theme.primary, fontWeight: '600' }}>{label}</Text>
            </Pressable>
          ) : (
            <Text style={{ color: theme.foreground, fontWeight: mode === card.mode ? '600' : '400' }}>{mode === card.mode ? `${label} (current)` : label}</Text>
          )}
          <Text style={{ color: theme.caption, fontSize: 13 }}>{does}</Text>
        </View>
      ))}
      {!card.policyFound ? <Text style={[styles.row, { color: theme.caption }]}>The mode cannot be changed yet: this repository has no approver policy (.taskcell/approver.json).</Text> : null}
      {!card.actOffered ? <Text style={[styles.row, { color: theme.caption }]}>Act is not available yet: {card.actHold ? card.actHold : 'this Taskcell version does not offer it.'}</Text> : null}
      {!canChange ? <Text style={[styles.row, { color: theme.caption }]}>You cannot change this setting.</Text> : null}
      {capsError}
      {state.error ? <Text accessibilityRole="alert" style={[styles.row, { color: theme.destructive }]}>{state.error}</Text> : null}
      {confirming && canChange && card.actOffered ? (
        <View style={styles.row} accessibilityRole="alert">
          <Text style={{ color: theme.destructive }}>The bar is not met: {barWords(card)}</Text>
          <Pressable accessibilityRole="button" disabled={busy} onPress={() => void send('act', true)}>
            <Text style={{ color: theme.destructive, fontWeight: '600' }}>Turn Act on anyway</Text>
          </Pressable>
          <Pressable accessibilityRole="button" onPress={() => setConfirming(false)}>
            <Text style={{ color: theme.primary }}>Cancel</Text>
          </Pressable>
        </View>
      ) : null}
      {prUrl ? (
        <View style={styles.row}>
          <Text style={{ color: theme.foreground }}>Pull request opened — merge it to apply:</Text>
          <Pressable accessibilityRole="link" onPress={() => void Linking.openURL(prUrl).catch(() => undefined)}>
            <Text style={{ color: theme.primary }}>{prUrl}</Text>
          </Pressable>
        </View>
      ) : null}
      {error ? <Text accessibilityRole="alert" style={[styles.row, { color: theme.destructive }]}>{error}</Text> : null}
    </View>
  );
}

/** Settings, "Auto-merge": the approver's mode per project. A change opens a pull request; the mode shown is the merged one. */
export function ApproverSettings(): ReactNode {
  return useContext(HubContext) ? <ApproverProjects /> : null;
}

function ApproverProjects(): ReactNode {
  const theme = useTheme();
  const { state } = useHubQuery(async (c) => ({ projects: (await c.call('list_projects')) ?? [] }));
  return (
    <>
      <Text style={[styles.header, { color: theme.caption }]}>AUTO-MERGE</Text>
      {state.status === 'error' ? (
        <Text accessibilityRole="alert" style={[styles.footer, { color: theme.destructive }]}>{state.error}</Text>
      ) : state.status === 'ready' ? (
        <>
          {state.error ? <Text accessibilityRole="alert" style={[styles.footer, { color: theme.destructive }]}>{state.error}</Text> : null}
          {state.projects.map((p) => <ProjectMode key={p.path} repoPath={p.path} name={p.name} />)}
        </>
      ) : null}
    </>
  );
}

const styles = StyleSheet.create({
  header: { fontSize: 13, marginLeft: 16, marginBottom: 6, marginTop: 16 },
  footer: { fontSize: 13, marginHorizontal: 16, marginTop: 6 },
  group: { borderRadius: 10, borderWidth: StyleSheet.hairlineWidth, overflow: 'hidden', marginBottom: 12 },
  row: { paddingVertical: 12, paddingHorizontal: 16, minHeight: 44 },
});
