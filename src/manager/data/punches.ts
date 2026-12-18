// The manager app's punches (React migration stage 8b; from schedule-manager.html).
// The punch cache (localStorage 'punchLog:' + the firm's id — per firm, so a
// super-admin switching firms never sees the last firm's punches; the punch
// page keeps its own 'punchLog', src/punch/core.ts) and its sync with Firestore.
// A full localStorage never loses punches: the list then stays in memory.
// Only recent punches are kept: the live listener covers this month plus the
// week before it (punchWindowStart() — enough for "This week" and for a shift
// that started before the 1st). Older months are read once, when something
// asks for them (ensurePunchesSince(): a past month's salary, an export, Clear
// Log, "Load earlier" in the punch log), and they stay only for this app
// open: on the next open the cache is trimmed back to the window, so
// localStorage never fills up with years of punches.
import { loadFirestoreBackend } from './api';
import { getSession, fsTenantId } from './session';
import { state } from './state';
import { emit, notify, tr } from './events';

/* eslint-disable @typescript-eslint/no-explicit-any */
type Rec = Record<string, any>;

export const PUNCH_KEY_PREFIX = 'punchLog:';
const punchKey = (): string => PUNCH_KEY_PREFIX + (fsTenantId() || '_anon');
// The parsed list kept in memory (C2): getPunchLog() runs on every render and
// the log can be megabytes, so it is parsed again only when what localStorage
// holds really changed (another tab, a purge, a test writing it) — `raw` is the
// stored text the list was parsed from or saved as, compared on every read.
// Every write of this app goes through savePunchLog(), which updates the copy.
// raw null: localStorage could not hold the list, which then lives only here.
// The punch page keeps the same copy of its own 'punchLog' (src/punch/core.ts).
let mem: {key: string; raw: string | null; log: Rec[]} | null = null;
// The log's revision: bumped on every save of it and every new parse (another firm's log, a change written by
// someone else). Callers change rows of the list in place and save it, so the list itself is no change signal;
// what is computed from it (the Salary rows, the punch log's view) is kept while this is the same.
let rev = 0;
export const punchLogRev = (): number => rev;
export function getPunchLog(): Rec[] {
  const key = punchKey();
  if (mem && mem.key === key && mem.raw === null) return mem.log;
  let raw: string | null = null;
  try { raw = localStorage.getItem(key); } catch { /* no storage */ }
  if (mem && mem.key === key && mem.raw === raw) return mem.log;
  let log: Rec[];
  try { log = JSON.parse(raw || '[]'); } catch { log = []; }
  if (!Array.isArray(log)) log = [];
  rev++;
  mem = raw == null ? null : {key, raw, log};
  return log;
}
export function savePunchLog(log: Rec[]): void {
  const key = punchKey();
  const raw = JSON.stringify(log);
  rev++;
  try { localStorage.setItem(key, raw); mem = {key, raw, log}; }
  catch (e) {
    console.warn('Punch cache write failed', e);
    try { localStorage.removeItem(key); } catch { /* ignore */ }
    mem = {key, raw: null, log};
  }
}

