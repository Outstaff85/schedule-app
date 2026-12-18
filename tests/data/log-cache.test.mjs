// Admin → Errors / Timings: the rows of a period kept (docs/admin.md → Errors and Timings: the period picker;
// docs/tests.md → Data layer checks): src/manager/logic/logcache.ts, bundled in memory with Vite and run in node
// on a stub localStorage that counts its JSON.parse calls:
//  - a row is kept without its `stack` and `role` (no screen shows them);
//  - localStorage holds one period per kind (the last one), the earlier versions' per-period keys go, at most
//    LOG_STORE_MAX rows (a cut set is not complete, so it is read in full again);
//  - the held rows are parsed once and then handed out from memory (the same array, no parse per redraw);
//  - a complete set is read incrementally from its newest `when` less the margin; Refresh (full) reads it all;
//  - an incremental answer is merged by id, newest first, the rows out of a rolling period dropped, and nothing
//    new keeps the same array; an answer at the read cap replaces the period;
//  - a full localStorage keeps the rows in memory only; dropLogs (Reset) drops them all, and an incremental answer
//    arriving after it is not kept.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'vite';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
let passed = 0, failed = 0;
async function run(label, fn) {
  try { const r = await fn(); passed++; console.log(`PASS ${label}${r ? ' — ' + r : ''}`); }
  catch (e) { failed++; console.log((process.env.GITHUB_ACTIONS ? '::error::' : '') + `FAIL ${label}: ${String(e && e.stack || e).split('\n').slice(0, 12).join(' | ')}`); }
}

class Store {
  constructor() { this.m = new Map(); this.full = false; }
  getItem(k) { return this.m.has(k) ? this.m.get(k) : null; }
  setItem(k, v) { if (this.full) throw new Error('QuotaExceededError'); this.m.set(k, String(v)); }
  removeItem(k) { this.m.delete(k); }
  key(i) { return [...this.m.keys()][i] ?? null; }
  get length() { return this.m.size; }
  clear() { this.m.clear(); }
}
// Object.keys(localStorage) lists the stored keys, as in a browser
const ls = new Proxy(new Store(), { ownKeys: t => [...t.m.keys()], getOwnPropertyDescriptor: (t, k) => t.m.has(k) ? { enumerable: true, configurable: true, value: t.m.get(k) } : undefined,
  get: (t, k) => { const v = t[k]; return typeof v === 'function' ? v.bind(t) : v; }, set: (t, k, v) => { t[k] = v; return true; } });
globalThis.localStorage = ls;
globalThis.sessionStorage = new Store();
globalThis.window = globalThis;
globalThis.location = { search: '', pathname: '/', href: 'http://localhost/', origin: 'http://localhost', hostname: 'localhost' };
const el = () => ({ style: {}, dataset: {}, setAttribute() {}, appendChild() {}, addEventListener() {}, classList: { add() {}, remove() {}, toggle() {} } });
const head = el();
globalThis.document = { head, createElement: el, createTextNode: () => ({}), getElementsByTagName: () => [head], getElementById: () => null,
  addEventListener() {}, removeEventListener() {}, documentElement: el(), body: el(), querySelector: () => null, querySelectorAll: () => [] };
if (typeof globalThis.navigator === 'undefined') globalThis.navigator = { onLine: true, userAgent: 'node', standalone: false };
globalThis.addEventListener = globalThis.addEventListener || (() => {});

const res = await build({
  configFile: false, root: ROOT, logLevel: 'silent', publicDir: false, define: { 'process.env.NODE_ENV': '"production"' },
  resolve: { alias: { '@': path.join(ROOT, 'src') } },
  build: { write: false, minify: false, emptyOutDir: false, target: 'es2022',
    lib: { entry: path.join(HERE, 'log-cache-entry.ts'), formats: ['es'], fileName: () => 'log-cache.js' } },
});
const outputs = (Array.isArray(res) ? res : [res]).flatMap(r => r.output);
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'log-cache-'));
for (const o of outputs) { const f = path.join(TMP, o.fileName); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, o.type === 'chunk' ? o.code : o.source); }
const M = await import(pathToFileURL(path.join(TMP, 'log-cache.js')).href);

