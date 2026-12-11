import { useCallback, useEffect, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { useSession } from '@/data/authStore';
import { loadBankAccounts } from '@/data/mockBankAccounts';
import {
  type OfferedAccount,
  canConfirm,
  describeOffered,
  idsToConfirm,
  initialSelection,
  toggleSelection,
} from '@/utils/accountSelection';

type PendingItem = { itemId: string; institutionName: string | null; expiresAt: string; accounts: OfferedAccount[] };

// After a bank connection, the bank may share more accounts than the customer wants in the books, and the bank's own
// screen may not let them choose. So nothing is added until they choose here. No account is preselected; an account
// that looks like one they already have is shown but cannot be chosen. "Don't add any" removes the connection.
export function PendingAccountsPrompt({ reloadKey }: { reloadKey: number }) {
  const session = useSession();
  const token = session?.access_token ?? '';
  const userId = session?.user.id ?? '';
  const [items, setItems] = useState<PendingItem[]>([]);
  const [selected, setSelected] = useState<Record<string, string[]>>({});
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');

  const call = useCallback(
    async (body: Record<string, unknown>) => {
      const response = await fetch('/api/plaid-selection', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error ?? 'Something went wrong. Try again.');
      return data;
    },
    [token]
  );

  const load = useCallback(async () => {
    if (!token) return;
    try {
      const data = await call({ action: 'list' });
      setItems((data.items ?? []) as PendingItem[]);
    } catch (e) {
      console.error('Failed to load pending accounts', e);
    }
  }, [call, token]);

  useEffect(() => {
    void load();
  }, [load, reloadKey]);

  if (items.length === 0) return null;

  async function confirm(item: PendingItem) {
    const ids = idsToConfirm(selected[item.itemId] ?? initialSelection(), item.accounts);
    if (ids.length === 0) return;
    setError('');
    setBusy(item.itemId);
    try {
      await call({ action: 'confirm', itemId: item.itemId, plaidAccountIds: ids });
      if (userId) await loadBankAccounts(userId);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not add the accounts.');
    } finally {
      setBusy('');
    }
  }

  async function cancel(item: PendingItem) {
    setError('');
    setBusy(item.itemId);
    try {
      await call({ action: 'cancel', itemId: item.itemId });
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not cancel.');
    } finally {
      setBusy('');
    }
  }

  return (
    <View>
      {items.map((item) => {
        const chosen = selected[item.itemId] ?? initialSelection();
        const isBusy = busy === item.itemId;
        return (
          <View key={item.itemId} style={styles.card}>
            <Text style={styles.title}>Choose which accounts to add{item.institutionName ? ` from ${item.institutionName}` : ''}</Text>
            <Text style={styles.help}>
              Your bank shared {item.accounts.length === 1 ? 'this account' : `these ${item.accounts.length} accounts`}. Nothing is added until you
              choose, and anything you leave unchosen is never added or imported. If you do nothing, this connection is removed automatically.
            </Text>
            {item.accounts.map((a) => {
              const on = chosen.includes(a.plaidAccountId);
              const blocked = !!a.blockedReason;
              return (
                <Pressable
                  key={a.plaidAccountId}
                  style={[styles.row, blocked && styles.blocked]}
                  disabled={blocked || isBusy}
                  accessibilityRole="checkbox"
                  accessibilityState={{ checked: on, disabled: blocked }}
                  onPress={() => setSelected((s) => ({ ...s, [item.itemId]: toggleSelection(s[item.itemId] ?? initialSelection(), a) }))}
                >
                  <View style={[styles.box, on && styles.boxOn]}>{on && <Text style={styles.tick}>✓</Text>}</View>
                  <View style={styles.rowBody}>
                    <Text style={styles.rowName}>{a.name}</Text>
                    <Text style={styles.rowSub}>{describeOffered(a)}</Text>
                    {blocked && <Text style={styles.rowBlocked}>{a.blockedReason}</Text>}
                  </View>
                </Pressable>
              );
            })}
            <View style={styles.actions}>
              <Pressable style={styles.secondary} onPress={() => cancel(item)} disabled={isBusy}>
                <Text style={styles.secondaryText}>Don't add any</Text>
              </Pressable>
              <Pressable
                style={[styles.primary, (!canConfirm(chosen, item.accounts) || isBusy) && styles.disabled]}
                onPress={() => confirm(item)}
                disabled={!canConfirm(chosen, item.accounts) || isBusy}
              >
                <Text style={styles.primaryText}>{isBusy ? 'Working…' : 'Add selected accounts'}</Text>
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
  row: { flexDirection: 'row', alignItems: 'center', gap: 10, borderTopColor: '#323232', borderTopWidth: 1, paddingVertical: 10 },
  blocked: { opacity: 0.55 },
  box: { width: 22, height: 22, borderRadius: 5, borderColor: '#777', borderWidth: 2, alignItems: 'center', justifyContent: 'center' },
  boxOn: { backgroundColor: '#ff7a00', borderColor: '#ff7a00' },
  tick: { color: '#111', fontWeight: '900', fontSize: 14 },
  rowBody: { flex: 1 },
  rowName: { color: '#fff', fontSize: 13, fontWeight: '800' },
  rowSub: { color: '#a3a3a3', fontSize: 12 },
  rowBlocked: { color: '#ffb066', fontSize: 12, marginTop: 2 },
  actions: { flexDirection: 'row', gap: 8, justifyContent: 'flex-end', marginTop: 8 },
  primary: { backgroundColor: '#ff7a00', borderRadius: 8, paddingVertical: 8, paddingHorizontal: 12 },
  primaryText: { color: '#111111', fontWeight: '800', fontSize: 12 },
  secondary: { borderColor: '#555', borderWidth: 1, borderRadius: 8, paddingVertical: 8, paddingHorizontal: 12 },
  secondaryText: { color: '#a3a3a3', fontWeight: '800', fontSize: 12 },
  error: { color: '#ff6b6b', fontSize: 13, fontWeight: '700', marginTop: 6 },
  disabled: { opacity: 0.5 },
});
