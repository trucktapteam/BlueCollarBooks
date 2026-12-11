import { router } from 'expo-router';
import Head from 'expo-router/head';
import { useEffect, useRef, useState } from 'react';
import { Image, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';

import { AppShell } from '@/components/AppShell';
import { useWindowDimensions } from '@/hooks/use-window-dimensions';
import { type PlaidHandler, loadPlaidScript } from '@/utils/plaidLoader';
import { RelinkPrompt } from '@/components/RelinkPrompt';
import { PendingAccountsPrompt } from '@/components/PendingAccountsPrompt';
import { BrandColors } from '@/constants/theme';
import { useActivities } from '@/data/activityStore';
import { useSession } from '@/data/authStore';
import { loadBankAccounts, sumBankAccountBalances, useBankAccounts } from '@/data/mockBankAccounts';
import { useBusinessProfile } from '@/data/mockBusiness';
import { useExpenses } from '@/data/mockExpenses';
import { type DashboardSummary, fetchDashboardSummary } from '@/data/ledgerReports';
import { StartingBalancesCard } from '@/components/StartingBalancesCard';
import { getTransactionsNeedingReview, loadPlaidTransactions, usePlaidTransactions } from '@/data/mockPlaidTransactions';
import {
  calculateInvoiceBalance,
  formatInvoiceAmount,
  isInvoiceWaitingToBePaid,
  isSameMonth,
  useInvoices,
} from '@/data/mockInvoices';
import { computeDueDate } from '@/utils/date';

// Every label below is matched explicitly to a live computed value further
// down (metricValues), so this array intentionally carries no dollar amount
// of its own - there used to be a hardcoded `value` field here (e.g.
// '$7,850') that every render path bypassed in favor of a real number, so it
// was dead weight that could mislead a future editor into thinking it was
// live.
const metrics = [
  { label: 'Cash Available', icon: '💵', accent: BrandColors.green, helper: 'In your books, all accounts' },
  { label: 'Waiting To Be Paid', icon: '💰', accent: BrandColors.orange, helper: 'Open invoices' },
  { label: 'Money In', icon: '📈', accent: BrandColors.green, helper: 'Collected this month' },
  { label: 'Money Out', icon: '🧾', accent: BrandColors.orange, helper: 'This month' },
  { label: 'Overdue', icon: '⏰', accent: BrandColors.orange, helper: 'Past due, still unpaid' },
];

export default function DashboardScreen() {
  const { width } = useWindowDimensions();
  const isCompact = width < 760;
  const isWideDesktop = width > 1400;
  const [dashboardQuery, setDashboardQuery] = useState('');
  const session = useSession();
  const [disconnectingItemId, setDisconnectingItemId] = useState<string | null>(null);
  const [confirmingItemId, setConfirmingItemId] = useState<string | null>(null);
  const [isRefreshingBalances, setIsRefreshingBalances] = useState(false);
  const [bankActionError, setBankActionError] = useState('');
  const [selectionVersion, setSelectionVersion] = useState(0);
  const profile = useBusinessProfile();
  const bankAccounts = useBankAccounts();
  const expenses = useExpenses();
  const plaidTransactions = usePlaidTransactions();
  const transactionsNeedingReview = getTransactionsNeedingReview(plaidTransactions);
  const invoices = useInvoices();
  const waitingToBePaidInvoices = invoices.filter(isInvoiceWaitingToBePaid);
  const overdueInvoices = invoices.filter((invoice) => invoice.status === 'Overdue');
  const overdueInvoiceCount = overdueInvoices.length;
  const missingPaperworkCount = invoices.filter((invoice) => (invoice.attachments ?? []).length === 0).length;
  const totalOverdueAmount = overdueInvoices.reduce((sum, inv) => sum + calculateInvoiceBalance(inv), 0);
  // Every headline number comes from the books (dashboard_summary), recomputed
  // whenever invoices, expenses or accounts change. Nothing is added up here.
  const [summary, setSummary] = useState<DashboardSummary | null>(null);
  const [summaryVersion, setSummaryVersion] = useState(0);
  useEffect(() => {
    let cancelled = false;
    fetchDashboardSummary().then((result) => {
      if (!cancelled && result) setSummary(result);
    });
    return () => {
      cancelled = true;
    };
  }, [invoices, expenses, bankAccounts, summaryVersion]);
  const dash = (cents?: number) => (summary && cents !== undefined ? formatInvoiceAmount(cents) : '—');
  const formattedProfitThisMonth = dash(summary?.profitCents);
  const metricValues: Record<string, string> = {
    // Never show Cash Available as a dollar figure while any account is missing its starting balance:
    // it would look authoritative and be wrong.
    'Cash Available': !summary
      ? '—'
      : !summary.hasBankAccounts
        ? '—'
        : summary.accountsWithoutStartingBalance > 0
          ? 'Starting balances needed'
          : dash(summary.cashAvailableCents),
    'Money Out': dash(summary?.moneyOutCents),
    'Money In': dash(summary?.moneyInCents),
    'Waiting To Be Paid': dash(summary?.waitingToBePaidCents),
    Overdue: dash(summary?.overdueCents),
  };

  const agingBuckets = (() => {
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const buckets = {
      current: 0,
      oneToThirty: 0,
      thirtyOneToSixty: 0,
      sixtyOneToNinety: 0,
      overNinety: 0,
    };

    invoices.forEach((invoice) => {
      const balance = calculateInvoiceBalance(invoice);
      if (balance <= 0) return;
      const rawDueDate = computeDueDate(invoice.invoiceDate, invoice.terms);
      const dueDate = rawDueDate && new Date(rawDueDate.getFullYear(), rawDueDate.getMonth(), rawDueDate.getDate());
      if (!dueDate) {
        buckets.current += balance;
        return;
      }

      const diff = Math.floor((today.getTime() - dueDate.getTime()) / (1000 * 60 * 60 * 24));
      if (diff <= 0) {
        buckets.current += balance;
      } else if (diff <= 30) {
        buckets.oneToThirty += balance;
      } else if (diff <= 60) {
        buckets.thirtyOneToSixty += balance;
      } else if (diff <= 90) {
        buckets.sixtyOneToNinety += balance;
      } else {
        buckets.overNinety += balance;
      }
    });

    return buckets;
  })();

  const totalOutstanding =
    agingBuckets.current +
    agingBuckets.oneToThirty +
    agingBuckets.thirtyOneToSixty +
    agingBuckets.sixtyOneToNinety +
    agingBuckets.overNinety;

  const invoicesOverThirtyPastDue = invoices.filter((invoice) => {
    const balance = calculateInvoiceBalance(invoice);
    if (balance <= 0) return false;
    const dueDate = computeDueDate(invoice.invoiceDate, invoice.terms);
    if (!dueDate) return false;
    const today = new Date();
    const diff = Math.floor((new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime() - new Date(dueDate.getFullYear(), dueDate.getMonth(), dueDate.getDate()).getTime()) / (1000 * 60 * 60 * 24));
    return diff > 30;
  }).length;

  const overdueInvoiceLabel = `${overdueInvoiceCount} overdue invoice${overdueInvoiceCount === 1 ? '' : 's'}`;
  // Only real, computed alerts belong here. This list used to also include
  // two hardcoded placeholder strings ("12 expenses need categories", "1
  // bank connection needs attention") with no actual check behind them -
  // nothing in the app tracks expense categories or bank connection health,
  // so those two items always showed no matter what was really going on.
  const attentionItems = [
    overdueInvoiceLabel,
    `Invoices over 30 days past due: ${invoicesOverThirtyPastDue}`,
    ...(missingPaperworkCount > 0 ? ['Invoices missing paperwork'] : []),
    ...(transactionsNeedingReview.length > 0
      ? [`${transactionsNeedingReview.length} bank transaction${transactionsNeedingReview.length === 1 ? '' : 's'} to review`]
      : []),
  ];
  const handleAttentionPress = (item: string) => {
    const lowerItem = item.toLowerCase();
    if (lowerItem.includes('to review')) {
      router.push('/transactions');
    } else if (lowerItem.includes('overdue') || lowerItem.includes('paperwork') || lowerItem.includes('past due')) {
      router.push('/invoices');
    }
  };

  async function handleRefreshBalances() {
    const accessToken = session?.access_token;
    if (!accessToken) return;

    setBankActionError('');
    setIsRefreshingBalances(true);
    try {
      const response = await fetch('/api/plaid-sync', {
        method: 'POST',
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (!response.ok) {
        const body = await response.json();
        throw new Error(body.error ?? 'Could not refresh balances.');
      }
      if (session?.user.id) {
        await loadBankAccounts(session.user.id);
      }
      // Balances and transactions come from the same Plaid connection, so
      // refresh both together - otherwise the review queue only updates
      // when the user happens to open the Transactions screen directly.
      await fetch('/api/plaid-transactions-sync', {
        method: 'POST',
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (session?.user.id) {
        await loadPlaidTransactions(session.user.id);
      }
    } catch (error) {
      setBankActionError(error instanceof Error ? error.message : 'Something went wrong. Try again.');
    } finally {
      setIsRefreshingBalances(false);
    }
  }

  async function handleDisconnectBank(plaidItemId: string, accountName: string) {
    const accessToken = session?.access_token;
    if (!accessToken) return;
    // In-page two-tap confirm (browser popups can be blocked or auto-dismissed, which made this button look dead).
    if (confirmingItemId !== plaidItemId) {
      setConfirmingItemId(plaidItemId);
      setBankActionError('');
      setTimeout(() => setConfirmingItemId((current) => (current === plaidItemId ? null : current)), 6000);
      return;
    }
    setConfirmingItemId(null);

    setBankActionError('');
    setDisconnectingItemId(plaidItemId);
    try {
      const response = await fetch('/api/plaid-disconnect', {
        method: 'POST',
        headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ itemId: plaidItemId }),
      });
      if (!response.ok) {
        const body = await response.json();
        throw new Error(body.error ?? 'Could not disconnect bank account.');
      }
      if (session?.user.id) {
        await loadBankAccounts(session.user.id);
      }
    } catch (error) {
      setBankActionError(error instanceof Error ? error.message : 'Something went wrong. Try again.');
    } finally {
      setDisconnectingItemId(null);
    }
  }

  return (
    <AppShell activeNav="Dashboard">
      <Head>
        <title>Dashboard | Blue Collar Books</title>
        <meta name="robots" content="noindex, nofollow" />
      </Head>
      <View style={styles.dashboardHeader}>
        <View>
          <Text style={styles.dashboardEyebrow}>Shop Dashboard</Text>
          <Text style={styles.dashboardHeading}>Know your cash, who owes you, and what needs attention today.</Text>
        </View>
        <TextInput
          style={[styles.dashboardSearchInput, isCompact && styles.dashboardSearchInputCompact]}
          placeholder="Search invoices, customers, expenses..."
          placeholderTextColor="#6b6b6b"
          value={dashboardQuery}
          onChangeText={setDashboardQuery}
        />
      </View>
      {isWideDesktop ? (
        <View style={styles.desktopTopSection}>
          <View style={[styles.heroCard, styles.desktopHeroCard, styles.heroCardDesktopCompact]}>
            <Text style={styles.heroLabel}>📈 Profit This Month</Text>
            <Text style={styles.heroValue}>{formattedProfitThisMonth}</Text>
            {(profile.logoDataUrl || profile.logoModule) && (
              <Image
                source={profile.logoDataUrl ? { uri: profile.logoDataUrl } : profile.logoModule}
                style={styles.heroLogo}
              />
            )}
          </View>

          <View style={[styles.attentionSection, styles.desktopAttentionSection]}>
            <Text style={styles.attentionHeading}>⚠ Needs Attention</Text>

            <View style={styles.attentionList}>
              {attentionItems.map((item) => {
                const isActionable = item.toLowerCase().includes('overdue') || item.toLowerCase().includes('paperwork') || item.toLowerCase().includes('past due') || item.toLowerCase().includes('to review');

                return (
                  <Pressable
                    key={item}
                    disabled={!isActionable}
                    onPress={() => handleAttentionPress(item)}
                    style={({ pressed }) => [styles.attentionRow, pressed && styles.pressed]}
                  >
                    <View style={styles.attentionDot} />
                    <Text style={styles.attentionText}>{item}</Text>
                  </Pressable>
                );
              })}
            </View>
          </View>
        </View>
      ) : (
        <View style={styles.heroCard}>
          <Text style={styles.heroLabel}>📈 Profit This Month</Text>
          <Text style={[styles.heroValue, isCompact && styles.heroValueCompact]}>{formattedProfitThisMonth}</Text>
          {!isCompact && (profile.logoDataUrl || profile.logoModule) && (
            <Image
              source={profile.logoDataUrl ? { uri: profile.logoDataUrl } : profile.logoModule}
              style={styles.heroLogo}
            />
          )}
        </View>
      )}

      <StartingBalancesCard onChanged={() => setSummaryVersion((version) => version + 1)} />

      <View style={styles.grid}>
        {metrics.map((metric) => {
          const route =
            metric.label === 'Money In' || metric.label === 'Waiting To Be Paid' || metric.label === 'Overdue'
              ? '/invoices'
              : metric.label === 'Money Out'
                ? '/expenses'
                : metric.label === 'Cash Available'
                  ? undefined
                  : undefined;

          return (
            <Pressable
              key={metric.label}
              disabled={!route}
              onPress={() => route && router.push(route)}
              style={({ pressed }) => [
                styles.metricCard,
                isCompact ? styles.fullWidthCard : isWideDesktop ? styles.fifthWidthCard : styles.halfWidthCard,
                pressed && styles.pressed,
              ]}
            >
              <View style={styles.metricTopRow}>
                <View style={[styles.metricIcon, { backgroundColor: `${metric.accent}22`, borderColor: `${metric.accent}66` }]}>
                  <Text style={styles.metricIconText}>{metric.icon}</Text>
                </View>
                <Text style={styles.metricLabel}>{metric.label}</Text>
              </View>
              <Text style={[styles.metricValue, metricValues[metric.label] === 'Starting balances needed' && { fontSize: 22 }]}>{metricValues[metric.label]}</Text>
              <Text style={styles.metricHelper}>
                {metric.label === 'Cash Available' && summary?.hasBankAccounts && summary.accountsWithoutStartingBalance > 0
                  ? `Enter a starting balance for ${summary.accountsWithoutStartingBalance} account${summary.accountsWithoutStartingBalance === 1 ? '' : 's'} (above) to see an accurate figure.`
                  : metric.label === 'Cash Available' && summary && !summary.hasBankAccounts
                    ? 'Connect a bank account to see this.'
                    : metric.helper}
              </Text>
            </Pressable>
          );
        })}
      </View>

      {!isWideDesktop && (
        <View style={styles.attentionSection}>
          <Text style={styles.attentionHeading}>⚠ Needs Attention</Text>

          <View style={styles.attentionList}>
            {attentionItems.map((item) => {
              const isActionable = item.toLowerCase().includes('overdue') || item.toLowerCase().includes('paperwork') || item.toLowerCase().includes('past due') || item.toLowerCase().includes('expenses') || item.toLowerCase().includes('bank');

              return (
                <Pressable
                  key={item}
                  disabled={!isActionable}
                  onPress={() => handleAttentionPress(item)}
                  style={({ pressed }) => [styles.attentionRow, pressed && styles.pressed]}
                >
                  <View style={styles.attentionDot} />
                  <Text style={styles.attentionText}>{item}</Text>
                </Pressable>
              );
            })}
          </View>
        </View>
      )}

      <View style={styles.detailGrid}>
        <View
          style={[
            styles.detailCard,
            isCompact ? styles.fullWidthCard : isWideDesktop ? styles.quarterWidthCard : styles.halfWidthCard,
          ]}
        >
          <View style={styles.sectionHeader}>
            <Text style={styles.sectionTitle}>🏦 Bank Accounts</Text>
            <Text style={styles.sectionTotal}>Bank-reported total: {formatInvoiceAmount(sumBankAccountBalances(bankAccounts))}</Text>
          </View>

          {bankAccounts.some((account) => account.plaidItemId) && (
            <View style={styles.bankActionRow}>
              <Pressable
                style={[styles.refreshBalancesButton, isRefreshingBalances && styles.connectBankButtonDisabled]}
                onPress={handleRefreshBalances}
                disabled={isRefreshingBalances}
              >
                <Text style={styles.refreshBalancesButtonText}>
                  {isRefreshingBalances ? 'Refreshing…' : 'Refresh Balances'}
                </Text>
              </Pressable>

              {transactionsNeedingReview.length > 0 && (
                <Pressable style={styles.reviewTransactionsButton} onPress={() => router.push('/transactions')}>
                  <Text style={styles.reviewTransactionsButtonText}>
                    Review {transactionsNeedingReview.length}
                  </Text>
                </Pressable>
              )}
            </View>
          )}

          <PendingAccountsPrompt reloadKey={selectionVersion} />

          <RelinkPrompt key={bankAccounts.map((a) => a.id).join('|')} />

          <View style={styles.detailList}>
            {bankAccounts.map((account) => (
              <View key={account.id} style={styles.detailRow}>
                <View style={styles.detailPrimary}>
                  <Text style={styles.detailTitle}>{account.name}</Text>
                  <Text style={styles.detailSubtitle}>Last 4: {account.last4}</Text>
                  <Text style={styles.detailSubtitle}>Updated {account.lastUpdated}</Text>
                  {account.needsReauth && (
                    <Text style={styles.needsReauthText}>
                      ⚠ Connection needs attention - disconnect and reconnect this bank
                    </Text>
                  )}
                  {!!account.plaidItemId && (
                    <Pressable
                      onPress={() => handleDisconnectBank(account.plaidItemId!, account.name)}
                      disabled={disconnectingItemId === account.plaidItemId}
                      hitSlop={12}
                    >
                      <Text style={styles.disconnectBankText}>
                        {disconnectingItemId === account.plaidItemId
                          ? 'Disconnecting…'
                          : confirmingItemId === account.plaidItemId
                            ? 'Tap again to disconnect this bank (you can reconnect any time)'
                            : 'Disconnect'}
                      </Text>
                    </Pressable>
                  )}
                </View>

                <Text style={styles.detailAmount}>{formatInvoiceAmount(account.balance)}</Text>
              </View>
            ))}
          </View>

          <ConnectBankButton onConnected={() => setSelectionVersion((v) => v + 1)} />
          <ConnectBankButton kind="card" onConnected={() => setSelectionVersion((v) => v + 1)} />
          {!!bankActionError && <Text style={styles.bankConnectErrorText}>{bankActionError}</Text>}
        </View>

        <View style={[styles.detailCard, isCompact ? styles.fullWidthCard : isWideDesktop ? styles.quarterWidthCard : styles.halfWidthCard]}>
          <View style={styles.sectionHeader}>
            <Text style={styles.sectionTitle}>💰 Waiting To Be Paid</Text>
            <Text style={styles.sectionTotal}>Total: {metricValues['Waiting To Be Paid']}</Text>
          </View>

          <View style={styles.detailList}>
            {waitingToBePaidInvoices.map((item) => (
              <Pressable
                key={item.id}
                onPress={() => router.push('/invoices')}
                style={({ pressed }) => [styles.detailRow, pressed && styles.pressed]}
              >
                <View style={styles.detailPrimary}>
                  <Text style={styles.detailTitle}>
                    #{item.invoice} {item.customer}
                  </Text>
                  <Text style={styles.detailSubtitle}>{item.status}</Text>
                </View>

                <Text style={styles.detailAmount}>{formatInvoiceAmount(calculateInvoiceBalance(item))}</Text>
              </Pressable>
            ))}
          </View>
        </View>
        <Pressable
          style={[styles.detailCard, isCompact ? styles.fullWidthCard : isWideDesktop ? styles.quarterWidthCard : styles.halfWidthCard]}
          onPress={() => router.push('/invoices')}
        >
          <View style={styles.sectionHeader}>
            <Text style={styles.sectionTitle}>🚨 Who Is Late</Text>
            <Text style={styles.sectionTotal}>Still owed: {formatInvoiceAmount(totalOutstanding)}</Text>
          </View>

          <View style={styles.detailList}>
            <View style={styles.detailRow}>
              <View style={styles.detailPrimary}>
                <Text style={styles.detailTitle}>Not late yet</Text>
              </View>
              <Text style={styles.detailAmount}>{formatInvoiceAmount(agingBuckets.current)}</Text>
            </View>
            <View style={styles.detailRow}>
              <View style={styles.detailPrimary}>
                <Text style={styles.detailTitle}>1-30 Days Past Due</Text>
              </View>
              <Text style={styles.detailAmount}>{formatInvoiceAmount(agingBuckets.oneToThirty)}</Text>
            </View>
            <View style={styles.detailRow}>
              <View style={styles.detailPrimary}>
                <Text style={styles.detailTitle}>31-60 Days Past Due</Text>
              </View>
              <Text style={styles.detailAmount}>{formatInvoiceAmount(agingBuckets.thirtyOneToSixty)}</Text>
            </View>
            <View style={styles.detailRow}>
              <View style={styles.detailPrimary}>
                <Text style={styles.detailTitle}>61-90 Days Past Due</Text>
              </View>
              <Text style={styles.detailAmount}>{formatInvoiceAmount(agingBuckets.sixtyOneToNinety)}</Text>
            </View>
            <View style={styles.detailRow}>
              <View style={styles.detailPrimary}>
                <Text style={styles.detailTitle}>90+ Days Past Due</Text>
              </View>
              <Text style={styles.detailAmount}>{formatInvoiceAmount(agingBuckets.overNinety)}</Text>
            </View>
          </View>
        </Pressable>
        <View style={[styles.detailCard, isCompact ? styles.fullWidthCard : isWideDesktop ? styles.quarterWidthCard : styles.halfWidthCard]}>
          <View style={styles.sectionHeader}>
            <Text style={styles.sectionTitle}>❌ Late Payments</Text>
            <Text style={styles.sectionTotal}>Count: {overdueInvoiceCount} • Total: {formatInvoiceAmount(totalOverdueAmount)}</Text>
          </View>

          <View style={styles.detailList}>
            {overdueInvoices.map((item) => (
              <Pressable key={item.id} style={styles.detailRow} onPress={() => router.push('/invoices')}>
                <View style={styles.detailPrimary}>
                  <Text style={styles.detailTitle}>#{item.invoice} {item.customer}</Text>
                  <Text style={styles.detailSubtitle}>{item.status}</Text>
                </View>

                <Text style={styles.detailAmount}>{formatInvoiceAmount(calculateInvoiceBalance(item))}</Text>
              </Pressable>
            ))}
          </View>
        </View>
        <View style={[styles.detailCard, isCompact ? styles.fullWidthCard : isWideDesktop ? styles.quarterWidthCard : styles.halfWidthCard]}>
          <View style={styles.sectionHeader}>
            <Text style={styles.sectionTitle}>🧾 Recent Expenses</Text>
          </View>

          <View style={styles.detailList}>
            {expenses.map((item) => (
              <Pressable
                key={item.id}
                onPress={() => router.push('/expenses')}
                style={({ pressed }) => [styles.detailRow, pressed && styles.pressed]}
              >
                <View style={styles.detailPrimary}>
                  <Text style={styles.detailTitle}>{item.vendor}</Text>
                  <Text style={styles.detailSubtitle}>{item.category}</Text>
                </View>

                <Text style={styles.detailAmount}>{formatInvoiceAmount(item.amount)}</Text>
              </Pressable>
            ))}
          </View>
        </View>

        <View
          style={[
            styles.detailCard,
            styles.recentActivityCard,
            isCompact ? styles.fullWidthCard : isWideDesktop ? styles.quarterWidthCard : styles.halfWidthCard,
          ]}
        >
          <View style={styles.sectionHeader}>
            <Text style={styles.sectionTitle}>Recent Activity</Text>
          </View>

          <RecentActivity />
        </View>
      </View>
    </AppShell>
  );
}

// "Connect Bank" flow: fetch a short-lived Plaid Link token, load Plaid's script
// (once per page, only now - see src/utils/plaidLoader.ts), then open Plaid's own
// hosted UI (bank search + login happens entirely inside that, we never see
// credentials). On success it hands back a public_token, which the server
// exchanges for a permanent access_token and pulls the linked accounts in - see
// api/plaid-create-link-token.ts and api/plaid-exchange-public-token.ts.
//
// Nothing here touches the browser while rendering, so there is no hydration
// difference to worry about, and the Plaid script is never injected or removed
// by this component mounting/unmounting (that used to embed Plaid twice).
function ConnectBankButton({ kind = 'bank', onConnected }: { kind?: 'bank' | 'card'; onConnected?: () => void }) {
  const session = useSession();
  const [isConnectingBank, setIsConnectingBank] = useState(false);
  const [bankConnectError, setBankConnectError] = useState('');
  const handlerRef = useRef<PlaidHandler | null>(null);
  const aliveRef = useRef(true);
  // The latest session, so a long-open Plaid window still exchanges with a fresh token.
  const sessionRef = useRef(session);
  useEffect(() => {
    sessionRef.current = session;
  }, [session]);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      handlerRef.current?.destroy();
      handlerRef.current = null;
    };
  }, []);

  function finishPlaidLink() {
    handlerRef.current?.destroy();
    handlerRef.current = null;
    if (aliveRef.current) setIsConnectingBank(false);
  }

  async function exchangePublicToken(publicToken: string) {
    const current = sessionRef.current;
    const accessToken = current?.access_token;
    try {
      if (!accessToken) {
        throw new Error('You need to be signed in.');
      }
      const response = await fetch('/api/plaid-exchange-public-token', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ publicToken, kind }),
      });
      if (!response.ok) {
        const body = await response.json();
        throw new Error(body.error ?? 'Could not connect bank account.');
      }
      // The bank connection is held until the customer chooses accounts on the confirmation screen; nothing has been
      // added to the books yet, so there is nothing to reload here - just ask the screen to look again.
      onConnected?.();
    } catch (error) {
      if (aliveRef.current) setBankConnectError(error instanceof Error ? error.message : 'Something went wrong. Try again.');
    } finally {
      finishPlaidLink();
    }
  }

  async function startBankConnect() {
    const accessToken = session?.access_token;
    if (!accessToken || isConnectingBank) return;

    setBankConnectError('');
    setIsConnectingBank(true);
    try {
      const response = await fetch('/api/plaid-create-link-token', {
        method: 'POST',
        headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind }),
      });
      const body = await response.json();
      if (!response.ok || !body.linkToken) {
        throw new Error(body.error ?? 'Could not start bank connection.');
      }
      const plaid = await loadPlaidScript();
      if (!aliveRef.current) return;
      handlerRef.current?.destroy();
      handlerRef.current = plaid.create({
        token: body.linkToken,
        onSuccess: (publicToken) => {
          void exchangePublicToken(publicToken);
        },
        onExit: (plaidError) => {
          if (plaidError && aliveRef.current) {
            setBankConnectError(plaidError.display_message ?? 'Bank connection was canceled.');
          }
          finishPlaidLink();
        },
      });
      handlerRef.current.open();
    } catch (error) {
      setBankConnectError(error instanceof Error ? error.message : 'Something went wrong. Try again.');
      finishPlaidLink();
    }
  }

  return (
    <>
      <Pressable
        style={[styles.connectBankButton, isConnectingBank && styles.connectBankButtonDisabled]}
        onPress={startBankConnect}
        disabled={isConnectingBank}
      >
        <Text style={styles.connectBankButtonText}>{isConnectingBank ? 'Connecting…' : kind === 'card' ? 'Add a credit card' : 'Connect Bank'}</Text>
      </Pressable>
      {!!bankConnectError && <Text style={styles.bankConnectErrorText}>{bankConnectError}</Text>}
    </>
  );
}

