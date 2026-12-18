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
const stubBackend = {};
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

await run('the log revision moves on every save and every new parse, not on a read from memory', () => {
  setSession('t1');
  M.mgrSave([punch(1)]);
  const r0 = M.punchLogRev();
  M.mgrGet(); M.mgrGet();
  assert.equal(M.punchLogRev(), r0, 'reads from memory keep it');
  M.mgrSave(M.mgrGet().concat([punch(2)]));
  assert.ok(M.punchLogRev() > r0, 'a save moves it');
  const r1 = M.punchLogRev();
  ls.setItem('punchLog:t1', JSON.stringify([punch(3)]));
  M.mgrGet();
  assert.ok(M.punchLogRev() > r1, 'a change written by someone else (parsed again) moves it');
});

// ── C5 / tabs-4 / C11: the live punch listener ──
await run('a sync keeps a listener that runs (no new read), starts one after it stopped, and merges a burst of snapshots once', async () => {
  setSession('t1');
  ls.setItem('punchLog:t1', '[]');
  const calls = [];
  // the data layer keeps the first backend it is handed (one load per page): later checks add to this object
  globalThis.__fsBackendLoad = Promise.resolve(stubBackend);
  stubBackend.listenPunches = (t, onChange, since, onError) => { calls.push({ t, onChange, onError }); return Promise.resolve([punch('a')]); };
  let events = 0; M.onData('punches', () => { events++; });
  await M.syncPunchesFromGS();
  assert.equal(calls.length, 1);
  assert.deepEqual(M.mgrGet().map(e => e.id), ['a'], 'the first snapshot is the load');
  assert.ok(M.punchListenerLive());
  await M.syncPunchesFromGS(); await M.syncPunchesFromGS();
  assert.equal(calls.length, 1, "a refresh (Today's pull, a later load) keeps the running listener: no second read of the window");
  // a burst of later snapshots: one merge, one write of the cache, one event
  let writes = 0; const set = ls.setItem.bind(ls); ls.setItem = (k, v) => { if (k === 'punchLog:t1') writes++; return set(k, v); };
  events = 0;
  try {
    calls[0].onChange([punch('a'), punch('b')]);
    calls[0].onChange([punch('a'), punch('b'), punch('c')]);
    calls[0].onChange([punch('a'), punch('b'), punch('c'), punch('d')]);
    assert.equal(writes, 0, 'nothing written while the burst goes on');
    await new Promise(r => setTimeout(r, M.PUNCH_MERGE_MS + 50));
    assert.equal(writes, 1, 'one write for the burst');
    assert.equal(events, 1, 'one event for the burst');
    assert.deepEqual(M.mgrGet().map(e => e.id).sort(), ['a', 'b', 'c', 'd'], 'the newest snapshot merged');
  } finally { ls.setItem = set; }
  calls[0].onError(new Error('stopped'));
  assert.ok(!M.punchListenerLive(), 'a listener that stopped is not live');
  await M.syncPunchesFromGS();
  assert.equal(calls.length, 2, 'the next sync starts a new one');
  delete globalThis.__fsBackendLoad;
});

// An HR's worker listener reports changes against the load's reference copy and drops the snapshots that come before
// the load has set it: started with the load, a change made while the load is on its way would be lost for good. It
// starts only after the load (startWatchersWithLoad does not start it).
await run("an HR's worker listener starts only after the load is in", async () => {
  ls.setItem('schedMgr_session', JSON.stringify({ uid: 'h1', role: 'hr', tenantId: 't1', viewingTenantId: 't1' }));
  let release, workerWatch = 0;
  const loaded = new Promise(r => { release = r; });
  Object.assign(stubBackend, {
    currentUser: () => ({ uid: 'h1' }),
    loadSchedule: () => loaded,
    listenWorkers: () => { workerWatch++; return Promise.resolve(); },
    listenPendingHours: () => Promise.resolve(),
    scheduleBaseOf: () => null,
  });
  globalThis.__fsBackendLoad = Promise.resolve(stubBackend);
  const done = M.loadData();
  for (let i = 0; i < 5; i++) await new Promise(r => setTimeout(r, 0));
  assert.equal(workerWatch, 0, 'not started while the load is on its way');
  release({ workers: [{ id: 'w1', name: 'A' }], clients: [], suppliers: [], weekStart: null, savedAt: null });
  await done;
  for (let i = 0; i < 5; i++) await new Promise(r => setTimeout(r, 0));
  assert.equal(workerWatch, 1, 'started once the load is in');
  delete globalThis.__fsBackendLoad;
});

