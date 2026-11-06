import { useCallback, useEffect, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { getCurrentUserId } from '@/data/authStore';
import { loadBankAccounts } from '@/data/mockBankAccounts';
import { supabase } from '@/lib/supabase';

type Candidate = {
  bank_account_id: string;
  bank_name: string;
  last4: string | null;
  candidate_account_id: string;
  candidate_name: string;
  name_matches_last4: boolean;
};

// After a bank is reconnected, the bank gives the accounts new ids, so the books would start a second, separate
// history for the same real account. This asks - never assumes - whether a new connection is the same account as
// an earlier one that has history. "Yes" re-attaches the earlier account (history untouched). "No" keeps them separate.
// It only appears while the new connection is still empty; after entries exist the database refuses to merge.
export function RelinkPrompt() {
  const [rows, setRows] = useState<Candidate[]>([]);
  const [dismissed, setDismissed] = useState<string[]>([]);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    const { data, error: err } = await supabase.rpc('relink_candidates');
    if (err) {
      console.error('Failed to look for earlier accounts', err);
      return;
    }
    setRows((data ?? []) as Candidate[]);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const visible = rows.filter((r) => !dismissed.includes(`${r.bank_account_id}|${r.candidate_account_id}`));
  if (visible.length === 0) return null;

  async function yes(r: Candidate) {
    setError('');
    setBusy(`${r.bank_account_id}|${r.candidate_account_id}`);
    try {
      const { error: err } = await supabase.rpc('relink_bank_account', {
        p_bank_account_id: r.bank_account_id,
        p_books_account_id: r.candidate_account_id,
      });
      if (err) throw err;
      const userId = getCurrentUserId();
      if (userId) await loadBankAccounts(userId);
      await load();
    } catch (e) {
      setError((e as { message?: string })?.message ?? 'Could not link the accounts. Try again.');
    } finally {
      setBusy('');
    }
  }

  return (
    <View style={styles.card}>
      <Text style={styles.title}>Is this the same account as before?</Text>
      <Text style={styles.help}>
        You reconnected your bank. If it is the same real account, link it to your earlier records so everything stays in one history.
        If you are not sure, leave it. Nothing is changed until you say yes.
      </Text>
      {visible.map((r) => {
        const key = `${r.bank_account_id}|${r.candidate_account_id}`;
        return (
          <View key={key} style={styles.row}>
            <Text style={styles.rowText}>
              New connection: {r.bank_name}
              {r.last4 ? ` (ending ${r.last4})` : ''}
              {'\n'}Earlier records: {r.candidate_name}
              {r.name_matches_last4 ? ' - same last 4 digits' : ''}
            </Text>
            <View style={styles.actions}>
              <Pressable style={styles.secondary} onPress={() => setDismissed((d) => [...d, key])} disabled={busy === key}>
                <Text style={styles.secondaryText}>No, different account</Text>
              </Pressable>
              <Pressable style={[styles.primary, busy === key && styles.disabled]} onPress={() => yes(r)} disabled={busy === key}>
                <Text style={styles.primaryText}>{busy === key ? 'Linking…' : 'Yes, same account'}</Text>
              </Pressable>
            </View>
          </View>
        );
      })}
      {!!error && <Text style={styles.error}>{error}</Text>}
    </View>
  );
}

const styles = StyleSheet.create({
  card: { backgroundColor: '#1e1e1e', borderColor: '#5a3b00', borderWidth: 1, borderRadius: 14, padding: 14, marginBottom: 12 },
  title: { color: '#ffd9a8', fontSize: 15, fontWeight: '900', marginBottom: 4 },
  help: { color: '#a3a3a3', fontSize: 12, marginBottom: 8 },
  row: { borderTopColor: '#323232', borderTopWidth: 1, paddingVertical: 10, gap: 8 },
  rowText: { color: '#fff', fontSize: 13, fontWeight: '700' },
  actions: { flexDirection: 'row', gap: 8, justifyContent: 'flex-end' },
  primary: { backgroundColor: '#ff7a00', borderRadius: 8, paddingVertical: 8, paddingHorizontal: 12 },
  primaryText: { color: '#111111', fontWeight: '800', fontSize: 12 },
  secondary: { borderColor: '#555', borderWidth: 1, borderRadius: 8, paddingVertical: 8, paddingHorizontal: 12 },
  secondaryText: { color: '#a3a3a3', fontWeight: '800', fontSize: 12 },
  error: { color: '#ff6b6b', fontSize: 13, fontWeight: '700', marginTop: 6 },
  disabled: { opacity: 0.6 },
});
