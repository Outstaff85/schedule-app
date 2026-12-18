// The scanner's server calls (scan_feedback): the pages' document type examples (the queue), the
// document type model's mode, a full document after a scan's save (H8a, docs/hf-plan.md) with its
// attempts told the worker's id, the scanner's settings and its training figures (Admin → Scanner). Finding and cutting the documents is the phone's (the full-screen scanner, src/scan/ui/ and src/scan/engine/ — docs/scan.md → The scan window).
import { SCAN_FEEDBACK_FN_URL } from '@/manager/logic/functions';
import { loadFirestoreBackend } from '@/manager/data/api';
import { busyRetryMs, feedbackQueue, pump } from './feedback-queue';

async function post(url: string, body: unknown) {
  const idToken = await (await loadFirestoreBackend()).idToken();
  const resp = await fetch(url, {
    method: 'POST',
    headers: idToken ? { 'Content-Type': 'application/json', Authorization: 'Bearer ' + idToken } : { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const json = await resp.json().catch(() => null);
  if (!resp.ok || !json || !json.ok) {
    // the status goes with the error: the page examples' queue drops a batch the server refused (feedback-queue.ts)
    const e = new Error((json && (json.error || json.reason)) || 'HTTP ' + resp.status) as Error & { status?: number; retryAfter?: number };
    e.status = resp.status;
    if (json && typeof json.retryAfter === 'number') e.retryAfter = json.retryAfter; // a 429's wait (Retry-After is not exposed through CORS)
    throw e;
  }
  return json;
}

// ---------- this scan's session (docs/scan.md → The scan window) ----------
// One id per scan — a new scan makes it (resetScan, src/scan-process/session.ts), "Scan again" keeps it — sent
// with the scan's page examples and its full document, so a training keeps one scan on one side of its exam.
// The scan's attempts (src/scan/engine/attempts.ts: their ids on the pages, their folders on the server as
// they come back) are told "saved" with the worker's id when the worker window saves, so the
// deletion of a worker's data on request finds them (scripts/scan-train/delete_data.py --worker).
type Session = { id: string; atts: Set<string>; dirs: Set<string>; workerId: string; told: Set<string> };
const sessionKey = () => (typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2, 10));
let sessions: Session[] = []; // the last few: an attempt's folder may come back after the next scan began
const current = (): Session => {
  if (!sessions.length) newScanSession();
  return sessions[sessions.length - 1];
};
/** A new scan: a new session id, no attempts yet. */
export function newScanSession(): void {
  sessions = [...sessions.slice(-2), { id: sessionKey(), atts: new Set(), dirs: new Set(), workerId: '', told: new Set() }];
}
/** This scan's session id. */
export function scanSessionId(): string { return current().id; }
/** The attempts this scan's pages came from (each page's attempt id, from the scanner's engine). */
export function scanAttempts(atts: (string | undefined)[]): void {
  const s = current();
  for (const a of atts) if (a) s.atts.add(a);
}
/** The folders the server gave the scanner's attempts ({attempt id: folder}): this scan's are kept — told at once
 * when its worker is already saved. */
export function attemptFolders(dirs: Record<string, unknown>): void {
  for (const [att, dir] of Object.entries(dirs || {})) {
    const s = typeof dir === 'string' ? sessions.find(x => x.atts.has(att)) : undefined;
    if (!s) continue;
    s.dirs.add(dir as string);
    if (s.workerId) tellSaved(s);
  }
}
/** The worker window saved after this scan: each of its attempts is told "saved" with the worker's id. */
export function attemptsSaved(workerId: string): void {
  if (!workerId) return;
  const s = current();
  if (s.workerId !== workerId) s.told.clear();
  s.workerId = workerId;
  tellSaved(s);
}
function tellSaved(s: Session) {
  for (const dir of s.dirs) {
    if (s.told.has(dir)) continue;
    s.told.add(dir);
    void post(SCAN_FEEDBACK_FN_URL, { action: 'attemptOutcome', dir, outcome: 'saved', workerId: s.workerId }).catch(() => { s.told.delete(dir); });
  }
}

/** A full document for the field reader model (docs/hf-plan.md → H8a): the scan's pages, the AI's
 * read, the fields the scan filled and the fields the user saved, with the scan's session id. Sent once, in the
 * background, on the save of the worker window (the scan's attempts are told the worker's id then too); the
 * server keeps it when the firm collects documents. Never throws. */
export type ScanDocument = {
  /** a super-admin's scan belongs to the firm it is viewing */
  asTenantId?: string;
  workerId: string; pages: { b64: string; mediaType: string; doctype: string | null; primary: boolean }[];
  read: Record<string, unknown>; reads: (Record<string, unknown> | null)[]; scanned: Record<string, unknown>; saved: Record<string, unknown>;
  /** the official list's names the scan's city / street were put into (src/scan-process/worker.ts snapAddress) */
  listed?: Record<string, unknown>;
  /** the passport zone reader's lines and values on the primary page, in shadow (H8b) */
  mrzShadow?: Record<string, unknown>;
  /** the Hebrew field reader's fields on the primary ID card, in shadow (H8c) */
  heShadow?: Record<string, unknown>;
  /** a visa sticker's zone in shadow (docs/scan.md → Visas) */
  visaShadow?: Record<string, unknown>;
  /** the scan's visa (merged), each visa page's AI read with its fieldBoxes, and what its document was saved with
   * (expiry, workAllowed): the future visa field reader's labels, only in the training record */
  visa?: Record<string, unknown>; visaReads?: (Record<string, unknown> | null)[]; visaSaved?: Record<string, unknown>;
};
export async function sendScanDocument(doc: ScanDocument): Promise<void> {
  attemptsSaved(doc.workerId);
  const body = { action: 'document', sessionId: scanSessionId(), ...doc };
  for (let tryNo = 1; ; tryNo++) {
    try { await post(SCAN_FEEDBACK_FN_URL, body); return; } catch (e) {
      // the server busy (429): tried again a few times in the background; offline or refused: this one is not collected
      const wait = busyRetryMs(e, tryNo);
      if (wait === null) return;
      await new Promise(r => setTimeout(r, wait));
    }
  }
}

/** A page's training example (functions/feedback.py): the scan window's pages are cut by the phone
 * (source "page" — no corners), so each teaches only its document type: who typed it (Haiku or the
 * document type model), the type the user left, the model's answer in shadow, and a 256×256 copy of
 * the page when its type was changed (or one right page in five, keep); the scan's session id, the worker's
 * id when the scan is of a known worker, and who set the turn the page (and its copy) is at. */
export type Example = {
  source: 'page'; doctypeModel: string; doctypeFixed: string; doctypeBy: 'haiku' | 'model';
  doctypeShadow?: string; pageImage?: string; keep?: boolean;
  /** a person picked the type (the site's scan window, the lab): a label even when it is the model's own answer */
  doctypeConfirmed?: true;
  sessionId?: string; workerId?: string; turnBy?: 'face' | 'haiku' | 'model';
};
/** Adds the scan's examples to the phone's queue (IndexedDB, feedback-queue.ts) and sends the queue in the background,
 * 10 at a time (pump): a batch the server refuses (4xx but 401, 408, 429) is dropped; what cannot be sent now (no
 * network, a server error, not signed in) waits for the next scan. Never throws. */
export async function sendFeedback(examples: Example[] = []): Promise<void> {
  const q = feedbackQueue<Example>();
  if (examples.length) await q.add(examples);
  await pump(q, async () => (await loadFirestoreBackend()).idToken(),
    batch => post(SCAN_FEEDBACK_FN_URL, { action: 'add', examples: batch }));
}

/** How the scan window uses the document type model (Admin → Scanner's Off / Shadow / Mixed); shadow
 * when it cannot be read — the model's answer is then only recorded, never trusted. */
export async function doctypeMode(): Promise<DoctypeMode> {
  try {
    const m = (await post(SCAN_FEEDBACK_FN_URL, { action: 'mode' })).doctypeMode;
    return m === 'off' || m === 'mixed' ? m : 'shadow';
  } catch { return 'shadow'; }
}

/** Admin → Scanner (a super-admin): how the document type model is used, and which firms' full
 * documents are collected (docs/hf-plan.md); with a change, the settings after it. */
export type DoctypeMode = 'off' | 'shadow' | 'mixed';
export type ScanSettings = { doctypeMode: DoctypeMode; collect: Record<string, boolean> };
export async function scanSettings(change?: { doctypeMode?: DoctypeMode; collect?: Record<string, boolean> }): Promise<ScanSettings> {
  const j = await post(SCAN_FEEDBACK_FN_URL, change ? { action: 'setSettings', ...change } : { action: 'settings' });
  return { doctypeMode: j.doctypeMode, collect: j.collect || {} };
}

/** The scanner's training counts — a super-admin's (the bell's "time to retrain"). */
export type TrainingStats = { due: boolean; edgesSince: number; doctypesDue: boolean; doctypes: Record<string, number>; stats: Record<string, any>;
  /** every scan attempt (docs/scan-plan.md → S8): new since the last training, the threshold, whether it is reached */
  attemptsSince?: number; attemptsAt?: number; attemptsDue?: boolean;
  /** the readers (functions/feedback.py reader_counts): real passports / ID cards saved since each one's last training */
  passportsSince?: number; idCardsSince?: number; realNeeded?: number; passportsDue?: boolean; idCardsDue?: boolean;
  /** the real documents saved after a scan, by kind (functions/feedback.py real_kinds): in all and since the last training */
  realDocs?: Record<string, { all: number; since: number }>;
  /** the automatic training cycle on the owner's PC (scripts/scan-train/loop_report.py → scanTrainingStats/loop) */
  loop?: { latest: LoopReport | null; history: LoopReport[] } };
/** One report of the automatic training cycle (docs/scan-training.md → The automatic cycle → Reports). */
export type LoopState = 'not-due' | 'running' | 'paused' | 'published' | 'ready' | 'rejected' | 'waiting-golden' | 'failed';
export type LoopModel = { trained: boolean; verdict: 'yes' | 'no' | null; failed: string[]; examReport: string | null };
export type LoopReport = { id: string; startedAt: string | null; finishedAt: string | null; state: LoopState; due: Record<string, any>;
  models: Partial<Record<'edges' | 'doctype' | 'mrz' | 'he', LoopModel>>; version: string | null; branch: string | null; prUrl: string | null;
  notes: string[]; needsOwner: string[]; log: string | null };
const loopOf = (r: any): LoopReport | null => (r && typeof r === 'object' && typeof r.id === 'string' ? {
  id: r.id, startedAt: r.startedAt ?? null, finishedAt: r.finishedAt ?? null, state: r.state, due: r.due || {}, models: r.models || {},
  version: r.version ?? null, branch: r.branch ?? null, prUrl: typeof r.prUrl === 'string' && /^https:\/\//.test(r.prUrl) ? r.prUrl : null,
  notes: Array.isArray(r.notes) ? r.notes : [], needsOwner: Array.isArray(r.needsOwner) ? r.needsOwner : [], log: r.log ?? null } : null);
/** Admin → Scanner → Automatic training (a super-admin): the cycles' reports of these ids deleted (scan_feedback
 * deleteLoop → feedback.drop_loop_reports); the latest goes too when it is one of them. */
export async function deleteLoopReports(ids: string[]): Promise<number> {
  return Number((await post(SCAN_FEEDBACK_FN_URL, { action: 'deleteLoop', ids })).deleted || 0);
}
/** Admin → Archive → Storage used (a super-admin; scan_feedback `usage`, functions/usage.py): the project's Firebase
 * Storage by its top folder and the Hugging Face bucket and models' repo, in bytes; a place out of reach has `error`. */
export type UsagePart = { bytes: number; files?: number } | { error: string };
export type StorageUsage = {
  firebase: { bytes: number; files: number; parts: Record<string, { bytes: number; files: number }>; kinds?: Record<string, { bytes: number; files: number }> };
  hf: { bucket: UsagePart; models: UsagePart };
  total: number;
  /** when the server counted it (ms); a count younger than usage.FRESH_S is served from Firestore */
  computedAt: number;
  cached: boolean;
};
/** Admin → Archive → Storage used; `refresh` counts again now instead of the kept count. */
export async function storageUsage(refresh = false): Promise<StorageUsage> {
  const j = await post(SCAN_FEEDBACK_FN_URL, refresh ? { action: 'usage', refresh: true } : { action: 'usage' });
  return { firebase: j.firebase, hf: j.hf, total: Number(j.total || 0), computedAt: Number(j.computedAt || 0), cached: !!j.cached };
}
export async function trainingStats(): Promise<TrainingStats | null> {
  try {
    const j = await post(SCAN_FEEDBACK_FN_URL, { action: 'stats' });
    const attemptsSince = Number(j.attemptsSince ?? j.stats?.attemptsSince ?? 0);
    const at = j.attemptsAt ?? j.stats?.attemptsAt;
    const attemptsAt = at == null ? undefined : Number(at);
    const due = j.attemptsDue ?? j.stats?.attemptsDue;
    const passportsSince = Number(j.passportsSince ?? j.stats?.passportsSince ?? 0), idCardsSince = Number(j.idCardsSince ?? j.stats?.idCardsSince ?? 0);
    const realNeeded = j.realNeeded == null ? undefined : Number(j.realNeeded);
    return { due: !!j.due, edgesSince: Number(j.edgesSince ?? j.stats?.edgesSince ?? 0), doctypesDue: !!j.doctypesDue, doctypes: j.doctypes || {}, stats: j.stats || {},
      attemptsSince, attemptsAt, attemptsDue: due != null ? !!due : attemptsAt != null && attemptsSince >= attemptsAt,
      passportsSince, idCardsSince, realNeeded,
      ...(j.realDocs && typeof j.realDocs === 'object' ? { realDocs: j.realDocs } : {}),
      passportsDue: j.passportsDue != null ? !!j.passportsDue : realNeeded != null && passportsSince >= realNeeded,
      idCardsDue: j.idCardsDue != null ? !!j.idCardsDue : realNeeded != null && idCardsSince >= realNeeded,
      loop: { latest: loopOf(j.loop?.latest), history: (Array.isArray(j.loop?.history) ? j.loop.history : []).map(loopOf).filter(Boolean) as LoopReport[] } };
  }
  catch { return null; }
}
