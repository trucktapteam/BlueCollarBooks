import { useCallback, useEffect, useState } from 'react';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';

import { useCustomers } from '@/data/mockCustomers';
import {
  applyPaymentToInvoices,
  checkAllocation,
  loadOpenInvoicesForCustomer,
  loadUnappliedPayments,
  type OpenInvoice,
  type UnappliedPayment,
} from '@/data/paymentAllocation';
import { formatDateDisplay } from '@/utils/date';
import { formatMoneyCents, parseMoneyInputToCents } from '@/utils/money';

// "Money received but not matched to an invoice yet." Shows only when there is such money. The person chooses
// which invoices and how much; whatever is left stays unapplied. Nothing here is automatic.
export function UnappliedPaymentsPanel({ refreshKey }: { refreshKey?: unknown }) {
  const [payments, setPayments] = useState<UnappliedPayment[]>([]);
  const [openId, setOpenId] = useState<string | null>(null);
  const reload = useCallback(async () => setPayments(await loadUnappliedPayments()), []);

  useEffect(() => {
    void reload();
  }, [reload, refreshKey]);

  if (payments.length === 0) return null;

  return (
    <View style={styles.card}>
      <Text style={styles.title}>Money you received that is not applied to an invoice yet</Text>
      <Text style={styles.help}>Choose which invoices it paid. Anything you leave out stays here, still counted as money in your bank.</Text>
      {payments.map((p) => (
        <PaymentRow key={p.paymentId} payment={p} open={openId === p.paymentId} onToggle={() => setOpenId(openId === p.paymentId ? null : p.paymentId)} onDone={reload} />
      ))}
    </View>
  );
}

function PaymentRow({ payment, open, onToggle, onDone }: { payment: UnappliedPayment; open: boolean; onToggle: () => void; onDone: () => Promise<void> }) {
  const customers = useCustomers();
  const customerName = customers.find((c) => c.id === payment.customerId)?.name ?? 'No customer chosen';
  const [invoices, setInvoices] = useState<OpenInvoice[] | null>(null);
  const [amounts, setAmounts] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');

  useEffect(() => {
    if (!open || !payment.customerId) return;
    let live = true;
    loadOpenInvoicesForCustomer(payment.customerId).then((rows) => live && setInvoices(rows));
    return () => {
      live = false;
    };
  }, [open, payment.customerId]);

  const allocations = Object.entries(amounts)
    .map(([invoiceId, text]) => ({ invoiceId, amountCents: parseMoneyInputToCents(text) }))
    .filter((a) => a.amountCents > 0);
  const chosenTotal = allocations.reduce((s, a) => s + a.amountCents, 0);

  async function save() {
    setMessage('');
    const verdict = checkAllocation(allocations, payment.unappliedCents, invoices ?? []);
    if (!verdict.ok) {
      setMessage(verdict.reason);
      return;
    }
    setBusy(true);
    try {
      await applyPaymentToInvoices(payment.paymentId, allocations);
      setAmounts({});
      await onDone();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : (error as { message?: string })?.message ?? 'Something went wrong. Try again.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <View style={styles.row}>
      <View style={styles.rowTop}>
        <View style={{ flex: 1 }}>
          <Text style={styles.rowTitle}>
            {customerName} - {formatMoneyCents(payment.unappliedCents)} not applied
          </Text>
          <Text style={styles.rowMeta}>
            Received {formatDateDisplay(payment.paymentDate)} - payment of {formatMoneyCents(payment.amountCents)}
          </Text>
        </View>
        {!!payment.customerId && (
          <Pressable style={styles.secondary} onPress={onToggle}>
            <Text style={styles.secondaryText}>{open ? 'Close' : 'Allocate'}</Text>
          </Pressable>
        )}
      </View>

      {!payment.customerId && <Text style={styles.rowMeta}>This payment has no customer, so it cannot be matched to invoices.</Text>}

      {open && (
        <View style={styles.panel}>
          {invoices === null ? (
            <Text style={styles.rowMeta}>Loading invoices…</Text>
          ) : invoices.length === 0 ? (
            <Text style={styles.rowMeta}>This customer has no sent invoices with a balance.</Text>
          ) : (
            invoices.map((inv) => (
              <View key={inv.invoiceId} style={styles.invoiceLine}>
                <View style={{ flex: 1 }}>
                  <Text style={styles.rowTitle}>Invoice {inv.invoiceNumber}</Text>
                  <Text style={styles.rowMeta}>
                    {formatDateDisplay(inv.invoiceDate)} - {formatMoneyCents(inv.balanceCents)} still owed
                  </Text>
                </View>
                <TextInput
                  style={styles.input}
                  placeholder="0.00"
                  placeholderTextColor="#6b6b6b"
                  keyboardType="decimal-pad"
                  value={amounts[inv.invoiceId] ?? ''}
                  onChangeText={(t) => setAmounts((a) => ({ ...a, [inv.invoiceId]: t }))}
                />
              </View>
            ))
          )}
          {!!invoices?.length && (
            <>
              <Text style={styles.rowMeta}>
                Applying {formatMoneyCents(chosenTotal)} of {formatMoneyCents(payment.unappliedCents)}. The rest stays unapplied.
              </Text>
              {!!message && <Text style={styles.error}>{message}</Text>}
              <Pressable style={[styles.primary, busy && styles.disabled]} disabled={busy} onPress={save}>
                <Text style={styles.primaryText}>{busy ? 'Saving…' : 'Apply to these invoices'}</Text>
              </Pressable>
            </>
          )}
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  card: { backgroundColor: '#1e1e1e', borderColor: '#5a3b00', borderWidth: 1, borderRadius: 14, padding: 16, marginBottom: 16 },
  title: { color: '#ffd9a8', fontSize: 15, fontWeight: '900', marginBottom: 4 },
  help: { color: '#a3a3a3', fontSize: 12, marginBottom: 10 },
  row: { borderTopColor: '#323232', borderTopWidth: 1, paddingVertical: 10 },
  rowTop: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  rowTitle: { color: '#fff', fontWeight: '800', fontSize: 13 },
  rowMeta: { color: '#a3a3a3', fontSize: 12, marginTop: 2 },
  panel: { marginTop: 10, gap: 8 },
  invoiceLine: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  input: { width: 110, backgroundColor: '#252525', borderColor: '#353535', borderWidth: 1, borderRadius: 8, color: '#fff', padding: 8, textAlign: 'right' },
  primary: { backgroundColor: '#ff7a00', borderRadius: 10, padding: 10, alignItems: 'center' },
  primaryText: { color: '#111111', fontWeight: '800' },
  secondary: { borderColor: '#ff7a00', borderWidth: 1, borderRadius: 8, paddingVertical: 6, paddingHorizontal: 12 },
  secondaryText: { color: '#ff7a00', fontWeight: '800', fontSize: 12 },
  error: { color: '#ff6b6b', fontSize: 13, fontWeight: '700' },
  disabled: { opacity: 0.6 },
});
