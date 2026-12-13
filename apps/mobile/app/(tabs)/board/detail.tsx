import { Stack, useLocalSearchParams } from 'expo-router';
import type { ReactNode } from 'react';
import { CardDetail } from '../../../src/BoardScreen';
import { openedCard } from '../../../src/openItem';
import { useSession } from '../../../src/session';

export default function CardDetailRoute(): ReactNode {
  const { credentials } = useSession();
  const { id } = useLocalSearchParams<{ id: string }>();
  const card = openedCard(id);
  if (!credentials) return null;
  if (!card) return <Stack.Screen options={{ title: 'Card' }} />;
  return (
    <>
      <Stack.Screen options={{ title: card.title }} />
      <CardDetail card={card} />
    </>
  );
}
