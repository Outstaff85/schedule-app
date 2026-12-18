// The scan window's page examples' queue (src/scan/feedback-queue.ts, docs/scan.md → Training examples): bundled in
// memory with Vite and run in node on an in-memory IndexedDB stand-in (keyPath rows, getAll / put / delete / clear,
// a failure on demand) and with no IndexedDB at all:
//  - failureAction: a refusal (4xx but 408 / 429) drops the batch; no answer, 408, 429 and 5xx keep it for later;
//  - the queue in IndexedDB, the oldest first, at most QUEUE_MAX (the oldest go);
//  - the old localStorage queue ('scanFeedbackQueue') moved in on the first use, before the new examples, its key
//    removed; an unreadable one only removed;
//  - no IndexedDB, or one that fails: the queue in memory, nothing thrown, the old key still moved;
//  - drain: BATCH at a time; a refused batch is dropped and the ones behind it go in the same round; a batch with no
//    answer or a 5xx stops the round and stays at the head; a delete that fails never loops; examples added while a
//    round is under way are kept; clear empties it and the old key.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'vite';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
let failed = 0, passed = 0;
async function run(label, fn) {
  try { const r = await fn(); passed++; console.log(`PASS ${label}${r ? ' — ' + r : ''}`); }
  catch (e) { failed++; console.log((process.env.GITHUB_ACTIONS ? '::error::' : '') + `FAIL ${label}: ${String(e && e.stack || e).split('\n').slice(0, 12).join(' | ')}`); }
}

const res = await build({
  configFile: false, root: ROOT, logLevel: 'silent', publicDir: false, define: { 'process.env.NODE_ENV': '"production"' },
  resolve: { alias: { '@': path.join(ROOT, 'src') } },
  build: { write: false, minify: false, emptyOutDir: false, target: 'es2022',
    lib: { entry: path.join(ROOT, 'src/scan/feedback-queue.ts'), formats: ['es'], fileName: () => 'queue.js' } },
});
const outputs = (Array.isArray(res) ? res : [res]).flatMap(r => r.output);
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'scan-feedback-'));
for (const o of outputs) { const f = path.join(TMP, o.fileName); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, o.type === 'chunk' ? o.code : o.source); }
const Q = await import(pathToFileURL(path.join(TMP, 'queue.js')).href);
const { FeedbackQueue, failureAction, drain, pump, QUEUE_MAX, BATCH } = Q;
const { busyRetryMs, DOC_TRIES } = Q;
const { idbStore } = await buildStore();

/** store.ts alone, for its idbStore (the queue's IndexedDB wrapper). */
async function buildStore() {
  const r = await build({
    configFile: false, root: ROOT, logLevel: 'silent', publicDir: false,
    build: { write: false, minify: false, emptyOutDir: false, target: 'es2022',
      lib: { entry: path.join(ROOT, 'src/scan/store.ts'), formats: ['es'], fileName: () => 'store.js' } },
  });
  const o = (Array.isArray(r) ? r : [r]).flatMap(x => x.output)[0];
  fs.writeFileSync(path.join(TMP, 'store.js'), o.code);
  return import(pathToFileURL(path.join(TMP, 'store.js')).href);
}

