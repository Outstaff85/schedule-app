// The scan window's page examples waiting on this phone to go to scan_feedback (server.ts sendFeedback; docs/scan.md →
// Training examples): IndexedDB `scanFeedback` / `examples`, one row per example ({id, ex}, the ids rising — the
// oldest first), at most QUEUE_MAX (the oldest go first), sent BATCH at a time. The queue older builds kept in
// localStorage (`scanFeedbackQueue`, a JSON list — a page's 256×256 copy in each) is moved here on the first use, its
// key removed only once IndexedDB has kept its examples (committed); with no IndexedDB it stays where it is, untouched,
// for a later page that has one. With no IndexedDB (a private window, blocked storage) or a write it refuses (full —
// at the commit too), the queue is kept in memory for this page: never a throw.
// A batch the server refuses (4xx — but 401, 408 and 429) is dropped, so a bad batch never stands at the head for ever;
// a batch that did not get there (no network), met a server error (5xx) or a passing token failure (401) waits for the
// next time (failureAction). Nothing is sent with no signed-in token (pump): the queue stays whole.
// Sign-out clears it (purgeDeviceData → clearFeedbackQueue). Only on this device.
import { idbStore, type IdbRun } from './store';

export const QUEUE_MAX = 60, BATCH = 10, LEGACY_KEY = 'scanFeedbackQueue';
const DB = 'scanFeedback', STORE = 'examples';

/** The 4xx answers that ask to come again: 401 (scan_feedback's gate answers it when a token's check fails for a
 *  moment — gate.claims_of), 408, 429. */
const AGAIN = [401, 408, 429];
/** What becomes of a batch whose send failed with this HTTP status (none: it did not get there): 'drop' when the server
 *  refused it (4xx — but AGAIN), 'retry' on no answer, AGAIN and a server error (5xx). */
export function failureAction(status: number | undefined): 'drop' | 'retry' {
  if (typeof status !== 'number' || !Number.isFinite(status)) return 'retry';
  return status >= 400 && status < 500 && !AGAIN.includes(status) ? 'drop' : 'retry';
}
/** The HTTP status a failed send carries (server.ts post: `status` on the error), or undefined. */
export const statusOf = (e: unknown): number | undefined => {
  const s = e && typeof e === 'object' ? (e as { status?: unknown }).status : undefined;
  return typeof s === 'number' ? s : undefined;
};

/** A full document's send (server.ts sendScanDocument, one call, not queued) tried again only when the server was busy
 *  (429, scan_feedback's memory budget — docs/backend.md): the wait before try `tryNo` + 1 (its `retryAfter` seconds,
 *  else 5, longer each time, at most 60 s), or null — sent, refused, or DOC_TRIES tries made. */
export const DOC_TRIES = 4;
export function busyRetryMs(e: unknown, tryNo: number): number | null {
  if (statusOf(e) !== 429 || tryNo >= DOC_TRIES) return null;
  const s = e && typeof e === 'object' ? Number((e as { retryAfter?: unknown }).retryAfter) : NaN;
  return Math.min(60, (Number.isFinite(s) && s > 0 ? s : 5) * tryNo) * 1000;
}

export type Row<T> = { id: number; ex: T };
/** Where the queue lives: the IndexedDB store (null: none here), and the old localStorage queue to move (null: none). */
export type QueueEnv = { run: IdbRun | null; legacy: { read(): string | null; remove(): void } | null; now?: () => number };

export class FeedbackQueue<T> {
  /** the queue in memory: there is no IndexedDB here, or it failed */
  private mem: Row<T>[] | null;
  private seq = 0;
  private lock: Promise<unknown> = Promise.resolve();
  private sending: Promise<unknown> | null = null;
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
  /** The old localStorage queue moved into IndexedDB (its examples kept first, as the oldest), its key removed only
   *  once the write committed. In memory (no IndexedDB, or it failed) it is left untouched for a later page that has
   *  IndexedDB: moved to memory and removed, it would be lost with this page, and kept and moved it would go twice. */
  private async migrate(): Promise<void> {
    const L = this.env.legacy;
    if (!L || this.mem) return;
    let raw: string | null = null;
    try { raw = L.read(); } catch { return; }
    if (raw == null) return;
    let list: T[] = [];
    try { const v = JSON.parse(raw); if (Array.isArray(v)) list = v as T[]; } catch { /* unreadable: nothing to move */ }
    const rows = list.slice(-this.max).map(ex => ({ id: this.nextId(), ex }));
    if (rows.length) {
      try { await this.env.run!('readwrite', s => { let last!: IDBRequest; for (const r of rows) last = s.put(r); return last; }); }
      catch { this.mem = []; return; }  // refused: memory from now on, the old key left as it is
    }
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
  /** One sending round at a time (pump): a call while one is under way gets that one. Never throws. */
  round(fn: () => Promise<void>): Promise<void> {
    if (!this.sending) this.sending = fn().catch(() => undefined).finally(() => { this.sending = null; });
    return this.sending as Promise<void>;
  }
  /** Resolves once no sending round is under way (the browser checks wait for it). */
  async idle(): Promise<void> { while (this.sending) await this.sending; }
  /** Empties the queue, the old localStorage one too (sign-out). Never throws. */
  clear(): Promise<void> {
    return this.serial(async () => {
      try { this.env.legacy?.remove(); } catch { /* blocked */ }
      if (this.mem) { this.mem = []; return; }
      try { await this.env.run!('readwrite', s => s.clear()); } catch { /* nothing reached */ }
    }).catch(() => undefined);
  }
}

/** Sends the queue (drain) when a signed-in token is there — with none nothing is sent (the server would refuse it and
 *  it would be dropped): the queue stays whole for the next time. One round at a time per queue: a call while one is
 *  under way only waits for it (examples added meanwhile are read by its next batch). Never throws. */
export function pump<T>(q: FeedbackQueue<T>, hasToken: () => Promise<unknown>, send: (batch: T[]) => Promise<unknown>): Promise<void> {
  return q.round(async () => {
    if (!(await hasToken())) return;
    await drain(q, send);
  });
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
