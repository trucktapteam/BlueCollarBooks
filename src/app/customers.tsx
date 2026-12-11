import { router } from 'expo-router';
import Head from 'expo-router/head';
import { useMemo, useState } from 'react';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { useWindowDimensions } from '@/hooks/use-window-dimensions';

import { AppShell } from '@/components/AppShell';
import { ReceivePaymentModal } from '@/components/ReceivePaymentModal';
import { type Customer, useCustomers } from '@/data/mockCustomers';
import {
  type Invoice,
  calculateInvoiceBalance,
  calculateInvoicePaymentTotal,
  formatInvoiceAmount,
  isInvoiceWaitingToBePaid,
  useInvoices,
} from '@/data/mockInvoices';
import { formatDateDisplay, parseFlexibleDate } from '@/utils/date';

type CustomerSummary = Customer & {
  invoices: Invoice[];
  totalRevenue: string;
  waitingToBePaid: string;
  invoiceCount: number;
  lastInvoiceDate: string;
};

function getInvoiceTime(invoice: Invoice) {
  return parseFlexibleDate(invoice.invoiceDate)?.getTime() ?? 0;
}

function getLastInvoiceDate(invoices: Invoice[]) {
  if (invoices.length === 0) {
    return 'No invoices yet';
  }

  return formatDateDisplay(
    invoices.reduce((latest, invoice) => (getInvoiceTime(invoice) > getInvoiceTime(latest) ? invoice : latest))
      .invoiceDate
  );
}

function buildCustomerSummaries(customers: Customer[], invoices: Invoice[]): CustomerSummary[] {
  return customers.map((customer) => {
    // Invoices created/edited after this fix carry a durable customerId and are
    // matched on that. Older invoices that predate customerId fall back to a
    // name match so existing history doesn't disappear.
    const customerInvoices = invoices.filter((invoice) =>
      invoice.customerId ? invoice.customerId === customer.id : invoice.customer === customer.name
    );
    const waitingInvoices = customerInvoices.filter(isInvoiceWaitingToBePaid);

    return {
      ...customer,
      invoices: customerInvoices,
      totalRevenue: formatInvoiceAmount(customerInvoices.reduce((total, invoice) => total + calculateInvoicePaymentTotal(invoice), 0)),
      waitingToBePaid: formatInvoiceAmount(waitingInvoices.reduce((total, invoice) => total + calculateInvoiceBalance(invoice), 0)),
      invoiceCount: customerInvoices.length,
      lastInvoiceDate: getLastInvoiceDate(customerInvoices),
    };
  });
}

