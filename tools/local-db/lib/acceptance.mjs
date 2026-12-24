// Post-build checks used by setup/reset: safety checks, production fingerprint comparison, auth-shim behaviour suite.
import path from 'node:path';
import { connect, assertTestDatabase, runSuite, Report, OWNER, DB, TOOLS_DIR } from './common.mjs';
import { compareFingerprint } from './verify.mjs';

export async function runAcceptanceChecks(ownerPassword) {
  const rep = new Report('environment-check');
  const c = await connect({ user: OWNER, password: ownerPassword, database: DB });
  try {
    await assertTestDatabase(c);
    rep.add('Safety: local host, database name and environment marker verified', 'PASS');
    const fp = await compareFingerprint(c);
    rep.add('Schema, security and privileges match the production fingerprint', fp.ok ? 'PASS' : 'FAIL', fp.detail);
    if (fp.ok) {
      const r = await runSuite(ownerPassword, path.join(TOOLS_DIR, 'sql', 'shim_behaviour.sql'));
      rep.add('Auth shim behaves like Supabase (sign-in claims, roles, RLS)', r.status, r.detail, { ms: r.ms });
    } else rep.notRun('Auth shim behaviour', 'stopped after an earlier failure');
  } catch (e) { rep.add('Environment checks', 'FAIL', String(e.message || e)); }
  finally { await c.end().catch(() => {}); }
  return rep.finish();
}
