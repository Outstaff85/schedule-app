// Error and speed telemetry (React migration stage 8b; from schedule-manager.html).
// Errors and timings are collected and written as one `logBatch` (one
// Firestore batch write), so they never compete with the requests the user is
// waiting for: the first send waits TELEMETRY_FIRST_FLUSH_MS after page load,
// later ones go out every TELEMETRY_FLUSH_MS, and whatever is left goes out
// when the page is hidden or closed. Nothing is sent before the Firebase
// sign-in. The errors land in the errors collection, the timings in the
// timings collection (Admin → Errors / Timings). The page's own hooks
// (console.error / console.warn, error toasts, form error lines) feed reportError().
//
// A write started as the page goes away (a close, the reload after a login)
// rarely commits before the page is gone, so whatever is not confirmed yet —
// the queue and the batch still on its way — is also kept in localStorage
// (PENDING_KEY) when the page is hidden or closed, merged by id with what
// other tabs kept there, and sent again by the next open of the app on this
// device (after its sign-in); a confirmed send takes its ids out of the stored
// copy. Each item carries a stable id (its document id) and its own time
// (`at`, shown in Admin → Errors / Timings), so a batch that did reach the
// server before the page closed is not written twice: the rules let a resend
// of the same document change only its `when` (the time of the writing).
import { API_URL } from './api';
import { getSession } from './session';

/* eslint-disable @typescript-eslint/no-explicit-any */
type Rec = Record<string, any>;

