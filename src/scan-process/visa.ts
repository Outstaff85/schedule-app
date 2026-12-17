// A visa in the scan (docs/scan.md → Visas): the pages typed `visa` — the printed A4 "Visa" page of the
// Population and Immigration Authority, its older paper temporary licence, or a visa sticker in a passport — are read on their own (aiReadVisa,
// beside the other pages' reads), never as the primary and never by the ספח reader. Their reads make one visa
// (`mergeVisa`); on the worker it becomes a document of type `visa` whose expiry is its valid-until date (the save:
// src/manager/page/form101.ts saveScanVisa). No visa field goes into the worker record: the visa's names fill only
// empty names, and its passport number is checked against the worker's (`visaWorkerFields`). Pure — no AI, no page.
import { applyZoomedRead } from './verify';
import { normDate } from './ids';
import type { Job, Rec, Verifier } from './types';

/** The visa's fields as aiReadVisa gives them. */
export const VISA_FIELDS = ['given', 'surname', 'passportNo', 'nationality', 'visaNo', 'visaType', 'category', 'issueDate', 'validFrom', 'validUntil', 'dob', 'sex'] as const;
/** The fields re-read zoomed, by their aiVerifyFields kind: the passport number, the dates, the Latin names. */
const ZOOM: Record<string, Job['kind']> = { passportNo: 'passportNo', validUntil: 'date', validFrom: 'date', issueDate: 'date', dob: 'date', given: 'latinName', surname: 'latinName' };

/** The zoomed re-reads of a visa read's boxed fields, in one request (verify); a field taken from the sticker's zone
 *  (…FromMrz, set by ai_read) has no box. The dates and the passport number take the zoomed value; the names keep
 *  the first read (the zoomed one beside it, __zoom). */
export async function verifyVisaFields(parsed: Rec, verify: Verifier): Promise<Rec> {
  const boxes = parsed.fieldBoxes;
  if (!boxes || typeof boxes !== 'object') return parsed;
  const jobs = Object.keys(ZOOM).filter(f => boxes[f] && String(parsed[f] || '').trim()).map(f => ({ field: f, kind: ZOOM[f], box: boxes[f] }));
  if (!jobs.length) return parsed;
  let values: Record<string, string> = {};
  try { values = await verify(jobs); } catch { return parsed; }
  for (const j of jobs) applyZoomedRead(parsed, j, values && values[j.field]);
  return parsed;
}

const text = (v: unknown) => String(v ?? '').replace(/\s+/g, ' ').trim();
/** The visa pages' reads as one visa: each field from the first page that has it (a visa of two pages, or the page
 *  and a sticker); workAllowed false when any page says it is no work permit, true when one says it allows work.
 *  null when no page gave any field. */
export function mergeVisa(reads: (Rec | null)[]): Rec | null {
  const out: Rec = { type: 'visa' };
  let any = false;
  for (const r of reads) {
    if (!r) continue;
    for (const f of VISA_FIELDS) if (!out[f] && text(r[f])) { out[f] = text(r[f]); any = true; }
    // the document says it is no work permit on any page: false; else true when one says it allows work
    if (r.workAllowed === false) out.workAllowed = false;
    else if (r.workAllowed === true && out.workAllowed !== false) out.workAllowed = true;
    if (Array.isArray(r.__uncertain)) out.__uncertain = [...new Set([...(out.__uncertain || []), ...r.__uncertain])];
  }
  return any ? out : null;
}

/** A passport number to compare: letters and digits only, upper case ("4628/90479" = "462890479"). */
export const passKey = (v: unknown): string => String(v ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');

/** DD/MM/YYYY (or D.M.YYYY) → YYYY-MM-DD, the worker documents' expiry; '' when it is no date. */
export function visaDateIso(v: unknown): string {
  const m = String(v ?? '').trim().match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/);
  if (!m) return '';
  const d = +m[1], mo = +m[2], y = +m[3];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return '';
  return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/** What a visa gives the worker window, over the worker as it will open (`current`: the record with this scan's
 *  fields over it): the visa's Latin names, birth date and sex (M / F, from a sticker's zone — functions-auth/ai.py
 *  _visa_from_mrz) only where the worker has none, its passport number as printed (e.g. "4628/90479") as the worker's
 *  document number only where there is none — a passport, then (a visa is an identity document too: a new worker may
 *  be made from a visa alone — owner, 2026-12-17). Its valid-until date is the document's expiry (docExpiry) only
 *  on a scan of the visa alone (`alone`: no ID card or passport read) and only where the worker has none (owner,
 *  2026-12-17) — a passport's own expiry is never replaced, and a passport scanned later puts its own; it is the
 *  visa document's expiry anyway. A passport number that differs from the worker's passport (compared as letters and digits)
 *  replaces it — a newer visa may name a new passport (owner, 2026-12-17) — and frames the document number "check"
 *  (__scanCheck); `mismatch` says both. An Israeli ID's number is never compared
 *  (a visa carries a passport's). `notWorkPermit`: the document says it is not a work permit (workAllowed false; the
 *  paper temporary licence) — the window says so. */
export function visaWorkerFields(current: Rec, visa: Rec | null, alone = false): { fields: Rec; mismatch: { visa: string; worker: string } | null; notWorkPermit: boolean } {
  const fields: Rec = {};
  if (!visa) return { fields, mismatch: null, notWorkPermit: false };
  if (!text(current.docGiven) && text(visa.given)) fields.docGiven = text(visa.given);
  if (!text(current.docSurname) && text(visa.surname)) fields.docSurname = text(visa.surname);
  if (!text(current.docDob) && visaDateIso(visa.dob)) fields.docDob = normDate(visa.dob);
  if (alone && !text(current.docExpiry) && visaDateIso(visa.validUntil)) fields.docExpiry = normDate(visa.validUntil);
  const sex = text(visa.sex).toUpperCase();
  if (!text(current.docSex) && (sex === 'M' || sex === 'F')) fields.docSex = sex;
  const vp = passKey(visa.passportNo), wp = passKey(current.docId);
  let mismatch: { visa: string; worker: string } | null = null;
  if (vp && !wp) { fields.docId = text(visa.passportNo).replace(/\s/g, '').toUpperCase(); fields.docType = 'passport'; }
  else if (vp && wp && current.docType === 'passport' && vp !== wp) {
    // a newer visa may name a new passport: its number replaces the worker's, framed "check" (owner, 2026-12-17)
    mismatch = { visa: text(visa.passportNo), worker: text(current.docId) };
    fields.docId = text(visa.passportNo).replace(/\s/g, '').toUpperCase();
    fields.__scanCheck = [...new Set([...(Array.isArray(current.__scanCheck) ? current.__scanCheck : []), 'docId'])];
  }
  return { fields, mismatch, notWorkPermit: visa.workAllowed === false };
}
