// The scan window's batches kept on this phone (IndexedDB) until Done has read them, for 3 minutes at most
// (owner, 2026-10-20 — as long as the scan session stays, keep.ts):
// a window closed by mistake, or a page the phone reloaded, opens again with them (docs/scan.md →
// The scan window → Batches). Only on this device; nothing here goes to a server. They carry their owner (the
// login and the firm, given by the window): another login's or another firm's are never given back — and
// sign-out (purgeDeviceData) clears them.
const DB = 'scanner', STORE = 'batches', KEY = 'current', KEEP_MS = 3 * 60 * 1000;

/** A run of one request in an object store of an IndexedDB database (version 1, the store made on its first open), the
 *  database closed after it: resolved with the request's result once its transaction commits, rejected when it aborts
 *  (a quota refused at the commit) or there is no IndexedDB here (a private window, blocked storage). */
export type IdbRun = <T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>) => Promise<T>;
/** The one IndexedDB wrapper of the scanner's keeps on the phone: the batches here, the page examples' queue
 *  (feedback-queue.ts). keyPath: the rows' own key (none: a key given with each put); idb: the factory (the browser's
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

const run = idbStore(DB, STORE);

/** The batches kept for this owner, or null (none, older than 3 minutes or another owner's — then cleared —,
 * or no storage here). */
export async function loadBatches<B>(owner?: string): Promise<B[] | null> {
  try {
    const v = await run<{ at: number; owner?: string; batches: B[] } | undefined>('readonly', s => s.get(KEY));
    if (v && (Date.now() - v.at > KEEP_MS || (v.owner || '') !== (owner || ''))) { await run('readwrite', s => s.delete(KEY)); return null; }
    if (!v || !Array.isArray(v.batches)) return null;
    return v.batches;
  } catch { return null; }
}

/** Keeps the batches for their owner (an empty list clears them). Never throws. */
export async function saveBatches<B>(batches: B[], owner?: string): Promise<void> {
  try {
    if (!batches.length) await run('readwrite', s => s.delete(KEY));
    else await run('readwrite', s => s.put({ at: Date.now(), owner: owner || '', batches }, KEY));
  } catch { /* private mode or full: kept only while the window is open */ }
}

/** Clears the batches kept on this device (sign-out, another login). Never throws. */
export function clearBatches(): Promise<void> {
  return saveBatches([]);
}