let parses = 0;
const realParse = JSON.parse;
JSON.parse = function (t, ...a) { if (typeof t === 'string' && t.startsWith('{"period"')) parses++; return realParse.call(this, t, ...a); };
const KEY = 'adminCache_log_errors';
const FROM = '2026-11-17T00:00:00.000Z';
const err = (id, when, extra = {}) => ({ id, when, page: 'p', message: 'm' + id, source: 's', role: 'superadmin', stack: 'at x', ...extra });

await run('a row is kept without its stack and role', () => {
  M.dropLogs();
  const set = M.foldLog('errors', '30d', FROM, null, [err('a', '2026-12-01T10:00:00.000Z')], null);
  assert.deepEqual(Object.keys(set.rows[0]).sort(), ['id', 'message', 'page', 'source', 'when']);
  const stored = realParse(ls.getItem(KEY));
  assert.equal(stored.period, '30d'); assert.equal(stored.complete, true);
  assert.ok(!('stack' in stored.rows[0]) && !('role' in stored.rows[0]));
});

await run('localStorage holds one period per kind; the per-period keys of earlier versions go', () => {
  M.dropLogs();
  ls.setItem('adminCache_errors:30d', '[]'); ls.setItem('adminCache_errors:m:2026-10', '[]'); ls.setItem('adminCache_timings:7d', '[]');
  M.foldLog('errors', '30d', FROM, null, [err('a', '2026-12-01T10:00:00.000Z')], null);
  M.foldLog('errors', 'm:2026-11', '2026-11-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z', [err('b', '2026-11-03T10:00:00.000Z')], null);
  const keys = Object.keys(localStorage).filter(k => k.startsWith('adminCache_')).sort();
  assert.deepEqual(keys, ['adminCache_log_errors', 'adminCache_timings:7d'], 'the timings key is the other kind\'s, left for its own save');
  assert.equal(realParse(ls.getItem(KEY)).period, 'm:2026-11');
  // the other period is still held in memory while the app stays open
  assert.equal(M.heldLog('errors', '30d').rows[0].id, 'a');
  return keys.join(', ');
});

await run('going back to a held period with nothing new makes it the stored one again (the last period loaded is kept)', () => {
  M.dropLogs();
  M.foldLog('errors', '30d', FROM, null, [err('a', '2026-12-01T10:00:00.000Z')], null);
  M.foldLog('errors', 'm:2026-11', '2026-11-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z', [err('b', '2026-11-03T10:00:00.000Z')], null);
  assert.equal(realParse(ls.getItem(KEY)).period, 'm:2026-11');
  const held = M.heldLog('errors', '30d');
  const back = M.foldLog('errors', '30d', FROM, null, [err('a', '2026-12-01T10:00:00.000Z')], M.logReadSince('errors', '30d', false));
  assert.equal(back, held, 'nothing new: the same set');
  const stored = realParse(ls.getItem(KEY));
  assert.equal(stored.period, '30d'); assert.deepEqual(stored.rows.map(r => r.id), ['a']);
});

await run('the stored period is parsed once, then handed out from memory (the same array)', () => {
  M.dropLogs();
  ls.setItem(KEY, JSON.stringify({ period: '30d', complete: true, rows: [err('a', '2026-12-01T10:00:00.000Z')] }));
  parses = 0;
  const a = M.heldLog('errors', '30d'), b = M.heldLog('errors', '30d'), c = M.heldLog('errors', '30d');
  assert.equal(parses, 1); assert.equal(b.rows, a.rows); assert.equal(c.rows, a.rows);
  assert.equal(M.heldLog('errors', '7d'), null, 'another period is not held');
});

await run('a complete set is read from its newest when less the margin; Refresh and a period not held read it all', () => {
  M.dropLogs();
  M.foldLog('errors', '30d', FROM, null, [err('a', '2026-12-01T10:00:00.000Z'), err('b', '2026-12-02T10:00:00.000Z')], null);
  const since = M.logReadSince('errors', '30d', false);
  assert.equal(since, new Date(Date.parse('2026-12-02T10:00:00.000Z') - M.LOG_SINCE_MARGIN_MS).toISOString());
  assert.equal(M.logReadSince('errors', '30d', true), null);
  assert.equal(M.logReadSince('errors', '7d', false), null);
  return since;
});

