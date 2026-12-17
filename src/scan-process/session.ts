// The scan of this session (docs/scan.md → Reading): the scanner's pages read into one
// record, kept in memory until the worker is saved. "Scan again" from the worker window
// opens the scanner with these pages already in it; Done reads only what changed (the
// reads are kept by the pages' images). The page's Form 101 reads the stored pages from
// window.__aiScanImage (the primary) and window.__aiPacketOtherPages (the rest — a visa page marked `visa` with the
// scan's visa on it, saved as the worker's visa document: docs/scan.md → Visas).
import { detectDoctype, rotateImage } from '@/scan/doctype';
import { newScanSession } from '@/scan/server';
import { reportTiming } from '@/manager/data/telemetry';
import { extraPageReader, readDoc, readVisa, verifierFor, verifyOneFor } from './ai';
import { readPages, type Cache, type Deps, type InPage, type OutPage } from './read';
import { workerFields } from './worker';
import type { HeFields } from '../scan/Scanner';
import { heShadowFields } from './he';
import { mrzFields, parseMrz } from './mrz';
import type { Rec } from './types';
import { visaDateIso } from './visa';

let cache: Cache = new Map();
let last: OutPage[] = [];
let lastRead: { record: Rec; reads: (Rec | null)[] } | null = null;
/** the passport zone reader's lines on the primary page (docs/hf-plan.md → H8b), null when it did not read it */
let lastZone: string[] | null = null;
/** the Hebrew field reader's fields on the primary page (H8c), null when it did not read it */
let lastHe: HeFields | null = null;
/** the zone reader's lines on the scan's first visa page that has them (a sticker's MRV — docs/scan.md → Visas) */
let lastVisaZone: string[] | null = null;
/** the scan's visa (its pages' reads merged), null when the scan had none */
let lastVisa: Rec | null = null;
/** this scan's epoch: a read that started before a resetScan() / cancelRead() stores nothing when it ends
 * (a window closed while its pages were being read must not leave them for the next worker) */
let epoch = 0;

const deps = (progress: (label: string, pct: number) => void, visa: boolean): Deps => ({
  readDoc, extraPageReader, verifierFor, verifyOneFor, progress, ...(visa ? { readVisa } : {}),
  detect: async img => {
    const { kind, rotate } = await detectDoctype(img.b64, img.mediaType);
    if (!rotate) return { kind, img };
    try { return { kind, img: { b64: await rotateImage(img.b64, img.mediaType, rotate), mediaType: 'image/jpeg' } }; }
    catch { return { kind, img }; }
  },
  timing: (ms, extra) => reportTiming('scan', ms, extra),
});

/** Reads the pages; stores them for Form 101. → the record (null on a scan of a visa alone) and the scan's visa,
 * or null when no page reads as an ID card, passport or visa (nothing is stored then). opts.visa false (the
 * supplier's scan, which keeps no visa): a visa page is kept unread, and a scan with no ID card or passport is null. */
export async function readScan(pages: InPage[], progress: (label: string, pct: number) => void, opts: { visa?: boolean } = {}): Promise<{ record: Rec | null; reads: (Rec | null)[]; visa: Rec | null } | null> {
  const e = epoch, withVisa = opts.visa !== false;
  const res = await readPages(pages, deps(progress, withVisa), cache);
  if (e !== epoch || !(res.record || (withVisa && res.visa))) return null;
  last = res.pages;
  // the visa's pages (each marked, with the scan's visa): saved as one document of the worker, never its scan pages
  const visa = withVisa ? res.visa : null;
  const vz = pages.find((p, i) => res.pages[i]?.kind === 'visa' && Array.isArray(p.mrz) && p.mrz.length)?.mrz;
  lastVisaZone = visa && Array.isArray(vz) ? vz : null;
  lastVisa = visa;
  const others = res.pages.filter(p => !p.primary).map(p => ({ b64: p.b64, mediaType: p.mediaType, kind: p.kind, contract: p.contract,
    ...(p.kind === 'visa' ? { visa: visa || {} } : {}) }));
  if (!res.record) {
    // a visa alone: no primary page, no record — only the visa's pages for its save
    lastRead = null; lastZone = null; lastHe = null;
    window.__aiScanImage = null;
    window.__aiPacketOtherPages = others.filter(p => p.visa);
    return { record: null, reads: [], visa };
  }
  // the pages come out in the order they went in: the primary's zone lines, when the reader read it
  const zone = pages[res.pages.findIndex(p => p.primary)]?.mrz;
  lastZone = Array.isArray(zone) ? zone : null;
  lastHe = pages[res.pages.findIndex(p => p.primary)]?.he || null;
  // the reads the record was made of: a visa's read is no part of it (its fields would frame the worker's as "check")
  const reads = res.pages.filter(p => !p.primary && p.kind !== 'visa').map(p => p.read);
  lastRead = { record: res.record, reads };
  const front = res.pages.find(p => p.primary)!;
  window.__aiScanImage = { b64: front.b64, mediaType: front.mediaType, kind: front.kind };
  window.__aiPacketOtherPages = others;
  return { record: res.record, reads, visa };
}

