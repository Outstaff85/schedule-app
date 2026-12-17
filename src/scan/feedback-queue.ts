// The scan window's page examples waiting on this phone to go to scan_feedback (server.ts sendFeedback; docs/scan.md →
// Training examples): IndexedDB `scanFeedback` / `examples`, one row per example ({id, ex}, the ids rising — the
// oldest first), at most QUEUE_MAX (the oldest go first), sent BATCH at a time. The queue older builds kept in
// localStorage (`scanFeedbackQueue`, a JSON list — a page's 256×256 copy in each) is moved here on the first use and
// its key removed once its examples are kept (here or, with no IndexedDB, in memory). With no IndexedDB (a private
// window, blocked storage) or a write it refuses (full), the queue is kept in memory for this page: never a throw.
// A batch the server refuses (4xx — but 408 and 429) is dropped, so a bad batch never stands at the head for ever;
// a batch that did not get there (no network) or met a server error (5xx) waits for the next time (failureAction).
// Sign-out clears it (purgeDeviceData → clearFeedbackQueue). Only on this device.
import { idbStore, type IdbRun } from './store';

export const QUEUE_MAX = 60, BATCH = 10, LEGACY_KEY = 'scanFeedbackQueue';
const DB = 'scanFeedback', STORE = 'examples';

/** What becomes of a batch whose send failed with this HTTP status (none: it did not get there): 'drop' when the server
 *  refused it (4xx — but 408 and 429, which ask to come again), 'retry' on no answer and on a server error (5xx). */
export function failureAction(status: number | undefined): 'drop' | 'retry' {
  if (typeof status !== 'number' || !Number.isFinite(status)) return 'retry';
  return status >= 400 && status < 500 && status !== 408 && status !== 429 ? 'drop' : 'retry';
}
/** The HTTP status a failed send carries (server.ts post: `status` on the error), or undefined. */
export const statusOf = (e: unknown): number | undefined => {
  const s = e && typeof e === 'object' ? (e as { status?: unknown }).status : undefined;
  return typeof s === 'number' ? s : undefined;
};

export type Row<T> = { id: number; ex: T };
/** Where the queue lives: the IndexedDB store (null: none here), and the old localStorage queue to move (null: none). */
export type QueueEnv = { run: IdbRun | null; legacy: { read(): string | null; remove(): void } | null; now?: () => number };

export class FeedbackQueue<T> {
  /** the queue in memory: there is no IndexedDB here, or it failed */
  private mem: Row<T>[] | null;
  private seq = 0;
  private lock: Promise<unknown> = Promise.resolve();
  constructor(private env: QueueEnv, private max = QUEUE_MAX) { this.mem = env.run ? null : []; }
  /** In memory (no IndexedDB, or it failed). */
  get inMemory(): boolean { return this.mem !== null; }

  private nextId(): number { this.seq = Math.max(this.seq + 1, Math.floor((this.env.now || Date.now)()) * 1000); return this.seq; }
  /** One change at a time (each reads, then writes). */
  private serial<R>(fn: () => Promise<R>): Promise<R> {
    const p = this.lock.then(fn);
    this.lock = p.catch(() => undefined);
    return p;
  }
  private async rows(): Promise<Row<T>[]> {
    if (this.mem) return this.mem;
    try {
      const all = await this.env.run!<Row<T>[]>('readonly', s => s.getAll() as IDBRequest<Row<T>[]>);
      return (Array.isArray(all) ? all : []).sort((a, b) => a.id - b.id);
    } catch { this.mem = []; return this.mem; }  // nothing reached: kept in memory from now on
  }
  private async put(rows: Row<T>[]): Promise<void> {
    if (!rows.length) return;
    if (!this.mem) {
      try { await this.env.run!('readwrite', s => { let last!: IDBRequest; for (const r of rows) last = s.put(r); return last; }); return; }
      catch { this.mem = []; }  // refused (full, blocked): this page keeps them in memory
    }
    this.mem.push(...rows);
  }
  private async del(ids: number[]): Promise<void> {
    if (!ids.length) return;
    if (this.mem) { const gone = new Set(ids); this.mem = this.mem.filter(r => !gone.has(r.id)); return; }
    try { await this.env.run!('readwrite', s => { let last!: IDBRequest; for (const id of ids) last = s.delete(id); return last; }); }
    catch { /* left: the sender skips what it already handled */ }
  }
  /** The old localStorage queue moved here (its examples kept first, as the oldest), then its key removed. */
  private async migrate(): Promise<void> {
    const L = this.env.legacy;
    if (!L) return;
    let raw: string | null = null;
    try { raw = L.read(); } catch { return; }
    if (raw == null) return;
    let list: T[] = [];
    try { const v = JSON.parse(raw); if (Array.isArray(v)) list = v as T[]; } catch { /* unreadable: nothing to move */ }
    await this.put(list.slice(-this.max).map(ex => ({ id: this.nextId(), ex })));
    try { L.remove(); } catch { /* blocked */ }
  }
  private async trim(): Promise<void> {
    const all = await this.rows();
    if (all.length > this.max) await this.del(all.slice(0, all.length - this.max).map(r => r.id));
  }

