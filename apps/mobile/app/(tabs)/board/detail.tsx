import { Stack, useLocalSearchParams } from 'expo-router';
import type { ReactNode } from 'react';
import { CardDetail } from '../../../src/BoardScreen';
import { useOpenedCard } from '../../../src/openItem';
import { RejectedNotice } from '../../../src/RejectedNotice';
import { useSession } from '../../../src/session';

export default function CardDetailRoute(): ReactNode {
  const { credentials } = useSession();
  const { id } = useLocalSearchParams<{ id: string }>();
  const card = useOpenedCard(id, credentials);
  if (!credentials) return null;
  return (
    <>
      <Stack.Screen options={{ title: card?.title ?? 'Card' }} />
      <RejectedNotice />
      {card ? <CardDetail card={card} /> : null}
    </>
  );
}
