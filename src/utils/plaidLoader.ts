// Loads Plaid Link's script exactly once per page, on demand (when the person taps Connect Bank).
//
// Why this exists: react-plaid-link's usePlaidLink injected the script when the Dashboard mounted and REMOVED it if
// the Dashboard unmounted while it was still downloading. The browser still ran the removed script, and the next
// Dashboard mount injected a second copy - Plaid then warns "embedded more than once" and behaves unpredictably.
// Here the <script> is never removed once added, and every caller shares one promise.

export const PLAID_LINK_SRC = 'https://cdn.plaid.com/link/v2/stable/link-initialize.js';

export type PlaidHandler = { open: () => void; exit: (options?: { force?: boolean }) => void; destroy: () => void };
export type PlaidCreateConfig = {
  token: string;
  onSuccess: (publicToken: string) => void;
  onExit: (error: { display_message?: string | null } | null) => void;
};
export type PlaidGlobal = { create: (config: PlaidCreateConfig) => PlaidHandler };

type MinimalScript = {
  src: string;
  async: boolean;
  addEventListener: (event: string, handler: () => void) => void;
  remove: () => void;
};
export type LoaderEnv = {
  getExisting: (src: string) => MinimalScript | null;
  createScript: (src: string) => MinimalScript;
  append: (script: MinimalScript) => void;
  getPlaid: () => PlaidGlobal | undefined;
};

let pending: Promise<PlaidGlobal> | null = null;

export function browserEnv(): LoaderEnv {
  return {
    getExisting: (src) => document.querySelector<HTMLScriptElement>(`script[src="${src}"]`) as MinimalScript | null,
    createScript: (src) => {
      const el = document.createElement('script');
      el.src = src;
      el.async = true;
      return el as unknown as MinimalScript;
    },
    append: (script) => document.body.appendChild(script as unknown as HTMLScriptElement),
    getPlaid: () => (window as unknown as { Plaid?: PlaidGlobal }).Plaid,
  };
}

export function loadPlaidScript(env: LoaderEnv = browserEnv()): Promise<PlaidGlobal> {
  const ready = env.getPlaid();
  if (ready) return Promise.resolve(ready);
  if (pending) return pending;

  pending = new Promise<PlaidGlobal>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settle = () => {
      settled = true;
      if (timer) clearTimeout(timer);
    };
    const fail = (script: MinimalScript | null) => {
      if (settled) return;
      settle();
      // A script that failed to download never ran, so removing it is safe and lets the next tap try again.
      script?.remove();
      pending = null;
      reject(new Error('Could not load the bank connection tool. Check your connection and try again.'));
    };
    const finish = (script: MinimalScript) => {
      if (settled) return;
      const plaid = env.getPlaid();
      if (plaid) {
        settle();
        resolve(plaid);
      } else {
        fail(script);
      }
    };

    // Reuse a tag that is already on the page (added by an earlier call or by anything else) instead of adding a second.
    const existing = env.getExisting(PLAID_LINK_SRC);
    const script = existing ?? env.createScript(PLAID_LINK_SRC);
    script.addEventListener('load', () => finish(script));
    script.addEventListener('error', () => fail(script));
    if (!existing) env.append(script);
    // A tag that is on the page but never reports back must not leave the button stuck on "Connecting".
    // After 20s give up without touching the tag (it may still be running).
    timer = setTimeout(() => {
      if (settled) return;
      settle();
      pending = null;
      reject(new Error('Could not load the bank connection tool. Check your connection and try again.'));
    }, 20000);
  });
  return pending;
}

// Test hook: forget the shared promise.
export function resetPlaidLoaderForTests() {
  pending = null;
}