/** The pages of this session's scan, primary first — the scanner's starting pages for "Scan again". */
export function sessionPages(): { b64: string; mediaType: string; kind: string | null }[] {
  if (!window.__aiScanImage && !lastVisa) return [];
  return [...last.filter(p => p.primary), ...last.filter(p => !p.primary)].map(p => ({ b64: p.b64, mediaType: p.mediaType, kind: p.kind }));
}

/** A new scan: the reads of the last one are forgotten; a new scan session (src/scan/server.ts). */
export function resetScan(): void {
  epoch++;
  cache = new Map(); last = []; lastRead = null; lastZone = null; lastHe = null; lastVisaZone = null; lastVisa = null;
  newScanSession();
  window.__aiScanImage = null;
  window.__aiPacketOtherPages = [];
  // the scan it marked is gone: no worker counts as just rescanned (openWorkerModalFromScan sets it again)
  window.__aiRescannedWorkerId = null;
}

/** The scan window closed without Done: a read still in work stores nothing when it ends; the scan already in
 * memory (the one "Scan again" started from) stays. */
export function cancelRead(): void { epoch++; }

/** This session's scan as a full document for the field reader model (docs/hf-plan.md → H8a):
 * its pages, the AI's read, the fields the scan filled and the ones saved; null when no scan is in memory.
 * A visa (docs/scan.md → Visas; the future visa field reader's labels — owner, 2026-12-17): its pages (doctype visa,
 * never primary), each page's AI read with its fieldBoxes (visaReads), the merged visa (visa) and what the visa
 * document was saved with (visaSaved: its expiry, workAllowed) — kept only in the training record, never on the
 * worker. A scan of a visa alone is a document too: no primary page, no read. */
export function scanDocument(saved: Rec): { pages: { b64: string; mediaType: string; doctype: string | null; primary: boolean }[];
  read: Rec; reads: (Rec | null)[]; scanned: Rec; saved: Rec; mrzShadow?: Rec; heShadow?: Rec; visaShadow?: Rec;
  visa?: Rec; visaReads?: (Rec | null)[]; visaSaved?: Rec } | null {
  const primary = !!(lastRead && window.__aiScanImage);
  if (!primary && !lastVisa) return null;
  // the document's own pages only: a contract (or a page that is no document) is not collected
  const pages = [...last.filter(p => p.primary), ...last.filter(p => !p.primary && !p.contract && p.kind !== 'contract' && p.kind !== 'other')]
    .filter(p => primary || p.kind === 'visa')
    .map(p => ({ b64: p.b64, mediaType: p.mediaType, doctype: p.kind, primary: !!p.primary }));
  // the reads keep their fieldBoxes: where each field is on the page is what a field reader learns from too
  // the passport zone reader in shadow (H8b): what it read on the primary page, beside the AI's — never used for the worker
  const mrzShadow = primary && lastZone ? { lines: lastZone, ...(mrzFields(parseMrz(lastZone.join('\n'))) || {}) } : null;
  // the Hebrew field reader in shadow (H8c): the fields it read on the primary ID card, the same way
  const heShadow = primary && lastHe?.layout ? heShadowFields(lastHe) : null;
  // the zone reader on a visa sticker (MRV), the same way — never used for the worker or the visa document
  const visaShadow = lastVisaZone ? { lines: lastVisaZone, ...(mrzFields(parseMrz(lastVisaZone.join('\n'), undefined, 'visa')) || {}) } : null;
  const visa = lastVisa ? {
    visa: lastVisa,
    visaReads: last.filter(p => p.kind === 'visa').map(p => p.read),
    visaSaved: { expiry: visaDateIso(lastVisa.validUntil), ...(lastVisa.workAllowed === false ? { workAllowed: false } : {}) },
  } : {};
  return { pages, read: primary ? lastRead!.record : {}, reads: primary ? lastRead!.reads : [],
    scanned: primary ? workerFields(lastRead!.record, lastRead!.reads) : {}, saved,
    ...(mrzShadow ? { mrzShadow } : {}), ...(heShadow ? { heShadow } : {}), ...(visaShadow ? { visaShadow } : {}), ...visa };
}