JSON.parse = realParse;

// ── C14: the Salary rows kept per data revision ──
const tr = (s, p) => (p ? s.replace(/\{(\w+)\}/g, (m, k) => (p[k] != null ? String(p[k]) : m)) : s);
const accLog = () => {
  const out = [], now = new Date(); now.setHours(12, 0, 0, 0);
  for (let d = 1; d <= 6; d++) for (const w of ['w1', 'w2', 'w3']) {
    const day = new Date(now.getFullYear(), now.getMonth(), Math.max(1, now.getDate() - d), 8, 0);
    const out_ = new Date(day.getTime() + (7 + d % 3) * 36e5);
    const hm = x => String(x.getHours()).padStart(2, '0') + ':' + String(x.getMinutes()).padStart(2, '0');
    out.push({ id: w + '-' + d + '-in', workerId: w, workerName: w.toUpperCase(), type: 'in', ts: day.toISOString(), time: hm(day), clientId: 'c1' });
    out.push({ id: w + '-' + d + '-out', workerId: w, workerName: w.toUpperCase(), type: 'out', ts: out_.toISOString(), time: hm(out_), clientId: 'c1' });
  }
  return out;
};
const accWorkers = [{ id: 'w1', name: 'W1', hourlyRate: 40, supplierId: 's1', hrId: 'h1' }, { id: 'w2', name: 'W2', payMode: 'daily', hourlyRate: 300 }, { id: 'w3', name: 'W3', hrId: 'h1' }, { id: 'w1', name: 'dup', hourlyRate: 1 }];
const accClients = [{ id: 'c1', name: 'Site', billRate: 60, defaultHourlyRate: 35 }];
const accSuppliers = [{ id: 's1', name: 'Sup', commission: [{ rate: 7 }] }];

await run("a supplier's commission rate changed on its record in place computes the payable again, in the same revision", () => {
  const sups = [{ id: 's1', name: 'Sup', commission: [{ rate: 7 }] }];
  const d = { log: accLog(), workers: accWorkers, clients: accClients, suppliers: sups, tr, rev: '9.9.en' };
  const a = M.salaryEntriesFor(d, 'month');
  sups[0].commission = [{ rate: 14 }];
  const b = M.salaryEntriesFor(d, 'month');
  assert.notEqual(b, a, 'not the kept rows');
  assert.equal(b.byWorker.w1.supCom, a.byWorker.w1.supCom * 2, 'the new rate counts');
});

await run('the Salary rows are computed once per revision and period, and again when the revision moves', () => {
  const log = accLog();
  const d = (rev) => ({ log, workers: accWorkers, clients: accClients, suppliers: accSuppliers, tr, rev });
  const a = M.salaryEntriesFor(d('1.1.en'), 'month');
  assert.equal(M.salaryEntriesFor(d('1.1.en'), 'month'), a, 'the same revision: the kept rows (another data object with the same lists)');
  const w = M.salaryEntriesFor(d('1.1.en'), 'week');
  assert.notEqual(w, a, 'another period: its own rows');
  assert.equal(M.salaryEntriesFor(d('1.1.en'), 'month'), a, 'both periods kept for the revision');
  const b = M.salaryEntriesFor(d('1.2.en'), 'month');
  assert.notEqual(b, a, 'a new revision computes again');
  assert.deepEqual(JSON.parse(JSON.stringify(b, (k, v) => (v instanceof Set ? [...v] : v))), JSON.parse(JSON.stringify(a, (k, v) => (v instanceof Set ? [...v] : v))), 'with the same figures');
  const other = { log: log.slice(), workers: accWorkers, clients: accClients, suppliers: accSuppliers, tr, rev: '1.2.en' };
  assert.notEqual(M.salaryEntriesFor(other, 'month'), b, 'the same revision over another log array computes again');
  const n1 = M.salaryEntriesFor({ ...d(undefined) }, 'month'), n2 = M.salaryEntriesFor({ ...d(undefined) }, 'month');
  assert.notEqual(n1, n2, 'no revision: never kept');
  assert.equal(n1.byWorker.w1.total, a.byWorker.w1.total, 'kept or not, the same pay');
  assert.ok(a.byWorker.w1.total > 0 && a.byWorker.w1.supCom > 0, 'the first worker with an id is the one priced (a Map keeps the first, as find did)');
});

