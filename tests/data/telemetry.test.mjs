// The manager's telemetry kept across a close (docs/app-core.md → Telemetry; docs/perf-review manager-load-9):
// src/manager/data/telemetry.ts, bundled in memory with Vite and run in node on a stub localStorage, a stub
// document / window that keep their listeners, and a stub fetch that plays the dispatcher and the server (one
// document per id; a resend changes nothing but the row's `when` — as firestore.rules allows):
//  - each item gets a stable id and its own time (`at`);
//  - pagehide keeps the queue and the batch still on its way in localStorage; the next open (a new copy of the
//    module) puts them back and sends them, and the stored copy is removed once the server confirms;
//  - a send that did reach the server before the page closed is sent again under the same ids, and the server
//    still holds each item once;
//  - a refused send (before the sign-in) keeps the items, on the page and on the device;
//  - visibilitychange (hidden) keeps them too, and a later confirmation clears the stored copy;
//  - what is kept is limited: at most PENDING_MAX items, PENDING_MAX_CHARS of text, none older than 7 days;
//  - two tabs keep their items side by side (merged by id), and a confirmation takes out only its own ids;
//  - Admin → Errors / Timings show an item's own time (`at`), else the time of its writing (`when`).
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
const ls = new Store();
globalThis.localStorage = ls;
globalThis.sessionStorage = new Store();
globalThis.window = globalThis;
globalThis.location = { search: '', pathname: '/schedule-manager.html', href: 'http://localhost/schedule-manager.html', origin: 'http://localhost', hostname: 'localhost' };
// the listeners of the page that is open now (a new open starts with none)
let listeners = [];
const on = (target) => (type, fn) => listeners.push({ target, type, fn });
const fire = (target, type) => listeners.filter(l => l.target === target && l.type === type).forEach(l => l.fn({ type }));
const el = () => ({ style: {}, dataset: {}, setAttribute() {}, appendChild() {}, addEventListener() {}, classList: { add() {}, remove() {}, toggle() {} } });
const head = el();
globalThis.document = { head, createElement: el, createTextNode: () => ({}), getElementsByTagName: () => [head], getElementById: () => null,
  addEventListener: on('document'), removeEventListener() {}, documentElement: el(), body: el(), querySelector: () => null, querySelectorAll: () => [],
  visibilityState: 'visible' };
globalThis.addEventListener = on('window');
if (typeof globalThis.navigator === 'undefined') globalThis.navigator = { onLine: true, userAgent: 'node', standalone: false };

// The server: one document per id, create only. mode 'ok' answers {ok:true}; 'hang' writes and never answers
// (the page went away before the reply); 'refuse' writes nothing ({ok:false, skipped:true}: not signed in).
const server = new Map();
let mode = 'ok', sends = [], resent = 0;
globalThis.fetch = (url, opts) => {
  const body = JSON.parse(opts.body);
  sends.push(body);
  if (mode === 'refuse') return Promise.resolve({ json: () => Promise.resolve({ ok: false, skipped: true }) });
  for (const it of body.items) { if (server.has(it.id)) resent++; else server.set(it.id, it); }
  if (mode === 'hang') return new Promise(() => {});
  return Promise.resolve({ json: () => Promise.resolve({ ok: true }) });
};

const res = await build({
  configFile: false, root: ROOT, logLevel: 'silent', publicDir: false, define: { 'process.env.NODE_ENV': '"production"' },
  resolve: { alias: { '@': path.join(ROOT, 'src') } },
  build: { write: false, minify: false, emptyOutDir: false, target: 'es2022',
    lib: { entry: path.join(ROOT, 'src/manager/data/telemetry.ts'), formats: ['es'], fileName: () => 'telemetry.js' } },
});
const res2 = await build({
  configFile: false, root: ROOT, logLevel: 'silent', publicDir: false, define: { 'process.env.NODE_ENV': '"production"' },
  resolve: { alias: { '@': path.join(ROOT, 'src') } },
  build: { write: false, minify: false, emptyOutDir: false, target: 'es2022',
    lib: { entry: path.join(ROOT, 'src/manager/adminlogs.ts'), formats: ['es'], fileName: () => 'adminlogs.js' } },
});
const outputs = [res, res2].flatMap(x => (Array.isArray(x) ? x : [x]).flatMap(r => r.output));
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'telemetry-'));
for (const o of outputs) { const f = path.join(TMP, o.fileName); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, o.type === 'chunk' ? o.code : o.source); }
// A page open: a new copy of the module (its own queue) with the listeners it installs.
let opens = 0;
async function openPage() {
  listeners = [];
  const M = await import(pathToFileURL(path.join(TMP, 'telemetry.js')).href + '?open=' + (++opens));
  M.installTelemetryFlush();
  return M;
}
const stored = () => JSON.parse(ls.getItem('telemetryPending') || 'null');
const tick = () => new Promise(r => setTimeout(r, 0));