// ── an in-memory IndexedDB stand-in: keyPath rows, a transaction that commits (oncomplete) once its requests are done;
// fail: 'open' (blocked), 'write' (a put's request fails), 'commit' (the quota refused at the commit: the requests
// succeed, the transaction aborts, nothing kept), 'delete' ──
function fakeIDB() {
  const dbs = new Map();
  const self = {
    dbs, fail: null, opens: 0,
    rows(name, store) { const db = dbs.get(name); return db ? [...db.stores.get(store).rows.values()] : []; },
    open(name, version) {
      const r = {}; self.opens++;
      assert.equal(version, 1);
      setImmediate(() => {
        if (self.fail === 'open') { r.error = new Error('blocked'); if (r.onerror) r.onerror(); return; }
        let db = dbs.get(name); const fresh = !db;
        if (!db) { db = { stores: new Map() }; dbs.set(name, db); }
        r.result = {
          createObjectStore(n, o) { db.stores.set(n, { keyPath: o && o.keyPath, rows: new Map() }); },
          transaction(n, mode) {
            const st = db.stores.get(n), work = new Map(st.rows), tx = { error: null };
            let pending = 0, failed = false;
            const end = () => setImmediate(() => {
              if (failed || (self.fail === 'commit' && mode === 'readwrite')) {
                tx.error = tx.error || Object.assign(new Error('QuotaExceededError'), { name: 'QuotaExceededError' });
                if (tx.onabort) tx.onabort();
              } else { st.rows = work; if (tx.oncomplete) tx.oncomplete(); }
            });
            const req = fn => {
              const q = {}; pending++;
              setImmediate(() => {
                try { q.result = fn(); if (q.onsuccess) q.onsuccess(); }
                catch (e) { q.error = e; failed = true; tx.error = e; if (q.onerror) q.onerror(); }
                if (--pending === 0) end();
              });
              return q;
            };
            tx.objectStore = () => ({
              put: (v, k) => { const c = structuredClone(v), key = st.keyPath ? c[st.keyPath] : k; return req(() => { if (self.fail === 'write') throw new Error('QuotaExceededError'); work.set(key, c); return key; }); },
              get: k => req(() => structuredClone(work.get(k))),
              getAll: () => req(() => [...work.entries()].sort((a, b) => a[0] - b[0]).map(e => structuredClone(e[1]))),
              delete: k => req(() => { if (self.fail === 'delete') throw new Error('refused'); work.delete(k); }),
              clear: () => req(() => { work.clear(); }),
            });
            return tx;
          },
          close() {},
        };
        if (fresh && r.onupgradeneeded) r.onupgradeneeded();
        if (r.onsuccess) r.onsuccess();
      });
      return r;
    },
  };
  return self;
}
/** The old localStorage queue's stand-in. */
function legacy(raw = null) {
  const l = { raw, removed: 0, read: () => l.raw, remove: () => { l.raw = null; l.removed++; } };
  return l;
}
const ex = n => ({ source: 'page', doctypeModel: 'passport', doctypeFixed: 'passport', doctypeBy: 'haiku', n });
const ns = rows => rows.map(r => r.ex.n).join();
const onIdb = (idb, old = legacy(), max) => new FeedbackQueue({ run: idbStore('scanFeedback', 'examples', 'id', idb), legacy: old }, max);
/** A server stand-in: answer(batch) → nothing (ok) or an error to throw. */
function server(answer = () => null) {
  const s = { calls: [] };
  s.send = async batch => { s.calls.push(batch.map(e => e.n)); const e = answer(batch); if (e) throw e; };
  return s;
}
const http = status => Object.assign(new Error('HTTP ' + status), { status });

await run('busyRetryMs: a full document is sent again only after a 429, with its retryAfter, at most DOC_TRIES tries', async () => {
  const busy = (retryAfter) => Object.assign(new Error('busy'), { status: 429, retryAfter });
  assert.equal(busyRetryMs(busy(5), 1), 5000);
  assert.equal(busyRetryMs(busy(5), 2), 10000);           // longer each time
  assert.equal(busyRetryMs(busy(undefined), 1), 5000);    // no retryAfter: 5 s
  assert.equal(busyRetryMs(busy(50), 3), 60000);          // at most 60 s
  assert.equal(busyRetryMs(busy(5), DOC_TRIES), null);    // the last try made
  for (const s of [undefined, 400, 401, 413, 500, 503]) assert.equal(busyRetryMs(Object.assign(new Error('x'), { status: s }), 1), null, String(s));
  assert.equal(busyRetryMs(null, 1), null);
});
await run('failureAction: a refusal (4xx, not 401 / 408 / 429) drops the batch; no answer, 401, 408, 429, 5xx keep it', async () => {
  for (const s of [400, 403, 404, 413, 422]) assert.equal(failureAction(s), 'drop', String(s));
  // 401: the gate's passing token failure (gate.claims_of) — kept
  for (const s of [undefined, NaN, 0, 200, 401, 408, 429, 500, 502, 503]) assert.equal(failureAction(s), 'retry', String(s));
  assert.equal(Q.statusOf(http(400)), 400);
  assert.equal(Q.statusOf(new TypeError('Failed to fetch')), undefined);
  assert.equal(Q.statusOf(null), undefined);
});

