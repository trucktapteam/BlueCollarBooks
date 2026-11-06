import type { VercelRequest, VercelResponse } from '@vercel/node';
import { createHash } from 'node:crypto';
import { supabaseAdmin } from '../src/server/supabaseAdmin';
import { RULES, clientIp, hit } from '../src/server/rateLimit';

// Public (no sign-in) endpoint behind the "Forgot password?" screen. The browser calls this instead of Supabase
// directly so reset requests can be rate limited per email and per IP at the server boundary.
//
// It ALWAYS answers the same neutral message, whether or not the email has an account, so it cannot be used to
// discover who is a customer. Limits: 3 per email per hour, 10 per IP per hour (the IP backstop applies too).
const NEUTRAL = { message: 'If that email has an account, we have sent a link to reset the password.' };
const SITE_URL = process.env.SITE_URL ?? 'https://www.bluecollarbookspro.com';
const rpc = (fn: string, args: Record<string, unknown>) => supabaseAdmin.rpc(fn, args);

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const ip = clientIp(req.headers);
  const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  if (!email || email.length > 254 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    return res.status(200).json(NEUTRAL); // same answer for junk input
  }

  const emailHash = createHash('sha256').update(email).digest('hex').slice(0, 32);
  for (const [rule, subject] of [
    [RULES.ipBackstop, ip],
    [RULES.passwordResetIp, ip],
    [RULES.passwordResetEmail, emailHash],
  ] as const) {
    const decision = await hit(rpc, rule, subject);
    if (!decision.allowed) {
      res.setHeader('Retry-After', String(Math.max(1, decision.retryAfter)));
      return res.status(429).json({ error: 'Too many requests. Please try again later.' });
    }
  }

  try {
    const { error } = await supabaseAdmin.auth.resetPasswordForEmail(email, { redirectTo: `${SITE_URL}/reset-password` });
    if (error) console.error('password reset request failed', error.message); // never echoed to the caller
  } catch (error) {
    console.error('password reset request threw', (error as Error)?.message);
  }
  return res.status(200).json(NEUTRAL);
}
