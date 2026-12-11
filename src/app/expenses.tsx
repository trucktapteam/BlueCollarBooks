import { router } from 'expo-router';
import Head from 'expo-router/head';
import { useEffect, useMemo, useState } from 'react';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { useWindowDimensions } from '@/hooks/use-window-dimensions';

import { AppShell } from '@/components/AppShell';
import {
  attachExpenseReceipt,
  deleteExpense,
  deleteExpenseReceipt,
  type ExpenseReceipt,
  getReceiptViewUrl,
  reattachExpenseReceipt,
  uploadReceiptFile,
  useExpenses,
} from '@/data/mockExpenses';
import { getCurrentUserId } from '@/data/authStore';
import { fetchDashboardSummary } from '@/data/ledgerReports';
import { useCategories } from '@/data/mockCategories';
import { getTransactionsNeedingReview, loadPlaidTransactions, usePlaidTransactions } from '@/data/mockPlaidTransactions';
import { formatMoneyCents } from '@/utils/money';
import { formatDateDisplay } from '@/utils/date';

function formatFileSize(size?: number) {
  if (!size) return 'Size unknown';
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

function formatUploadDate(dateAdded: string) {
  return formatDateDisplay(dateAdded);
}

function pickExpenseReceipt(expenseId: string, reattach = false) {
  if (typeof document === 'undefined' || typeof URL === 'undefined') {
    if (!reattach) {
      attachExpenseReceipt(expenseId);
    }
    return;
  }

  const input = document.createElement('input');
  input.type = 'file';
  input.onchange = async () => {
    const file = input.files?.[0];
    if (!file) return;

    const userId = getCurrentUserId();
    let storagePath: string | undefined;
    if (userId) {
      try {
        storagePath = await uploadReceiptFile(userId, expenseId, file);
      } catch {
        window.alert('Could not upload the receipt file. Please try again.');
        return;
      }
    }

    const receiptInput = {
      name: file.name,
      type: file.type || 'application/octet-stream',
      size: file.size,
      objectUrl: URL.createObjectURL(file),
      storagePath,
    };

    if (reattach) {
      reattachExpenseReceipt(expenseId, receiptInput);
    } else {
      attachExpenseReceipt(expenseId, receiptInput);
    }
  };
  input.click();
}

async function viewReceipt(receipt: ExpenseReceipt) {
  if (typeof window === 'undefined') {
    return;
  }

  const url = await getReceiptViewUrl(receipt);
  if (!url) {
    window.alert('This receipt is no longer available. Try uploading it again.');
    return;
  }

  window.open(url, '_blank', 'noopener,noreferrer');
}

export default function ExpensesScreen() {
  const { width } = useWindowDimensions();
  const isCompact = width < 760;
  const expenses = useExpenses();
  const plaidTransactions = usePlaidTransactions();
  const transactionsNeedingReview = getTransactionsNeedingReview(plaidTransactions);
  // This month's money out comes from the books, not from adding up the list on screen.
  const [totalMonthlyExpenses, setTotalMonthlyExpenses] = useState(0);
  useEffect(() => {
    let cancelled = false;
    fetchDashboardSummary().then((summary) => {
      if (!cancelled && summary) setTotalMonthlyExpenses(summary.moneyOutCents);
    });
    return () => {
      cancelled = true;
    };
  }, [expenses]);
  const [query, setQuery] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('All');

  const savedCategories = useCategories();
  // Category filter chips have to cover every value an expense might
  // actually carry - including ones typed on a Plaid transaction row or a
  // category the user has since deleted from Settings - not just the
  // user's current saved list, or an old expense could silently vanish
  // from view with no way to find it again.
  const usedCategories = new Set(expenses.map((exp) => exp.category).filter(Boolean));
  const categoryOptions = new Set([...savedCategories.map((c) => c.name), ...usedCategories]);
  const categories = ['All', ...categoryOptions];

  const visibleExpenses = useMemo(() =>
    expenses.filter((exp) => {
      if (categoryFilter !== 'All' && exp.category !== categoryFilter) return false;
      if (!query.trim()) return true;
      const q = query.toLowerCase();
      return (
        exp.vendor.toLowerCase().includes(q) ||
        (exp.category ?? '').toLowerCase().includes(q) ||
        (exp.notes ?? '').toLowerCase().includes(q)
      );
    }), [expenses, query, categoryFilter]
  );

  return (
    <AppShell activeNav="Expenses">
      <Head>
        <title>Expenses | Blue Collar Books</title>
        <meta name="robots" content="noindex, nofollow" />
      </Head>
      <View style={styles.pageHeader}>
        <View style={styles.pageHeaderText}>
          <Text style={styles.eyebrow}>Expenses</Text>
          <Text style={[styles.heading, isCompact && styles.headingCompact]}>Track what it costs to get the work done.</Text>
        </View>

        <Pressable style={styles.addExpenseButton} onPress={() => router.push('/new-expense')}>
          <Text style={styles.addExpenseText}>+ Add Money Out</Text>
        </Pressable>
      </View>

      <View style={styles.summaryCard}>
        <Text style={styles.summaryLabel}>🧾 Money Out This Month</Text>
        <Text style={styles.summaryValue}>{formatMoneyCents(totalMonthlyExpenses)}</Text>
      </View>

      {transactionsNeedingReview.length > 0 && (
        <Pressable style={styles.reviewBanner} onPress={() => router.push('/transactions')}>
          <View style={styles.pageHeaderText}>
            <Text style={styles.reviewBannerTitle}>
              {transactionsNeedingReview.length} bank transaction{transactionsNeedingReview.length === 1 ? '' : 's'} waiting to be reviewed
            </Text>
            <Text style={styles.reviewBannerText}>Turn them into expenses in a couple of taps.</Text>
          </View>
          <Text style={styles.reviewBannerAction}>Review →</Text>
        </Pressable>
      )}

      <View style={styles.searchRow}>
        <TextInput
          style={styles.searchInput}
          placeholder="Search expenses (vendor, category, notes)"
          placeholderTextColor="#6b6b6b"
          value={query}
          onChangeText={setQuery}
        />

        <View style={styles.filterRow}>
          {categories.map((c) => (
            <Pressable key={c} onPress={() => setCategoryFilter(c)} style={[styles.filterChip, categoryFilter === c && styles.filterChipActive]}>
              <Text style={[styles.filterChipText, categoryFilter === c && styles.filterChipTextActive]}>{c}</Text>
            </Pressable>
          ))}
        </View>
      </View>

      <View style={[styles.expenseCard, isCompact && styles.expenseCardCompact]}>
        {!isCompact && (
          <View style={styles.tableHeader}>
            <Text style={[styles.tableHeaderText, styles.dateColumn]}>Date</Text>
            <Text style={[styles.tableHeaderText, styles.vendorColumn]}>Vendor</Text>
            <Text style={[styles.tableHeaderText, styles.categoryColumn]}>Type</Text>
            <Text style={[styles.tableHeaderText, styles.amountColumn]}>Amount</Text>
            <Text style={[styles.tableHeaderText, styles.notesColumn]}>Notes</Text>
            <Text style={[styles.tableHeaderText, styles.actionColumn]}>Tools</Text>
          </View>
        )}

        <View style={styles.expenseList}>
          {visibleExpenses.map((expense) => (
            <View key={expense.id} style={styles.expenseItem}>
              {isCompact ? (
                <View style={styles.expenseRowCompact}>
                  <View style={styles.expenseRowCompactTop}>
                    <Text style={styles.expenseText}>{expense.vendor}</Text>
                    <Text style={styles.expenseAmount}>{formatMoneyCents(expense.amount)}</Text>
                  </View>
                  <View style={styles.expenseRowCompactMeta}>
                    <Text style={styles.expenseMeta}>{formatDateDisplay(expense.date)}</Text>
                    <View style={styles.categoryPill}>
                      <Text style={styles.categoryText}>{expense.category}</Text>
                    </View>
                  </View>
                  {!!expense.notes && <Text style={styles.expenseMeta}>{expense.notes}</Text>}
                  <Pressable
                    style={styles.editButtonCompact}
                    onPress={() => router.push(`/new-expense?id=${encodeURIComponent(expense.id ?? '')}`)}
                  >
                    <Text style={styles.editButtonText}>Edit</Text>
                  </Pressable>
                </View>
              ) : (
                <View style={styles.expenseRow}>
                  <Text style={[styles.expenseMeta, styles.dateColumn]}>{formatDateDisplay(expense.date)}</Text>
                  <Text style={[styles.expenseText, styles.vendorColumn]}>{expense.vendor}</Text>
                  <View style={styles.categoryColumn}>
                    <View style={styles.categoryPill}>
                      <Text style={styles.categoryText}>{expense.category}</Text>
                    </View>
                  </View>
                  <Text style={[styles.expenseAmount, styles.amountColumn]}>{formatMoneyCents(expense.amount)}</Text>
                  <Text style={[styles.expenseMeta, styles.notesColumn]}>{expense.notes}</Text>
                  <Pressable style={styles.editButton} onPress={() => router.push(`/new-expense?id=${encodeURIComponent(expense.id ?? '')}`)}>
                    <Text style={styles.editButtonText}>Edit</Text>
                  </Pressable>
                </View>
              )}

              <View style={[styles.receiptSection, isCompact && styles.receiptSectionCompact]}>
                <View style={styles.receiptCopy}>
                  <Text style={styles.receiptTitle}>Receipt</Text>
                  <Text style={styles.receiptMeta}>
                    {expense.receipt ? expense.receipt.name : 'No receipt attached yet.'}
                  </Text>
                  {expense.receipt && (
                    <Text style={styles.receiptMeta}>
                      {expense.receipt.type} • {formatFileSize(expense.receipt.size)} • Uploaded {formatUploadDate(expense.receipt.dateAdded)}
                    </Text>
                  )}
                  {expense.receipt && !expense.receipt.objectUrl && !expense.receipt.storagePath && (
                    <Text style={styles.receiptNeedsText}>File unavailable - please upload it again.</Text>
                  )}
                </View>

                <View style={[styles.receiptActions, isCompact && styles.receiptActionsCompact]}>
                  {expense.receipt && (
                    <>
                      {(expense.receipt.objectUrl || expense.receipt.storagePath) ? (
                        <Pressable
                          style={styles.receiptActionButton}
                          onPress={() => expense.receipt && viewReceipt(expense.receipt)}
                        >
                          <Text style={styles.receiptActionButtonText}>View</Text>
                        </Pressable>
                      ) : (
                        <Pressable
                          disabled={!expense.id}
                          style={styles.receiptActionButton}
                          onPress={() => expense.id && pickExpenseReceipt(expense.id, true)}
                        >
                          <Text style={styles.receiptActionButtonText}>Upload Again</Text>
                        </Pressable>
                      )}

                      <Pressable
                        disabled={!expense.id}
                        style={styles.receiptActionButton}
                        onPress={() => expense.id && deleteExpenseReceipt(expense.id)}
                      >
                        <Text style={styles.receiptActionButtonText}>Delete</Text>
                      </Pressable>
                    </>
                  )}

                  <Pressable
                    disabled={!expense.id}
                    style={styles.attachReceiptButton}
                    onPress={() => expense.id && pickExpenseReceipt(expense.id)}
                  >
                    <Text style={styles.attachReceiptButtonText}>Attach Receipt</Text>
                  </Pressable>

                  {!!expense.id && <DeleteExpenseButton expenseId={expense.id} />}
                </View>
              </View>
            </View>
          ))}
        </View>
      </View>
    </AppShell>
  );
}

// Two taps so a stray click cannot remove an expense. The books are corrected
// (the original entry is reversed, not erased); a bank transaction it came from
// goes back to the review list.
function DeleteExpenseButton({ expenseId }: { expenseId: string }) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function remove() {
    setBusy(true);
    setError('');
    try {
      await deleteExpense(expenseId);
      const userId = getCurrentUserId();
      if (userId) await loadPlaidTransactions(userId);
    } catch (err) {
      setError(err instanceof Error && err.message ? err.message : 'Could not delete this expense.');
      setBusy(false);
    }
  }

  return (
    <View>
      <Pressable style={styles.receiptActionButton} disabled={busy} onPress={() => (confirming ? remove() : setConfirming(true))}>
        <Text style={styles.receiptActionButtonText}>{busy ? 'Deleting…' : confirming ? 'Really delete this expense?' : 'Delete expense'}</Text>
      </Pressable>
      {!!error && <Text style={styles.receiptNeedsText}>{error}</Text>}
    </View>
  );
}

