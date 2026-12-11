// Pure helpers behind the app-wide error screen (src/components/AppErrorBoundary.tsx).

export type RecoveryLink = { label: string; path: string };

// Same destinations as the sidebar. Full page loads, on purpose: if the router's own state is what broke, a normal
// in-app navigation could break again, while a fresh page load always starts clean.
export const RECOVERY_LINKS: RecoveryLink[] = [
  { label: 'Dashboard', path: '/dashboard' },
  { label: 'Invoices', path: '/invoices' },
  { label: 'Payments', path: '/payments' },
  { label: 'Expenses', path: '/expenses' },
  { label: 'Move Money', path: '/move-money' },
  { label: 'Customers', path: '/customers' },
  { label: 'Reports', path: '/reports' },
  { label: 'Settings', path: '/settings' },
];

// A short, plain reference the person can read to support. Never includes stack traces, and is length-capped.
export function describeError(error: unknown): string {
  let text = '';
  if (error instanceof Error) text = error.message;
  else if (typeof error === 'string') text = error;
  else if (error && typeof error === 'object' && 'message' in error) text = String((error as { message: unknown }).message);
  text = text.replace(/\s+/g, ' ').trim();
  if (!text) return 'Unknown error';
  return text.length > 160 ? `${text.slice(0, 157)}...` : text;
}

// The error screen clears itself when the person navigates somewhere else (for example with the browser Back
// button), so one broken page never traps them behind it.
export function shouldResetOnNavigation(previousKey: string | null | undefined, nextKey: string | null | undefined): boolean {
  return previousKey !== nextKey;
}
