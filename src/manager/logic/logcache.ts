// Admin → Errors / Timings: the rows of a period, kept (docs/admin.md → Errors
// and Timings: the period picker). Never draws.
//  - In memory, per kind and period, while the app stays open: the snapshot
//    hands React the same array until the rows change (no parse per redraw).
//  - In localStorage only the last period loaded of each kind
//    (`adminCache_log_errors` / `adminCache_log_timings`), at most
//    LOG_STORE_MAX rows, without what no screen shows (an error's `stack`, a
//    row's `role`); a set cut to that size is `complete: false` and is read in
//    full once before it is read incrementally.
//  - A period already held is read incrementally: only the rows at or after
//    its newest `when` less LOG_SINCE_MARGIN_MS (`since`: a writer whose clock
//    runs behind still lands), merged by the row's id; the rows that slid out
//    of a rolling period ("Last 30 days") drop out at the merge.
import { ADMIN_CACHE_PREFIX } from './admin';

export type LogKind = 'errors' | 'timings';
export type LogRow = Record<string, any>;
export type LogSet = { period: string; rows: LogRow[]; complete: boolean };

/** At most this many rows of a period go to localStorage (the rest stay in memory). */
export const LOG_STORE_MAX = 1000;
/** The server's cap per period read (`loadErrors` / `loadTimings` with from/to; src/lib/firestore-backend.ts). */
export const LOG_READ_MAX: Record<LogKind, number> = { errors: 2000, timings: 5000 };

/** How far before the newest kept row an incremental read starts (the rows' `when` is the writing device's clock). */
export const LOG_SINCE_MARGIN_MS = 60 * 60 * 1000;

const storeKey = (kind: LogKind) => ADMIN_CACHE_PREFIX + 'log_' + kind;
const mem = new Map<string, LogSet>();
const memKey = (kind: LogKind, period: string) => kind + ':' + period;

/** A row without what no screen shows (an error's stack, a row's role). */
export function slimLogRow(r: LogRow): LogRow {
  const out: LogRow = {};
  for (const k of Object.keys(r || {})) if (k !== 'stack' && k !== 'role') out[k] = r[k];
  return out;
}
const rowKey = (r: LogRow) => r.id ? 'id:' + r.id : 'v:' + JSON.stringify(r);
const inRange = (r: LogRow, from: string, to: string | null) => { const w = String(r.when || ''); return w >= from && (!to || w < to); };

/** The newest `when` of a set ('' when none). */
export function newestWhen(rows: LogRow[]): string {
  let m = '';
  for (const r of rows) { const w = String(r.when || ''); if (w > m) m = w; }
  return m;
}
/** The held rows and the fresh ones: one row per id (the held copy kept — a log row never changes), only the period's, newest first, at most `max`. */
export function mergeLogRows(held: LogRow[], fresh: LogRow[], from: string, to: string | null, max: number): LogRow[] {
  const seen = new Set<string>(), out: LogRow[] = [];
  for (const r of [...held, ...fresh.map(slimLogRow)]) {
    const k = rowKey(r);
    if (seen.has(k) || !inRange(r, from, to)) continue;
    seen.add(k); out.push(r);
  }
  out.sort((a, b) => String(b.when || '').localeCompare(String(a.when || '')));
  return out.length > max ? out.slice(0, max) : out;
}

/** The held set of a period: memory first, then the stored last period (parsed once, then kept in memory). */
export function heldLog(kind: LogKind, period: string): LogSet | null {
  const m = mem.get(memKey(kind, period));
  if (m) return m;
  let s: any = null;
  try { s = JSON.parse(localStorage.getItem(storeKey(kind)) || 'null'); } catch { s = null; }
  if (!s || s.period !== period || !Array.isArray(s.rows)) return null;
  const set: LogSet = { period, rows: s.rows, complete: !!s.complete };
  mem.set(memKey(kind, period), set);
  return set;
}
/** Keeps a period's rows: in memory as given, in localStorage as the kind's one stored period (cut to LOG_STORE_MAX). */
export function keepLog(kind: LogKind, period: string, rows: LogRow[], complete: boolean): LogSet {
  const set: LogSet = { period, rows, complete };
  mem.set(memKey(kind, period), set);
  storeLog(kind, set);
  return set;
}
/** The period of each kind last written to localStorage in this visit (unknown at first: written then). */
const storedPeriod = new Map<LogKind, string>();
/** Writes a set as the kind's one stored period (cut to LOG_STORE_MAX). */
function storeLog(kind: LogKind, set: LogSet): void {
  const { period, rows, complete } = set;
  storedPeriod.set(kind, period);
  const cut = rows.length > LOG_STORE_MAX;
  try {
    // the per-period keys of earlier versions (adminCache_errors:<period>) go
    Object.keys(localStorage).filter(k => k.startsWith(ADMIN_CACHE_PREFIX + kind + ':')).forEach(k => localStorage.removeItem(k));
  } catch { /* none */ }
  try { localStorage.setItem(storeKey(kind), JSON.stringify({ period, complete: complete && !cut, rows: cut ? rows.slice(0, LOG_STORE_MAX) : rows })); }
  catch { try { localStorage.removeItem(storeKey(kind)); } catch { /* none */ } }
}
/** What to ask the server for a period: `since` (incremental) when a complete set is held, else the whole period. */
export function logReadSince(kind: LogKind, period: string, full: boolean): string | null {
  if (full) return null;
  const h = heldLog(kind, period);
  const w = h && h.complete && h.rows.length ? newestWhen(h.rows) : '';
  const t = w ? Date.parse(w) : NaN;
  return isNaN(t) ? null : new Date(t - LOG_SINCE_MARGIN_MS).toISOString();
}
/** The server's answer folded in: a full read replaces the period, an incremental one merges (a read that hit the cap replaces it too). */
export function foldLog(kind: LogKind, period: string, from: string, to: string | null, fresh: LogRow[], since: string | null): LogSet {
  const max = LOG_READ_MAX[kind];
  const h = heldLog(kind, period);
  // an incremental answer with nothing held any more (Reset's dropLogs while it was on its way): not kept — it is only
  // the period's tail, maybe of rows just deleted; the next read is a full one
  if (since && !h) return { period, rows: [], complete: false };
  if (!since || fresh.length >= max) return keepLog(kind, period, mergeLogRows([], fresh, from, to, max), true);
  const rows = mergeLogRows(h!.rows, fresh, from, to, max);
  // nothing new and nothing slid out: the same array (React and the snapshot keep their memo)
  // (the stored period still becomes this one: the last period loaded is the one kept on the device)
  if (rows.length === h!.rows.length && rows.every((r, i) => r === h!.rows[i])) {
    if (storedPeriod.get(kind) !== period) storeLog(kind, h!);
    return h!;
  }
  return keepLog(kind, period, rows, h!.complete);
}
/** Every kept period dropped (Reset, sign-out): memory and localStorage, the earlier versions' keys too. */
export function dropLogs(): void {
  mem.clear();
  storedPeriod.clear();
  try {
    Object.keys(localStorage).filter(k => k.startsWith(ADMIN_CACHE_PREFIX + 'errors') || k.startsWith(ADMIN_CACHE_PREFIX + 'timings') || k.startsWith(ADMIN_CACHE_PREFIX + 'log_'))
      .forEach(k => localStorage.removeItem(k));
  } catch { /* none */ }
}
