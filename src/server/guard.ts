import type { VercelRequest, VercelResponse } from '@vercel/node';
import type { User } from '@supabase/supabase-js';
import { supabaseAdmin, getUserFromAuthHeader } from './supabaseAdmin';
import { RULES, checkAll, clientIp, hit, type RateRule } from './rateLimit';

const rpc = (fn: string, args: Record<string, unknown>) => supabaseAdmin.rpc(fn, args);

export type GuardResult =
  | { ok: true; user: User; ip: string; throttled: false }
  | { ok: true; user: User; ip: string; throttled: true; retryAfter: number }
  | { ok: false };

/**
 * Standard entry for every signed-in API route:
 *  1. per-IP backstop (before any auth work),
 *  2. authenticate (bad tokens count against a per-IP failure limit),
 *  3. the route's own per-user limits.
 * On denial it has already sent the response and returns { ok: false }.
 * 'soft' cooldown rules do not error: the route gets throttled=true and answers from cache/no-op.
 */
export async function guard(
  req: VercelRequest,
  res: VercelResponse,
  userRules: readonly RateRule[] = []
): Promise<GuardResult> {
  const ip = clientIp(req.headers);

  const backstop = await hit(rpc, RULES.ipBackstop, ip);
  if (!backstop.allowed) return deny(res, backstop.retryAfter);

  const user = await getUserFromAuthHeader(req.headers.authorization);
  if (!user) {
    const fail = await hit(rpc, RULES.authFailIp, ip);
    if (!fail.allowed) return deny(res, fail.retryAfter);
    res.status(401).json({ error: 'Not signed in' });
    return { ok: false };
  }

  const hard = userRules.filter((r) => r.kind !== 'soft');
  const soft = userRules.filter((r) => r.kind === 'soft');

  const hardDenied = await checkAll(rpc, hard, user.id);
  if (hardDenied) return deny(res, hardDenied.retryAfter);

  const softDenied = await checkAll(rpc, soft, user.id);
  if (softDenied) return { ok: true, user, ip, throttled: true, retryAfter: softDenied.retryAfter };

  return { ok: true, user, ip, throttled: false };
}

function deny(res: VercelResponse, retryAfter: number): GuardResult {
  const seconds = Math.max(1, retryAfter);
  res.setHeader('Retry-After', String(seconds));
  res.status(429).json({ error: `Too many requests. Please try again in ${seconds} seconds.`, retryAfter: seconds });
  return { ok: false };
}

/** Best-effort server audit event. Never throws and never receives secrets: ids and counts only. */
export async function auditEvent(
  userId: string,
  action: string,
  entityType: string,
  entityId: string | null,
  details: Record<string, string | number | boolean | null> = {}
) {
  try {
    await supabaseAdmin.rpc('audit_record', {
      p_user_id: userId,
      p_action: action,
      p_entity_type: entityType,
      p_entity_id: entityId,
      p_details: details,
    });
  } catch (error) {
    console.error('audit event failed', action, (error as Error)?.message);
  }
}
