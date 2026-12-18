// The scan window's batches kept on the phone (src/scan/store.ts, docs/scan.md → The scan window → Batches): bundled
// in memory with Vite and run in node on an in-memory IndexedDB stand-in (versions and upgrades, several stores per
// transaction, a commit that can fail):
//  - one row per page: a change writes only the pages that changed and drops the ones gone; the batches come back
//    in their order, grouped as kept;
//  - one connection for every load and save;
//  - another owner's (another login or firm) or older than 3 minutes: not given back, and cleared;
//  - the version 1 store (the whole list in one row) dropped on the upgrade;
//  - no IndexedDB, or a write the quota refuses: nothing thrown (the next save writes everything again).
//
//   node tests/scan/store.test.mjs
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
  configFile: false, root: ROOT, logLevel: 'silent', publicDir: false,
  build: { write: false, minify: false, emptyOutDir: false, target: 'es2022',
    lib: { entry: path.join(ROOT, 'src/scan/store.ts'), formats: ['es'], fileName: () => 'store.js' } },
});
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'scan-store-'));
fs.writeFileSync(path.join(TMP, 'store.js'), (Array.isArray(res) ? res : [res]).flatMap(r => r.output)[0].code);
const { batchStore } = await import(pathToFileURL(path.join(TMP, 'store.js')).href);

// ── an in-memory IndexedDB: databases with a version, stores (keyPath or a key per put), transactions over several
// stores committed once their requests are done (fail = 'commit': aborted, nothing kept) ──
function fakeIDB() {
  const dbs = new Map();
  const self = {
    dbs, fail: null, opens: 0, puts: [], deletes: [],
    rows(store) { const db = dbs.get('scanner'); return db && db.stores.has(store) ? [...db.stores.get(store).rows.values()] : []; },
    open(name, version) {
      const r = {}; self.opens++;
      setImmediate(() => {
        let db = dbs.get(name);
        if (!db) { db = { version: 0, stores: new Map() }; dbs.set(name, db); }
        const handle = {
          get objectStoreNames() { return [...db.stores.keys()]; },
          createObjectStore(n, o) { db.stores.set(n, { keyPath: o && o.keyPath, rows: new Map() }); },
          deleteObjectStore(n) { db.stores.delete(n); },
          transaction(names, mode) {
            const list = Array.isArray(names) ? names : [names], work = new Map(list.map(n => [n, new Map(db.stores.get(n).rows)])), tx = { error: null };
            let pending = 0;
            const end = () => setImmediate(() => {
              if (self.fail === 'commit' && mode === 'readwrite') { tx.error = Object.assign(new Error('QuotaExceededError'), { name: 'QuotaExceededError' }); if (tx.onabort) tx.onabort(); return; }
              for (const [n, m] of work) db.stores.get(n).rows = m;
              if (tx.oncomplete) tx.oncomplete();
            });
            const req = fn => { const q = {}; pending++; setImmediate(() => { q.result = fn(); if (q.onsuccess) q.onsuccess(); if (--pending === 0) end(); }); return q; };
            tx.objectStore = n => {
              const st = db.stores.get(n), w = work.get(n);
              return {
                put: (v, k) => { const c = structuredClone(v), key = st.keyPath ? c[st.keyPath] : k; if (n === 'pages') self.puts.push(key); return req(() => { w.set(key, c); return key; }); },
                get: k => req(() => structuredClone(w.get(k))),
                getAll: () => req(() => [...w.values()].map(v => structuredClone(v))),
                delete: k => { if (n === 'pages') self.deletes.push(k); return req(() => { w.delete(k); }); },
                clear: () => req(() => { w.clear(); }),
              };
            };
            if (!list.length) setImmediate(end);
            return tx;
          },
          close() {},
        };
        r.result = handle;
        if (db.version < version) { db.version = version; if (r.onupgradeneeded) r.onupgradeneeded(); }
        if (r.onsuccess) r.onsuccess();
      });
      return r;
    },
  };
  return self;
}

const page = (id, extra = {}) => ({ id, b64: 'B64-' + id, mediaType: 'image/jpeg', turn: -1, blurry: false, ...extra });
const batches = pages => [{ key: 's1', source: 'camera', pages: pages.slice(0, 2) }, { key: 'f1', source: 'file', pages: pages.slice(2) }];
const shape = bs => bs && bs.map(b => b.key + ':' + b.source + '[' + b.pages.map(p => p.id + (p.kind ? '=' + p.kind : '')).join(',') + ']').join(' ');

