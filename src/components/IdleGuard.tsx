import { useEffect, useRef, useState } from 'react';
import { Platform, Pressable, StyleSheet, Text, View } from 'react-native';

import { signOut, useSession } from '@/data/authStore';
import { evaluateIdle, formatCountdown } from '@/utils/idleTimer';

// Mounted once in the root layout. Web only (that is the only shipped target today).
// Activity is shared across tabs through localStorage so working in one tab keeps the others alive.
const ACTIVITY_KEY = 'bcb_last_activity';
const START_KEY = 'bcb_session_started';
const TICK_MS = 5000;
const WRITE_THROTTLE_MS = 10000;

function readNumber(key: string): number | null {
  try {
    const raw = window.localStorage.getItem(key);
    const n = raw ? Number(raw) : NaN;
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}
function writeNumber(key: string, value: number) {
  try {
    window.localStorage.setItem(key, String(value));
  } catch {
    // storage unavailable: fall back to this tab's own memory (handled by refs below)
  }
}
function clearKeys() {
  try {
    window.localStorage.removeItem(ACTIVITY_KEY);
    window.localStorage.removeItem(START_KEY);
  } catch {
    // ignore
  }
}

export function IdleGuard() {
  const session = useSession();
  const userId = session?.user.id ?? null;
  const lastWrite = useRef(0);
  const memoryActivity = useRef(Date.now());
  const memoryStart = useRef(Date.now());
  const [msLeft, setMsLeft] = useState<number | null>(null);

  useEffect(() => {
    if (Platform.OS !== 'web') return;
    if (!userId) {
      // Signed out: forget the clocks so the next sign-in starts fresh.
      setMsLeft(null);
      clearKeys();
      return;
    }

    const now = Date.now();
    // A reload RESUMES the stored clocks (so closing the tab for an hour does not reset the idle timer and the
    // 12-hour cap cannot be dodged by refreshing). A brand-new sign-in has no stored clocks and starts fresh.
    const storedStart = readNumber(START_KEY);
    const storedActivity = readNumber(ACTIVITY_KEY);
    if (storedStart !== null && storedActivity !== null) {
      memoryStart.current = storedStart;
      memoryActivity.current = storedActivity;
    } else {
      memoryStart.current = now;
      memoryActivity.current = now;
      writeNumber(START_KEY, now);
      writeNumber(ACTIVITY_KEY, now);
    }

    const markActive = () => {
      const t = Date.now();
      memoryActivity.current = t;
      if (t - lastWrite.current > WRITE_THROTTLE_MS) {
        lastWrite.current = t;
        writeNumber(ACTIVITY_KEY, t);
      }
    };
    const events = ['pointerdown', 'keydown', 'wheel', 'touchstart', 'scroll'] as const;
    events.forEach((e) => window.addEventListener(e, markActive, { passive: true, capture: true }));

    const tick = () => {
      const t = Date.now();
      const lastActivity = Math.max(readNumber(ACTIVITY_KEY) ?? 0, memoryActivity.current);
      const state = evaluateIdle({ now: t, lastActivity, sessionStart: memoryStart.current });
      if (state.status === 'signout') {
        clearKeys();
        void signOut();
        return;
      }
      setMsLeft(state.status === 'warn' ? state.msLeft : null);
    };
    const timer = setInterval(tick, TICK_MS);
    tick();

    return () => {
      clearInterval(timer);
      events.forEach((e) => window.removeEventListener(e, markActive, { capture: true }));
    };
  }, [userId]);

  if (Platform.OS !== 'web' || !userId || msLeft === null) return null;

  return (
    <View style={styles.banner} accessibilityRole="alert">
      <Text style={styles.text}>You will be signed out in {formatCountdown(msLeft)} because there has been no activity.</Text>
      <Pressable
        style={styles.button}
        onPress={() => {
          const t = Date.now();
          memoryActivity.current = t;
          writeNumber(ACTIVITY_KEY, t);
          setMsLeft(null);
        }}
      >
        <Text style={styles.buttonText}>Stay signed in</Text>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  banner: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    zIndex: 9999,
    backgroundColor: '#3a2a00',
    borderBottomColor: '#ff7a00',
    borderBottomWidth: 2,
    paddingVertical: 10,
    paddingHorizontal: 16,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
  },
  text: { color: '#ffd9a8', fontSize: 13, fontWeight: '700', flex: 1 },
  button: { backgroundColor: '#ff7a00', borderRadius: 8, paddingVertical: 8, paddingHorizontal: 14 },
  buttonText: { color: '#111111', fontWeight: '800', fontSize: 13 },
});
