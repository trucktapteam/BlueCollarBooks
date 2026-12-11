import { useSyncExternalStore } from 'react';
import { loadLedgerAccounts } from './ledgerAccounts';
import { supabase } from '@/lib/supabase';
import { sumCashBalances } from '@/utils/plaidLinkPlan';

export type BankAccount = {
  id: string;
  name: string;
  last4: string;
  // Cents, like every other money value in the app (see src/utils/money.ts).
  balance: number;
  lastUpdated: string;
  // Null for manually-entered accounts (no UI for that currently exists,
  // but the column/type support it). Set for anything connected through
  // Plaid - see api/plaid-exchange-public-token.ts - and used to show a
  // Disconnect action only where it's actually meaningful.
  plaidItemId: string | null;
  // True when api/plaid-sync.ts hit an ITEM_LOGIN_REQUIRED-class error for
  // this account's connection - the bank needs the user to reconnect
  // (expired credentials, forced re-verification, etc.) before balances
  // can refresh again.
  needsReauth: boolean;
  // Plaid's account subtype ('checking', 'savings', 'credit card'...). Null for manual accounts.
  subtype: string | null;
};

type BankAccountRow = {
  id: string;
  name: string;
  last4: string | null;
  balance: number;
  last_updated: string | null;
  plaid_item_id: string | null;
  needs_reauth: boolean | null;
  subtype?: string | null;
};

function rowToBankAccount(row: BankAccountRow): BankAccount {
  return {
    id: row.id,
    name: row.name,
    last4: row.last4 ?? '',
    balance: row.balance,
    lastUpdated: row.last_updated ?? '',
    plaidItemId: row.plaid_item_id,
    needsReauth: row.needs_reauth ?? false,
    subtype: row.subtype ?? null,
  };
}

let bankAccountsSnapshot: BankAccount[] = [];
const listeners = new Set<() => void>();

function emitChange() {
  listeners.forEach((listener) => listener());
}

export async function loadBankAccounts(userId: string) {
  const { data, error } = await supabase
    .from('bank_accounts')
    .select('*')
    .eq('user_id', userId)
    .order('name', { ascending: true });

  if (error) {
    console.error('Failed to load bank accounts', error);
    return;
  }

  bankAccountsSnapshot = (data ?? []).map(rowToBankAccount);
  emitChange();

  // Every connected bank/card must have its own account in the books before
  // anything can be paid from or deposited to it - this also runs after a new
  // bank connection (dashboard re-calls loadBankAccounts), so new accounts
  // appear in "Paid from" without a reload.
  await loadLedgerAccounts(userId);
}

export function clearBankAccounts() {
  bankAccountsSnapshot = [];
  emitChange();
}

// Total cash across every bank account, in cents. Used as the baseline for
// the Dashboard's "Cash Available" figure - see src/app/index.tsx.
export function sumBankAccountBalances(accounts: BankAccount[]) {
  // A credit card's balance is money owed, never cash - leave it out of the cash total.
  return sumCashBalances(accounts);
}

export function useBankAccounts() {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => bankAccountsSnapshot,
    () => bankAccountsSnapshot
  );
}