await run('a shift still open counts up to now: the kept rows last only the minute', () => {
  const realNow = Date.now;
  try {
    const log = accLog(), d = { log, workers: accWorkers, clients: accClients, suppliers: accSuppliers, tr, rev: '9.9.en' };
    let t = realNow(); Date.now = () => t;
    const a = M.salaryEntriesFor(d, 'month');
    assert.equal(M.salaryEntriesFor(d, 'month'), a);
    t += 61e3;
    assert.notEqual(M.salaryEntriesFor(d, 'month'), a, 'a minute later: computed again');
  } finally { Date.now = realNow; }
});

await run("an approval's lines are kept per revision and equal to the lines computed afresh", () => {
  const log = accLog(), month = new Date().toISOString().slice(0, 7);
  const ym = (() => { const n = new Date(); return n.getFullYear() + '-' + String(n.getMonth() + 1).padStart(2, '0'); })();
  const docs = [{ id: 'a', kind: 'client', ownerId: 'c1', days: {} }, { id: 'b', kind: 'hr', ownerId: 'h1', days: {} }, { id: 'c', kind: 'hr', ownerId: 'h1', ownOnly: false, days: {} }, { id: 'd', kind: 'supplier', ownerId: 's1', days: {} }];
  const kept = { log, workers: accWorkers, clients: accClients, suppliers: accSuppliers, tr, rev: '5.5.en' };
  for (const doc of docs) {
    const fresh = M.hourDayLines({ ...kept, rev: undefined }, doc, ym);
    const a = M.hourDayLines(kept, doc, ym);
    assert.deepEqual(a, fresh, doc.id + ': the same lines');
    assert.equal(M.hourDayLines(kept, doc, ym), a, doc.id + ': kept');
  }
  assert.ok(Object.keys(M.hourDayLines(kept, docs[1], ym)).every(k => !k.startsWith('w2|')), "an own-workers HR's lines hold only its workers");
  assert.ok(Object.keys(M.hourDayLines(kept, docs[2], ym)).some(k => k.startsWith('w2|')), 'an HR with every worker sees them all');
  void month;
});

// ── admin-tab-11: the punch log's day text and By Client, by hand ──
await run('dd/mm/yyyy by hand is exactly what en-GB toLocaleDateString writes', () => {
  let t = Date.UTC(2019, 0, 1);
  for (let i = 0; i < 3000; i++, t += 0.9 * 864e5 + 3271e3) {
    const d = new Date(t);
    assert.equal(M.ddmmyyyy(d), d.toLocaleDateString('en-GB'), d.toISOString());
  }
  assert.equal(M.ddmmyyyy(new Date('nope')), new Date('nope').toLocaleDateString('en-GB'));
});