export function punchWindowStart(): Date {
  const d = new Date(); d.setDate(1); d.setHours(0,0,0,0); d.setDate(d.getDate() - 7); return d;
}
let loadedFrom: Date | null = null;          // earliest punch time loaded this app open
export const punchLoadedFrom = (): Date | null => loadedFrom;
let ensureChain: Promise<boolean> = Promise.resolve(true);
export const ALL_PUNCHES_FROM = new Date(2000, 0, 1);
export function ensurePunchesSince(from: Date | null): Promise<boolean> {
  if (!from) return Promise.resolve(true);
  const want = from;
  ensureChain = ensureChain.then(async () => {
    const have = loadedFrom || punchWindowStart();
    if (want >= have) return true;
    notify(want <= ALL_PUNCHES_FROM ? tr('Loading the whole punch history…') : tr('Loading earlier punches…'), 1500);
    try {
      const older = await (await loadFirestoreBackend()).punchesBetween(fsTenantId(), want, have);
      // loadedFrom moves first (mergeRemotePunches keeps rows from it on),
      // and back if the merge fails.
      const prev = loadedFrom;
      loadedFrom = want;
      try { mergeRemotePunches(older); } catch (e) { loadedFrom = prev; throw e; }
      return true;
    } catch (e: any) {
      notify(tr('Could not load earlier punches: {0}', {0: ((e && e.message) || e)}));
      return false;
    }
  });
  return ensureChain;
}
export function ensureAllPunches(): Promise<boolean> { return ensurePunchesSince(ALL_PUNCHES_FROM); }
// Start of the period a salary/export choice needs ('week', 'month',
// 'm:YYYY-MM', 'all'); a day early, so a shift that started the evening
// before stays whole.
export function periodPunchStart(period: string): Date | null {
  if (period === 'all') return ALL_PUNCHES_FROM;
  if (/^m:\d{4}-\d{2}$/.test(period)) { const [y, m] = period.slice(2).split('-').map(Number); return new Date(y, m - 1, 0); }
  return null; // week / this month: inside the live window
}
// The live listener (its firm, and whether it still runs): a refresh (Today's pull-to-refresh, a load that came back
// later) keeps a listener that runs — a new one would read the whole window again (tabs-4) — and starts one only
// when none runs (none yet, its first load failed, or it stopped: onError).
let live: {tenant: string; ok: boolean} | null = null;
// The later snapshots are merged together (C11): a burst of punches (a shift's start) is one merge, one write of
// the cache and one 'punches' event, PUNCH_MERGE_MS after the last of them; the newest snapshot holds them all.
export const PUNCH_MERGE_MS = 150;
let laterEntries: Rec[] | null = null, laterTimer: ReturnType<typeof setTimeout> | undefined;
function mergeLater(entries: Rec[]): void {
  laterEntries = entries;
  clearTimeout(laterTimer);
  laterTimer = setTimeout(() => { const e = laterEntries; laterEntries = null; laterTimer = undefined; if (e) mergeRemotePunches(e); }, PUNCH_MERGE_MS);
}
async function gsLoadPunchLog(): Promise<Rec[] | null> {
  // A live listener — the first snapshot is the load, and every later change
  // (a worker's punch on another device) is merged in.
  const me = {tenant: fsTenantId() as string, ok: true};
  live = me;
  try {
    const since = punchWindowStart();
    if (!loadedFrom || loadedFrom > since) loadedFrom = since;
    return await (await loadFirestoreBackend()).listenPunches(me.tenant, mergeLater, since, () => { me.ok = false; });
  } catch (e: any) { me.ok = false; console.warn('Firestore punch load failed: ' + ((e && e.message) || e)); return null; }
}
// The first load of the punches (a promise): Accounting → Hours approvals
// waits for it, so a day is never compared with a punch log still loading
// (which showed an approved day as "Changed after approval").
let synced: Promise<void> | null = null;
export const punchSynced = (): Promise<void> | null => synced;
/** The listener of this firm runs (or is starting): a sync keeps it. */
export const punchListenerLive = (): boolean => !!(live && live.ok && live.tenant === fsTenantId() && synced);
export function syncPunchesFromGS(): Promise<void> {
  if (punchListenerLive()) return synced!;
  clearTimeout(laterTimer); laterEntries = null; laterTimer = undefined;
  synced = (async () => {
    const remote = await gsLoadPunchLog();
    if (!remote) return;
    mergeRemotePunches(remote);
  })();
  return synced;
}
export function mergeRemotePunches(remote: Rec[]): void {
  const local = getPunchLog();
  const byId: Record<string, Rec> = {};
  remote.forEach(e => {
    if (!e) return;
    // Rebuild the display time from the authoritative ISO timestamp (admin's local tz),
    // falling back to extracting HH:MM from whatever string we got.
    const d = e.ts ? new Date(e.ts) : null;
    if (d && !isNaN(d.getTime())) {
      e.time = String(d.getHours()).padStart(2,'0') + ':' + String(d.getMinutes()).padStart(2,'0');
    } else if (typeof e.time === 'string') {
      const m = e.time.match(/(\d{1,2}):(\d{2})/); if (m) e.time = m[1].padStart(2,'0') + ':' + m[2];
    }
    if (e.id != null) byId[e.id] = e;
  });
  // Cached rows older than what this app open has loaded are dropped (loaded
  // on demand last time), so the cache never grows past what is in use.
  const keepFrom = (loadedFrom || punchWindowStart()).getTime();
  // An own-workers HR keeps cached rows only of the workers it still has (a
  // worker the owner moved to another HR takes its punches along).
  const s = getSession();
  const mine = s && s.role === 'hr' && s.ownOnly ? new Set(state.workers.map(w => String(w.id))) : null;
  local.forEach(e => { if (e && e.id != null && !(e.id in byId) && !(new Date(e.ts).getTime() < keepFrom)
    && (!mine || mine.has(String(e.workerId)))) byId[e.id] = e; });
  savePunchLog(Object.values(byId));
  emit('punches');
}
