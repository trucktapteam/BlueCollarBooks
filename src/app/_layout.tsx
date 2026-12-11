import { DarkTheme, DefaultTheme, Stack, ThemeProvider, router, usePathname } from 'expo-router';
import { useEffect, useSyncExternalStore } from 'react';
import { View, useColorScheme } from 'react-native';

import { AppErrorBoundary, ErrorFallback } from '@/components/AppErrorBoundary';
import { IdleGuard } from '@/components/IdleGuard';
import { useAuthInitialized, useSession } from '@/data/authStore';
import { hasAccess, useSubscription, useSubscriptionInitialized } from '@/data/subscriptionStore';
// Side-effect only import: registers the auth listener that loads/clears
// every data store when the signed-in user changes. See src/data/bootstrap.ts.
import '@/data/bootstrap';
import { installLastResortRecovery } from '@/utils/lastResortRecovery';

const subscribeNothing = () => () => {};

export default function TabLayout() {
  const colorScheme = useColorScheme();
  const session = useSession();
  // Supabase's getSession() is async, so there's a brief window on first
  // load where we genuinely don't know yet whether the user is signed in.
  // Gating the redirect on this (instead of just `!session`) stops every
  // page load from flashing to /login before the real answer comes back.
  const authInitialized = useAuthInitialized();
  const subscription = useSubscription();
  const subscriptionInitialized = useSubscriptionInitialized();
  const pathname = usePathname();

  // '/' is the public marketing/welcome page (see src/app/index.tsx) - it
  // needs to render for signed-out visitors instead of bouncing them to
  // /login like every other route does. '/login' is public by nature too.
  const isPublicRoute = pathname === '/' || pathname === '/login' || pathname === '/forgot-password';
  // /privacy and /terms are linked from the marketing page footer and need
  // to stay viewable no matter who's looking - signed in or not - so they
  //'re excluded from both redirect checks below entirely.
  // /reset-password is reached from the emailed link: Supabase signs the person in with a temporary recovery
  // session, and that screen must not be redirected to the dashboard or /subscribe before the password is changed.
  const isAlwaysPublicRoute = pathname === '/privacy' || pathname === '/terms' || pathname === '/reset-password';

  useEffect(() => {
    if (isAlwaysPublicRoute) {
      return;
    }

    if (authInitialized && !session) {
      if (!isPublicRoute) {
        router.replace('/login');
      }
      return;
    }

    // Someone who's already signed in doesn't need to see the marketing
    // page or the login form again - send them straight into the app.
    if (authInitialized && session && isPublicRoute) {
      router.replace('/dashboard');
      return;
    }

    // Same "wait for the real answer" pattern as the sign-in check above -
    // don't redirect to /subscribe until loadSubscription() has actually
    // resolved for this user, or every login would flash through it.
    if (
      authInitialized &&
      session &&
      subscriptionInitialized &&
      !hasAccess(subscription) &&
      pathname !== '/subscribe'
    ) {
      router.replace('/subscribe');
    }
  }, [authInitialized, session, subscription, subscriptionInitialized, pathname, isPublicRoute, isAlwaysPublicRoute]);

  // Safety net for failures React cannot catch itself (leaves the page blank): a plain-DOM recovery panel.
  useEffect(() => installLastResortRecovery(), []);

  // The signed-in screens need the browser (session, window size, live data), so the prerendered HTML for them is
  // only an empty shell. Hydrating a full screen against that shell always mismatched (React error #418) and made
  // React throw the server HTML away and render everything twice. So for those routes the first client render is the
  // same empty shell, and the real screen mounts right after hydration. Public pages keep their prerendered content.
  const hydrated = useSyncExternalStore(
    subscribeNothing,
    () => true,
    () => false
  );
  const holdForClient = !hydrated && !isPublicRoute && !isAlwaysPublicRoute;

  return (
    <ThemeProvider value={colorScheme === 'dark' ? DarkTheme : DefaultTheme}>
      {holdForClient ? (
        <View style={{ flex: 1, backgroundColor: '#111111' }} />
      ) : (
        /* Any screen that throws while rendering shows a recovery screen (with navigation) instead of a blank page,
           and it clears itself when the address changes (so the browser Back button works). */
        <AppErrorBoundary resetKey={pathname}>
          <Stack screenOptions={{ headerShown: false }} />
        </AppErrorBoundary>
      )}
      <IdleGuard />
    </ThemeProvider>
  );
}

// expo-router's own hook for errors it catches around this layout's screens; same recovery screen.
export function ErrorBoundary({ error, retry }: { error: Error; retry: () => Promise<void> }) {
  return <ErrorFallback error={error} onRetry={() => void retry()} />;
}
