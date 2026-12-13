import { Stack, useLocalSearchParams } from 'expo-router';
import type { ReactNode } from 'react';
import { openedRun } from '../../../src/openItem';
import { RunDetail } from '../../../src/RunsScreen';
import { useSession } from '../../../src/session';

export default function RunDetailRoute(): ReactNode {
  const { credentials } = useSession();
  const { id } = useLocalSearchParams<{ id: string }>();
  const row = openedRun(id);
  if (!credentials) return null;
  if (!row) return <Stack.Screen options={{ title: 'Run' }} />;
  return (
    <>
      <Stack.Screen options={{ title: row.title }} />
      <RunDetail row={row} />
    </>
  );
}