await run('IndexedDB: the oldest first, at most QUEUE_MAX (the oldest go), one row per example', async () => {
  const idb = fakeIDB(), q = onIdb(idb);
  await q.add([ex(1), ex(2), ex(3)]);
  assert.equal(ns(await q.all()), '1,2,3');
  assert.equal(q.inMemory, false);
  assert.equal(idb.rows('scanFeedback', 'examples').length, 3);
  await q.add(Array.from({ length: QUEUE_MAX + 5 }, (_, i) => ex(100 + i)));
  const all = await q.all();
  assert.equal(all.length, QUEUE_MAX);
  assert.equal(all[0].ex.n, 105);
  assert.equal(all.at(-1).ex.n, 100 + QUEUE_MAX + 4);
  // a new page of the app reads the same queue
  assert.equal((await onIdb(idb).all()).length, QUEUE_MAX);
  return `max ${QUEUE_MAX}`;
});

await run('the old localStorage queue is moved in on the first use, before the new examples, and its key removed', async () => {
  const idb = fakeIDB(), old = legacy(JSON.stringify([ex(1), ex(2)])), q = onIdb(idb, old);
  await q.add([ex(3)]);
  assert.equal(ns(await q.all()), '1,2,3');
  assert.equal(old.raw, null); assert.equal(old.removed, 1);
  assert.equal(idb.rows('scanFeedback', 'examples').length, 3);
  // an unreadable one is only removed
  const bad = legacy('{not json'), q2 = onIdb(fakeIDB(), bad);
  assert.equal((await q2.all()).length, 0);
  assert.equal(bad.raw, null);
  // over QUEUE_MAX: its newest kept
  const big = legacy(JSON.stringify(Array.from({ length: QUEUE_MAX + 3 }, (_, i) => ex(i)))), q3 = onIdb(fakeIDB(), big);
  const all = await q3.all();
  assert.equal(all.length, QUEUE_MAX); assert.equal(all[0].ex.n, 3);
});

await run('no IndexedDB: the queue in memory, nothing thrown, the old key left untouched for a page with IndexedDB', async () => {
  const raw = JSON.stringify([ex(1)]), old = legacy(raw), q = new FeedbackQueue({ run: null, legacy: old });
  assert.equal(q.inMemory, true);
  await q.add([ex(2), ex(3)]);
  assert.equal(ns(await q.all()), '2,3');
  assert.equal(old.raw, raw); assert.equal(old.removed, 0);
  const s = server();
  assert.deepEqual(await drain(q, s.send), { sent: 2, dropped: 0, waiting: 0 });
  // a later page with IndexedDB moves it
  const q2 = onIdb(fakeIDB(), old);
  assert.equal(ns(await q2.all()), '1'); assert.equal(old.raw, null);
  assert.equal((await q.all()).length, 0);
});

