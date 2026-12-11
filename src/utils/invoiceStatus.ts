// Derives what the customer sees as an invoice's status (Paid, Due Today, Overdue) from what has been paid and the
// due date. Only Draft / Sent are stored in the database.
//
// IMPORTANT: this returns the SAME array (and the same invoice objects) whenever nothing changed. The invoice store
// hands that array to React through useSyncExternalStore and screens use it in effect dependency lists. A function
// here that built a new array on every call made the "invoices" value different on every render, which re-ran the
// Dashboard and Reports data-loading effects on every render: hundreds of Supabase requests per second until the
// browser ran out of resources (net::ERR_INSUFFICIENT_RESOURCES) and React gave up (error #185).

export type StatusInvoice = { status: string; amount: number };

export type StatusHelpers<T extends StatusInvoice> = {
  balanceOf: (invoice: T) => number;
  dueDateOf: (invoice: T) => Date | null;
};

export function deriveInvoiceStatus<T extends StatusInvoice>(invoice: T, now: Date, helpers: StatusHelpers<T>): string {
  if (invoice.status === 'Draft') return 'Draft';
  if (invoice.amount > 0 && helpers.balanceOf(invoice) <= 0) return 'Paid';

  const due = helpers.dueDateOf(invoice);
  if (!due) return 'Sent';

  const dueDateOnly = new Date(due.getFullYear(), due.getMonth(), due.getDate()).getTime();
  const todayOnly = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (dueDateOnly === todayOnly) return 'Due Today';
  if (dueDateOnly < todayOnly) return 'Overdue';
  return 'Sent';
}

export function refreshStatuses<T extends StatusInvoice>(invoices: T[], now: Date, helpers: StatusHelpers<T>): T[] {
  let changed = false;
  const next = invoices.map((invoice) => {
    const status = deriveInvoiceStatus(invoice, now, helpers);
    if (status === invoice.status) return invoice;
    changed = true;
    return { ...invoice, status } as T;
  });
  return changed ? next : invoices;
}
