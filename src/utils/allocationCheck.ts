// Friendly, instant mirror of the database caps on allocating a payment to invoices.
// The database (apply_payment_to_invoices) is the authority; this only avoids a round trip for obvious mistakes.
export type Allocation = { invoiceId: string; amountCents: number };
export type OpenInvoiceBalance = { invoiceId: string; invoiceNumber: string; balanceCents: number };

export function checkAllocation(
  allocations: Allocation[],
  unappliedCents: number,
  open: OpenInvoiceBalance[]
): { ok: true } | { ok: false; reason: string } {
  if (allocations.length === 0) return { ok: false, reason: 'Choose at least one invoice and an amount.' };
  const seen = new Set<string>();
  let total = 0;
  for (const a of allocations) {
    if (seen.has(a.invoiceId)) return { ok: false, reason: 'An invoice can only be listed once.' };
    seen.add(a.invoiceId);
    if (!Number.isInteger(a.amountCents) || a.amountCents <= 0) return { ok: false, reason: 'Each amount must be greater than zero.' };
    const inv = open.find((o) => o.invoiceId === a.invoiceId);
    if (!inv) return { ok: false, reason: 'That invoice is not open for this customer.' };
    if (a.amountCents > inv.balanceCents) return { ok: false, reason: `Invoice ${inv.invoiceNumber} is not owed that much.` };
    total += a.amountCents;
  }
  if (total > unappliedCents) return { ok: false, reason: 'That is more than this payment has left to apply.' };
  return { ok: true };
}