const TELEMETRY_FIRST_FLUSH_MS = 8000, TELEMETRY_FLUSH_MS = 5000;
// A failed send (not signed in yet, offline) is tried again after this, up to RETRY_MAX times in a row.
const TELEMETRY_RETRY_MS = 30000, RETRY_MAX = 5;
export const PENDING_KEY = 'telemetryPending';
// What is kept on the device: at most PENDING_MAX items, PENDING_MAX_CHARS of text, none older than PENDING_MAX_AGE_MS.
export const PENDING_MAX = 50, PENDING_MAX_CHARS = 100000, PENDING_MAX_AGE_MS = 7 * 86400000;
const QUEUE_MAX = 50;
let queue: Rec[] = [], timer: ReturnType<typeof setTimeout> | null = null;
let inFlight: Rec[] = [], failures = 0;
const telemetryId = (): string => Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 12).padEnd(10, '0');
function schedule(ms: number): void {
  if (!timer) timer = setTimeout(flushTelemetry, ms);
}
export function queueTelemetry(item: Rec): void {
  if (!item.id) item.id = telemetryId();
  if (!item.at) item.at = new Date().toISOString();
  queue.push(item);
  if (queue.length > QUEUE_MAX) queue.splice(0, queue.length - QUEUE_MAX);
  schedule(Math.max(TELEMETRY_FLUSH_MS, TELEMETRY_FIRST_FLUSH_MS - performance.now()));
}
// Everything not confirmed yet, oldest first, each id once.
function unconfirmed(): Rec[] {
  const seen = new Set<string>(), out: Rec[] = [];
  for (const it of inFlight.concat(queue)) { const id = String(it.id || ''); if (id && seen.has(id)) continue; seen.add(id); out.push(it); }
  return out;
}
const tooOld = (it: Rec, now: number): boolean => Date.parse(it.at) < now - PENDING_MAX_AGE_MS;
function readPending(): Rec[] {
  try { const v = JSON.parse(localStorage.getItem(PENDING_KEY) || '[]'); return Array.isArray(v) ? v.filter(it => it && typeof it === 'object' && it.id) : []; }
  catch { return []; }
}
// The stored copy written back: each id once, oldest first, within the limits (the newest kept), or removed when empty.
function writePending(items: Rec[]): void {
  const now = Date.now(), seen = new Set<string>();
  let list = items.filter(it => { const id = String(it.id); if (seen.has(id) || tooOld(it, now)) return false; seen.add(id); return true; })
    .sort((x, y) => String(x.at || '').localeCompare(String(y.at || ''))).slice(-PENDING_MAX);
  let text = JSON.stringify(list);
  while (list.length && text.length > PENDING_MAX_CHARS) { list = list.slice(1); text = JSON.stringify(list); }
  if (list.length) localStorage.setItem(PENDING_KEY, text); else localStorage.removeItem(PENDING_KEY);
}
// This page's unconfirmed items merged by id into what the device holds (another tab's items stay), written back.
export function savePendingTelemetry(): void {
  try {
    const mine = unconfirmed(), ids = new Set(mine.map(it => String(it.id)));
    writePending(readPending().filter(it => !ids.has(String(it.id))).concat(mine));
  } catch { /* storage full or blocked: only this page's copy */ }
}
// Confirmed ids taken out of the stored copy (whichever tab kept them).
function dropPending(ids: Set<string>): void {
  try {
    const kept = readPending();
    const left = kept.filter(it => !ids.has(String(it.id)));
    if (left.length !== kept.length) writePending(left);
  } catch { /* storage blocked */ }
}
// At the app's start: the items an earlier page kept go back into the queue (each id once, too old ones dropped)
// and are sent with the first flush. The key stays until they are confirmed.
export function restorePendingTelemetry(): number {
  const now = Date.now(), have = new Set(unconfirmed().map(it => String(it.id)));
  const back = readPending().filter(it => !have.has(String(it.id)) && !tooOld(it, now)).slice(-PENDING_MAX);
  if (!back.length) return 0;
  queue = back.concat(queue);
  if (queue.length > QUEUE_MAX) queue.splice(0, queue.length - QUEUE_MAX);
  schedule(Math.max(TELEMETRY_FLUSH_MS, TELEMETRY_FIRST_FLUSH_MS - performance.now()));
  return back.length;
}
export function flushTelemetry(): Promise<boolean> {
  if (timer) clearTimeout(timer);
  timer = null;
  if (!queue.length) return Promise.resolve(true);
  const items = queue; queue = [];
  inFlight = inFlight.concat(items);
  const body = JSON.stringify({action: 'logBatch', items});
  const settle = (ok: boolean): boolean => {
    const ids = new Set(items.map(it => String(it.id)));
    inFlight = inFlight.filter(it => !ids.has(String(it.id)));
    if (ok) {
      failures = 0;
      dropPending(ids);         // the device's copy may hold them (saved while the send was on its way, or by another tab)
    } else {
      // Back to the front of the queue, tried again later — or kept on the device at the page's close.
      queue = items.concat(queue);
      if (queue.length > QUEUE_MAX) queue.splice(0, queue.length - QUEUE_MAX);
      if (++failures <= RETRY_MAX) schedule(TELEMETRY_RETRY_MS);
    }
    return ok;
  };
  try {
    return fetch(API_URL, {method: 'POST', body})
      .then(r => r.json()).then((j: any) => settle(!!(j && j.ok)), () => settle(false));
  } catch { return Promise.resolve(settle(false)); }    // never throws for the caller
}
// On hide or close: the send is tried, and what is not confirmed yet is kept on the device for the next open.
function onLeave(): void {
  void flushTelemetry();
  savePendingTelemetry();
}
export function installTelemetryFlush(): void {
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') onLeave(); });
  window.addEventListener('pagehide', onLeave);
  restorePendingTelemetry();
}
export function reportTiming(kind: string, totalMs: number, details?: Rec): void {
  try {
    const s: Rec = getSession() || {};
    queueTelemetry({type: 'timing', kind, totalMs: Math.round(totalMs),
      tenantId: s.viewingTenantId || s.tenantId || '', user: s.username || '', role: s.role || '',
      details: Object.assign({device: /Mobi|Android|iPhone/i.test(navigator.userAgent) ? 'mobile' : 'desktop'}, details || {})});
  } catch { /* telemetry never breaks the caller */ }
}
// Login → first content → fresh data, measured across the reload that
// follows a login (submitLogin stores its start in sessionStorage). Without
// a pending login it measures a plain app open from page start instead.
// markFirstContent(): cached or fresh content first painted;
// markFreshContent(screen): fresh server data shown — reports once per page.
const pageStartEpoch = Math.round(performance.timeOrigin || Date.now());
let firstContentAt: number | null = null, openTimingSent = false;
export function markFirstContent(): void { if (!firstContentAt) firstContentAt = Date.now(); }
export function markFreshContent(screen: string): void {
  if (openTimingSent) return; openTimingSent = true;
  markFirstContent();
  const now = Date.now();
  let pending: Rec | null = null;
  try { pending = JSON.parse(sessionStorage.getItem('pendingLoginTiming') || 'null'); sessionStorage.removeItem('pendingLoginTiming'); } catch { /* none */ }
  if (pending && pending.t0 && now - pending.t0 < 120000) {
    reportTiming('login', now - pending.t0, {screen, loginRequestMs: pending.loginMs, firstContentMs: firstContentAt! - pending.t0,
      reloadToFreshMs: now - pageStartEpoch, pingMs: pending.pingMs, pingDoneBeforeClick: pending.pingDone});
  } else {
    reportTiming('open', now - pageStartEpoch, {screen, firstContentMs: firstContentAt! - pageStartEpoch});
  }
}
// Throttled: at most 40 per page, the same text at most once a minute.
const errSent: Record<string, number> = {};
let errCount = 0;
export function reportError(message: unknown, source?: unknown, stack?: unknown): void {
  try {
    if (errCount > 40) return;                                  // hard cap per session
    const key = String(message || '').slice(0, 120), nowT = Date.now();
    if (errSent[key] && nowT - errSent[key] < 60000) return;    // dedupe same error within 1 min
    errSent[key] = nowT; errCount++;
    queueTelemetry({type: 'error',
      page: (location.pathname.split('/').pop() || location.href),
      role: 'manager', worker: (getSession() || {} as Rec).username || '',
      message: String(message || '').slice(0, 500),
      source: String(source || '').slice(0, 300),
      stack: String(stack || '').slice(0, 1200)});
  } catch { /* telemetry never breaks the caller */ }
}
