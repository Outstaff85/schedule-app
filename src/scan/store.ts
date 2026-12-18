// The scan window's batches kept on this phone (IndexedDB) until Done has read them, for 3 minutes at most
// (owner, 2026-10-20 — as long as the scan session stays, keep.ts):
// a window closed by mistake, or a page the phone reloaded, opens again with them (docs/scan.md →
// The scan window → Batches). Only on this device; nothing here goes to a server. They carry their owner (the
// login and the firm, given by the window): another login's or another firm's are never given back — and
// sign-out (purgeDeviceData) clears them.
// One row per page (store 'pages', by the page's id: its batch, its place in the strip and the page) and one row of
// when they were last kept and whose (store 'meta', key 'current'): a change writes only the pages that changed (a
// new one, a type picked) and drops the ones gone, on one connection kept open — not every page's picture again
// (version 1 kept the whole list in one row, rewritten on every change; its store is dropped on the upgrade).
const DB = 'scanner', VERSION = 2, PAGES = 'pages', META = 'meta', KEY = 'current', KEEP_MS = 3 * 60 * 1000;

/** A run of one request in an object store of an IndexedDB database (version 1, the store made on its first open), the
 *  database closed after it: resolved with the request's result once its transaction commits, rejected when it aborts
 *  (a quota refused at the commit) or there is no IndexedDB here (a private window, blocked storage). */
export type IdbRun = <T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>) => Promise<T>;
/** The IndexedDB wrapper of the page examples' queue (feedback-queue.ts; the batches below keep their own connection
 *  open, batchStore). keyPath: the rows' own key (none: a key given with each put); idb: the factory (the browser's
 *  by default — the node checks give a stand-in). */
