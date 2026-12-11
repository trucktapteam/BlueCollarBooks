import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { SERVER_WINDOW, pickWindowDims } from '../src/utils/hydrationSafe.ts';
import { PLAID_LINK_SRC, loadPlaidScript, resetPlaidLoaderForTests, type LoaderEnv, type PlaidGlobal } from '../src/utils/plaidLoader.ts';
import { RECOVERY_LINKS, describeError, shouldResetOnNavigation } from '../src/utils/errorRecovery.ts';

const root = join(import.meta.dirname, '..');
function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) sourceFiles(full, out);
    else if (/\.(ts|tsx)$/.test(name)) out.push(full);
  }
  return out;
}

// ---------------------------------------------------------------- hydration (React error #418)
test('the first (hydrating) render sees the same window the prerender saw, then the real one', () => {
  const real = { width: 1400, height: 900, scale: 2, fontScale: 1 };
  assert.deepEqual(pickWindowDims(false, real), SERVER_WINDOW);
  assert.equal(pickWindowDims(false, real).width, 0, 'matches react-native-web on the server, which reports 0');
  assert.deepEqual(pickWindowDims(true, real), real);
});

test('no screen reads the window size straight from react-native (it would mismatch the prerendered HTML)', () => {
  const offenders: string[] = [];
  for (const file of sourceFiles(join(root, 'src'))) {
    if (file.endsWith('use-window-dimensions.ts')) continue;
    const text = readFileSync(file, 'utf8');
    const rnImport = text.match(/import\s*\{[^}]*\}\s*from\s*'react-native';/g) ?? [];
    if (rnImport.some((statement) => statement.includes('useWindowDimensions'))) offenders.push(file);
  }
  assert.deepEqual(offenders, []);
});

test('vercel serves each prerendered page at its own address instead of the home page for every route', () => {
  const config = JSON.parse(readFileSync(join(root, 'vercel.json'), 'utf8'));
  // Without cleanUrls, /reports, /dashboard and /move-money fall through the catch-all rewrite to index.html (the
  // marketing page), and the app hydrates the wrong HTML: React error #418 on every direct load or refresh.
  assert.equal(config.cleanUrls, true);
  const catchAll = new RegExp(`^${config.rewrites[0].source}$`);
  assert.equal(catchAll.test('api/plaid-sync'), false, 'API routes are never rewritten');
  assert.equal(config.rewrites[0].destination, '/index.html');
});

// ---------------------------------------------------------------- Plaid loaded once
type FakeScript = { src: string; async: boolean; listeners: Record<string, (() => void)[]>; removed: boolean; addEventListener: (e: string, h: () => void) => void; remove: () => void };
function fakeEnv() {
  const page: FakeScript[] = [];
  let plaid: PlaidGlobal | undefined;
  const make = (src: string): FakeScript => {
    const s: FakeScript = {
      src,
      async: false,
      listeners: {},
      removed: false,
      addEventListener(e, h) {
        (s.listeners[e] ??= []).push(h);
      },
      remove() {
        s.removed = true;
        const i = page.indexOf(s);
        if (i >= 0) page.splice(i, 1);
      },
    };
    return s;
  };
  const env: LoaderEnv = {
    getExisting: (src) => page.find((s) => s.src === src) ?? null,
    createScript: make,
    append: (s) => page.push(s as FakeScript),
    getPlaid: () => plaid,
  };
  const fire = (s: FakeScript, event: string) => (s.listeners[event] ?? []).forEach((h) => h());
  const install = () => {
    plaid = { create: () => ({ open() {}, exit() {}, destroy() {} }) };
  };
  return { env, page, fire, install };
}

test('Plaid Link is added to the page once, however many times and from however many places it is requested', async () => {
  resetPlaidLoaderForTests();
  const { env, page, fire, install } = fakeEnv();
  const first = loadPlaidScript(env);
  const second = loadPlaidScript(env);
  const third = loadPlaidScript(env);
  assert.equal(page.length, 1);
  assert.equal(page[0].src, PLAID_LINK_SRC);
  install();
  fire(page[0], 'load');
  const [a, b, c] = await Promise.all([first, second, third]);
  assert.equal(a, b);
  assert.equal(b, c);
  // Asking again after it has loaded never adds another tag.
  await loadPlaidScript(env);
  assert.equal(page.length, 1);
});

test('a tag already on the page (for example from an earlier visit) is reused, never duplicated or removed', async () => {
  resetPlaidLoaderForTests();
  const { env, page, fire, install } = fakeEnv();
  const existing = env.createScript(PLAID_LINK_SRC);
  env.append(existing);
  const pending = loadPlaidScript(env);
  assert.equal(page.length, 1, 'no second tag');
  install();
  fire(existing as FakeScript, 'load');
  await pending;
  assert.equal((existing as FakeScript).removed, false);
});

test('a failed download is removed so the next tap can retry, and retrying adds exactly one new tag', async () => {
  resetPlaidLoaderForTests();
  const { env, page, fire, install } = fakeEnv();
  const attempt = loadPlaidScript(env);
  fire(page[0], 'error');
  await assert.rejects(attempt, /Could not load the bank connection tool/);
  assert.equal(page.length, 0);
  const retry = loadPlaidScript(env);
  assert.equal(page.length, 1);
  install();
  fire(page[0], 'load');
  await retry;
});

test('the dashboard no longer uses react-plaid-link, whose mount/unmount script handling embedded Plaid twice', () => {
  for (const file of sourceFiles(join(root, 'src'))) {
    assert.equal(/react-plaid-link/.test(readFileSync(file, 'utf8').replace(/^\s*\/\/.*$/gm, '')), false, file);
  }
});

// ---------------------------------------------------------------- error screen
test('the error screen offers every section of the app so a crash never strands the customer', () => {
  const labels = RECOVERY_LINKS.map((l) => l.label);
  for (const needed of ['Dashboard', 'Invoices', 'Payments', 'Expenses', 'Move Money', 'Customers', 'Reports', 'Settings']) {
    assert.ok(labels.includes(needed), needed);
  }
  assert.ok(RECOVERY_LINKS.every((l) => l.path.startsWith('/')));
});

test('error references are short, single-line and safe to show', () => {
  assert.equal(describeError(new Error('Minified React error #185')), 'Minified React error #185');
  assert.equal(describeError('a\n b'), 'a b');
  assert.equal(describeError(null), 'Unknown error');
  assert.ok(describeError(new Error('x'.repeat(500))).length <= 160);
});

test('the error screen clears when the address changes (browser Back works) and not otherwise', () => {
  assert.equal(shouldResetOnNavigation('/reports', '/dashboard'), true);
  assert.equal(shouldResetOnNavigation('/reports', '/reports'), false);
});

test('the root layout wraps every screen in the error boundary and exports expo-router\'s ErrorBoundary', () => {
  const layout = readFileSync(join(root, 'src', 'app', '_layout.tsx'), 'utf8');
  assert.match(layout, /<AppErrorBoundary resetKey=\{pathname\}>\s*<Stack/);
  assert.match(layout, /export function ErrorBoundary/);
});
