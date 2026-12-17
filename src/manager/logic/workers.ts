// What the app works out about a worker (from schedule-manager.html): its
// document number and address, active or not, the contract-expiry warning,
// the completeness of its documents. Pure: the worker in, the answer out.
import { tr } from './i18n';
import { state, type Rec } from '../data/state';
export { workerDocId, workerAddress, workerHasScan, WORKER_DOC_TYPES } from '../worker';
import { workerDocId, workerHasScan, WORKER_DOC_TYPES } from '../worker';

/** Where worker files are kept, as the UI names it. */
export const DOC_STORE = 'Firebase Storage';

// Inactive workers (status 'fired') leave the everyday lists — the Workers
// tab (unless its Status filter picks them), the Schedule, Today and the
// contract warnings — and come back when set Active again on their card
// (per user request 2026-10-11). Accounting still counts their hours.
export function isActiveWorker(w: Rec | null | undefined): boolean { return !!w && w.status !== 'fired'; }
// The worker card's one Active ↔ Inactive switch (owner, 2026-10-26): on unless
// Inactive. A worker stored as 'vacation' shows on and keeps that status until
// someone flips the switch — the card never rewrites it by itself.
export function statusSwitchOn(status: unknown): boolean { return (status || 'active') !== 'fired'; }
export function statusFromSwitch(on: boolean): 'active' | 'fired' { return on ? 'active' : 'fired'; }

// ── Contract-expiry warning (per-worker, opt-in) ──
// A contract has no end date (owner, 2026-10-25): the term is the worker's own
// option — expiryMonths (how long the term is) and expiryWarnMonths (how many
// months before its end to start warning), on only with expiryEnabled. The
// term counts from the latest contract (currentContractDoc: an Add document
// upload, a scanned or a signed contract — a new contract restarts it), or
// from startDate when the worker has no contract document. null if the option
// is off / unset or the term is not near its end, else
// {level:'warning'|'overdue', deadline, from} (from: the contract that started
// the term, null when it counts from startDate). The one source for every
// badge and notice.
export function workerExpiryStatus(w: Rec | null | undefined): {level: 'warning' | 'overdue'; deadline: Date; from: Rec | null} | null {
  if (!w || !isActiveWorker(w) || !w.expiryEnabled || !w.expiryMonths) return null;
  const t = termStart(w);
  if (!t) return null;
  const deadline = new Date(t.date);
  deadline.setMonth(deadline.getMonth() + Number(w.expiryMonths));
  const warnFrom = new Date(deadline);
  warnFrom.setMonth(warnFrom.getMonth() - Number(w.expiryWarnMonths || 0));
  const now = new Date();
  if (now >= deadline) return {level: 'overdue', deadline, from: t.doc};
  if (now >= warnFrom) return {level: 'warning', deadline, from: t.doc};
  return null;
}
/** Where the contract term counts from: the latest contract (currentContractDoc), else startDate; null when neither. */
export function termStart(w: Rec): {date: Date; doc: Rec | null} | null {
  const c = currentContractDoc(w);
  if (c) return c;
  if (!w.startDate) return null;
  const start = new Date(w.startDate + 'T00:00:00');
  return isNaN(start.getTime()) ? null : {date: start, doc: null};
}
/** A contract document's date — the day its term counts from: the contract date set in Add document
 * (`contractDate`), for a signed contract its signing day (`contractDate`, or the worker's `signDate`), else the
 * day it was uploaded. A contract's old `expiry` (from before 2026-10-25) is not a date of the term. */
export function contractDocDate(w: Rec, d: Rec): Date | null {
  const set = parseDocDate(d.contractDate) || (d.signed ? parseDocDate(w.signDate) : null);
  if (set && !isNaN(set.getTime())) return set;
  const at = d.uploadedAt ? new Date(String(d.uploadedAt)) : null;
  if (!at || isNaN(at.getTime())) return null;
  at.setHours(0, 0, 0, 0);
  return at;
}
/** The contract the term counts from: the latest contract upload (currentDocs — an Add document upload, a scanned
 * or a signed contract; a new one replaces the old) with its date (contractDocDate; the latest if its files
 * differ); null with no contract document — the term counts from startDate then. */
