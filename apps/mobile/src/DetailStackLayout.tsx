import { Stack } from 'expo-router';
import type { ReactNode } from 'react';
import { useTheme } from './useTheme';

// The list keeps the tab's own title; the pushed detail gets the native header (title, back button, swipe back).
export function DetailStackLayout({ backTitle }: { backTitle: string }): ReactNode {
  const theme = useTheme();
  return (
    <Stack screenOptions={{ headerTintColor: theme.primary, headerStyle: { backgroundColor: theme.background }, headerTitleStyle: { color: theme.foreground } }}>
      <Stack.Screen name="index" options={{ headerShown: false }} />
      <Stack.Screen name="detail" options={{ headerBackTitle: backTitle }} />
    </Stack>
  );
}
