// The punch log kept in memory (docs/tests.md → Data layer checks; docs/perf-review C2) and saveSchedule's
// parallel reads (C3): src/manager/data/punches.ts, src/punch/core.ts and src/lib/read-all.ts, bundled here in
// memory with Vite and run in node on a stub localStorage that counts its JSON.parse calls:
//  - the manager's getPunchLog() parses the stored log once and then answers from memory while the stored text
//    is the same; a save updates the memory copy (no parse after it); a change written to localStorage by anyone
//    else (another tab, a test, a purge) is parsed again; another firm's key is its own log;
//  - a full localStorage keeps the list in memory only (as before);
//  - the punch page's copy (src/punch/core.ts) does the same for its own 'punchLog'; its writes keep about two
//    months (trimPunchLog: older punches go unless still queued, or a worker's latest), never store the link's token,
//    and never throw — a full storage keeps the log in memory for the visit;
//  - readAll keeps the items' order, runs at most `limit` at a time, runs them together (not one after
//    another) and rejects when one rejects.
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

// ── the browser the modules expect: a stub localStorage (with a quota), window, document ──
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
globalThis.location = { search: '', pathname: '/', href: 'http://localhost/', origin: 'http://localhost', hostname: 'localhost' };
const el = () => ({ style: {}, dataset: {}, setAttribute() {}, appendChild() {}, addEventListener() {}, classList: { add() {}, remove() {}, toggle() {} } });
const head = el();
globalThis.document = { head, createElement: el, createTextNode: () => ({}), getElementsByTagName: () => [head], getElementById: () => null,
  addEventListener() {}, removeEventListener() {}, documentElement: el(), body: el(), querySelector: () => null, querySelectorAll: () => [] };
// node 20 has no navigator (21+ has one, read only): the punch page reads it at load
if (typeof globalThis.navigator === 'undefined') globalThis.navigator = { onLine: true, userAgent: 'node', standalone: false };
globalThis.addEventListener = globalThis.addEventListener || (() => {});

const res = await build({
  configFile: false, root: ROOT, logLevel: 'silent', publicDir: false, define: { 'process.env.NODE_ENV': '"production"' },
  resolve: { alias: { '@': path.join(ROOT, 'src') } },
  build: { write: false, minify: false, emptyOutDir: false, target: 'es2022',
    lib: { entry: path.join(HERE, 'punch-cache-entry.ts'), formats: ['es'], fileName: () => 'punch-cache.js' } },
});
const outputs = (Array.isArray(res) ? res : [res]).flatMap(r => r.output);
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'punch-cache-'));
for (const o of outputs) { const f = path.join(TMP, o.fileName); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, o.type === 'chunk' ? o.code : o.source); }
const M = await import(pathToFileURL(path.join(TMP, 'punch-cache.js')).href);

// counts the parses of a punch log (an array's text)
let parses = 0;
const realParse = JSON.parse;
JSON.parse = function (t, ...a) { if (typeof t === 'string' && t.startsWith('[')) parses++; return realParse.call(this, t, ...a); };
const setSession = tenant => ls.setItem('schedMgr_session', JSON.stringify({ uid: 'u1', role: 'tenant_admin', tenantId: tenant, viewingTenantId: tenant }));
const punch = (id, w = 'w1') => ({ id, workerId: w, type: 'in', ts: '2026-12-01T08:00:00.000Z', time: '10:00' });

await run('the manager parses the stored log once and answers from memory while it is the same', () => {
  setSession('t1');
  ls.setItem('punchLog:t1', JSON.stringify([punch(1), punch(2)]));
  parses = 0;
  const a = M.mgrGet();
  assert.equal(a.length, 2);
  const b = M.mgrGet(), c = M.mgrGet();
  assert.equal(parses, 1, 'parsed once for three reads');
  assert.equal(b, a); assert.equal(c, a);
});

await run('a save updates the memory copy: the next read parses nothing and sees the change', () => {
  const log = M.mgrGet(); log.push(punch(3)); M.mgrSave(log);
  parses = 0;
  const after = M.mgrGet();
  assert.equal(parses, 0);
  assert.deepEqual(after.map(e => e.id), [1, 2, 3]);
  assert.equal(realParse(ls.getItem('punchLog:t1')).length, 3, 'stored too');
});

await run('a change written to localStorage by someone else is parsed again', () => {
  ls.setItem('punchLog:t1', JSON.stringify([punch(9)]));
  parses = 0;
  assert.deepEqual(M.mgrGet().map(e => e.id), [9]);
  assert.equal(parses, 1);
  ls.removeItem('punchLog:t1');                        // a purge
  assert.deepEqual(M.mgrGet(), []);
});

await run('another firm has its own log', () => {
  ls.setItem('punchLog:t1', JSON.stringify([punch(1)]));
  ls.setItem('punchLog:t2', JSON.stringify([punch(7, 'w7')]));
  assert.deepEqual(M.mgrGet().map(e => e.id), [1]);
  setSession('t2');
  assert.deepEqual(M.mgrGet().map(e => e.id), [7]);
  setSession('t1');
  assert.deepEqual(M.mgrGet().map(e => e.id), [1]);
});

