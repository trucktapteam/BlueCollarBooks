// View rules for the "choose which accounts to add" screen. Pure so they can be tested.
// Nothing is ever preselected, and an account that is blocked can never be selected.
export type OfferedAccount = {
  plaidAccountId: string;
  name: string;
  last4: string;
  subtype: string | null;
  balanceCents: number;
  blockedReason: string | null;
};

export function initialSelection(): string[] {
  return [];
}

export function toggleSelection(selected: readonly string[], account: OfferedAccount): string[] {
  if (account.blockedReason) return [...selected];
  return selected.includes(account.plaidAccountId)
    ? selected.filter((id) => id !== account.plaidAccountId)
    : [...selected, account.plaidAccountId];
}

// Only ids that are actually on offer and not blocked can be sent, whatever the screen state says.
export function idsToConfirm(selected: readonly string[], offered: readonly OfferedAccount[]): string[] {
  const allowed = new Set(offered.filter((a) => !a.blockedReason).map((a) => a.plaidAccountId));
  return selected.filter((id) => allowed.has(id));
}

export function canConfirm(selected: readonly string[], offered: readonly OfferedAccount[]): boolean {
  return idsToConfirm(selected, offered).length > 0;
}

function dollars(cents: number): string {
  const abs = Math.abs(cents) / 100;
  return `${cents < 0 ? '-' : ''}$${abs.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function describeOffered(a: OfferedAccount): string {
  const kind = (a.subtype ?? '').toLowerCase();
  const ending = a.last4 ? ` ending ${a.last4}` : '';
  if (kind === 'credit card') return `Credit card${ending} - you owe ${dollars(a.balanceCents)}`;
  const label = kind ? kind.charAt(0).toUpperCase() + kind.slice(1) : 'Account';
  return `${label}${ending} - ${dollars(a.balanceCents)}`;
}
