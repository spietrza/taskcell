import { Stack, useLocalSearchParams } from 'expo-router';
import type { ReactNode } from 'react';
import { useOpenedRun } from '../../../src/openItem';
import { RejectedNotice } from '../../../src/RejectedNotice';
import { RunDetail } from '../../../src/RunsScreen';
import { useSession } from '../../../src/session';

export default function RunDetailRoute(): ReactNode {
  const { credentials } = useSession();
  const { id } = useLocalSearchParams<{ id: string }>();
  const row = useOpenedRun(id, credentials);
  if (!credentials) return null;
  return (
    <>
      <Stack.Screen options={{ title: row?.title ?? 'Run' }} />
      <RejectedNotice />
      {row ? <RunDetail row={row} /> : null}
    </>
  );
}