const styles = StyleSheet.create({
  pageHeader: {
    alignItems: 'center',
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 24,
    justifyContent: 'space-between',
    marginBottom: 28,
  },
  eyebrow: {
    color: '#ff7a00',
    fontSize: 15,
    fontWeight: '800',
    marginBottom: 8,
  },
  pageHeaderText: {
    flexShrink: 1,
    minWidth: 0,
  },
  heading: {
    color: '#ffffff',
    fontSize: 34,
    fontWeight: '900',
    letterSpacing: 0,
  },
  headingCompact: {
    fontSize: 24,
  },
  addExpenseButton: {
    backgroundColor: '#ff7a00',
    borderRadius: 16,
    paddingHorizontal: 22,
    paddingVertical: 14,
    shadowColor: '#ff7a00',
    shadowOffset: { width: 0, height: 12 },
    shadowOpacity: 0.2,
    shadowRadius: 24,
  },
  addExpenseText: {
    color: '#111111',
    fontSize: 16,
    fontWeight: '900',
  },
  summaryCard: {
    backgroundColor: '#202020',
    borderColor: 'rgba(255, 122, 0, 0.42)',
    borderRadius: 22,
    borderWidth: 1,
    marginBottom: 24,
    padding: 28,
    shadowColor: '#ff7a00',
    shadowOffset: { width: 0, height: 14 },
    shadowOpacity: 0.12,
    shadowRadius: 26,
  },
  summaryLabel: {
    color: '#a3a3a3',
    fontSize: 16,
    fontWeight: '800',
    marginBottom: 8,
  },
  summaryValue: {
    color: '#ffffff',
    fontSize: 46,
    fontWeight: '900',
  },
  reviewBanner: {
    alignItems: 'center',
    backgroundColor: 'rgba(255, 122, 0, 0.1)',
    borderColor: 'rgba(255, 122, 0, 0.4)',
    borderRadius: 18,
    borderWidth: 1,
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 16,
    justifyContent: 'space-between',
    marginBottom: 24,
    padding: 20,
  },
  reviewBannerTitle: {
    color: '#ffffff',
    fontSize: 16,
    fontWeight: '900',
  },
  reviewBannerText: {
    color: '#d4a373',
    fontSize: 13,
    fontWeight: '700',
    marginTop: 4,
  },
  reviewBannerAction: {
    color: '#ff7a00',
    fontSize: 15,
    fontWeight: '900',
  },
  expenseCard: {
    backgroundColor: '#1e1e1e',
    borderColor: '#323232',
    borderRadius: 22,
    borderWidth: 1,
    padding: 28,
  },
  expenseCardCompact: {
    padding: 16,
  },
  tableHeader: {
    borderBottomColor: '#323232',
    borderBottomWidth: 1,
    flexDirection: 'row',
    gap: 16,
    paddingBottom: 14,
  },
  tableHeaderText: {
    color: '#737373',
    fontSize: 13,
    fontWeight: '900',
    textTransform: 'uppercase',
  },
  expenseList: {
    gap: 12,
    marginTop: 16,
  },
  searchRow: { marginTop: 18, marginBottom: 12, gap: 12 },
  searchInput: {
    backgroundColor: '#252525',
    borderColor: '#353535',
    borderRadius: 10,
    borderWidth: 1,
    color: '#ffffff',
    padding: 10,
  },
  filterRow: { flexDirection: 'row', gap: 8, marginTop: 10, flexWrap: 'wrap' },
  filterChip: {
    backgroundColor: '#252525',
    borderColor: '#353535',
    borderRadius: 999,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  filterChipActive: { backgroundColor: 'rgba(249,115,22,0.14)', borderColor: 'rgba(249,115,22,0.4)' },
  filterChipText: { color: '#d4d4d4', fontWeight: '800' },
  filterChipTextActive: { color: '#ff7a00' },
  expenseItem: {
    gap: 10,
  },
  expenseRow: {
    alignItems: 'center',
    backgroundColor: '#252525',
    borderColor: '#353535',
    borderRadius: 14,
    borderWidth: 1,
    flexDirection: 'row',
    gap: 16,
    paddingHorizontal: 16,
    paddingVertical: 16,
  },
  expenseRowCompact: {
    backgroundColor: '#252525',
    borderColor: '#353535',
    borderRadius: 14,
    borderWidth: 1,
    gap: 8,
    padding: 16,
  },
  expenseRowCompactTop: {
    alignItems: 'center',
    flexDirection: 'row',
    justifyContent: 'space-between',
  },
  expenseRowCompactMeta: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: 10,
  },
  editButtonCompact: {
    alignSelf: 'flex-start',
    backgroundColor: '#252525',
    borderColor: '#343434',
    borderRadius: 12,
    borderWidth: 1,
    marginTop: 4,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  dateColumn: {
    flex: 1,
  },
  vendorColumn: {
    flex: 1.7,
  },
  categoryColumn: {
    flex: 1,
  },
  amountColumn: {
    flex: 0.8,
  },
  notesColumn: {
    flex: 1.6,
  },
  actionColumn: {
    flex: 0.8,
  },
  editButton: {
    alignSelf: 'flex-start',
    backgroundColor: '#252525',
    borderColor: '#343434',
    borderRadius: 12,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  editButtonText: {
    color: '#d4d4d4',
    fontSize: 13,
    fontWeight: '900',
  },
  expenseText: {
    color: '#f5f5f5',
    fontSize: 15,
    fontWeight: '800',
  },
  expenseMeta: {
    color: '#a3a3a3',
    fontSize: 15,
    fontWeight: '600',
  },
  expenseAmount: {
    color: '#ffffff',
    fontSize: 16,
    fontWeight: '900',
  },
  categoryPill: {
    alignSelf: 'flex-start',
    backgroundColor: 'rgba(255, 122, 0, 0.12)',
    borderColor: 'rgba(255, 122, 0, 0.42)',
    borderRadius: 999,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  categoryText: {
    color: '#ff7a00',
    fontSize: 13,
    fontWeight: '900',
  },
  receiptSection: {
    alignItems: 'center',
    backgroundColor: '#252525',
    borderColor: '#353535',
    borderRadius: 14,
    borderWidth: 1,
    flexDirection: 'row',
    gap: 16,
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 14,
  },
  receiptSectionCompact: {
    alignItems: 'flex-start',
    flexDirection: 'column',
  },
  receiptTitle: {
    color: '#ffffff',
    fontSize: 15,
    fontWeight: '900',
  },
  receiptCopy: {
    flex: 1,
    gap: 2,
  },
  receiptMeta: {
    color: '#a3a3a3',
    fontSize: 13,
    fontWeight: '700',
    marginTop: 4,
  },
  receiptNeedsText: {
    color: '#ff7a00',
    fontSize: 12,
    fontWeight: '900',
    marginTop: 4,
  },
  attachReceiptButton: {
    backgroundColor: 'rgba(255, 122, 0, 0.12)',
    borderColor: 'rgba(255, 122, 0, 0.36)',
    borderRadius: 12,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  attachReceiptButtonText: {
    color: '#ffb15c',
    fontSize: 13,
    fontWeight: '900',
  },
  receiptActions: {
    alignItems: 'center',
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    justifyContent: 'flex-end',
  },
  receiptActionsCompact: {
    justifyContent: 'flex-start',
    marginTop: 8,
  },
  receiptActionButton: {
    backgroundColor: '#252525',
    borderColor: '#343434',
    borderRadius: 10,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 7,
  },
  receiptActionButtonText: {
    color: '#d4d4d4',
    fontSize: 12,
    fontWeight: '900',
  },
});