function relativeTime(iso: string) {
  const then = new Date(iso).getTime();
  const now = Date.now();
  const diff = Math.floor((now - then) / 1000);

  if (diff < 5) return 'just now';
  if (diff < 60) return `${diff}s ago`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return new Date(iso).toLocaleString();
}

function RecentActivity() {
  const activities = useActivities();
  const recent = activities.slice(0, 10);

  return (
    <View style={styles.detailList}>
      {recent.map((act) => (
        <View key={act.id} style={styles.detailRow}>
          <View style={styles.detailPrimary}>
            <Text style={styles.detailTitle}>{act.message}</Text>
            <Text style={styles.detailSubtitle}>{relativeTime(act.timestamp)}</Text>
          </View>
        </View>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  desktopTopSection: {
    alignItems: 'flex-start',
    flexDirection: 'row',
    gap: 24,
    justifyContent: 'space-between',
    marginBottom: 24,
  },
  heroCard: {
    backgroundColor: BrandColors.cardRaised,
    borderColor: BrandColors.orangeBorder,
    borderRadius: 28,
    borderWidth: 1,
    marginBottom: 24,
    minHeight: 220,
    padding: 28,
    shadowColor: BrandColors.orange,
    shadowOffset: { width: 0, height: 18 },
    shadowOpacity: 0.16,
    shadowRadius: 34,
    position: 'relative',
  },
  desktopHeroCard: {
    flex: 2,
    marginBottom: 0,
  },
  heroCardDesktopCompact: {
    minHeight: 170,
    paddingVertical: 24,
  },
  heroLabel: {
    color: BrandColors.label,
    fontSize: 18,
    fontWeight: '600',
    marginBottom: 14,
  },
  heroValue: {
    color: '#ffffff',
    fontSize: 56,
    fontWeight: '900',
    letterSpacing: 0,
    lineHeight: 64,
  },
  heroValueCompact: {
    fontSize: 40,
    lineHeight: 46,
  },
  grid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 24,
  },
  metricCard: {
    backgroundColor: BrandColors.card,
    borderColor: BrandColors.border,
    borderRadius: 24,
    borderWidth: 1,
    justifyContent: 'space-between',
    minHeight: 190,
    padding: 28,
    shadowColor: '#000000',
    shadowOffset: { width: 0, height: 12 },
    shadowOpacity: 0.22,
    shadowRadius: 22,
  },
  halfWidthCard: {
    flexBasis: '48%',
    flexGrow: 1,
  },
  quarterWidthCard: {
    flexBasis: '23%',
    flexGrow: 1,
  },
  fifthWidthCard: {
    flexBasis: '18%',
    flexGrow: 1,
  },
  fullWidthCard: {
    flexBasis: '100%',
  },
  metricLabel: {
    color: BrandColors.label,
    fontSize: 17,
    fontWeight: '800',
    flex: 1,
  },
  metricTopRow: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: 12,
  },
  metricIcon: {
    alignItems: 'center',
    borderRadius: 16,
    borderWidth: 1,
    height: 46,
    justifyContent: 'center',
    width: 46,
  },
  metricIconText: {
    fontSize: 24,
    lineHeight: 28,
  },
  metricValue: {
    color: BrandColors.white,
    fontSize: 44,
    fontWeight: '900',
    letterSpacing: 0,
  },
  metricHelper: {
    color: BrandColors.muted,
    fontSize: 14,
    fontWeight: '800',
  },
  attentionSection: {
    backgroundColor: BrandColors.card,
    borderColor: BrandColors.orangeBorder,
    borderRadius: 24,
    borderWidth: 1,
    marginTop: 24,
    padding: 24,
  },
  dashboardHeader: {
    alignItems: 'center',
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 20,
    justifyContent: 'space-between',
    marginBottom: 24,
    width: '100%',
  },
  dashboardEyebrow: {
    color: BrandColors.orange,
    fontSize: 15,
    fontWeight: '800',
    marginBottom: 8,
  },
  dashboardHeading: {
    color: '#ffffff',
    fontSize: 24,
    fontWeight: '900',
    maxWidth: 620,
  },
  dashboardSearchInput: {
    backgroundColor: BrandColors.field,
    borderColor: BrandColors.border,
    borderRadius: 12,
    borderWidth: 1,
    color: '#ffffff',
    flex: 1,
    minWidth: 260,
    padding: 12,
  },
  dashboardSearchInputCompact: {
    minWidth: '100%',
  },
  desktopAttentionSection: {
    flex: 1,
    marginTop: 0,
  },
  attentionHeading: {
    color: '#ffffff',
    fontSize: 20,
    fontWeight: '800',
    marginBottom: 16,
  },
  attentionList: {
    gap: 12,
  },
  attentionRow: {
    alignItems: 'center',
    backgroundColor: BrandColors.field,
    borderColor: BrandColors.border,
    borderRadius: 14,
    borderWidth: 1,
    flexDirection: 'row',
    gap: 12,
    paddingHorizontal: 16,
    paddingVertical: 14,
  },
  attentionDot: {
    backgroundColor: BrandColors.orange,
    borderRadius: 5,
    height: 10,
    width: 10,
  },
  attentionText: {
    color: '#d4d4d4',
    fontSize: 16,
    fontWeight: '600',
  },
  detailGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 24,
    marginTop: 24,
  },
  detailCard: {
    backgroundColor: BrandColors.card,
    borderColor: BrandColors.border,
    borderRadius: 24,
    borderWidth: 1,
    padding: 24,
  },
  highlightedDetailCard: {
    borderColor: 'rgba(255, 122, 0, 0.72)',
  },
  recentActivityCard: {
    alignSelf: 'flex-start',
  },
  sectionHeader: {
    borderBottomColor: '#323232',
    borderBottomWidth: 1,
    marginBottom: 16,
    paddingBottom: 16,
  },
  sectionTitle: {
    color: '#ffffff',
    fontSize: 20,
    fontWeight: '800',
  },
  sectionTotal: {
    color: BrandColors.orange,
    fontSize: 15,
    fontWeight: '800',
    marginTop: 6,
  },
  connectBankButton: {
    alignItems: 'center',
    backgroundColor: BrandColors.orangeSoft,
    borderColor: BrandColors.orangeBorder,
    borderRadius: 12,
    borderWidth: 1,
    marginTop: 16,
    paddingHorizontal: 12,
    paddingVertical: 12,
    width: '100%',
  },
  connectBankButtonDisabled: {
    opacity: 0.6,
  },
  connectBankButtonText: {
    color: BrandColors.orange,
    fontSize: 13,
    fontWeight: '900',
  },
  bankConnectErrorText: {
    color: '#ff6b6b',
    fontSize: 12,
    fontWeight: '700',
    marginTop: 8,
  },
  bankActionRow: {
    flexDirection: 'row',
    gap: 10,
    marginBottom: 16,
  },
  refreshBalancesButton: {
    alignItems: 'center',
    backgroundColor: '#252525',
    borderColor: '#343434',
    borderRadius: 12,
    borderWidth: 1,
    flex: 1,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  refreshBalancesButtonText: {
    color: '#d4d4d4',
    fontSize: 13,
    fontWeight: '900',
  },
  reviewTransactionsButton: {
    alignItems: 'center',
    backgroundColor: BrandColors.orangeSoft,
    borderColor: BrandColors.orangeBorder,
    borderRadius: 12,
    borderWidth: 1,
    flex: 1,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  reviewTransactionsButtonText: {
    color: BrandColors.orange,
    fontSize: 13,
    fontWeight: '900',
  },
  disconnectBankText: {
    color: '#ff6b6b',
    fontSize: 11,
    fontWeight: '800',
    marginTop: 4,
  },
  needsReauthText: {
    color: '#f5a524',
    fontSize: 11,
    fontWeight: '700',
    marginTop: 4,
  },
  detailList: {
    gap: 12,
  },
  detailRow: {
    alignItems: 'center',
    backgroundColor: BrandColors.field,
    borderColor: BrandColors.border,
    borderRadius: 14,
    borderWidth: 1,
    flexDirection: 'row',
    gap: 16,
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 14,
  },
  detailPrimary: {
    flex: 1,
    gap: 4,
  },
  detailTitle: {
    color: '#f5f5f5',
    fontSize: 16,
    fontWeight: '700',
  },
  detailSubtitle: {
    color: '#a3a3a3',
    fontSize: 14,
    fontWeight: '600',
  },
  detailAmount: {
    color: '#ffffff',
    fontSize: 17,
    fontWeight: '800',
  },
  pressed: {
    backgroundColor: '#232323',
    transform: [{ scale: 0.997 }],
    opacity: 0.96,
  },
  heroLogo: {
    position: 'absolute',
    top: 16,
    right: 16,
    width: 64,
    height: 64,
    borderRadius: 8,
    overflow: 'hidden',
  },
});