await run('a full localStorage keeps the list in memory only', () => {
  ls.full = true;
  try {
    M.mgrSave([punch(1), punch(5)]);
    assert.equal(ls.getItem('punchLog:t1'), null, 'the stale stored copy is removed');
    assert.deepEqual(M.mgrGet().map(e => e.id), [1, 5]);
  } finally { ls.full = false; }
  M.mgrSave([punch(1)]);
  assert.deepEqual(realParse(ls.getItem('punchLog:t1')).map(e => e.id), [1]);
});

await run("the punch page's copy parses its 'punchLog' once and again only when it changed", () => {
  ls.setItem('punchLog', JSON.stringify([punch(1)]));
  parses = 0;
  const a = M.punchGet(), b = M.punchGet();
  assert.equal(parses, 1); assert.equal(a, b);
  ls.setItem('punchLog', JSON.stringify([punch(1), punch(2)]));
  assert.equal(M.punchGet().length, 2);
  assert.equal(parses, 2);
  ls.removeItem('punchLog');
  assert.deepEqual(M.punchGet(), []);
});

await run("the punch page's log keeps about two months: older punches go unless queued, or a worker's latest", () => {
  const now = Date.parse('2026-12-17T12:00:00.000Z'), ago = d => new Date(now - d * 864e5).toISOString();
  const e = (id, w, d) => ({ id, workerId: w, type: 'in', ts: ago(d), time: '10:00' });
  ls.setItem('punchQueue', JSON.stringify([e('q-old', 'w1', 90)]));
  try {
    const log = [e('old', 'w1', 70), e('q-old', 'w1', 90), e('edge', 'w1', 61), e('new', 'w1', 1), e('only', 'w2', 200), e('w2-older', 'w2', 300),
      { id: 'bad-ts', workerId: 'w3', type: 'in', ts: 'not a date' }, e('w3-new', 'w3', 2)];
    const kept = M.trimPunchLog(log, now).map(x => x.id);
    assert.deepEqual(kept, ['q-old', 'edge', 'new', 'only', 'bad-ts', 'w3-new']);
    assert.equal(M.PUNCH_LOG_KEEP_MS, 62 * 864e5);
  } finally { ls.removeItem('punchQueue'); }
});

await run("the punch page's save trims, never stores the link's token, and never throws on a full storage", () => {
  const old = { id: 'old', workerId: 'w1', type: 'in', ts: new Date(Date.now() - 100 * 864e5).toISOString(), time: '08:00' };
  const mid = { id: 'mid', workerId: 'w1', type: 'out', ts: new Date(Date.now() - 99 * 864e5).toISOString(), time: '16:00' };
  const now1 = { id: 'n1', workerId: 'w1', type: 'in', ts: new Date().toISOString(), time: '09:00', workerToken: 'tok-secret' };
  M.punchSave([old, mid, now1]);
  const stored = realParse(ls.getItem('punchLog'));
  assert.deepEqual(stored.map(x => x.id), ['n1'], 'the punches older than two months are trimmed on a write');
  assert.ok(!('workerToken' in stored[0]), "the link's token is not stored");
  parses = 0;
  assert.deepEqual(M.punchGet().map(x => x.id), ['n1']);
  assert.equal(parses, 0, 'a save keeps the parsed copy: the next read parses nothing');
  ls.full = true;
  const warn = console.warn; console.warn = () => {};  // the expected 'Punch log write failed'
  try {
    const n2 = { id: 'n2', workerId: 'w1', type: 'out', ts: new Date().toISOString(), time: '17:00', workerToken: 'tok-secret' };
    assert.doesNotThrow(() => M.punchSave(M.punchGet().concat([n2])));
    assert.deepEqual(M.punchGet().map(x => x.id), ['n1', 'n2'], 'a full storage keeps the log in memory for this visit');
    assert.ok(M.punchGet().every(x => !('workerToken' in x)));
    assert.deepEqual(realParse(ls.getItem('punchLog')).map(x => x.id), ['n1'], 'the stored copy is left as it was');
  } finally { ls.full = false; console.warn = warn; }
  M.punchSave(M.punchGet());
  assert.deepEqual(realParse(ls.getItem('punchLog')).map(x => x.id), ['n1', 'n2'], 'stored again once there is room');
  ls.removeItem('punchLog');
});

await run('readAll keeps the order, runs together, at most `limit` at a time, and rejects on a rejection', async () => {
  let inFlight = 0, most = 0;
  const fn = x => new Promise(r => { inFlight++; most = Math.max(most, inFlight); setTimeout(() => { inFlight--; r(x * 2); }, 20 - (x % 5) * 3); });
  const t0 = Date.now();
  const out = await M.readAll([...Array(50).keys()], fn, 20);
  assert.deepEqual(out, [...Array(50).keys()].map(x => x * 2));
  assert.equal(most, 20, 'at most 20 at a time, and 20 together');
  assert.ok(Date.now() - t0 < 50 * 20 / 2, 'not one after another');
  assert.deepEqual(await M.readAll([], fn), []);
  await assert.rejects(M.readAll([1, 2, 3], x => x === 2 ? Promise.reject(new Error('no')) : Promise.resolve(x)), /no/);
});

JSON.parse = realParse;
fs.rmSync(TMP, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
