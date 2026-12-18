// The scan process's AI requests (ai_read, through the page's API dispatcher —
// docs/backend.md → AI reads): the full read of an ID card or passport (aiReadDoc), the
// ספח read in two halves at once (aiReadSefach), a visa page's read (aiReadVisa), the zoomed re-reads (aiVerifyFields /
// aiVerifyField). None throws: a failed request is "nothing read", and its error goes to
// Admin → Errors.
import { API_URL } from '@/manager/data/api';
import { gsAuth } from '@/manager/data/session';
import { cropField, cropFields } from './crop';
import { aiCopy } from './shrink';
import { verifySefachFields } from './verify';
import { verifyVisaFields } from './visa';
import type { Box, Img, Job, Rec, Verifier } from './types';

/** How long the app waits for one AI request before it gives up on it: the server's own limits (functions-auth/ai.py:
 * a scan read's whole call, retries included, within CALL_BUDGET 95 s) end a call before this, so only a hung one
 * reaches it. */
export const AI_ABORT_MS = 100_000;
export const AI_TIMEOUT_ERROR = 'The AI read did not answer in time — the page was left unread';

/** One request through `send` (the page's fetch), abandoned after `ms`: its signal is aborted and the answer is
 * `{error: AI_TIMEOUT_ERROR}` (noted in Admin → Errors), so a hung request never holds the scan. A failed request
 * is null. */
export async function timedCall(send: (signal: AbortSignal) => Promise<Response>, action: string,
  ms: number = AI_ABORT_MS): Promise<Rec | null> {
  const ctl = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<'late'>(res => { timer = setTimeout(() => { ctl.abort(); res('late'); }, ms); });
  try {
    const r = await Promise.race([send(ctl.signal).then(x => x.json() as Promise<Rec>), late]);
    if (r === 'late') {
      console.warn(action + ': ' + AI_TIMEOUT_ERROR + ' (' + Math.round(ms / 1000) + ' s)');
      return { error: AI_TIMEOUT_ERROR };
    }
    return r;
  } catch (e) { console.error(e); return null; }
  finally { clearTimeout(timer); }
}

function call(action: string, body: Rec): Promise<Rec | null> {
  return timedCall(signal => fetch(API_URL, { method: 'POST', signal, body: JSON.stringify({ action, ...gsAuth(), ...body }) }), action);
}

export type Call = (action: string, body: Rec) => Promise<Rec | null>;
export type Reader = (img: Img) => Promise<Rec | null>;

/** The readers over a request function (the app's: ai_read; the tests': a stand-in). copy: the page as a whole-page
 * read sends it (the app's: at most 1568 px, shrink.ts aiCopy; the zoomed re-reads always cut the full page). */
export function readers(call: Call, verifierFor: (img: Img) => Verifier, copy: (img: Img) => Promise<Img> = async img => img) {
  /** The full read of a page (an ID card front or a passport, else whatever it finds). */
  const readDoc: Reader = async img => {
    const a = await copy(img);
    const j = await call('aiReadDoc', { image: a.b64, mediaType: a.mediaType });
    return (j && j.parsed) || null;
  };
  /** An ID card front read as an extra page (the ספח came first): the full read. */
  const readFrontPage: Reader = async img => {
    const p = await readDoc(img);
    return p && p.type === 'israeli_id' ? p : null;
  };
  const readSefachCall = async (img: Img, part: 'holder' | 'family' | null): Promise<Rec | null> => {
    const a = await copy(img);
    const j = await call('aiReadSefach', { image: a.b64, mediaType: a.mediaType, ...(part ? { part } : {}) });
    if (j && j.error) console.warn('aiReadSefach' + (part ? ' (' + part + ')' : '') + ' failed: ' + j.error);
    if (j && j.truncated) console.warn('aiReadSefach: answer cut at max_tokens — the fields read in full were kept');
    return (j && j.parsed) || null;
  };
  /** A ספח (or a card back): asked for in two halves at once — "holder" (names, ID,
   * address, marital status, sex, fieldBoxes) and "family" (spouse, children) — since
   * writing a long answer is what takes the time; a half that fails is asked again alone (the other kept), and
   * only when both fail, or the half asked again fails too, is the page read in full.
   * Its text fields are then re-read zoomed. */
  const readSefachPage: Reader = async img => {
    let p: Rec | null = null;
    let [h, f] = await Promise.all([readSefachCall(img, 'holder'), readSefachCall(img, 'family')]);
    if (h && !f) f = await readSefachCall(img, 'family');
    else if (f && !h) h = await readSefachCall(img, 'holder');
    if (h && f) {
      const sp = f.spouse && typeof f.spouse === 'object' ? f.spouse : { surname: '', given: '', idNo: '' };
      p = { ...h, type: 'israeli_id', spouse: sp, children: Array.isArray(f.children) ? f.children : [] };
    }
    if (!p) p = await readSefachCall(img, null);
    if (!p) return null;
    p.__fromSefachReader = true;
    return verifySefachFields(p, verifierFor(img));
  };
  /** A visa page (docs/scan.md → Visas): its own read — the holder's Latin names, passport number, the visa's
   * number, type and dates (a sticker's number and valid-until date from its zone when the check digits agree, set
   * by ai_read) — then its passport number, dates and names re-read zoomed. */
  const readVisa: Reader = async img => {
    const a = await copy(img);
    const j = await call('aiReadVisa', { image: a.b64, mediaType: a.mediaType });
    if (j && j.error) console.warn('aiReadVisa failed: ' + j.error);
    const p = j && j.parsed && typeof j.parsed === 'object' ? { ...j.parsed, type: 'visa' } : null;
    return p ? verifyVisaFields(p, verifierFor(img)) : null;
  };
  /** The reader an extra page (after the primary) gets by its kind: a passport page none,
   * an ID card front the full read, everything else the ספח read — "contract" and "other"
   * too: a paper ספח is often filed under them. */
  const extraPageReader = (kind: string | null): Reader | null => {
    if (kind === 'passport' || kind === 'visa') return null;   // a visa page has its own read (readVisa)
    if (kind === 'id_front') return readFrontPage;
    return readSefachPage;
  };
  return { readDoc, readFrontPage, readSefachPage, readVisa, extraPageReader };
}

/** The zoomed re-reads of one page, in one aiVerifyFields request (the page decoded once for all its boxes). */
export function verifierFor(img: Img): Verifier {
  return async jobs => {
    const crops = await cropFields(img, jobs.map(j => j.box));
    const ready = jobs.map((j, i) => ({ field: j.field, kind: j.kind, crop: crops[i] })).filter(j => j.crop);
    if (!ready.length) return {};
    const json = await call('aiVerifyFields', { jobs: ready.map(j => ({ field: j.field, kind: j.kind, image: j.crop!.b64, mediaType: j.crop!.mediaType })) });
    return (json && json.ok && json.values) || {};
  };
}
/** One field's zoomed re-read (aiVerifyField) → its text, or null. */
export function verifyOneFor(img: Img): (box: Box, kind: Job['kind']) => Promise<string | null> {
  return async (box, kind) => {
    const crop = await cropField(img, box);
    if (!crop) return null;
    const json = await call('aiVerifyField', { image: crop.b64, mediaType: crop.mediaType, kind });
    return json && json.ok && json.value ? json.value : null;
  };
}

const app = readers(call, verifierFor, aiCopy);
export const readDoc = app.readDoc, extraPageReader = app.extraPageReader, readVisa = app.readVisa;