await run('IndexedDB that fails (blocked, or full on write): the queue goes to memory, no example lost, nothing thrown', async () => {
  const blocked = fakeIDB(); blocked.fail = 'open';
  const q = onIdb(blocked);
  await q.add([ex(1), ex(2)]);
  assert.equal(ns(await q.all()), '1,2'); assert.equal(q.inMemory, true);
  const full = fakeIDB(), old = legacy(JSON.stringify([ex(0)])), q2 = onIdb(full, old);
  await q2.add([ex(1)]);                // works
  full.fail = 'write';
  await q2.add([ex(2), ex(3)]);         // refused: memory from now on
  assert.equal(q2.inMemory, true);
  assert.ok(ns(await q2.all()).endsWith('2,3'));
  assert.equal(old.raw, null);
  // a legacy queue that IndexedDB does not keep stays in localStorage (removed only after a committed write)
  for (const fail of ['write', 'commit']) {
    const f3 = fakeIDB(); f3.fail = fail;
    const raw = JSON.stringify([ex(7)]), old3 = legacy(raw), q3 = onIdb(f3, old3);
    await q3.add([ex(8)]);
    assert.equal(ns(await q3.all()), '8', fail); assert.equal(q3.inMemory, true, fail);
    assert.equal(old3.raw, raw, fail); assert.equal(old3.removed, 0, fail);
    assert.equal(f3.rows('scanFeedback', 'examples').length, 0, fail);
  }
});

await run('the quota refused at the commit (the requests succeeded, the transaction aborts): the queue goes to memory', async () => {
  const idb = fakeIDB(), q = onIdb(idb);
  await q.add([ex(1)]);
  assert.equal(q.inMemory, false);
  idb.fail = 'commit';
  await q.add([ex(2), ex(3)]);
  assert.equal(q.inMemory, true);
  assert.equal(ns(await q.all()), '2,3');
  // nothing half-written in IndexedDB: only the first, committed example is there
  assert.deepEqual(idb.rows('scanFeedback', 'examples').map(r => r.ex.n), [1]);
});

await run('drain: BATCH at a time, each sent batch removed', async () => {
  const q = onIdb(fakeIDB()), s = server();
  await q.add(Array.from({ length: 25 }, (_, i) => ex(i)));
  const r = await drain(q, s.send);
  assert.deepEqual(r, { sent: 25, dropped: 0, waiting: 0 });
  assert.deepEqual(s.calls.map(c => c.length), [BATCH, BATCH, 5]);
  assert.equal(s.calls[0][0], 0);
  assert.equal((await q.all()).length, 0);
});

await run('drain: a batch the server refuses (4xx) is dropped and the ones behind it go in the same round', async () => {
  const q = onIdb(fakeIDB());
  await q.add(Array.from({ length: 15 }, (_, i) => ex(i)));
  const s = server(batch => (batch[0].n === 0 ? http(400) : null));
  const r = await drain(q, s.send);
  assert.deepEqual(r, { sent: 5, dropped: 10, waiting: 0 });
  assert.equal((await q.all()).length, 0);
  // a refused batch never stands at the head: the next new examples go at once
  await q.add([ex(50)]);
  const s2 = server();
  await drain(q, s2.send);
  assert.deepEqual(s2.calls, [[50]]);
});

await run('drain: no answer, 408 / 429 or a server error (5xx) stops the round and keeps the batch at the head', async () => {
  for (const err of [new TypeError('Failed to fetch'), http(503), http(500), http(429), http(408)]) {
    const q = onIdb(fakeIDB());
    await q.add(Array.from({ length: 12 }, (_, i) => ex(i)));
    const s = server(() => err);
    const r = await drain(q, s.send);
    assert.deepEqual(r, { sent: 0, dropped: 0, waiting: 12 }, String(err.status));
    assert.equal(s.calls.length, 1);
    assert.equal(ns(await q.all()).split(',')[0], '0');
    // back online: everything goes, the oldest first
    const ok = server();
    await drain(q, ok.send);
    assert.deepEqual(ok.calls.map(c => c[0]), [0, 10]);
    assert.equal((await q.all()).length, 0);
  }
});