await run('more than LOG_STORE_MAX rows: the stored copy is cut and not complete, so the next open reads it all', () => {
  M.dropLogs();
  const many = Array.from({ length: M.LOG_STORE_MAX + 5 }, (_, i) => err('r' + i, new Date(Date.parse('2026-12-01T00:00:00.000Z') + i * 1000).toISOString()));
  const set = M.foldLog('errors', '30d', FROM, null, many, null);
  assert.equal(set.rows.length, M.LOG_STORE_MAX + 5, 'all in memory'); assert.equal(set.complete, true);
  const stored = realParse(ls.getItem(KEY));
  assert.equal(stored.rows.length, M.LOG_STORE_MAX); assert.equal(stored.complete, false);
  assert.equal(stored.rows[0].id, 'r' + (M.LOG_STORE_MAX + 4), 'the newest kept');
  M.dropLogs(); ls.setItem(KEY, JSON.stringify(stored));   // the next app open
  assert.equal(M.logReadSince('errors', '30d', false), null);
});

await run('an incremental answer merges by id, newest first, drops what slid out of the period; nothing new keeps the same array', () => {
  M.dropLogs();
  const first = M.foldLog('errors', '30d', FROM, null, [err('old', '2026-11-10T10:00:00.000Z'), err('a', '2026-12-01T10:00:00.000Z'), err('b', '2026-12-02T10:00:00.000Z')], null);
  assert.deepEqual(first.rows.map(r => r.id), ['b', 'a'], 'the row before the period is not kept');
  const since = M.logReadSince('errors', '30d', false);
  const next = M.foldLog('errors', '30d', '2026-12-01T12:00:00.000Z', null, [err('c', '2026-12-03T10:00:00.000Z'), err('b', '2026-12-02T10:00:00.000Z')], since);
  assert.deepEqual(next.rows.map(r => r.id), ['c', 'b'], 'c added, b once, a slid out of the rolling period');
  const same = M.foldLog('errors', '30d', '2026-12-01T12:00:00.000Z', null, [err('c', '2026-12-03T10:00:00.000Z')], M.logReadSince('errors', '30d', false));
  assert.equal(same, next); assert.equal(same.rows, next.rows);
});

await run('an incremental answer at the read cap replaces the period', () => {
  M.dropLogs();
  M.foldLog('timings', '30d', FROM, null, [{ id: 'x', when: '2026-12-01T10:00:00.000Z', kind: 'open', totalMs: 1 }], null);
  const since = M.logReadSince('timings', '30d', false);
  const fresh = Array.from({ length: M.LOG_READ_MAX.timings }, (_, i) => ({ id: 't' + i, when: '2026-12-02T10:00:00.000Z', kind: 'open', totalMs: i }));
  const set = M.foldLog('timings', '30d', FROM, null, fresh, since);
  assert.equal(set.rows.length, M.LOG_READ_MAX.timings); assert.ok(!set.rows.some(r => r.id === 'x'));
});

await run('an incremental answer arriving after dropLogs (Reset during the load) is not kept', () => {
  M.dropLogs();
  M.foldLog('errors', '30d', FROM, null, [err('a', '2026-12-01T10:00:00.000Z')], null);
  const since = M.logReadSince('errors', '30d', false);
  assert.ok(since);
  M.dropLogs();   // Reset while the read is on its way
  const set = M.foldLog('errors', '30d', FROM, null, [err('b', '2026-12-02T10:00:00.000Z')], since);
  assert.equal(set.complete, false);
  assert.equal(M.heldLog('errors', '30d'), null, 'nothing held');
  assert.equal(ls.getItem(KEY), null, 'nothing stored');
  assert.equal(M.logReadSince('errors', '30d', false), null, 'the next read is a full one');
});

await run('a full localStorage keeps the rows in memory only; dropLogs drops them all', () => {
  M.dropLogs();
  M.foldLog('errors', '30d', FROM, null, [err('a', '2026-12-01T10:00:00.000Z')], null);
  ls.full = true;
  const set = M.foldLog('errors', '30d', FROM, null, [err('b', '2026-12-02T10:00:00.000Z')], null);
  ls.full = false;
  assert.equal(ls.getItem(KEY), null, 'the stale stored period is removed');
  assert.equal(M.heldLog('errors', '30d'), set);
  M.dropLogs();
  assert.equal(M.heldLog('errors', '30d'), null);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
