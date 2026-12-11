import { Component, type ErrorInfo, type ReactNode } from 'react';
import { Platform, Pressable, StyleSheet, Text, View } from 'react-native';

import { RECOVERY_LINKS, describeError, shouldResetOnNavigation } from '@/utils/errorRecovery';

function goTo(path: string) {
  if (Platform.OS === 'web' && typeof window !== 'undefined') window.location.assign(path);
}

// What customers see instead of a blank white page when a screen throws while rendering.
// Deliberately uses no app data, no router hooks and no stores: it has to work when those are what broke.
export function ErrorFallback({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  return (
    <View style={styles.screen} accessibilityRole="alert">
      <View style={styles.card}>
        <Text style={styles.title}>Something went wrong on this page</Text>
        <Text style={styles.body}>
          Your books and bank connections are safe, and nothing was changed by this error. You can try again, reload the page,
          or jump to another section below.
        </Text>

        <View style={styles.actions}>
          {onRetry && (
            <Pressable style={styles.primary} onPress={onRetry}>
              <Text style={styles.primaryText}>Try again</Text>
            </Pressable>
          )}
          <Pressable
            style={styles.secondary}
            onPress={() => {
              if (Platform.OS === 'web' && typeof window !== 'undefined') window.location.reload();
            }}
          >
            <Text style={styles.secondaryText}>Reload page</Text>
          </Pressable>
        </View>

        <Text style={styles.navLabel}>Go to</Text>
        <View style={styles.nav}>
          {RECOVERY_LINKS.map((link) => (
            <Pressable key={link.path} style={styles.navItem} onPress={() => goTo(link.path)} accessibilityRole="link">
              <Text style={styles.navText}>{link.label}</Text>
            </Pressable>
          ))}
        </View>

        <Text style={styles.reference}>Reference: {describeError(error)}</Text>
      </View>
    </View>
  );
}

type Props = { children: ReactNode; resetKey?: string | null };
type State = { error: unknown; failed: boolean };

// Catches any error thrown while rendering the screens below it (React error boundaries have to be classes).
export class AppErrorBoundary extends Component<Props, State> {
  state: State = { error: null, failed: false };

  static getDerivedStateFromError(error: unknown): State {
    return { error, failed: true };
  }

  componentDidCatch(error: unknown, info: ErrorInfo) {
    // Kept in the browser console for support. Nothing is sent anywhere.
    console.error('BCB render error', describeError(error), info.componentStack);
  }

  componentDidUpdate(previous: Props) {
    if (this.state.failed && shouldResetOnNavigation(previous.resetKey, this.props.resetKey)) {
      this.setState({ error: null, failed: false });
    }
  }

  private retry = () => this.setState({ error: null, failed: false });

  render() {
    if (this.state.failed) return <ErrorFallback error={this.state.error} onRetry={this.retry} />;
    return this.props.children;
  }
}

const styles = StyleSheet.create({
  screen: { alignItems: 'center', backgroundColor: '#111111', flex: 1, justifyContent: 'center', padding: 20 },
  card: { backgroundColor: '#1e1e1e', borderColor: '#323232', borderRadius: 20, borderWidth: 1, gap: 14, maxWidth: 560, padding: 24, width: '100%' },
  title: { color: '#ffffff', fontSize: 22, fontWeight: '900' },
  body: { color: '#d4d4d4', fontSize: 15, lineHeight: 22 },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: 10 },
  primary: { backgroundColor: '#ff7a00', borderRadius: 10, paddingHorizontal: 18, paddingVertical: 12 },
  primaryText: { color: '#111111', fontSize: 15, fontWeight: '800' },
  secondary: { borderColor: '#555555', borderRadius: 10, borderWidth: 1, paddingHorizontal: 18, paddingVertical: 12 },
  secondaryText: { color: '#ffffff', fontSize: 15, fontWeight: '800' },
  navLabel: { color: '#a3a3a3', fontSize: 12, fontWeight: '800', textTransform: 'uppercase' },
  nav: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  navItem: { backgroundColor: '#252525', borderRadius: 10, paddingHorizontal: 12, paddingVertical: 8 },
  navText: { color: '#ffffff', fontSize: 14, fontWeight: '700' },
  reference: { color: '#8a8a8a', fontSize: 12 },
});
