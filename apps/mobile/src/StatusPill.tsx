import type { ReactNode } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { useTheme } from './useTheme';
import type { Theme } from './theme';

/** The pill colour for a run/card state word: running, PR open, merged, failed, needs you; anything else is neutral. */
export function statusColor(status: string, theme: Theme): string {
  const s = status.toLowerCase();
  if (s.includes('fail') || s.includes('stopped')) return theme.destructive;
  if (s.includes('merged')) return theme.success;
  if (s.includes('pr open')) return theme.caption;
  if (s.includes('running')) return theme.primary;
  if (s.includes('waiting') || s.includes('needs')) return theme.warning;
  return theme.mutedForeground;
}

export function StatusPill({ status, label }: { status: string; label?: string | undefined }): ReactNode {
  const theme = useTheme();
  const color = statusColor(status, theme);
  return (
    <View accessibilityRole="text" style={[styles.pill, { borderColor: color }]}>
      <Text style={{ color, fontWeight: '600' }}>{label ?? status}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  pill: { alignSelf: 'flex-start', borderWidth: 1, borderRadius: 999, paddingHorizontal: 10, paddingVertical: 2 },
});
