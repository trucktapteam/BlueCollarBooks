import { router } from 'expo-router';
import Head from 'expo-router/head';
import { useState } from 'react';
import { ActivityIndicator, Pressable, SafeAreaView, StyleSheet, Text, TextInput, View } from 'react-native';

import { requestPasswordReset } from '@/data/authStore';

export default function ForgotPasswordScreen() {
  const [email, setEmail] = useState('');
  const [status, setStatus] = useState<'idle' | 'submitting' | 'sent' | 'error'>('idle');
  const [message, setMessage] = useState('');

  async function handleSubmit() {
    const trimmed = email.trim();
    if (!trimmed) {
      setStatus('error');
      setMessage('Enter your email address.');
      return;
    }
    setStatus('submitting');
    try {
      setMessage(await requestPasswordReset(trimmed));
      setStatus('sent');
    } catch (error) {
      setStatus('error');
      setMessage(error instanceof Error ? error.message : 'Something went wrong. Try again.');
    }
  }

  return (
    <SafeAreaView style={styles.screen}>
      <Head>
        <title>Reset Password | Blue Collar Books</title>
        <meta name="robots" content="noindex, nofollow" />
      </Head>
      <View style={styles.center}>
        <View style={styles.card}>
          <Text style={styles.title}>Reset your password</Text>
          {status === 'sent' ? (
            <>
              <Text style={styles.confirm}>{message}</Text>
              <Text style={styles.helper}>The link works for a limited time. Check your spam folder if you do not see it.</Text>
            </>
          ) : (
            <>
              <Text style={styles.helper}>Enter your email and we will send you a link to choose a new password.</Text>
              <Text style={styles.label}>Email</Text>
              <TextInput
                style={styles.input}
                value={email}
                onChangeText={setEmail}
                keyboardType="email-address"
                autoCapitalize="none"
                autoComplete="email"
                placeholder="you@example.com"
                placeholderTextColor="#6b6b6b"
                editable={status !== 'submitting'}
              />
              {status === 'error' && !!message && <Text style={styles.error}>{message}</Text>}
              <Pressable
                style={[styles.primary, status === 'submitting' && styles.disabled]}
                onPress={handleSubmit}
                disabled={status === 'submitting'}
              >
                {status === 'submitting' ? <ActivityIndicator color="#111111" /> : <Text style={styles.primaryText}>Send reset link</Text>}
              </Pressable>
            </>
          )}
          <Pressable style={styles.link} onPress={() => router.replace('/login')}>
            <Text style={styles.linkText}>Back to sign in</Text>
          </Pressable>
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
  link: { marginTop: 14, alignItems: 'center' },
  linkText: { color: '#a3a3a3', fontSize: 13, fontWeight: '700' },
});
