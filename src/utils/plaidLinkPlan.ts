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

// ---- Account selection (nothing Plaid returns reaches the books without an explicit choice) ----

// How long a connection may wait for the customer to choose before it is revoked and deleted.
export const PENDING_TTL_MINUTES = 60;

export type ExistingAccountForMatch = { name: string; last4: string; subtype: string | null; institutionId: string | null };
export type ReturnedAccount = { account_id: string; name: string; mask?: string | null; subtype?: string | null; official_name?: string | null; balances: { current?: number | null } };

export type StagedAccountRow = {
  user_id: string;
  item_id: string;
  plaid_account_id: string;
  name: string;
  last4: string;
  subtype: string | null;
  official_name: string | null;
  balance_cents: number;
  blocked_reason: string | null;
};

// A returned account that looks like one the customer already tracks (same bank, same last 4 digits, same kind) is NOT
// merged and NOT added: after a reconnect Plaid gives the same real account a new id, and adding it would start a
// second history. It is shown, disabled, with the reason; the reconnect flow (relink) is the way to continue one history.
export function lookalikeReason(
  institutionId: string | null,
  account: { mask?: string | null; subtype?: string | null },
  existing: ExistingAccountForMatch[]
): string | null {
  const mask = (account.mask ?? '').trim();
  if (!institutionId || !mask) return null;
  const sub = (account.subtype ?? '').toLowerCase();
  const hit = existing.find((e) => e.institutionId === institutionId && (e.last4 ?? '') === mask && (e.subtype ?? '').toLowerCase() === sub);
  return hit ? `Looks like ${hit.name}, which you already have connected. Use reconnect to keep one history.` : null;
}

export function buildStagedRows(args: {
  userId: string;
  itemId: string;
  institutionId: string | null;
  institutionName: string | null;
  accounts: ReturnedAccount[];
  existing: ExistingAccountForMatch[];
}): StagedAccountRow[] {
  return args.accounts.map((a) => ({
    user_id: args.userId,
    item_id: args.itemId,
    plaid_account_id: a.account_id,
    name: args.institutionName ? `${args.institutionName} ${a.name}` : a.name,
    last4: a.mask ?? '',
    subtype: a.subtype ?? null,
    official_name: a.official_name ?? null,
    balance_cents: Math.round((a.balances.current ?? 0) * 100),
    blocked_reason: lookalikeReason(args.institutionId, a, args.existing),
  }));
}

export function pendingExpiry(now: Date): Date {
  return new Date(now.getTime() + PENDING_TTL_MINUTES * 60_000);
}

export function isPendingExpired(expiresAt: string | Date | null | undefined, now: Date): boolean {
  if (!expiresAt) return true;
  return new Date(expiresAt).getTime() <= now.getTime();
}

// Only accounts the customer confirmed (they exist in bank_accounts) may have transactions stored.
export function keepConfirmedAccountRows<T extends { plaid_account_id: string }>(rows: T[], confirmed: ReadonlySet<string>): T[] {
  return rows.filter((r) => confirmed.has(r.plaid_account_id));
}

// Interprets the database's refusal of a selection for the customer. Never exposes internals.
export function selectionErrorStatus(sqlState: string | undefined): { status: number; message: string } {
  switch (sqlState) {
    case '42501': return { status: 404, message: 'Bank connection not found' };
    case '23505': return { status: 409, message: 'One of those accounts is already connected.' };
    case '22023': return { status: 400, message: 'That selection cannot be used. Choose from the accounts shown, or connect again if it expired.' };
    default: return { status: 500, message: 'Could not add the accounts.' };
  }
}

// Optional Plaid Dashboard "Link customization" (Account Select = Multi select). Only a plain customization name is
// accepted; anything else is ignored so a bad env value can never break Link.
export function linkCustomizationParam(env: Record<string, string | undefined>): { link_customization_name?: string } {
  const name = (env.PLAID_LINK_CUSTOMIZATION_NAME ?? '').trim();
  return /^[A-Za-z0-9_\-]{1,64}$/.test(name) ? { link_customization_name: name } : {};
}
