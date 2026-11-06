// Password rules for new passwords (reset flow). Pure and injectable so it can be unit-tested.
//
// Leaked-password check uses the Have I Been Pwned "range" API (k-anonymity): only the first 5 characters of the
// password's SHA-1 leave the device, never the password. If the service is unreachable we do NOT block the user
// (fail open) because a reset must remain possible; the length/strength rules still apply.

export const MIN_PASSWORD_LENGTH = 12;

export type PolicyResult = { ok: true } | { ok: false; reason: string };

const COMMON = new Set(['password1234', '123456789012', 'qwertyuiop12', 'blue collar books'.replace(/ /g, '')]);

export function checkPasswordRules(password: string, email?: string): PolicyResult {
  if (password.length < MIN_PASSWORD_LENGTH) return { ok: false, reason: `Use at least ${MIN_PASSWORD_LENGTH} characters.` };
  if (password.length > 128) return { ok: false, reason: 'Use 128 characters or fewer.' };
  if (/^(.)\1+$/.test(password)) return { ok: false, reason: 'That password is too repetitive.' };
  if (COMMON.has(password.toLowerCase())) return { ok: false, reason: 'That password is too common.' };
  const local = email?.split('@')[0]?.toLowerCase();
  if (local && local.length >= 4 && password.toLowerCase().includes(local)) {
    return { ok: false, reason: 'Do not use your email name in your password.' };
  }
  return { ok: true };
}

type Sha1 = (input: string) => Promise<string>; // uppercase hex
type FetchText = (url: string, init: { headers: Record<string, string> }) => Promise<{ ok: boolean; text: () => Promise<string> }>;

async function webCryptoSha1(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest('SHA-1', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('').toUpperCase();
}

/** true = found in a known breach, false = not found, null = could not check. */
export async function isPasswordLeaked(
  password: string,
  deps: { sha1?: Sha1; fetchText?: FetchText } = {}
): Promise<boolean | null> {
  try {
    const sha1 = deps.sha1 ?? webCryptoSha1;
    const fetchText = deps.fetchText ?? ((url, init) => fetch(url, init));
    const hash = await sha1(password);
    const prefix = hash.slice(0, 5);
    const suffix = hash.slice(5);
    const response = await fetchText(`https://api.pwnedpasswords.com/range/${prefix}`, { headers: { 'Add-Padding': 'true' } });
    if (!response.ok) return null;
    const body = await response.text();
    for (const line of body.split(/\r?\n/)) {
      const [candidate, count] = line.split(':');
      // padded entries have count 0 and must not count as a hit
      if (candidate?.trim().toUpperCase() === suffix && Number(count ?? '1') > 0) return true;
    }
    return false;
  } catch {
    return null;
  }
}

export async function validateNewPassword(
  password: string,
  email: string | undefined,
  deps?: Parameters<typeof isPasswordLeaked>[1]
): Promise<PolicyResult> {
  const rules = checkPasswordRules(password, email);
  if (!rules.ok) return rules;
  const leaked = await isPasswordLeaked(password, deps);
  if (leaked === true) {
    return { ok: false, reason: 'That password has appeared in a known data breach. Please choose a different one.' };
  }
  return { ok: true };
}