await run('one row per page: a change writes only the pages that changed, a page gone is dropped; one connection', async () => {
  const idb = fakeIDB(), st = batchStore(idb);
  const ps = [page('a'), page('b'), page('c')];
  await st.save(batches(ps), 'me|firm');
  assert.deepEqual(idb.puts, ['a', 'b', 'c'], 'the first save writes every page');
  assert.equal(shape(await st.load('me|firm')), 's1:camera[a,b] f1:file[c]');
  // the same pages again (new objects, the same pictures): nothing written but the time
  idb.puts.length = 0;
  await st.save(batches(ps.map(p => ({ ...p }))), 'me|firm');
  assert.deepEqual(idb.puts, []);
  // a type picked on b, a page d added
  await st.save(batches([ps[0], { ...ps[1], kind: 'sefach', picked: true }, ps[2], page('d')]), 'me|firm');
  assert.deepEqual(idb.puts, ['b', 'd']);
  // a page deleted
  await st.save(batches([ps[0], { ...ps[1], kind: 'sefach', picked: true }, page('d')]), 'me|firm');
  assert.deepEqual(idb.deletes, ['c']);
  assert.equal(shape(await st.load('me|firm')), 's1:camera[a,b=sefach] f1:file[d]');
  assert.equal(idb.opens, 1, 'one connection for every load and save');
  // cleared
  await st.clear();
  assert.equal(await st.load('me|firm'), null);
  assert.equal(idb.rows('pages').length + idb.rows('meta').length, 0);
});

await run('another owner\'s or older than 3 minutes: not given back, and cleared', async () => {
  let t = 1000;
  const idb = fakeIDB(), st = batchStore(idb, () => t);
  await st.save(batches([page('a'), page('b')]), 'me|firm');
  assert.equal(await st.load('other|firm'), null);
  assert.equal(idb.rows('pages').length, 0, 'another owner\'s cleared');
  await st.save(batches([page('a')]), 'me|firm');
  assert.deepEqual(idb.rows('pages').map(r => r.id), ['a'], 'written afresh after the clear');
  t += 3 * 60 * 1000 + 1;
  assert.equal(await st.load('me|firm'), null);
  assert.equal(idb.rows('pages').length, 0, 'an old one cleared');
  // a save refreshes the time of every page, though it writes none
  t = 5000; await st.save(batches([page('a')]), 'me|firm');
  t += 2 * 60 * 1000; await st.save(batches([page('a')]), 'me|firm');
  t += 2 * 60 * 1000;
  assert.equal(shape(await st.load('me|firm')), 's1:camera[a]');
});

await run('a new page\'s life writes afresh (rows kept from before dropped); the version 1 store is dropped on the upgrade', async () => {
  const idb = fakeIDB();
  // version 1: the whole list in one row
  await new Promise(res => { const r = idb.open('scanner', 1); r.onupgradeneeded = () => r.result.createObjectStore('batches'); r.onsuccess = res; });
  idb.dbs.get('scanner').stores.get('batches').rows.set('current', { at: Date.now(), owner: 'me|firm', batches: [] });
  const st = batchStore(idb);
  assert.equal(await st.load('me|firm'), null);
  assert.deepEqual([...idb.dbs.get('scanner').stores.keys()].sort(), ['meta', 'pages']);
  await st.save(batches([page('a'), page('b'), page('c')]), 'me|firm');
  const again = batchStore(idb);  // the page reloaded
  await again.save(batches([page('a')]), 'me|firm');
  assert.deepEqual(idb.rows('pages').map(r => r.id), ['a'], 'the pages of before not in the list dropped');
});

await run('no IndexedDB, or a write the quota refuses: nothing thrown; the next save writes everything again', async () => {
  const none = batchStore(null);
  assert.equal(await none.load('me'), null);
  await none.save(batches([page('a')]), 'me');
  await none.clear();
  const idb = fakeIDB(), st = batchStore(idb);
  idb.fail = 'commit';
  await st.save(batches([page('a'), page('b')]), 'me');
  idb.fail = null;
  assert.equal(await st.load('me'), null);
  idb.puts.length = 0;
  await st.save(batches([page('a'), page('b')]), 'me');
  assert.deepEqual(idb.puts, ['a', 'b']);
  assert.equal(shape(await st.load('me')), 's1:camera[a,b]');
});

console.log(`scan batches kept on the phone: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
