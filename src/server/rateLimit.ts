// Server-side rate limiting building blocks (Stage G2). Pure logic: no env access,
// so it can be unit-tested. The Postgres side is public.rate_limit_hit (service role only).

export type RateRule = {
  /** short stable name used in the key, e.g. 'plaid_tx_sync_hour' */
  name: string;
  windowSeconds: number;
  max: number;
  /** 'soft' rules are cooldowns: the route answers normally with a "throttled" result instead of an error */
  kind?: 'hard' | 'soft';
};

// One limit per kind of action, sized to be invisible to a normal user and expensive for a script.
export const RULES = {
  ipBackstop: { name: 'ip_backstop', windowSeconds: 60, max: 120 },
  authFailIp: { name: 'auth_fail_ip', windowSeconds: 60, max: 30 },
  plaidLinkToken: { name: 'plaid_link_token', windowSeconds: 3600, max: 10 },
  plaidExchange: { name: 'plaid_exchange', windowSeconds: 3600, max: 10 },
  plaidSelect: { name: 'plaid_select', windowSeconds: 3600, max: 60 },
  plaidDisconnect: { name: 'plaid_disconnect', windowSeconds: 3600, max: 10 },
  plaidTxSyncCooldown: { name: 'plaid_tx_sync_cooldown', windowSeconds: 30, max: 1, kind: 'soft' },
  plaidTxSyncHour: { name: 'plaid_tx_sync_hour', windowSeconds: 3600, max: 40 },
  plaidBalanceCooldown: { name: 'plaid_balance_cooldown', windowSeconds: 30, max: 1, kind: 'soft' },
  plaidBalanceHour: { name: 'plaid_balance_hour', windowSeconds: 3600, max: 40 },
  stripeSession: { name: 'stripe_session', windowSeconds: 3600, max: 10 },
  passwordResetEmail: { name: 'pw_reset_email', windowSeconds: 3600, max: 3 },
  passwordResetIp: { name: 'pw_reset_ip', windowSeconds: 3600, max: 10 },
} as const satisfies Record<string, RateRule>;

export type RateDecision = { allowed: boolean; retryAfter: number; rule: RateRule; failedOpen?: boolean };

type Rpc = (fn: string, args: Record<string, unknown>) => PromiseLike<{ data: unknown; error: { message: string } | null }>;

export function buildKey(rule: RateRule, subject: string): string {
  // subject is a user id, an IP, or a hashed email: never log or store raw secrets here.
  return `${rule.name}:${subject}`.slice(0, 200);
}

/**
 * Counts one hit and returns the decision. If the limiter itself is unavailable we FAIL OPEN
 * (availability over lockout) and say so, so the caller can log it.
 */
export async function hit(rpc: Rpc, rule: RateRule, subject: string): Promise<RateDecision> {
  try {
    const { data, error } = await rpc('rate_limit_hit', {
      p_key: buildKey(rule, subject),
      p_window_seconds: rule.windowSeconds,
      p_max_hits: rule.max,
    });
    if (error || !data || typeof data !== 'object') {
      return { allowed: true, retryAfter: 0, rule, failedOpen: true };
    }
    const d = data as { allowed?: boolean; retry_after?: number };
    return { allowed: d.allowed !== false, retryAfter: Number(d.retry_after ?? 0), rule };
  } catch {
    return { allowed: true, retryAfter: 0, rule, failedOpen: true };
  }
}

/** First hop of x-forwarded-for (Vercel sets it from the real connection), else x-real-ip, else 'unknown'. */
export function clientIp(headers: Record<string, string | string[] | undefined>): string {
  const pick = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
  const xff = pick(headers['x-forwarded-for']);
  if (xff) return xff.split(',')[0].trim().slice(0, 64) || 'unknown';
  const real = pick(headers['x-real-ip']);
  return (real ?? 'unknown').trim().slice(0, 64) || 'unknown';
}

/** Runs rules in order and stops at the first denial (later rules are not counted). */
export async function checkAll(rpc: Rpc, rules: readonly RateRule[], subject: string): Promise<RateDecision | null> {
  for (const rule of rules) {
    const decision = await hit(rpc, rule, subject);
    if (!decision.allowed) return decision;
  }
  return null;
}