await run('pagehide keeps the unsent items; the next open sends them once and clears the stored copy', async () => {
  server.clear(); sends = []; resent = 0; ls.clear();
  mode = 'hang';
  const A = await openPage();
  A.reportError('boom one', 'test');
  A.reportTiming('login', 1234, { screen: 'workers' });
  fire('window', 'pagehide');                     // the send starts, the page is gone before its reply
  await tick();
  const kept = stored();
  assert.equal(kept.length, 2, 'both items kept on the device');
  assert.ok(kept.every(it => /^[A-Za-z0-9_-]{8,64}$/.test(it.id)), 'each has a stable id the backend takes as its document id ' + JSON.stringify(kept.map(i => i.id)));
  assert.ok(kept.every(it => !isNaN(Date.parse(it.at))), 'each has its own time');
  assert.deepEqual(kept.map(it => it.type), ['error', 'timing']);
  assert.equal(sends.length, 1, 'the send was tried at the close');
  // the next open
  mode = 'ok';
  const B = await openPage();
  assert.equal(await B.flushTelemetry(), true);
  assert.equal(sends.length, 2);
  assert.deepEqual(sends[1].items.map(i => i.id), kept.map(i => i.id), 'sent again under the same ids');
  assert.equal(server.size, 2, 'the server holds each item once');
  assert.equal(resent, 2, 'the resend met the documents the closing page had written');
  assert.equal(ls.getItem('telemetryPending'), null, 'the stored copy removed once confirmed');
  // nothing left: a further flush or open sends nothing
  assert.equal(await B.flushTelemetry(), true);
  const C = await openPage();
  await C.flushTelemetry();
  assert.equal(sends.length, 2, 'nothing sent again');
});

await run('a refused send (before the sign-in) keeps the items for the next open, which sends them after its sign-in', async () => {
  server.clear(); sends = []; resent = 0; ls.clear();
  mode = 'refuse';
  const A = await openPage();
  A.reportError('before sign-in', 'test');
  assert.equal(await A.flushTelemetry(), false);
  assert.equal(server.size, 0);
  fire('window', 'pagehide');                     // the reload after the login
  await tick();
  assert.equal(stored().length, 1, 'kept on the device');
  mode = 'ok';
  const B = await openPage();
  assert.equal(await B.flushTelemetry(), true);
  assert.equal(server.size, 1);
  assert.equal([...server.values()][0].message, 'before sign-in');
  assert.equal(ls.getItem('telemetryPending'), null);
});

await run('visibilitychange (hidden) keeps the items; the reply that comes later clears the stored copy', async () => {
  server.clear(); sends = []; resent = 0; ls.clear();
  let answer;
  mode = 'ok';
  const realFetch = globalThis.fetch;
  globalThis.fetch = (url, opts) => { const p = realFetch(url, opts); return new Promise(r => { answer = () => r(p); }); };
  try {
    const A = await openPage();
    A.reportTiming('open', 500);
    document.visibilityState = 'hidden';
    fire('document', 'visibilitychange');
    document.visibilityState = 'visible';
    assert.equal(stored().length, 1, 'kept while the reply is on its way');
    answer();
    await new Promise(r => setTimeout(r, 10));
    assert.equal(ls.getItem('telemetryPending'), null, 'cleared on the confirmation');
    assert.equal(server.size, 1);
  } finally { globalThis.fetch = realFetch; }
});

