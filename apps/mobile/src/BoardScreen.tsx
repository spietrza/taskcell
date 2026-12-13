import { useRouter } from 'expo-router';
import { useEffect, useState, type ReactNode } from 'react';
import { FlatList, Linking, Pressable, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { NO_TASK_SOURCE_MESSAGE } from '../../../packages/hub-client/src/wire';
import { COLUMNS, failureText, loadBoard, type Card } from './board';
import { useHub } from './hubContext';
import { followCards, openCard } from './openItem';
import { useHubQuery } from './useHubQuery';
import { RejectedNotice } from './RejectedNotice';
import { RunSummaryText } from './RunSummaryText';
import { StatusPill } from './StatusPill';
import { useTheme } from './useTheme';

const isLive = (card: Card): boolean => card.task.column === 'queued' || card.task.column === 'claimed' || card.task.column === 'running';

/** The summary of the card's newest finished run, read from the run record; nothing while loading, on a failed read or without one. */
function CardSummary({ card }: { card: Card }): ReactNode {
  const { client } = useHub();
  const [summary, setSummary] = useState<string | null>(null);
  const { taskId, timestamp } = card.runStatus === null ? {} : card.task.view?.run ?? {};
  const live = isLive(card);
  useEffect(() => {
    setSummary(null);
    if (taskId === undefined || timestamp === undefined || live || card.task.repoPath === undefined) return;
    let cancelled = false;
    client.call('read_run', { repoPath: card.task.repoPath, taskId, timestamp, source: { kind: 'local' } })
      .then((d) => !cancelled && setSummary(d.summary ?? null), () => undefined);
    return () => {
      cancelled = true;
    };
  }, [client, card.task.repoPath, taskId, timestamp, live]);
  return <RunSummaryText summary={summary} />;
}

/** A card's detail, shown as a pushed screen (the native header carries the title and back button). */
export function CardDetail({ card }: { card: Card }): ReactNode {
  const theme = useTheme();
  const link = (label: string, url: string): ReactNode => (
    <Pressable accessibilityRole="link" onPress={() => void Linking.openURL(url).catch(() => undefined)}>
      <Text style={{ color: theme.primary }}>{label}</Text>
    </Pressable>
  );
  return (
    <ScrollView testID="card-view" contentContainerStyle={styles.list}>
      <StatusPill status={card.task.view?.waiting ? 'needs you' : isLive(card) ? 'running' : card.runStatus ?? card.status} label={COLUMNS.find((c) => c.key === card.column)?.label} />
      <Text style={{ color: theme.mutedForeground }}>{[card.repo || 'unknown', card.age].filter(Boolean).join(' · ')}</Text>
      {/* No description or spec summary: the hub's card list (HubTask/CardView) carries no body field to show. */}
      <Text style={{ color: theme.foreground }}>Latest run: {card.runStatus ?? 'no run yet'}</Text>
      {card.task.stage ? <Text style={{ color: theme.mutedForeground }}>Stage: {card.task.stage}</Text> : null}
      {card.task.schedule ? <Text style={{ color: theme.mutedForeground }}>{card.task.schedule.label}</Text> : null}
      {card.labels.length > 0 ? <Text style={{ color: theme.mutedForeground }}>Labels: {card.labels.join(', ')}</Text> : null}
      <CardSummary card={card} />
      {card.prUrl ? link('Open pull request', card.prUrl) : null}
      {card.issueUrl ? link('Open issue', card.issueUrl) : null}
    </ScrollView>
  );
}

export function BoardScreen(): ReactNode {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const { credentials } = useHub();
  const { state, reload: load } = useHubQuery(loadBoard);
  const [refreshing, setRefreshing] = useState(false);
  const [column, setColumn] = useState<string>(COLUMNS[0].key);
  const [bannerOpen, setBannerOpen] = useState(false);
  const [bannerDismissed, setBannerDismissed] = useState(false);
  const router = useRouter();

  // An open card detail follows its card in each new read, so hub updates show while it is open.
  useEffect(() => {
    if (state.status === 'ready') followCards(state.cards, credentials);
  }, [state, credentials]);

  // A repository with no task source chosen is a setup step, not a read error (desktop shows it as a hint too).
  const all = state.status === 'ready' ? state.failures : [];
  const unsourced = all.filter((f) => f.error.includes(NO_TASK_SOURCE_MESSAGE));
  const failures = all.filter((f) => !f.error.includes(NO_TASK_SOURCE_MESSAGE));

  const notices: { summary: string; detail: string }[] = [];
  if (unsourced.length > 0) {
    notices.push({
      summary: `${unsourced.length} ${unsourced.length === 1 ? 'repo has' : 'repos have'} no card source`,
      detail: `No card source yet: ${unsourced.map((f) => f.repoName || f.repoPath).join(', ')}. Choose one in the hub's Settings on your computer.`,
    });
  }
  if (state.status === 'ready' && state.capped) {
    notices.push({ summary: 'some cards missing', detail: 'Some cards are missing: a repository hit the card limit.' });
  }

  const refresh = async (): Promise<void> => {
    setRefreshing(true);
    try {
      await load();
    } finally {
      setRefreshing(false);
    }
  };

  const message = (text: string, detail?: string): ReactNode => (
    <View style={styles.center}>
      <Text style={[styles.title, { color: theme.foreground }]}>{text}</Text>
      {detail ? <Text style={{ color: theme.mutedForeground }}>{detail}</Text> : null}
    </View>
  );
  const open = (url: string): void => void Linking.openURL(url).catch(() => undefined);
  const link = (label: string, url: string): ReactNode => (
    <Pressable accessibilityRole="link" onPress={() => open(url)}>
      <Text style={{ color: theme.primary }}>{label}</Text>
    </Pressable>
  );

  const body = (): ReactNode => {
    if (state.status === 'loading') return message('Loading…');
    if (state.status === 'error') {
      return (
        <>
          {message('Hub unreachable', `Could not reach ${credentials.url}: ${state.error}`)}
          <Pressable accessibilityRole="button" onPress={() => void refresh()} style={styles.retry}>
            <Text style={{ color: theme.primary }}>Try again</Text>
          </Pressable>
        </>
      );
    }
    const shown = state.cards.filter((c) => c.column === column);
    return (
      <>
        {state.error ? (
          <Text accessibilityRole="alert" style={[styles.notice, { color: theme.destructive }]}>
            Could not refresh from {credentials.url}: {state.error}
          </Text>
        ) : null}
        {failures.map((f) => (
          <Text key={f.repoPath} accessibilityRole="alert" style={[styles.notice, { color: theme.destructive }]}>
            {failureText(f)}
          </Text>
        ))}
        {notices.length > 0 && !bannerDismissed ? (
          <View style={styles.banner}>
            <Pressable accessibilityRole="button" accessibilityState={{ expanded: bannerOpen }} onPress={() => setBannerOpen(!bannerOpen)} style={styles.bannerText}>
              <Text numberOfLines={bannerOpen ? undefined : 1} style={{ color: theme.mutedForeground }}>
                {notices.map((n) => (bannerOpen ? n.detail : n.summary)).join(bannerOpen ? ' ' : ' · ')}
              </Text>
            </Pressable>
            <Pressable accessibilityRole="button" accessibilityLabel="Dismiss notice" onPress={() => setBannerDismissed(true)}>
              <Text style={{ color: theme.mutedForeground }}>✕</Text>
            </Pressable>
          </View>
        ) : null}
        <View>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.segments}>
            {COLUMNS.map((c) => {
              const n = state.cards.filter((x) => x.column === c.key).length;
              const on = c.key === column;
              if (n === 0 && !on) return null;
              return (
                <Pressable
                  key={c.key}
                  accessibilityRole="button"
                  accessibilityState={{ selected: on }}
                  onPress={() => setColumn(c.key)}
                  style={[styles.segment, { borderColor: theme.border, backgroundColor: on ? theme.primary : theme.card }]}
                >
                  <Text style={{ color: on ? theme.background : theme.foreground }}>{`${c.label} ${n}`}</Text>
                </Pressable>
              );
            })}
          </ScrollView>
        </View>
        <FlatList
          testID="list"
          data={shown}
          keyExtractor={(c) => c.id}
          refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => void refresh()} />}
          ListEmptyComponent={() =>
            state.cards.length === 0
              ? failures.length > 0
                ? message('No readable cards', 'Some repositories could not be read.')
                : message('No cards yet', 'Pull down to refresh.')
              : message('No cards in this column')
          }
          contentContainerStyle={styles.list}
          renderItem={({ item }) => (
            <Pressable
              accessibilityRole="button"
              onPress={() => router.push({ pathname: '/board/detail', params: { id: openCard(item, credentials) } })}
              style={[styles.card, { backgroundColor: theme.card, borderColor: theme.border }]}
            >
              <Text style={[styles.cardTitle, { color: theme.foreground }]}>{item.title}</Text>
              <Text style={{ color: theme.mutedForeground }}>{[item.repo, item.status, item.age].filter(Boolean).join(' · ')}</Text>
              {item.prUrl ? link('Open pull request', item.prUrl) : null}
            </Pressable>
          )}
        />
      </>
    );
  };

  return (
    <View testID="board" style={[styles.root, { backgroundColor: theme.background, paddingTop: insets.top + 16 }]}>
      <Text style={[styles.heading, { color: theme.foreground }]}>Board</Text>
      <RejectedNotice />
      {body()}
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  heading: { fontSize: 24, fontWeight: '700', paddingHorizontal: 16, paddingBottom: 8 },
  center: { alignItems: 'center', gap: 8, padding: 24 },
  title: { fontSize: 18, fontWeight: '600' },
  banner: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 16, paddingBottom: 8 },
  bannerText: { flex: 1 },
  notice: { paddingHorizontal: 16, paddingBottom: 8 },
  retry: { alignSelf: 'center', padding: 12 },
  segments: { gap: 8, paddingHorizontal: 16, paddingBottom: 8 },
  segment: { borderWidth: 1, borderRadius: 16, paddingHorizontal: 12, paddingVertical: 6 },
  list: { gap: 10, padding: 16, flexGrow: 1 },
  card: { borderWidth: 1, borderRadius: 12, padding: 14, gap: 4 },
  cardTitle: { fontSize: 16, fontWeight: '600' },
});
