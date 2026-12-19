import { useEffect, useRef, useState, type ReactNode } from 'react';
import { AppState, Linking, Platform, Pressable, ScrollView, StyleSheet, Switch, Text, View } from 'react-native';
import { ApproverSettings } from '../../src/ApproverMode';
import { deniedNote, disablePush, enablePush, pushShown, setPushWanted } from '../../src/push';
import { useSession } from '../../src/session';
import { useTheme } from '../../src/useTheme';

export default function Settings(): ReactNode {
  const theme = useTheme();
  const { credentials, disconnect } = useSession();
  const [error, setError] = useState<string | null>(null);
  const [notify, setNotify] = useState(false);
  const [pushNote, setPushNote] = useState<string | null>(null);
  const [denied, setDenied] = useState(false);
  const readGen = useRef(0);
  const toggling = useRef(false);
  // Read again whenever the app comes back: the permission may have changed in the system settings meanwhile.
  useEffect(() => {
    const read = (): void => {
      if (toggling.current) return;
      const gen = ++readGen.current;
      void pushShown().then(({ on, denied: off }) => {
        // A toggle since this read started owns the switch now.
        if (gen !== readGen.current || toggling.current) return;
        setNotify(on);
        setDenied(off);
        setPushNote(off ? deniedNote() : null);
      });
    };
    read();
    const sub = AppState.addEventListener('change', (state) => state === 'active' && read());
    return () => sub.remove();
  }, []);
  const toggleNotify = async (on: boolean): Promise<void> => {
    if (!credentials) return;
    readGen.current++;
    toggling.current = true;
    try {
      setPushNote(null);
      setDenied(false);
      if (!on) {
        setNotify(false);
        await setPushWanted(false);
        await disablePush(credentials);
        return;
      }
      const status = await enablePush(credentials);
      setNotify(status === 'on');
      await setPushWanted(status === 'on');
      if (status === 'denied') setDenied(true);
      else if (status === 'failed') setPushNote('Could not turn notifications on. Try again.');
    } finally {
      toggling.current = false;
    }
  };
  const confirmDisconnect = async (): Promise<void> => {
    setError(null);
    try {
      await disconnect();
    } catch {
      setError('Could not remove the connection from the keychain. You are still connected.');
    }
  };
  const note = denied ? deniedNote() : pushNote;
  const group = [styles.group, { backgroundColor: theme.card, borderColor: theme.border }];
  const sep = { borderTopColor: theme.border, borderTopWidth: StyleSheet.hairlineWidth };
  return (
    <ScrollView style={{ backgroundColor: theme.background }} contentContainerStyle={styles.content} contentInsetAdjustmentBehavior="automatic">
      <Text style={[styles.header, { color: theme.caption }]}>HUB</Text>
      <View style={group}>
        <Text style={[styles.row, { color: theme.foreground }]}>{credentials?.url}</Text>
        {credentials?.kind === 'member' && credentials.name ? <Text style={[styles.row, sep, { color: theme.caption }]}>Signed in as {credentials.name}</Text> : null}
      </View>
      <Text style={[styles.header, { color: theme.caption }]}>NOTIFICATIONS</Text>
      <View style={group}>
        <View style={[styles.row, styles.between]}>
          <Text style={{ color: theme.foreground }}>Notifications</Text>
          <Switch accessibilityLabel="Notifications" value={notify} onValueChange={(on) => void toggleNotify(on)} />
        </View>
        {denied ? (
          <Pressable accessibilityRole="button" onPress={() => void Linking.openSettings().catch(() => undefined)} style={[styles.row, sep]}>
            <Text style={{ color: theme.primary }}>Open Settings</Text>
          </Pressable>
        ) : null}
      </View>
      {note ? <Text style={[styles.footer, { color: theme.caption }]}>{note}</Text> : null}
      <ApproverSettings />
      <View style={[group, styles.gap]}>
        <Pressable accessibilityRole="button" onPress={() => void confirmDisconnect()} style={styles.row}>
          <Text style={{ color: theme.destructive, textAlign: 'center', fontWeight: '600' }}>Disconnect</Text>
        </Pressable>
      </View>
      {error ? (
        <Text accessibilityRole="alert" style={[styles.footer, { color: theme.destructive }]}>
          {error}
        </Text>
      ) : null}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  content: { padding: 16, paddingTop: 24 },
  header: { fontSize: 13, marginLeft: 16, marginBottom: 6, marginTop: 16 },
  footer: { fontSize: 13, marginHorizontal: 16, marginTop: 6 },
  group: { borderRadius: Platform.OS === 'ios' ? 10 : 4, borderWidth: StyleSheet.hairlineWidth, overflow: 'hidden' },
  gap: { marginTop: 24 },
  row: { paddingVertical: 12, paddingHorizontal: 16, minHeight: 44 },
  between: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
});
