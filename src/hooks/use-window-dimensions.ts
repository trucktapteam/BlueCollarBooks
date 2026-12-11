import { useSyncExternalStore } from 'react';
import { useWindowDimensions as useRawWindowDimensions } from 'react-native';

import { pickWindowDims } from '@/utils/hydrationSafe';

const subscribeNothing = () => () => {};

// Drop-in replacement for react-native's useWindowDimensions that is safe for the statically exported web app.
// useSyncExternalStore uses the "server" snapshot (false) while hydrating and flips to true right after, so the
// first client render matches the prerendered HTML and the real window size arrives one render later.
// Every screen must use this one (tests/hydration-and-plaid.test.ts enforces it).
export function useWindowDimensions() {
  const real = useRawWindowDimensions();
  const hydrated = useSyncExternalStore(
    subscribeNothing,
    () => true,
    () => false
  );
  return pickWindowDims(hydrated, real);
}