  /** Adds examples at the end; the oldest beyond QUEUE_MAX go. Never throws. */
  add(examples: T[]): Promise<void> {
    return this.serial(async () => {
      await this.migrate();
      await this.put(examples.map(ex => ({ id: this.nextId(), ex })));
      await this.trim();
    }).catch(() => undefined);
  }
  /** Every example waiting, the oldest first. Never throws. */
  all(): Promise<Row<T>[]> {
    return this.serial(async () => { await this.migrate(); return (await this.rows()).slice(); }).catch(() => []);
  }
  /** Removes these rows (sent, or refused). Never throws. */
  remove(ids: number[]): Promise<void> {
    return this.serial(() => this.del(ids)).catch(() => undefined);
  }
  /** Empties the queue, the old localStorage one too (sign-out). Never throws. */
  clear(): Promise<void> {
    return this.serial(async () => {
      try { this.env.legacy?.remove(); } catch { /* blocked */ }
      if (this.mem) { this.mem = []; return; }
      try { await this.env.run!('readwrite', s => s.clear()); } catch { /* nothing reached */ }
    }).catch(() => undefined);
  }
}

/** Sends the queue BATCH at a time, the oldest first: a batch sent or refused (failureAction 'drop') is removed, one
 *  that must come again stops the round and stays at the head. Each row is tried once per round. */
export async function drain<T>(q: FeedbackQueue<T>, send: (batch: T[]) => Promise<unknown>, batch = BATCH):
  Promise<{ sent: number; dropped: number; waiting: number }> {
  const tried = new Set<number>();
  let sent = 0, dropped = 0;
  for (;;) {
    const rows = (await q.all()).filter(r => !tried.has(r.id)).slice(0, batch);
    if (!rows.length) return { sent, dropped, waiting: 0 };
    rows.forEach(r => tried.add(r.id));
    try { await send(rows.map(r => r.ex)); sent += rows.length; }
    catch (e) {
      if (failureAction(statusOf(e)) === 'retry') return { sent, dropped, waiting: (await q.all()).length };
      dropped += rows.length;
    }
    await q.remove(rows.map(r => r.id));
  }
}

let shared: FeedbackQueue<unknown> | null = null;
/** This page's queue: IndexedDB `scanFeedback` (in memory when there is none), the old localStorage key moved into it. */
export function feedbackQueue<T>(): FeedbackQueue<T> {
  if (!shared) {
    let idb: IDBFactory | null = null;
    try { idb = (globalThis as { indexedDB?: IDBFactory }).indexedDB || null; } catch { /* blocked */ }
    shared = new FeedbackQueue<unknown>({
      run: idb ? idbStore(DB, STORE, 'id', idb) : null,
      legacy: { read: () => localStorage.getItem(LEGACY_KEY), remove: () => localStorage.removeItem(LEGACY_KEY) },
    });
  }
  return shared as FeedbackQueue<T>;
}
/** Sign-out: the examples waiting on this device go. Never throws. */
export function clearFeedbackQueue(): Promise<void> {
  return feedbackQueue().clear();
}
