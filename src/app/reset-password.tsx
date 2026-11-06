import { router } from 'expo-router';
import Head from 'expo-router/head';
import { useEffect, useState } from 'react';
import { ActivityIndicator, Pressable, SafeAreaView, StyleSheet, Text, TextInput, View } from 'react-native';

import { setNewPassword, useAuthInitialized, useSession } from '@/data/authStore';
import { MIN_PASSWORD_LENGTH, validateNewPassword } from '@/utils/passwordPolicy';

// Opened from the emailed reset link. Supabase turns the link's token into a temporary signed-in session; this
// screen only works while that session exists. Without one (expired/used/invalid link) it says so and offers a new link.
export default function ResetPasswordScreen() {
  const session = useSession();
  const initialized = useAuthInitialized();
  const [waited, setWaited] = useState(false);
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [status, setStatus] = useState<'idle' | 'submitting' | 'done' | 'error'>('idle');
  const [message, setMessage] = useState('');

  // The recovery session is created a moment after load; do not call the link invalid too early.
  useEffect(() => {
    const t = setTimeout(() => setWaited(true), 2500);
    return () => clearTimeout(t);
  }, []);

  async function handleSubmit() {
    setMessage('');
    if (password !== confirm) {
      setStatus('error');
      setMessage('The two passwords do not match.');
      return;
    }
    setStatus('submitting');
    const verdict = await validateNewPassword(password, session?.user.email ?? undefined);
    if (!verdict.ok) {
      setStatus('error');
      setMessage(verdict.reason);
      return;
    }
    try {
      await setNewPassword(password);
      setStatus('done');
      setTimeout(() => router.replace('/dashboard'), 1500);
    } catch (error) {
      setStatus('error');
      setMessage(error instanceof Error ? error.message : 'Could not change the password. Request a new link and try again.');
    }
  }

  const hasRecoverySession = initialized && !!session;

  return (
    <SafeAreaView style={styles.screen}>
      <Head>
        <title>Choose a New Password | Blue Collar Books</title>
        <meta name="robots" content="noindex, nofollow" />
      </Head>
      <View style={styles.center}>
        <View style={styles.card}>
          <Text style={styles.title}>Choose a new password</Text>
          {status === 'done' ? (
            <Text style={styles.confirm}>Password changed. Other devices were signed out. Taking you to your dashboard…</Text>
          ) : hasRecoverySession ? (
            <>
              <Text style={styles.helper}>Use at least {MIN_PASSWORD_LENGTH} characters. A long phrase is easiest to remember.</Text>
              <Text style={styles.label}>New password</Text>
              <TextInput style={styles.input} value={password} onChangeText={setPassword} secureTextEntry autoComplete="new-password" placeholderTextColor="#6b6b6b" />
              <Text style={styles.label}>Type it again</Text>
              <TextInput style={styles.input} value={confirm} onChangeText={setConfirm} secureTextEntry autoComplete="new-password" placeholderTextColor="#6b6b6b" />
              {status === 'error' && !!message && <Text style={styles.error}>{message}</Text>}
              <Pressable style={[styles.primary, status === 'submitting' && styles.disabled]} onPress={handleSubmit} disabled={status === 'submitting'}>
                {status === 'submitting' ? <ActivityIndicator color="#111111" /> : <Text style={styles.primaryText}>Change password</Text>}
              </Pressable>
            </>
          ) : waited ? (
            <>
              <Text style={styles.error}>This reset link is invalid or has expired.</Text>
              <Pressable style={styles.primary} onPress={() => router.replace('/forgot-password')}>
                <Text style={styles.primaryText}>Send me a new link</Text>
              </Pressable>
            </>
          ) : (
            <ActivityIndicator color="#ff7a00" />
          )}
        </View>
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: '#121212' },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 24 },
  card: { width: '100%', maxWidth: 560, backgroundColor: '#1e1e1e', borderColor: '#323232', borderRadius: 18, borderWidth: 1, padding: 28 },
  title: { color: '#fff', fontSize: 20, fontWeight: '900', marginBottom: 6 },
  helper: { color: '#a3a3a3', fontSize: 12, marginBottom: 12 },
  label: { color: '#a3a3a3', fontSize: 12, marginBottom: 6 },
  input: { backgroundColor: '#252525', borderColor: '#353535', borderRadius: 10, borderWidth: 1, color: '#fff', padding: 12, marginBottom: 12 },
  error: { color: '#ff6b6b', fontSize: 13, fontWeight: '700', marginBottom: 12 },
  confirm: { color: '#7fd884', fontSize: 14, fontWeight: '700', marginBottom: 12 },
  primary: { backgroundColor: '#ff7a00', borderRadius: 10, padding: 12, alignItems: 'center' },
  primaryText: { color: '#111111', fontWeight: '800' },
  disabled: { opacity: 0.6 },
});