export function currentContractDoc(w: Rec): {doc: Rec; date: Date} | null {
  let best: {doc: Rec; date: Date} | null = null;
  for (const d of currentDocs(w)) {
    if (d.type !== 'contract') continue;
    const date = contractDocDate(w, d);
    if (date && (!best || date > best.date)) best = {doc: d, date};
  }
  return best;
}

// ── Worker document completeness ──
// One status per worker, used by the Workers list badge, the worker card and
// the "Documents incomplete" filter. A firm with a default contract template also expects a contract.
//   missing — ID/passport number (workerDocId), Form 101 (hasForm101: nothing of it stored yet), the
//     scan (workerHasScan: its stored pages, or the old sidecar), the signature (form101Signature) and, for an Israeli
//     ID, the ספח page (sefachMissing). All read from data — the stored pages, the signature, a signing — never from a
//     stored unsigned PDF, which no longer exists (documents plan N4); what the data cannot tell (the old sidecar) is
//     treated as unknown, not missing.
//   expiry — w.docExpiry (ID/passport validity) already past → error; within
//     DOC_EXPIRY_WARN_MONTHS → warning.
export const DOC_EXPIRY_WARN_MONTHS = 3;
// Worker documents uploaded from the worker card (w.docs):
// [{id, type, name, fileId, url, mediaType, uploadedAt, expiry:'YYYY-MM-DD'|''}] — a contract has no expiry:
// contractDate:'YYYY-MM-DD' instead, the day its term counts from (workerExpiryStatus).
// Warn this many days before expiry.
export const WORKER_DOC_WARN_DAYS: Record<string, number> = {visa: 60, work_permit: 60, insurance: 30, other: 30};
/** A document date typed or read: DD/MM/YYYY (or with . or -), DD/MM/YY (a 2-digit year is 20YY — these are
 * expiry and contract dates), or ISO YYYY-MM-DD, padded or not. Anything else → null. */
export function parseDocDate(v: unknown): Date | null {
  const s = String(v || '').trim();
  let m = s.match(/^(\d{1,2})[\/.\-](\d{1,2})[\/.\-](\d{4}|\d{2})$/);
  if (m) return new Date(m[3].length === 2 ? 2000 + +m[3] : +m[3], +m[2] - 1, +m[1]);
  m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?!\d)/);
  if (m) return new Date(+m[1], +m[2] - 1, +m[3]);
  return null;
}
type DocNote = {doc: Rec; level: 'error' | 'warn'; date: Date; text: string};
/** The worker's documents that count for expiry: of a contract, a visa or a work permit only the latest upload
 * (the files uploaded together share their time) — a new one replaces the old, so the old one's date no longer
 * warns; every "other" document counts. (A contract has no expiry — its date starts the contract term,
 * workerExpiryStatus — so workerDocExpiries leaves contracts out.) The server's copy of the rule for the visa attached
 * to Form 101 is `current_visa` in functions/signing.py (kept equal by hand). */