export default function CustomersScreen() {
  const { width } = useWindowDimensions();
  const isCompact = width < 760;
  const customers = useCustomers();
  const invoices = useInvoices();
  const customerSummaries = useMemo(() => buildCustomerSummaries(customers, invoices), [customers, invoices]);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<'All' | 'Owes Money' | 'Paid Up' | 'No Invoices'>('All');
  const [isPaymentModalVisible, setIsPaymentModalVisible] = useState(false);
  const [paymentInvoiceId, setPaymentInvoiceId] = useState('');

  const visibleCustomerSummaries = useMemo(() => {
    return customerSummaries
      .filter((c) => {
        if (filter === 'Owes Money') return c.invoices.some(isInvoiceWaitingToBePaid);
        if (filter === 'Paid Up') return c.invoiceCount > 0 && !c.invoices.some(isInvoiceWaitingToBePaid);
        if (filter === 'No Invoices') return c.invoiceCount === 0;
        return true;
      })
      .filter((c) => {
        if (!query.trim()) return true;
        const q = query.toLowerCase();
        return (
          c.name.toLowerCase().includes(q) ||
          (c.contact ?? '').toLowerCase().includes(q) ||
          (c.email ?? '').toLowerCase().includes(q) ||
          (c.phone ?? '').toLowerCase().includes(q)
        );
      });
  }, [customerSummaries, filter, query]);
  const [selectedCustomerId, setSelectedCustomerId] = useState(customerSummaries[0]?.id ?? '');
  const selectedCustomer =
    customerSummaries.find((customer) => customer.id === selectedCustomerId) ?? customerSummaries[0];
  const selectedOpenInvoices = selectedCustomer?.invoices.filter((invoice) => calculateInvoiceBalance(invoice) > 0) ?? [];

  return (
    <AppShell activeNav="Customers">
      <Head>
        <title>Customers | Blue Collar Books</title>
        <meta name="robots" content="noindex, nofollow" />
      </Head>
      <View style={styles.pageHeader}>
        <View style={styles.pageHeaderText}>
          <Text style={styles.eyebrow}>Customers</Text>
          <Text style={[styles.heading, isCompact && styles.headingCompact]}>Know who owes what.</Text>
        </View>

        <Pressable style={styles.newCustomerButton} onPress={() => router.push('/new-customer')}>
          <Text style={styles.newCustomerText}>+ Add Customer</Text>
        </Pressable>
      </View>

      <View style={styles.searchRow}>
        <TextInput
          style={styles.searchInput}
          placeholder="Search customers (company, contact, email, phone)"
          placeholderTextColor="#6b6b6b"
          value={query}
          onChangeText={setQuery}
        />

        <View style={styles.filterRow}>
          {(['All', 'Owes Money', 'Paid Up', 'No Invoices'] as const).map((f) => (
            <Pressable key={f} onPress={() => setFilter(f)} style={[styles.filterChip, filter === f && styles.filterChipActive]}>
              <Text style={[styles.filterChipText, filter === f && styles.filterChipTextActive]}>{f}</Text>
            </Pressable>
          ))}
        </View>
      </View>

      <View style={[styles.customerCard, isCompact && styles.customerCardCompact]}>
        {!isCompact && (
          <View style={styles.tableHeader}>
            <Text style={[styles.tableHeaderText, styles.customerColumn]}>Customer</Text>
            <Text style={[styles.tableHeaderText, styles.revenueColumn]}>Money Made</Text>
            <Text style={[styles.tableHeaderText, styles.waitingColumn]}>Waiting To Be Paid</Text>
            <Text style={[styles.tableHeaderText, styles.countColumn]}>Jobs</Text>
            <Text style={[styles.tableHeaderText, styles.dateColumn]}>Last Bill</Text>
          </View>
        )}

        <View style={styles.customerList}>
          {visibleCustomerSummaries.map((customer) => {
            const isSelected = customer.id === selectedCustomer?.id;

            return isCompact ? (
              <Pressable
                key={customer.id}
                style={[styles.customerRowCompact, isSelected && styles.customerRowActive]}
                onPress={() => setSelectedCustomerId(customer.id)}
              >
                <Text style={styles.customerName}>{customer.name}</Text>
                {!!customer.contact && <Text style={styles.customerMeta}>{customer.contact}</Text>}
                <View style={styles.customerRowCompactStats}>
                  <Text style={styles.customerMeta}>Made {customer.totalRevenue}</Text>
                  <Text style={styles.customerMeta}>Owed {customer.waitingToBePaid}</Text>
                  <Text style={styles.customerMeta}>{customer.invoiceCount} job{customer.invoiceCount === 1 ? '' : 's'}</Text>
                </View>
              </Pressable>
            ) : (
              <Pressable
                key={customer.id}
                style={[styles.customerRow, isSelected && styles.customerRowActive]}
                onPress={() => setSelectedCustomerId(customer.id)}
              >
                <View style={styles.customerColumn}>
                  <Text style={styles.customerName}>{customer.name}</Text>
                  <Text style={styles.customerMeta}>{customer.contact}</Text>
                </View>
                <Text style={[styles.customerAmount, styles.revenueColumn]}>{customer.totalRevenue}</Text>
                <Text style={[styles.customerAmount, styles.waitingColumn]}>{customer.waitingToBePaid}</Text>
                <Text style={[styles.customerText, styles.countColumn]}>{customer.invoiceCount}</Text>
                <Text style={[styles.customerMeta, styles.dateColumn]}>{customer.lastInvoiceDate}</Text>
              </Pressable>
            );
          })}
        </View>
      </View>

      {selectedCustomer && (
        <View style={[styles.detailCard, isCompact && styles.detailCardCompact]}>
          <View style={styles.detailHeader}>
            <View>
              <Text style={styles.detailEyebrow}>Customer</Text>
              <Text style={styles.detailTitle}>{selectedCustomer.name}</Text>
            </View>

            <View style={styles.detailTotals}>
              <Text style={styles.detailTotalLabel}>Owes You</Text>
              <Text style={styles.detailTotalValue}>{selectedCustomer.waitingToBePaid}</Text>
            </View>
          </View>

          <View style={[styles.detailActions, isCompact && styles.detailActionsCompact]}>
            <Pressable
              style={styles.primaryActionButton}
              onPress={() => router.push(`/new-customer?customerId=${encodeURIComponent(selectedCustomer.id)}`)}
            >
              <Text style={styles.primaryActionButtonText}>Edit Customer</Text>
            </Pressable>

            <Pressable
              style={styles.secondaryActionButton}
              onPress={() => router.push(`/new-invoice?customerId=${encodeURIComponent(selectedCustomer.id)}`)}
            >
              <Text style={styles.secondaryActionButtonText}>Make Invoice</Text>
            </Pressable>

            <Pressable
              style={styles.secondaryActionButton}
              onPress={() => setIsPaymentModalVisible(true)}
            >
              <Text style={styles.secondaryActionButtonText}>Record Payment</Text>
            </Pressable>
          </View>

          <View style={styles.infoGrid}>
            <InfoBlock label="Contact" value={selectedCustomer.contact} />
            <InfoBlock label="Phone" value={selectedCustomer.phone} />
            <InfoBlock label="Email" value={selectedCustomer.email} />
            <InfoBlock label="Address" value={selectedCustomer.address} />
          </View>

          <View style={styles.notesBlock}>
            <Text style={styles.infoLabel}>Notes</Text>
            <Text style={styles.infoValue}>{selectedCustomer.notes}</Text>
          </View>

          <View style={styles.invoiceSection}>
            <Text style={styles.sectionTitle}>Invoices</Text>

            <View style={styles.invoiceList}>
              {selectedCustomer.invoices.length > 0 ? (
                selectedCustomer.invoices.map((invoice) => {
                  const balance = calculateInvoiceBalance(invoice);

                  return (
                    <View key={invoice.id} style={[styles.invoiceRow, isCompact && styles.invoiceRowCompact]}>
                      <View style={styles.invoicePrimary}>
                        <Text style={styles.invoiceTitle}>#{invoice.invoice}</Text>
                        <Text style={styles.invoiceSubtitle}>{formatDateDisplay(invoice.invoiceDate)}</Text>
                      </View>

                      <View style={styles.statusPill}>
                        <Text style={styles.statusText}>{invoice.status}</Text>
                      </View>

                      <View style={styles.invoiceAmountBlock}>
                        <Text style={styles.invoiceAmount}>{formatInvoiceAmount(balance)}</Text>
                        <Text style={styles.invoiceSubtitle}>of {formatInvoiceAmount(invoice.amount)}</Text>
                      </View>

                      {balance > 0 && (
                        <Pressable
                          style={styles.markPaidButton}
                          onPress={() => {
                            setPaymentInvoiceId(invoice.id);
                            setIsPaymentModalVisible(true);
                          }}
                        >
                          <Text style={styles.markPaidButtonText}>Record Payment</Text>
                        </Pressable>
                      )}
                    </View>
                  );
                })
              ) : (
                <View style={styles.emptyRow}>
                  <Text style={styles.emptyText}>No invoices for this customer yet.</Text>
                </View>
              )}
            </View>
          </View>
        </View>
      )}

      <ReceivePaymentModal
        invoices={selectedOpenInvoices}
        visible={isPaymentModalVisible}
        initialInvoiceId={paymentInvoiceId}
        onClose={() => {
          setIsPaymentModalVisible(false);
          setPaymentInvoiceId('');
        }}
      />
    </AppShell>
  );
}

