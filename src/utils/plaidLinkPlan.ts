// Which accounts a Plaid connection may bring in. Kept free of Plaid/Node imports so the
// rules can be unit tested. Account identity is always the Plaid account id, never a name
// or an account type: a second Plaid "Item" for the same bank gets NEW account ids for the
// same underlying accounts, so a link that is allowed to return Checking/Savings again
// would create duplicates. A card-only link therefore returns (and stores) cards only.
export type LinkKind = 'bank' | 'card';

export function parseLinkKind(value: unknown): LinkKind {
  return value === 'card' ? 'card' : 'bank';
}

export function isCreditCardSubtype(subtype: string | null | undefined): boolean {
  return (subtype ?? '').toLowerCase() === 'credit card';
}

// Plaid account_filters, as plain strings (the SDK enums have exactly these values).
export function linkAccountFilters(kind: LinkKind) {
  const credit = { account_subtypes: ['credit card'] };
  if (kind === 'card') return { credit };
  return { depository: { account_subtypes: ['checking', 'savings'] }, credit };
}

type AccountLike = { account_id: string; subtype?: string | null };

// Server-side enforcement: the filter above only shapes Link's UI, so the exchange route
// re-checks what Plaid actually returned before anything is stored.
export function selectAccountsForLink<T extends AccountLike>(kind: LinkKind, accounts: T[], knownPlaidAccountIds: ReadonlySet<string>): T[] {
  return accounts.filter((a) => {
    if (knownPlaidAccountIds.has(a.account_id)) return false;
    if (kind === 'card') return isCreditCardSubtype(a.subtype);
    const s = (a.subtype ?? '').toLowerCase();
    return s === 'checking' || s === 'savings' || s === 'credit card';
  });
}

// A card's Plaid balance is what is owed, so it must never be added to cash.
export function sumCashBalances(accounts: { balance: number; subtype?: string | null }[]): number {
  return accounts.reduce((t, a) => (isCreditCardSubtype(a.subtype) ? t : t + a.balance), 0);
}
