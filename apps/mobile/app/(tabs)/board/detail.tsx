import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import { useEffect, type ReactNode } from 'react';
import { CardDetail } from '../../../src/BoardScreen';
import { useOpenedCard } from '../../../src/openItem';
import { RejectedNotice } from '../../../src/RejectedNotice';
import { useSession } from '../../../src/session';

export default function CardDetailRoute(): ReactNode {
  const { credentials } = useSession();
  const { id } = useLocalSearchParams<{ id: string }>();
  const card = useOpenedCard(id, credentials);
  const router = useRouter();
  // The board's newest read no longer has this card: back to the board, as the inline detail did.
  useEffect(() => {
    if (credentials && card === undefined && router.canGoBack()) router.back();
  }, [credentials, card, router]);
  if (!credentials) return null;
  return (
    <>
      <Stack.Screen options={{ title: card?.title ?? 'Card' }} />
      <RejectedNotice />
      {card ? <CardDetail card={card} /> : null}
    </>
  );
}
