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
const { FeedbackQueue, failureAction, drain, QUEUE_MAX, BATCH } = Q;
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

// ── an in-memory IndexedDB stand-in: keyPath rows; fail: every open (or, 'write', every put) fails ──
function fakeIDB() {
  const dbs = new Map();
  const req = fn => { const r = {}; setImmediate(() => { try { r.result = fn(); if (r.onsuccess) r.onsuccess(); } catch (e) { r.error = e; if (r.onerror) r.onerror(); } }); return r; };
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
          transaction(n) {
            return { objectStore() {
              const st = db.stores.get(n);
              return {
                put: v => { const c = structuredClone(v); return req(() => { if (self.fail === 'write') throw new Error('QuotaExceededError'); st.rows.set(c[st.keyPath], c); return c[st.keyPath]; }); },
                getAll: () => req(() => [...st.rows.entries()].sort((a, b) => a[0] - b[0]).map(e => structuredClone(e[1]))),
                delete: k => req(() => { if (self.fail === 'delete') throw new Error('refused'); st.rows.delete(k); }),
                clear: () => req(() => { st.rows.clear(); }),
              };
            } };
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

await run('failureAction: a refusal (4xx, not 408 / 429) drops the batch; no answer, 408, 429, 5xx keep it', async () => {
  for (const s of [400, 401, 403, 404, 413, 422]) assert.equal(failureAction(s), 'drop', String(s));
  for (const s of [undefined, NaN, 0, 200, 408, 429, 500, 502, 503]) assert.equal(failureAction(s), 'retry', String(s));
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

await run('no IndexedDB: the queue in memory, nothing thrown, the old key still moved', async () => {
  const old = legacy(JSON.stringify([ex(1)])), q = new FeedbackQueue({ run: null, legacy: old });
  assert.equal(q.inMemory, true);
  await q.add([ex(2), ex(3)]);
  assert.equal(ns(await q.all()), '1,2,3');
  assert.equal(old.raw, null);
  const s = server();
  assert.deepEqual(await drain(q, s.send), { sent: 3, dropped: 0, waiting: 0 });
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
  // a legacy queue that cannot be written to IndexedDB is still moved (to memory) and its key removed
  const f3 = fakeIDB(); f3.fail = 'write';
  const old3 = legacy(JSON.stringify([ex(7)])), q3 = onIdb(f3, old3);
  assert.equal(ns(await q3.all()), '7'); assert.equal(old3.raw, null);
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