export function currentDocs(w: Rec): Rec[] {
  const docs = (w.docs || []) as Rec[], latest: Record<string, string> = {};
  for (const d of docs) if (d.type !== 'other') { const at = String(d.uploadedAt || ''); if (!(d.type in latest) || at > latest[d.type]) latest[d.type] = at; }
  return docs.filter(d => d.type === 'other' || String(d.uploadedAt || '') === latest[d.type]);
}
export function workerDocExpiries(w: Rec): DocNote[] {
  const today = new Date(); today.setHours(0,0,0,0);
  const out: DocNote[] = [], seen = new Set<string>();
  for (const d of currentDocs(w)) {
    if (d.type === 'contract') continue;  // no expiry: its date starts the contract term (workerExpiryStatus)
    const date = parseDocDate(d.expiry);
    if (!date || isNaN(date.getTime())) continue;
    // One reminder per document, not per file (a visa uploaded as front +
    // back shares its type and expiry) — workerDocExpiryMap gives every file its line.
    const key = d.type + '|' + d.expiry; if (seen.has(key)) continue; seen.add(key);
    const label = tr(WORKER_DOC_TYPES[d.type] || 'Document');
    const warnAt = new Date(today); warnAt.setDate(warnAt.getDate() + (WORKER_DOC_WARN_DAYS[d.type] || 30));
    if (date < today) out.push({doc: d, level: 'error', date, text: tr('{0} expired {1}', {0: label, 1: date.toLocaleDateString('en-GB')})});
    else if (date <= warnAt) out.push({doc: d, level: 'warn', date, text: tr('{0} expires {1}', {0: label, 1: date.toLocaleDateString('en-GB')})});
  }
  return out.sort((a, b) => a.date.getTime() - b.date.getTime());
}
/** Each file's expiry line, by doc id: every file of a current document that warns — a visa uploaded as front +
 * back gives both files the line and Renew, though workerDocExpiries reminds of it once. */
export function workerDocExpiryMap(w: Rec): Record<string, {level: 'error' | 'warn'; text: string}> {
  const byKey = new Map(workerDocExpiries(w).map(x => [x.doc.type + '|' + x.doc.expiry, x]));
  const out: Record<string, {level: 'error' | 'warn'; text: string}> = {};
  for (const d of currentDocs(w)) { const x = byKey.get(d.type + '|' + d.expiry); if (x) out[String(d.id)] = {level: x.level, text: x.text}; }
  return out;
}
/** The worker's scanned pages stored as files (`scanPages`; not the old sidecar). */
const pageFiles = (w: Rec): Rec[] => (Array.isArray(w.scanPages) ? (w.scanPages as Rec[]).filter(p => p && p.fileId) : []);
/** A worker that still carries an old Form 101 link (`docUrl`, stored before N2b): its presence, not the link. */
const hasOldLink = (w: Rec): boolean => typeof w['docUrl'] === 'string' && w['docUrl'] !== '';
/** Whether the worker has its Form 101 — a signed set, or what the form is built from on request (documents plan N4):
 *  a scanned page or the signature stored under the worker (or the old sidecar); a file stored before N4 (`docFileId`,
 *  or only an older link to it) counts until the migrations remove it. Read from data: the link's presence only, never
 *  opened (N6). */
export const hasForm101 = (w: Rec | null | undefined): boolean =>
  !!(w && (w.signedAt || w.sigFileId || w.assetsFileId || pageFiles(w).length || w.docFileId || hasOldLink(w)));
/** An unsigned Form 101 stored before N4 that holds what is stored nowhere else: no scanned pages and no sidecar, or
 *  (no sidecar) a signature with no `sigFileId`, or more extra pages than the stored non-primary pages. The migration
 *  keeps such a file (scripts/migrate/unsigned_docs.py `kept_in_file`), the app opens it as it is, and its flags
 *  (`docHasSignature`, `docExtraPages`) stay the statuses' source — the same rule as `kept_in_file` in
 *  functions/workerdocs.py (kept equal by hand). */
export function form101KeptInFile(w: Rec | null | undefined): boolean {
  if (!w || w.signedAt || w.signed || w.signedRequestId || !w.docFileId || w.assetsFileId) return false;
  const pages = pageFiles(w);
  if (!pages.length) return true;
  if (w.docHasSignature === true && !w.sigFileId) return true;
  const n = w.docExtraPages;
  return typeof n === 'number' && n > pages.filter(p => !p.primary).length;
}
/** Whether the worker's Form 101 carries a signature, from data: a signing or a stored signature → true; a file kept
 *  from before N4 (`form101KeptInFile`) → its flag (`docHasSignature`); stored pages with no signature → false; the
 *  old sidecar → the flag its file was stored with, if any; nothing stored → null (not known: not counted as
 *  missing). */
