import { RECOVERY_LINKS } from './errorRecovery.ts';

// React error boundaries cannot catch everything (an error thrown from a store listener, a promise, or after React has
// already given up on the whole tree leaves #root empty). This is the safety net for exactly that case: if something
// crashed and the app area is blank, show a plain-DOM recovery panel that does not depend on React at all.

export function rootLooksBlank(root: { childElementCount: number; textLength: number } | null): boolean {
  if (!root) return true;
  return root.childElementCount === 0 || root.textLength === 0;
}

const PANEL_ID = 'bcb-last-resort-recovery';

export function showLastResortPanel(doc: Document = document) {
  if (doc.getElementById(PANEL_ID)) return;
  const panel = doc.createElement('div');
  panel.id = PANEL_ID;
  panel.setAttribute('role', 'alert');
  panel.style.cssText =
    'position:fixed;inset:0;z-index:2147483647;background:#111;color:#fff;display:flex;align-items:center;justify-content:center;padding:20px;font-family:system-ui,sans-serif';
  const card = doc.createElement('div');
  card.style.cssText = 'max-width:560px;width:100%;background:#1e1e1e;border:1px solid #323232;border-radius:20px;padding:24px';

  const title = doc.createElement('h1');
  title.textContent = 'Something went wrong on this page';
  title.style.cssText = 'font-size:22px;margin:0 0 12px';
  const body = doc.createElement('p');
  body.textContent =
    'Your books and bank connections are safe, and nothing was changed by this error. Reload the page, or jump to another section below.';
  body.style.cssText = 'color:#d4d4d4;line-height:1.5;margin:0 0 16px';

  const reload = doc.createElement('button');
  reload.textContent = 'Reload page';
  reload.style.cssText = 'background:#ff7a00;color:#111;border:0;border-radius:10px;padding:12px 18px;font-weight:800;font-size:15px;cursor:pointer;margin-bottom:16px';
  reload.addEventListener('click', () => doc.defaultView?.location.reload());

  const nav = doc.createElement('div');
  nav.style.cssText = 'display:flex;flex-wrap:wrap;gap:8px';
  for (const link of RECOVERY_LINKS) {
    const a = doc.createElement('a');
    a.href = link.path;
    a.textContent = link.label;
    a.style.cssText = 'background:#252525;color:#fff;border-radius:10px;padding:8px 12px;text-decoration:none;font-weight:700;font-size:14px';
    nav.appendChild(a);
  }

  card.append(title, body, reload, nav);
  panel.appendChild(card);
  doc.body.appendChild(panel);
}

// Call once, in the browser. After any uncaught error or unhandled promise rejection, wait a moment (React may be
// mid-recovery or the boundary may be rendering its own screen) and, if the app area is still blank, show the panel.
export function installLastResortRecovery(win: Window = window, delayMs = 1500) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const check = () => {
    const root = win.document.getElementById('root');
    const view = root ? { childElementCount: root.childElementCount, textLength: (root.textContent ?? '').trim().length } : null;
    if (rootLooksBlank(view)) showLastResortPanel(win.document);
  };
  const schedule = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(check, delayMs);
  };
  win.addEventListener('error', schedule);
  win.addEventListener('unhandledrejection', schedule);
  return () => {
    if (timer) clearTimeout(timer);
    win.removeEventListener('error', schedule);
    win.removeEventListener('unhandledrejection', schedule);
  };
}