await run('drain: a delete that fails never loops (each row tried once a round)', async () => {
  const idb = fakeIDB(), q = onIdb(idb);
  await q.add(Array.from({ length: 12 }, (_, i) => ex(i)));
  idb.fail = 'delete';
  const s = server();
  const r = await drain(q, s.send);
  assert.equal(r.sent, 12);
  assert.equal(s.calls.length, 2);
});

await run('examples added while a round is under way are kept and sent', async () => {
  const q = onIdb(fakeIDB());
  await q.add([ex(1), ex(2)]);
  let added = false;
  const s = server();
  const send = async batch => { if (!added) { added = true; await q.add([ex(3)]); } return s.send(batch); };
  await drain(q, send);
  assert.deepEqual(s.calls, [[1, 2], [3]]);
  assert.equal((await q.all()).length, 0);
});

await run('pump: with no signed-in token nothing is sent and the queue stays whole; one round at a time; idle', async () => {
  const q = onIdb(fakeIDB());
  await q.add([ex(1), ex(2)]);
  const s = server();
  await pump(q, async () => null, s.send);
  assert.equal(s.calls.length, 0);
  assert.equal(ns(await q.all()), '1,2');
  // a token: sent; a second call during the round only waits for it
  let release; const gate = new Promise(r => { release = r; });
  const slow = async batch => { await gate; return s.send(batch); };
  const a = pump(q, async () => 'tok', slow), b = pump(q, async () => 'tok', slow);
  let idle = false; const w = q.idle().then(() => { idle = true; });
  await new Promise(r => setTimeout(r, 20));
  assert.equal(idle, false);
  release(); await Promise.all([a, b, w]);
  assert.equal(idle, true);
  assert.deepEqual(s.calls, [[1, 2]]);
  assert.equal((await q.all()).length, 0);
  // a token check that throws (the backend did not load): kept, nothing thrown
  await q.add([ex(3)]);
  await pump(q, async () => { throw new Error('offline'); }, s.send);
  assert.equal(ns(await q.all()), '3');
});

await run("idbStore (the batches' wrapper too): resolved on the commit, rejected when the transaction aborts", async () => {
  // keyPath rows (the queue)
  const fake = fakeIDB(), runK = idbStore('k', 'rows', 'id', fake);
  assert.equal(await runK('readwrite', s => s.put({ id: 1, v: 'a' })), 1);
  assert.deepEqual(await runK('readonly', s => s.getAll()), [{ id: 1, v: 'a' }]);
  fake.fail = 'commit';
  await assert.rejects(runK('readwrite', s => s.put({ id: 2, v: 'b' })), /Quota/);
  fake.fail = null;
  assert.deepEqual(await runK('readonly', s => s.getAll()), [{ id: 1, v: 'a' }]);
  // a key given with each put (the batches: 'scanner' / 'batches', key 'current')
  const b = fakeIDB(), runB = idbStore('scanner', 'batches', undefined, b);
  await runB('readwrite', s => s.put({ at: 1, batches: [1] }, 'current'));
  assert.deepEqual(await runB('readonly', s => s.get('current')), { at: 1, batches: [1] });
  b.fail = 'commit';
  await assert.rejects(runB('readwrite', s => s.put({ at: 2, batches: [2] }, 'current')), /Quota/);
  b.fail = null;
  assert.deepEqual(await runB('readonly', s => s.get('current')), { at: 1, batches: [1] });
  await assert.rejects(idbStore('x', 'y', 'id', null)('readonly', s => s.getAll()), /no IndexedDB/);
});

await run('clear empties the queue (IndexedDB and memory) and removes the old key', async () => {
  const old = legacy(JSON.stringify([ex(1)])), q = onIdb(fakeIDB(), old);
  await q.add([ex(2)]);
  old.raw = '[]';
  await q.clear();
  assert.equal(old.raw, null);
  assert.equal((await q.all()).length, 0);
  const m = new FeedbackQueue({ run: null, legacy: null });
  await m.add([ex(1)]); await m.clear();
  assert.equal((await m.all()).length, 0);
});

fs.rmSync(TMP, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
