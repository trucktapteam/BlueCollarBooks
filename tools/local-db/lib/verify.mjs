// Compares the local database with the production fingerprint (hashes of definitions + effective privileges; no data).
import fs from 'node:fs';
import path from 'node:path';
import { TOOLS_DIR, BASELINE_DIR, readSql } from './common.mjs';

export function loadProdFingerprint() {
  const map = new Map();
  for (const line of fs.readFileSync(path.join(BASELINE_DIR, 'PROD_FINGERPRINT.tsv'), 'utf8').split(/\r?\n/)) {
    if (!line || line.startsWith('#')) continue;
    const [kind, key, ...rest] = line.split('\t');
    map.set(kind + '\t' + key, rest.join('\t'));
  }
  return map;
}

// allowed: optional function(kind, key) => true for differences that are expected (e.g. after Phase 1 + rollback).
export async function compareFingerprint(client, { allowed = () => false } = {}) {
  const prod = loadProdFingerprint();
  const local = new Map();
  for (const r of (await client.query(readSql(path.join(TOOLS_DIR, 'sql', 'fingerprint.sql')))).rows) local.set(r.kind + '\t' + r.key, r.value);
  const diffs = [];
  for (const [k, v] of prod) {
    const [kind, key] = k.split('\t');
    if (!local.has(k)) { if (!allowed(kind, key, 'missing')) diffs.push(`MISSING locally   ${kind}: ${key}`); }
    else if (local.get(k) !== v) { if (!allowed(kind, key, 'changed')) diffs.push(`DIFFERENT        ${kind}: ${key}\n      production: ${v}\n      local:      ${local.get(k)}`); }
  }
  for (const [k] of local) {
    const [kind, key] = k.split('\t');
    if (!prod.has(k) && !allowed(kind, key, 'extra')) diffs.push(`EXTRA locally     ${kind}: ${key}`);
  }
  const summary = `compared ${prod.size} production fingerprint entries with ${local.size} local entries; ${diffs.length} unexpected difference(s)`;
  return { ok: diffs.length === 0, summary, detail: summary + '\n\n' + diffs.slice(0, 200).join('\n') };
}

// ---------------------------------------------------------------------------------------------------------------------------
// Exact comparisons used by the rollback test. Nothing is excluded: every difference must be either absent or explicitly listed.

// Current fingerprint of the local database as a Map "kind\tkey" -> value.
export async function fingerprintMap(client) {
  const local = new Map();
  for (const r of (await client.query(readSql(path.join(TOOLS_DIR, 'sql', 'fingerprint.sql')))).rows) local.set(r.kind + '\t' + r.key, r.value);
  return local;
}

// Differences of a fingerprint map from the PRODUCTION fingerprint, as "status|kind|key" strings (status: missing | changed | extra).
export function differencesFromProduction(local) {
  const prod = loadProdFingerprint();
  const out = [];
  for (const [k, v] of prod) {
    const [kind, key] = k.split('\t');
    if (!local.has(k)) out.push(`missing|${kind}|${key}`);
    else if (local.get(k) !== v) out.push(`changed|${kind}|${key}`);
  }
  for (const [k] of local) { if (!prod.has(k)) { const [kind, key] = k.split('\t'); out.push(`extra|${kind}|${key}`); } }
  return out.sort();
}

// The database must differ from production in EXACTLY the listed ways: no unlisted difference, and every listed one present.
export function checkExactDifferences(local, expected) {
  const observed = new Set(differencesFromProduction(local));
  const want = new Set(expected.map((e) => `${e.status}|${e.kind}|${e.key}`));
  const unexpected = [...observed].filter((d) => !want.has(d)).sort();
  const absent = [...want].filter((d) => !observed.has(d)).sort();
  const prodCount = loadProdFingerprint().size;
  const detail = `production fingerprint entries: ${prodCount}; local entries: ${local.size}; observed differences from production: ${observed.size}; expected retained differences: ${want.size}\n`
    + `unexpected differences (${unexpected.length}):${unexpected.length ? '\n  ' + unexpected.join('\n  ') : ' none'}\n`
    + `expected differences that are NOT present (${absent.length}):${absent.length ? '\n  ' + absent.join('\n  ') : ' none'}\n`
    + `verified retained objects:\n  ${[...want].sort().join('\n  ')}`;
  return { ok: unexpected.length === 0 && absent.length === 0, detail };
}

// Two fingerprint maps must be identical in every entry.
export function checkSameFingerprint(a, b, labelA, labelB) {
  const diffs = [];
  for (const [k, v] of a) { if (!b.has(k)) diffs.push(`only in ${labelA}: ${k.replace('\t', ': ')}`); else if (b.get(k) !== v) diffs.push(`different: ${k.replace('\t', ': ')}`); }
  for (const [k] of b) if (!a.has(k)) diffs.push(`only in ${labelB}: ${k.replace('\t', ': ')}`);
  return { ok: diffs.length === 0, detail: `${labelA}: ${a.size} entries; ${labelB}: ${b.size} entries; ${diffs.length} difference(s)` + (diffs.length ? '\n' + diffs.slice(0, 100).join('\n') : '') };
}

// Row count and content checksum of every public table and auth.users (the data side of "nothing changed").
export async function dataDigest(client) {
  const names = (await client.query(`select 'public.' || quote_ident(c.relname) as t from pg_class c where c.relnamespace = 'public'::regnamespace and c.relkind = 'r' order by 1`)).rows.map((r) => r.t);
  names.push('auth.users');
  const out = {};
  for (const t of names) {
    const r = (await client.query(`select count(*)::int as n, coalesce(md5(string_agg(x::text, '|' order by x::text)), 'empty') as h from ${t} x`)).rows[0];
    out[t] = `${r.n}:${r.h}`;
  }
  return out;
}
export function checkSameDigest(a, b, labelA, labelB) {
  const diffs = [];
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) if (a[k] !== b[k]) diffs.push(`${k}: ${labelA}=${a[k]} ${labelB}=${b[k]}`);
  return { ok: diffs.length === 0, detail: `${Object.keys(a).length} tables compared (row counts and content checksums); ${diffs.length} difference(s)` + (diffs.length ? '\n' + diffs.join('\n') : '') };
}
