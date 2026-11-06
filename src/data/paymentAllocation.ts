import { supabase } from '@/lib/supabase';
import { loadInvoices } from '@/data/mockInvoices';
import { getCurrentUserId } from '@/data/authStore';

// Customer payments that have money not yet applied to any invoice, and the explicit, user-chosen allocation of
// that money. Nothing is guessed: the person picks each invoice and amount (cents), the database enforces the caps.

export type UnappliedPayment = {
  paymentId: string;
  customerId: string | null;
  paymentDate: string;
  amountCents: number;
  unappliedCents: number;
};

export type OpenInvoice = {
  invoiceId: string;
  invoiceNumber: string;
  invoiceDate: string;
  dueDate: string | null;
  balanceCents: number;
};

export async function loadUnappliedPayments(): Promise<UnappliedPayment[]> {
  const { data, error } = await supabase
    .from('payment_balances')
    .select('payment_id, customer_id, payment_date, amount_cents, unapplied_cents, voided_at')
    .is('voided_at', null)
    .gt('unapplied_cents', 0)
    .order('payment_date', { ascending: false });
  if (error) {
    console.error('Failed to load unapplied payments', error);
    return [];
  }
  return (data ?? []).map((r) => ({
    paymentId: r.payment_id as string,
    customerId: r.customer_id as string | null,
    paymentDate: r.payment_date as string,
    amountCents: Number(r.amount_cents),
    unappliedCents: Number(r.unapplied_cents),
  }));
}

// Sent (posted) invoices for ONE customer that still have a balance. Another customer's invoices are never offered.
export async function loadOpenInvoicesForCustomer(customerId: string): Promise<OpenInvoice[]> {
  const { data, error } = await supabase
    .from('invoice_balances')
    .select('invoice_id, invoice_number, invoice_date, due_date, balance_cents, is_posted')
    .eq('customer_id', customerId)
    .eq('is_posted', true)
    .gt('balance_cents', 0)
    .order('invoice_date', { ascending: true });
  if (error) {
    console.error('Failed to load open invoices', error);
    return [];
  }
  return (data ?? []).map((r) => ({
    invoiceId: r.invoice_id as string,
    invoiceNumber: r.invoice_number as string,
    invoiceDate: r.invoice_date as string,
    dueDate: r.due_date as string | null,
    balanceCents: Number(r.balance_cents),
  }));
}

export { checkAllocation, type Allocation } from '@/utils/allocationCheck';
import type { Allocation } from '@/utils/allocationCheck';

export async function applyPaymentToInvoices(paymentId: string, allocations: Allocation[]) {
  const { error } = await supabase.rpc('apply_payment_to_invoices', {
    p_payment: paymentId,
    p_applications: allocations.map((a) => ({ invoice_id: a.invoiceId, amount_cents: a.amountCents })),
  });
  if (error) throw error;
  const userId = getCurrentUserId();
  if (userId) await loadInvoices(userId);
}
