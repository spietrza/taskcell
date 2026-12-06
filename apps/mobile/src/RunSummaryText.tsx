import type { ReactNode } from 'react';
import { StyleSheet, Text } from 'react-native';
import { useTheme } from './useTheme';

/** The run's PR summary bullets as plain text (never markdown or HTML, so a payload shows as text); nothing without one. */
export function RunSummaryText({ summary }: { summary: string | null | undefined }): ReactNode {
  const theme = useTheme();
  const lines = (summary ?? '').split('\n').map((l) => l.trim()).filter((l) => l !== '');
  if (lines.length === 0) return null;
  return (
    <>
      <Text style={[styles.section, { color: theme.mutedForeground }]}>Summary</Text>
      {lines.map((l, i) => (
        <Text key={i} style={{ color: theme.foreground }}>{l.replace(/^[-*] /, '• ')}</Text>
      ))}
    </>
  );
}

const styles = StyleSheet.create({ section: { fontSize: 13, fontWeight: '600', textTransform: 'uppercase', paddingTop: 6 } });
