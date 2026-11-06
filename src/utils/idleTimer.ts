// Inactivity / session-length rules (Stage G4). Pure: the UI hook feeds it timestamps.
//
//  - 30 minutes without activity signs you out, with a 2-minute warning first.
//  - Activity = pointer, key presses (typing in a form counts), scroll, touch, in ANY open tab.
//  - Hard cap: 12 hours since the session started, regardless of activity.
//  - Anything signed out this way also clears the cached business data from the page (sign-out does that).

export const IDLE_MS = 30 * 60 * 1000;
export const WARN_MS = 2 * 60 * 1000;
export const MAX_SESSION_MS = 12 * 60 * 60 * 1000;

export type IdleState =
  | { status: 'active' }
  | { status: 'warn'; msLeft: number }
  | { status: 'signout'; reason: 'idle' | 'max-session' };

export function evaluateIdle(input: {
  now: number;
  lastActivity: number;
  sessionStart: number;
  idleMs?: number;
  warnMs?: number;
  maxMs?: number;
}): IdleState {
  const { now, lastActivity, sessionStart } = input;
  const idleMs = input.idleMs ?? IDLE_MS;
  const warnMs = input.warnMs ?? WARN_MS;
  const maxMs = input.maxMs ?? MAX_SESSION_MS;

  if (now - sessionStart >= maxMs) return { status: 'signout', reason: 'max-session' };
  const idleFor = now - lastActivity;
  if (idleFor >= idleMs) return { status: 'signout', reason: 'idle' };
  if (idleFor >= idleMs - warnMs) return { status: 'warn', msLeft: idleMs - idleFor };
  return { status: 'active' };
}

export function formatCountdown(msLeft: number): string {
  const total = Math.max(0, Math.ceil(msLeft / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}