await run('By Client grouped once by worker: the same model as the scan per client', () => {
  const oldTs = e => new Date(e.ts).getTime();
  const oldLatest = list => (list.length ? list.reduce((a, b) => (oldTs(b) > oldTs(a) ? b : a)) : null);
  const oldByClient = (log, clients, workers, now) => {
    const t = now.toDateString();
    return clients.map(c => {
      const assigned = workers.filter(w => (w.clientIds || []).includes(c.id));
      const ids = new Set(assigned.map(w => w.id));
      const clientLog = log.filter(e => ids.has(e.workerId)).sort((a, b) => oldTs(b) - oldTs(a));
      const rows = assigned.map(w => {
        const wLog = clientLog.filter(e => e.workerId === w.id);
        const last = oldLatest(wLog.filter(e => new Date(e.ts).toDateString() === t));
        return { w, log: wLog, last, inNow: last?.type === 'in' };
      });
      return { c, rows, total: clientLog.length, present: rows.filter(r => r.inNow).length };
    });
  };
  const now = new Date(); now.setHours(15, 0, 0, 0);
  const log = [];
  let seed = 7; const rnd = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  for (let i = 0; i < 400; i++) {
    const ts = new Date(now.getTime() - Math.floor(rnd() * 5 * 864e5 / 6e5) * 6e5);
    log.push({ id: 'p' + i, workerId: 'w' + Math.floor(rnd() * 8), type: rnd() < 0.5 ? 'in' : 'out', ts: ts.toISOString() });
  }
  const workers = [...Array(8).keys()].map(i => ({ id: 'w' + i, name: 'W' + i, clientIds: i % 3 ? ['c1'] : ['c1', 'c2'] })).concat([{ id: 'w1', name: 'again', clientIds: ['c2'] }]);
  const clients = [{ id: 'c1', name: 'A' }, { id: 'c2', name: 'B' }, { id: 'c3', name: 'C' }];
  assert.deepEqual(M.byClient(log, clients, workers, now), oldByClient(log, clients, workers, now));
  const f = M.logFigures(log, now);
  assert.equal(f.today, log.filter(e => new Date(e.ts).toDateString() === now.toDateString()).length);
  const day = M.dayOf(log[5]);
  assert.deepEqual(M.filterLog(log, { worker: '', client: '', date: day, type: '' }, workers).map(e => e.id),
    log.filter(e => new Date(e.ts).toLocaleDateString('en-GB') === day).sort((a, b) => oldTs(b) - oldTs(a)).map(e => e.id));
});

// ── save-backend-8: the save base's signature in one walk ──
await run("sigPlain is sig(plain(x)) byte for byte, so the kept bases' hashes do not change", () => {
  const cases = [
    { id: 'w1', name: 'א', n: 1.5, z: -0, big: 1e21, small: 1e-7, nan: NaN, inf: -Infinity, u: undefined, f() {}, t: true, nul: null,
      arr: [1, undefined, null, () => 1, 'x', [], {}, [undefined]], when: new Date(Date.UTC(2026, 11, 18)), nested: { b: 2, a: { d: undefined, c: [3] } }, '10': 'num key', 'Ä': 'ü' },
    { id: 7, holes: [, 1, , 2], emptyObj: {}, deep: { x: { y: { z: [{ k: 'v', u: undefined }] } } } }, // eslint-disable-line no-sparse-arrays
    { id: 'x', map: new Map([[1, 2]]), s: 'quote " and \\ and \n' },
  ];
  let seed = 3; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const val = depth => {
    const r = rnd();
    if (depth > 3 || r < 0.3) return [1, 0.1, -3, 'a', '', true, false, null, undefined, NaN, 'שלום'][Math.floor(rnd() * 11)];
    if (r < 0.6) return [...Array(Math.floor(rnd() * 4)).keys()].map(() => val(depth + 1));
    const o = {}; for (let i = 0; i < Math.floor(rnd() * 5); i++) o[['b', 'a', 'id', 'Z', '2', 'k' + i][Math.floor(rnd() * 6)]] = val(depth + 1);
    return o;
  };
  for (let i = 0; i < 300; i++) cases.push({ id: 'r' + i, v: val(0), w: val(0) });
  for (const c of cases) {
    assert.equal(M.sigPlain(c), M.sig(M.plain(c)), JSON.stringify(c));
  }
  assert.equal(typeof M.itemHash(cases[0]), 'string');
});

fs.rmSync(TMP, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