export function form101Signature(w: Rec): boolean | null {
  if (w.signedAt || w.sigFileId) return true;
  const flag = typeof w.docHasSignature === 'boolean' ? w.docHasSignature : null;
  if (form101KeptInFile(w) || w.assetsFileId) return flag;
  if (pageFiles(w).length) return false;
  return flag;
}
/** An Israeli ID's ספח page missing, from data: stored pages with none besides the ID card. A file kept from before
 *  N4, the old sidecar, or nothing stored: the stored file's count (`docExtraPages === 0`), else not known (false). */
export function sefachMissing(w: Rec): boolean {
  if ((w.docType || 'israeli_id') !== 'israeli_id') return false;
  const pages = pageFiles(w);
  if (pages.length && !form101KeptInFile(w)) return !pages.some(p => !p.primary);
  return w.docExtraPages === 0;
}
/** When what the worker's Form 101 is made of was last saved — its scanned pages, its signature, its signing (or a
 *  file stored before N4) — or null. */
export function form101SavedAt(w: Rec): Date | null {
  const at = [...pageFiles(w).map(p => p.savedAt), w.sigSavedAt, w.signedAt, w.docSavedAt]
    .map(x => (x ? new Date(String(x)) : null)).filter((d): d is Date => !!d && !isNaN(d.getTime()));
  return at.length ? new Date(Math.max(...at.map(d => d.getTime()))) : null;
}

export function workerDocStatus(w: Rec) {
  const missing: string[] = [];
  // idMissing: what a new scan supplies (the ID / Passport line's Upload); f101Missing: the Form 101 line's (nothing of
  // it stored yet, the signature drawn in the worker window — a photo supplies neither)
  const idMissing: string[] = [], f101Missing: string[] = [];
  if (!workerDocId(w as Parameters<typeof workerDocId>[0])) { missing.push(tr('ID/passport no.')); idMissing.push(tr('ID/passport no.')); }
  if (!hasForm101(w)) { missing.push(tr('Form 101')); f101Missing.push(tr('Form 101')); }
  if (!workerHasScan(w)) { missing.push(tr('document scan')); idMissing.push(tr('document scan')); }
  if (form101Signature(w) === false) { missing.push(tr('signature')); f101Missing.push(tr('signature')); }
  if (sefachMissing(w)) { missing.push(tr('ספח (ID appendix)')); idMissing.push(tr('ספח (ID appendix)')); }
  // Only a firm with a default contract template expects a contract (state.firmDefaultContract, false until the server says
  // so and for every login that never asks: a supplier's, a client's). Any current contract counts — signed, added or
  // scanned, the documents currentContractDoc reads, here with or without a readable date.
  const contractMissing = state.firmDefaultContract && !currentDocs(w).some(x => x.type === 'contract');
  if (contractMissing) missing.push(tr('contract'));
  let expiry: {level: 'error' | 'warn'; date: Date; text: string} | null = null;
  const d = parseDocDate(w.docExpiry);
  if (d && !isNaN(d.getTime())) {
    const today = new Date(); today.setHours(0,0,0,0);
    const warnAt = new Date(today); warnAt.setMonth(warnAt.getMonth() + DOC_EXPIRY_WARN_MONTHS);
    if (d < today) expiry = {level: 'error', date: d, text: tr('ID/passport expired {0}', {0: d.toLocaleDateString('en-GB')})};
    else if (d <= warnAt) expiry = {level: 'warn', date: d, text: tr('ID/passport expires {0}', {0: d.toLocaleDateString('en-GB')})};
  }
  const docExpiries = workerDocExpiries(w);
  const docExpired = docExpiries.find(x => x.level === 'error') || null;
  const level: 'error' | 'warn' | 'ok' = ((expiry && expiry.level === 'error') || docExpired) ? 'error' : ((missing.length || expiry || docExpiries.length) ? 'warn' : 'ok');
  const lines: string[] = [];
  if (missing.length) lines.push(tr('Missing: {0}', {0: missing.join(', ')}));
  if (expiry) lines.push(expiry.text);
  for (const x of docExpiries) lines.push(x.text);
  return {level, missing, idMissing, f101Missing, contractMissing, expiry, docExpiries, docExpired, lines};
}