function InfoBlock({ label, value }: { label: string; value: string }) {
  return (
    <View style={styles.infoBlock}>
      <Text style={styles.infoLabel}>{label}</Text>
      <Text style={styles.infoValue}>{value}</Text>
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
  pageHeaderText: {
    flexShrink: 1,
    minWidth: 0,
  },
  eyebrow: {
    color: '#ff7a00',
    fontSize: 15,
    fontWeight: '800',
    marginBottom: 8,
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
  newCustomerButton: {
    backgroundColor: '#ff7a00',
    borderRadius: 16,
    paddingHorizontal: 22,
    paddingVertical: 14,
    shadowColor: '#ff7a00',
    shadowOffset: { width: 0, height: 12 },
    shadowOpacity: 0.2,
    shadowRadius: 24,
  },
  newCustomerText: {
    color: '#111111',
    fontSize: 16,
    fontWeight: '900',
  },
  customerCard: {
    backgroundColor: '#1e1e1e',
    borderColor: '#323232',
    borderRadius: 22,
    borderWidth: 1,
    padding: 28,
  },
  customerCardCompact: {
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
  customerList: {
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
  customerRow: {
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
  customerRowActive: {
    borderColor: 'rgba(255, 122, 0, 0.52)',
  },
  customerRowCompact: {
    backgroundColor: '#252525',
    borderColor: '#353535',
    borderRadius: 14,
    borderWidth: 1,
    gap: 6,
    padding: 16,
  },
  customerRowCompactStats: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 12,
    marginTop: 4,
  },
  customerColumn: {
    flex: 1.7,
  },
  revenueColumn: {
    flex: 1,
  },
  waitingColumn: {
    flex: 1.1,
  },
  countColumn: {
    flex: 0.6,
  },
  dateColumn: {
    flex: 1,
  },
  customerName: {
    color: '#f5f5f5',
    fontSize: 16,
    fontWeight: '800',
  },
  customerText: {
    color: '#f5f5f5',
    fontSize: 15,
    fontWeight: '700',
  },
  customerMeta: {
    color: '#a3a3a3',
    fontSize: 14,
    fontWeight: '600',
    marginTop: 3,
  },
  customerAmount: {
    color: '#ffffff',
    fontSize: 16,
    fontWeight: '900',
  },
  detailCard: {
    backgroundColor: '#1e1e1e',
    borderColor: '#323232',
    borderRadius: 22,
    borderWidth: 1,
    marginTop: 24,
    padding: 28,
  },
  detailCardCompact: {
    padding: 16,
  },
  detailHeader: {
    alignItems: 'center',
    borderBottomColor: '#323232',
    borderBottomWidth: 1,
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 12,
    justifyContent: 'space-between',
    marginBottom: 18,
    paddingBottom: 18,
  },
  detailEyebrow: {
    color: '#ff7a00',
    fontSize: 13,
    fontWeight: '900',
    marginBottom: 6,
    textTransform: 'uppercase',
  },
  detailTitle: {
    color: '#ffffff',
    fontSize: 28,
    fontWeight: '900',
  },
  detailTotals: {
    alignItems: 'flex-end',
  },
  detailActions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 12,
    marginTop: 18,
  },
  detailActionsCompact: {
    alignItems: 'stretch',
  },
  primaryActionButton: {
    backgroundColor: '#ff7a00',
    borderRadius: 16,
    paddingHorizontal: 20,
    paddingVertical: 14,
    shadowColor: '#ff7a00',
    shadowOffset: { width: 0, height: 12 },
    shadowOpacity: 0.2,
    shadowRadius: 24,
  },
  primaryActionButtonText: {
    color: '#111111',
    fontSize: 15,
    fontWeight: '900',
  },
  secondaryActionButton: {
    backgroundColor: '#252525',
    borderColor: '#343434',
    borderRadius: 16,
    borderWidth: 1,
    paddingHorizontal: 20,
    paddingVertical: 14,
  },
  secondaryActionButtonText: {
    color: '#d4d4d4',
    fontSize: 15,
    fontWeight: '900',
  },
  detailTotalLabel: {
    color: '#a3a3a3',
    fontSize: 13,
    fontWeight: '800',
    marginBottom: 4,
    textTransform: 'uppercase',
  },
  detailTotalValue: {
    color: '#ffffff',
    fontSize: 28,
    fontWeight: '900',
  },
  infoGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 14,
  },
  infoBlock: {
    backgroundColor: '#252525',
    borderColor: '#353535',
    borderRadius: 14,
    borderWidth: 1,
    flexBasis: '24%',
    flexGrow: 1,
    padding: 14,
  },
  infoLabel: {
    color: '#737373',
    fontSize: 12,
    fontWeight: '900',
    marginBottom: 6,
    textTransform: 'uppercase',
  },
  infoValue: {
    color: '#f5f5f5',
    fontSize: 15,
    fontWeight: '700',
  },
  notesBlock: {
    backgroundColor: '#252525',
    borderColor: '#353535',
    borderRadius: 14,
    borderWidth: 1,
    marginTop: 14,
    padding: 14,
  },
  invoiceSection: {
    marginTop: 22,
  },
  sectionTitle: {
    color: '#ffffff',
    fontSize: 20,
    fontWeight: '900',
    marginBottom: 14,
  },
  invoiceList: {
    gap: 12,
  },
  invoiceRow: {
    alignItems: 'center',
    backgroundColor: '#252525',
    borderColor: '#353535',
    borderRadius: 14,
    borderWidth: 1,
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 14,
    paddingHorizontal: 16,
    paddingVertical: 14,
  },
  invoiceRowCompact: {
    alignItems: 'flex-start',
  },
  invoicePrimary: {
    flex: 1,
  },
  invoiceTitle: {
    color: '#f5f5f5',
    fontSize: 16,
    fontWeight: '800',
  },
  invoiceSubtitle: {
    color: '#a3a3a3',
    fontSize: 13,
    fontWeight: '600',
    marginTop: 3,
  },
  statusPill: {
    backgroundColor: 'rgba(255, 122, 0, 0.12)',
    borderColor: 'rgba(255, 122, 0, 0.42)',
    borderRadius: 999,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  statusText: {
    color: '#ff7a00',
    fontSize: 13,
    fontWeight: '900',
  },
  invoiceAmount: {
    color: '#ffffff',
    fontSize: 17,
    fontWeight: '900',
  },
  invoiceAmountBlock: {
    alignItems: 'flex-end',
  },
  markPaidButton: {
    backgroundColor: 'rgba(67, 160, 71, 0.12)',
    borderColor: 'rgba(67, 160, 71, 0.36)',
    borderRadius: 12,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  markPaidButtonText: {
    color: '#7fd884',
    fontSize: 13,
    fontWeight: '900',
  },
  emptyRow: {
    backgroundColor: '#252525',
    borderColor: '#353535',
    borderRadius: 14,
    borderWidth: 1,
    paddingHorizontal: 16,
    paddingVertical: 14,
  },
  emptyText: {
    color: '#a3a3a3',
    fontSize: 15,
    fontWeight: '700',
  },
});
