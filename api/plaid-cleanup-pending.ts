import type { VercelRequest, VercelResponse } from '@vercel/node';
import { timingSafeEqual } from 'node:crypto';
import { cleanupExpiredPending } from '../src/server/pendingCleanup';

// Daily sweep (Vercel Cron, see vercel.json) that revokes and deletes bank connections nobody confirmed. Vercel sends
// "Authorization: Bearer <CRON_SECRET>"; with no CRON_SECRET configured the route refuses to run.
function authorized(header: string | undefined, secret: string | undefined): boolean {
  if (!secret || !header) return false;
  const expected = Buffer.from(`Bearer ${secret}`);
  const given = Buffer.from(header);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'GET' && req.method !== 'POST') {
    res.setHeader('Allow', 'GET, POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  if (!authorized(req.headers.authorization, process.env.CRON_SECRET)) {
    return res.status(401).json({ error: 'Not authorized' });
  }
  try {
    const result = await cleanupExpiredPending();
    return res.status(200).json(result);
  } catch (error) {
    console.error('Pending connection cleanup failed', error);
    return res.status(500).json({ error: 'Cleanup failed' });
  }
}