await run('what is kept is limited: the newest PENDING_MAX items, PENDING_MAX_CHARS of text, none older than 7 days', async () => {
  server.clear(); sends = []; resent = 0; ls.clear();
  mode = 'hang';
  const A = await openPage();
  for (let i = 0; i < 120; i++) A.queueTelemetry({ type: 'error', message: 'e' + i });
  fire('window', 'pagehide');
  await tick();
  let kept = stored();
  assert.ok(kept.length <= A.PENDING_MAX, 'at most PENDING_MAX items: ' + kept.length);
  assert.equal(kept[kept.length - 1].message, 'e119', 'the newest kept');
  // big items: the text limit
  ls.clear();
  const B = await openPage();
  for (let i = 0; i < 40; i++) B.queueTelemetry({ type: 'error', message: 'big ' + i, stack: 'x'.repeat(10000) });
  fire('window', 'pagehide');
  await tick();
  assert.ok(ls.getItem('telemetryPending').length <= B.PENDING_MAX_CHARS, 'within PENDING_MAX_CHARS');
  kept = stored();
  assert.ok(kept.length > 0 && kept[kept.length - 1].message === 'big 39', 'the newest kept');
  // too old: dropped at the next open
  ls.setItem('telemetryPending', JSON.stringify([
    { id: 'old-item-0001', at: new Date(Date.now() - 8 * 86400000).toISOString(), type: 'error', message: 'old' },
    { id: 'new-item-0001', at: new Date().toISOString(), type: 'error', message: 'new' }]));
  mode = 'ok'; server.clear();
  const C = await openPage();
  await C.flushTelemetry();
  assert.deepEqual([...server.keys()], ['new-item-0001'], 'the old item dropped');
  assert.equal(ls.getItem('telemetryPending'), null);
  // a broken stored value is ignored
  ls.setItem('telemetryPending', '{not json');
  const D = await openPage();
  assert.equal(D.restorePendingTelemetry(), 0);
});

await run('two tabs keep their items side by side; a confirmation takes out only its own ids', async () => {
  server.clear(); sends = []; resent = 0; ls.clear();
  mode = 'hang';
  const A = await openPage();
  const B = await openPage();
  A.reportError('tab A', 'test');
  B.reportError('tab B', 'test');
  void A.flushTelemetry(); void B.flushTelemetry();   // both on their way, no reply yet
  A.savePendingTelemetry();
  B.savePendingTelemetry();                           // B's save keeps what A kept
  assert.deepEqual(stored().map(i => i.message).sort(), ['tab A', 'tab B']);
  A.savePendingTelemetry();                           // saved again: still each id once
  assert.equal(stored().length, 2);
  mode = 'ok';
  B.reportTiming('open', 100);
  assert.equal(await B.flushTelemetry(), true);       // B's timing confirmed: not in the stored copy (it never was), A's and B's error stay
  assert.deepEqual(stored().map(i => i.message).sort(), ['tab A', 'tab B']);
  // the next open sends both stored errors and clears the key
  const C = await openPage();
  assert.equal(await C.flushTelemetry(), true);
  assert.equal(ls.getItem('telemetryPending'), null);
  assert.deepEqual([...server.values()].filter(i => i.type === 'error').map(i => i.message).sort(), ['tab A', 'tab B']);
  // a confirmation takes out only its ids: a stored item of another tab stays
  ls.setItem('telemetryPending', JSON.stringify([{ id: 'other-tab-0001', at: new Date().toISOString(), type: 'error', message: 'other' }]));
  const D = await openPage();          // restores it — and sends it with its own
  D.reportError('d', 'test');
  const E = await openPage();
  E.reportError('e', 'test');
  assert.equal(await E.flushTelemetry(), true);   // E sends 'other' and 'e': the stored copy loses 'other'
  assert.equal(ls.getItem('telemetryPending'), null);
  ls.setItem('telemetryPending', JSON.stringify([{ id: 'other-tab-0002', at: new Date().toISOString(), type: 'error', message: 'other 2' }]));
  assert.equal(await D.flushTelemetry(), true);   // D's batch never held other-tab-0002
  assert.deepEqual(stored().map(i => i.id), ['other-tab-0002']);
});

await run('Admin → Errors / Timings show an item\'s own time (`at`), else the time of its writing', async () => {
  const L = await import(pathToFileURL(path.join(TMP, 'adminlogs.js')).href);
  assert.equal(L.logTime({ when: '2026-12-17T10:00:00.000Z', at: '2026-12-16T09:00:00.000Z' }), '2026-12-16T09:00:00.000Z');
  assert.equal(L.logTime({ when: '2026-12-17T10:00:00.000Z' }), '2026-12-17T10:00:00.000Z');
  assert.equal(L.logTime({}), '');
  const at = '2026-12-16T09:00:00.000Z';
  assert.ok(L.errorText({ when: '2026-12-17T10:00:00.000Z', at, page: 'p', message: 'm' }).startsWith(new Date(at).toLocaleString()));
  assert.ok(L.timingText({ when: '2026-12-17T10:00:00.000Z', at, kind: 'open', totalMs: 900 }, () => '').startsWith(new Date(at).toLocaleString()));
});

await run('a full storage never breaks the page', async () => {
  ls.clear(); mode = 'hang';
  const A = await openPage();
  A.reportError('quota', 'test');
  ls.full = true;
  try { assert.doesNotThrow(() => fire('window', 'pagehide')); }
  finally { ls.full = false; }
});

fs.rmSync(TMP, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