export function idbStore(name: string, store: string, keyPath?: string, idb?: IDBFactory | null): IdbRun {
  const factory = (): IDBFactory => {
    let f = idb;
    if (f === undefined) { try { f = (globalThis as { indexedDB?: IDBFactory }).indexedDB || null; } catch { f = null; } }
    if (!f) throw new Error('no IndexedDB');
    return f;
  };
  const db = (): Promise<IDBDatabase> => new Promise((resolve, reject) => {
    const r = factory().open(name, 1);
    r.onupgradeneeded = () => { r.result.createObjectStore(store, keyPath ? { keyPath } : undefined); };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
  return async <T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> => {
    const d = await db();
    try {
      // settled by the transaction, not the request: a write the quota refuses fails at the commit (abort)
      return await new Promise<T>((resolve, reject) => {
        const tx = d.transaction(store, mode), req = fn(tx.objectStore(store));
        tx.oncomplete = () => resolve(req.result);
        tx.onabort = () => reject(tx.error || req.error || new Error('IndexedDB transaction aborted'));
        tx.onerror = () => reject(tx.error || req.error);
      });
    } finally { d.close(); }
  };
}

/** A batch as the scan window keeps it: its key, where its pages came from and the pages (each with its id). */
export type KeptBatch<P extends { id: string }> = { key: string; source: string; pages: P[] };
type PageRow = { id: string; n: number; batch: string; source: string; page: { id: string; b64?: unknown } };
type MetaRow = { at: number; owner: string };

/** The batches' keep over an IndexedDB factory (the browser's by default; the node check gives a stand-in) and a
 *  clock. */
export function batchStore(idb?: IDBFactory | null, now: () => number = Date.now) {
  let conn: Promise<IDBDatabase> | null = null;
  const factory = (): IDBFactory => {
    let f = idb;
    if (f === undefined) { try { f = (globalThis as { indexedDB?: IDBFactory }).indexedDB || null; } catch { f = null; } }
    if (!f) throw new Error('no IndexedDB');
    return f;
  };
  /** The one connection, opened on first use and again after the browser closed it (another tab's upgrade, a
   *  delete of the database: it is closed at once so they are never blocked). */
  const open = (): Promise<IDBDatabase> => (conn ||= new Promise<IDBDatabase>((resolve, reject) => {
    const r = factory().open(DB, VERSION);
    r.onupgradeneeded = () => {
      const d = r.result, names = Array.from(d.objectStoreNames as unknown as ArrayLike<string>);
      for (const n of names) if (n !== PAGES && n !== META) d.deleteObjectStore(n);
      if (!names.includes(PAGES)) d.createObjectStore(PAGES, { keyPath: 'id' });
      if (!names.includes(META)) d.createObjectStore(META);
    };
    r.onsuccess = () => {
      const d = r.result;
      d.onversionchange = () => { d.close(); conn = null; };
      d.onclose = () => { conn = null; };
      resolve(d);
    };
    r.onerror = () => { conn = null; reject(r.error); };
  }));
  /** One transaction over both stores, settled by its commit (a write the quota refuses fails there). */
  const tx = async <T>(mode: IDBTransactionMode, fn: (pages: IDBObjectStore, meta: IDBObjectStore) => (() => T)): Promise<T> => {
    let t: IDBTransaction;
    try { t = (await open()).transaction([PAGES, META], mode); }
    catch (e) { conn = null; t = (await open()).transaction([PAGES, META], mode); void e; }  // the connection was closing: once more
    return new Promise<T>((resolve, reject) => {
      const out = fn(t.objectStore(PAGES), t.objectStore(META));
      t.oncomplete = () => resolve(out());
      t.onabort = () => reject(t.error || new Error('IndexedDB transaction aborted'));
      t.onerror = () => reject(t.error);
    });
  };
  // what this module last wrote: each page's row (its picture apart) and picture, and whose; unknown until the first
  // write of this page's life — then the pages are written afresh (rows kept from before dropped)
  let written: Map<string, { sig: string; b64: unknown }> | null = null, writtenOwner = '';
  let queue: Promise<unknown> = Promise.resolve();
  const later = <T>(fn: () => Promise<T>): Promise<T> => { const p = queue.then(fn, fn); queue = p.catch(() => {}); return p; };

  const clearAll = () => tx('readwrite', (pages, meta) => { pages.clear(); meta.clear(); return () => undefined; });

  /** The batches kept for this owner, or null (none, older than 3 minutes or another owner's — then cleared —, or
   *  no storage here). */
  const load = <P extends { id: string }>(owner?: string): Promise<KeptBatch<P>[] | null> => later(async () => {
    try {
      const got = await tx('readonly', (pages, meta) => {
        const m = meta.get(KEY), all = pages.getAll();
        return () => ({ meta: m.result as MetaRow | undefined, rows: (all.result || []) as PageRow[] });
      });
      if (!got.meta || now() - got.meta.at > KEEP_MS || (got.meta.owner || '') !== (owner || '')) {
        if (got.meta || got.rows.length) { await clearAll(); written = new Map(); writtenOwner = ''; }
        return null;
      }
      const out: KeptBatch<P>[] = [];
      for (const r of got.rows.slice().sort((a, b) => a.n - b.n)) {
        let b = out.find(x => x.key === r.batch);
        if (!b) out.push(b = { key: r.batch, source: r.source, pages: [] });
        b.pages.push(r.page as unknown as P);
      }
      return out.length ? out : null;
    } catch { return null; }
  });

  /** Keeps the batches for their owner (an empty list clears them): only the pages that changed are written.
   *  Never throws. */
  const save = <P extends { id: string }>(batches: KeptBatch<P>[], owner?: string): Promise<void> => later(async () => {
    const who = owner || '';
    try {
      if (!batches.length) { await clearAll(); written = new Map(); writtenOwner = ''; return; }
      const rows: PageRow[] = [];
      for (const b of batches) for (const p of b.pages) rows.push({ id: p.id, n: rows.length, batch: String(b.key), source: String(b.source), page: p });
      const fresh = !written || writtenOwner !== who, before = fresh ? new Map<string, { sig: string; b64: unknown }>() : written!;
      const next = new Map<string, { sig: string; b64: unknown }>();
      const put: PageRow[] = [];
      for (const r of rows) {
        const sig = JSON.stringify({ ...r, page: { ...r.page, b64: undefined } }), b64 = r.page.b64, was = before.get(r.id);
        next.set(r.id, { sig, b64 });
        if (!was || was.sig !== sig || was.b64 !== b64) put.push(r);
      }
      const gone = fresh ? [] : [...before.keys()].filter(id => !next.has(id));
      written = null;  // unknown until this write commits
      await tx('readwrite', (pages, meta) => {
        if (fresh) pages.clear();
        for (const id of gone) pages.delete(id);
        for (const r of put) pages.put(r);
        meta.put({ at: now(), owner: who } as MetaRow, KEY);
        return () => undefined;
      });
      written = next; writtenOwner = who;
    } catch { written = null; /* private mode or full: kept only while the window is open */ }
  });
  return { load, save, clear: (): Promise<void> => save([]) };
}

const kept = batchStore();

/** The batches kept for this owner, or null (none, older than 3 minutes or another owner's — then cleared —,
 * or no storage here). */
export function loadBatches<P extends { id: string }>(owner?: string): Promise<KeptBatch<P>[] | null> {
  return kept.load<P>(owner);
}

/** Keeps the batches for their owner (an empty list clears them). Never throws. */
export function saveBatches<P extends { id: string }>(batches: KeptBatch<P>[], owner?: string): Promise<void> {
  return kept.save(batches, owner);
}

/** Clears the batches kept on this device (sign-out, another login). Never throws. */
export function clearBatches(): Promise<void> {
  return kept.clear();
}
