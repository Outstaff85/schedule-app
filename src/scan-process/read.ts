// The scan process (docs/scan.md → Reading): the pages the scanner hands over — cut,
// enhanced, most of them upright and with their kind — are read into one record.
//   1. A page with no face and no kind asks Haiku for its turn and kind (detect).
//   2. Page 1's full read starts at once (aiReadDoc), its digits and text re-read zoomed;
//      as soon as it is known to be an ID card or passport, the following pages' reads
//      (the ספח in two halves) start too, in the background.
//   3. The pages are merged strictly in page order (merge.ts): the first page read as an
//      ID card or passport is the primary, every later one only fills what it lacks.
//   A visa page (kind `visa`, or a page the full read calls a visa) is read on its own (readVisa, started as soon
//   as the page is upright, beside the others) and never merged into the record: its reads make the scan's visa
//   (visa.ts mergeVisa) — a scan of a visa alone gives the visa with no record (docs/scan.md → Visas).
// Independent requests start at once and the code waits only where a step needs a result
// (docs/backend.md → Parallel AI calls); sending them in parallel changes the time, never
// the number of AI calls. Every read is kept by the page's image (cache): a scan read
// again after pages were added, removed or re-cut reads only the pages that changed.
import type { HeFields } from '../scan/Scanner';
import { tr } from '@/lib/i18n';
import { extraReadWanted, initPrimary, isNonIdKind, mergePage } from './merge';
import { mergeVisa } from './visa';
import { verifyDigitFields, verifyIdChecksum } from './verify';
import type { Box, Img, Job, Rec, Verifier } from './types';

/** mrz: the passport zone reader's lines on the page, he: the Hebrew field reader's fields (the scanner's; only
 * kept for their shadow — session.ts). */
export type InPage = Img & { kind: string | null; upright: boolean; mrz?: string[]; he?: HeFields };
export type OutPage = Img & {
  kind: string | null;
  /** the page's own read (the primary's: its verified read), null when not read */
  read: Rec | null;
  primary: boolean;
  /** a page the AI calls a contract that reads as no ID page: the worker's contract */
  contract: boolean;
};
/** visa: the visa pages' reads as one (visa.ts mergeVisa), null with no visa page or none read */
/** A full read that is a visa: so typed, or a "passport" with a slashed number and no zone (see readPages). */
export const visaLike = (p: Rec | null | undefined): boolean => !!p && (p.type === 'visa'
  || (p.type === 'passport' && /\//.test(String(p.passportNo ?? '')) && noZone(p)));
/** A "passport" read with no machine-readable zone: every passport's photo page has one, a printed visa none. */
export const noZone = (p: Rec): boolean => !String(p.mrzLine2 ?? '').trim() && !String(p.mrzName ?? '').trim();
/** A visa read that found a visa: its Visa Number, or its valid-until date with the kind of permit. */
export const visaFound = (v: Rec | null | undefined): boolean => !!v && (!!String(v.visaNo ?? '').trim()
  || (!!String(v.validUntil ?? '').trim() && !!String(v.visaType ?? v.category ?? '').trim()));

export type ReadResult = { record: Rec | null; pages: OutPage[]; visa: Rec | null };
export type Deps = {
  readDoc: (img: Img) => Promise<Rec | null>;
  extraPageReader: (kind: string | null) => ((img: Img) => Promise<Rec | null>) | null;
  verifierFor: (img: Img) => Verifier;
  verifyOneFor: (img: Img) => (box: Box, kind: Job['kind']) => Promise<string | null>;
  /** a visa page's read (aiReadVisa, its zoomed re-reads); none: a visa page is kept unread */
  readVisa?: (img: Img) => Promise<Rec | null>;
  /** Haiku's kind and turn of a page; the page turned upright. */
  detect: (img: Img) => Promise<{ kind: string | null; img: Img }>;
  /** progress: a text (translated) and a percentage */
  progress?: (label: string, pct: number) => void;
  timing?: (ms: number, extra: Rec) => void;
};
export type Cache = Map<string, Promise<unknown>>;

/** A short fingerprint of a page's image, the cache key. */
export function imageKey(img: Img): string {
  let h = 0x811c9dc5;
  const s = img.b64;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(36) + ':' + s.length;
}
const clone = <T>(v: T): T => (v == null ? v : JSON.parse(JSON.stringify(v)));
/** The cached result of `make` for this page and step, a fresh copy for every use (the
 * merge must never change a cached read). A failed step is not kept, nor a result `keep` refuses (asked again next time). */
function cached<T>(cache: Cache, img: Img, step: string, make: () => Promise<T>, keep?: (v: T) => boolean): Promise<T> {
  const k = imageKey(img) + ':' + step;
  let p = cache.get(k) as Promise<T> | undefined;
  if (!p) {
    p = make();
    cache.set(k, p);
    p.catch(() => cache.delete(k));
    if (keep) p.then(v => { if (!keep(v) && cache.get(k) === p) cache.delete(k); }, () => {});
  }
  return p.then(clone);
}

/** Admin → Errors: a page the scanner took for `kind` that the AI read as no ID card or passport — the answer's type and
 *  its fields' names only, never a value. */
function warnNotDoc(kind: string, p: Rec | null): void {
  console.warn('aiReadDoc: a page the scanner took for ' + kind + ' read as ' + (p ? 'type "' + String(p.type) + '" (' + Object.keys(p).join(', ') + ')' : 'nothing'));
}

export async function readPages(input: InPage[], deps: Deps, cache: Cache = new Map()): Promise<ReadResult> {
  const t0 = Date.now(), total = input.length;
  const tm = { primaryReadMs: 0, verifyMs: 0, extraWaitMs: 0 };
  const progress = deps.progress || (() => {});
  if (!total) return { record: null, pages: [], visa: null };

  // 1. a page with no face and no kind: Haiku's turn and kind (all such pages at once)
  let turned = 0;
  const prepared: Promise<InPage>[] = input.map(q => q.upright ? Promise.resolve(q) : cached(cache, q, 'detect', () => deps.detect(q))
    .then(d => { turned++; progress(tr('Straightening the pages… ({0} of {1})', { 0: turned, 1: total }), 5); return { ...d.img, kind: q.kind || d.kind, upright: true }; })
    .catch(() => q));

  // an answer that is no ID card or passport is not kept: the same page tried again is asked again (owner, 2026-12-09:
  // a passport read once as something else, then every retry of it got that answer from the cache)
  const isDoc = (p: Rec | null): p is Rec => !!p && (p.type === 'israeli_id' || p.type === 'passport');
  const readDoc = (img: Img) => cached(cache, img, 'doc', async () => { const rs = Date.now(); const p = await deps.readDoc(img); tm.primaryReadMs += Date.now() - rs; return p; }, isDoc);
  // the primary's read, its zoomed re-reads and check digit — one cached step per image
  const verified = (img: Img) => cached(cache, img, 'primary', async () => {
    const p = await readDoc(img);
    if (!(p && (p.type === 'israeli_id' || p.type === 'passport'))) return null;
    const vs = Date.now();
    let v = p.fieldBoxes ? await verifyDigitFields(p, deps.verifierFor(img)) : p;
    v = await verifyIdChecksum(v, deps.verifyOneFor(img));
    tm.verifyMs += Date.now() - vs;
    return v;
  }, v => !!v);
  // a visa page's own read, started as soon as the page is upright (beside page 1's read and the others)
  const visaRead = (img: Img): Promise<Rec | null> => (deps.readVisa ? cached(cache, img, 'visa', () => deps.readVisa!(img)) : Promise.resolve(null));
  const visaReads = new Map<number, Promise<Rec | null>>();
  prepared.forEach((q, i) => q.then(pg => {
    if (pg.kind !== 'visa') return;
    const r = visaRead({ b64: pg.b64, mediaType: pg.mediaType });
    r.catch(() => {});
    visaReads.set(i, r);
  }, () => {}));
  const extraRead = (img: Img, kind: string | null) => {
    const rd = deps.extraPageReader(kind);
    return rd ? cached(cache, img, 'extra:' + (kind === 'id_front' ? 'front' : 'sefach'), () => rd(img)) : Promise.resolve(null);
  };
  // the following pages' reads, by page
  const extraReads = new Map<number, Promise<Rec | null>>();
  // A ספח after a page 1 the scanner calls an ID card front or a passport is read once both are upright, without
  // waiting for page 1's full read: after either an ID card or a passport every ספח page is read (extraReadWanted). The
  // same cached step as its read in its turn, so the merge (in page order) is unchanged; only when page 1 then reads
  // as neither is it a read that was not needed.
  prepared[0].then(f => {
    if (f.kind !== 'id_front' && f.kind !== 'passport') return;
    for (let j = 1; j < prepared.length; j++) {
      prepared[j].then(pg => {
        if (pg.kind !== 'sefach' || extraReads.has(j) || !deps.extraPageReader(pg.kind)) return;
        const r = extraRead(pg, pg.kind);
        r.catch(() => {});
        extraReads.set(j, r);
      }, () => {});
    }
  }, () => {});

  // 2. page 1's read starts as soon as it is upright
  const first = await prepared[0];
  const earlyRead = isNonIdKind(first.kind) ? null : readDoc(first);
  earlyRead?.catch(() => {});
  const pages = await Promise.all(prepared);
  // the other following pages' reads: started as soon as the primary's read says which are wanted
  // A contract or other page is read only while the ID card still lacks core fields; when the scan has a ספח or a card
  // back, those usually fill them, so such a page is not read ahead (2-3 ספח reads each) but in its turn, if still wanted.
  const hasAppendix = pages.some(pg => pg.kind === 'sefach' || pg.kind === 'id_back');
  const prefetchFrom = (start: number, p: Rec) => {
    for (let j = start; j < pages.length; j++) {
      if (hasAppendix && (pages[j].kind === 'contract' || pages[j].kind === 'other')) continue;
      if (pages[j].kind === 'visa' || !extraReadWanted(p, pages[j].kind) || extraReads.has(j) || !deps.extraPageReader(pages[j].kind)) continue;
      extraReads.set(j, extraRead(pages[j], pages[j].kind));
    }
  };
  if (earlyRead && pages.length > 1) earlyRead.then(p => { if (p && (p.type === 'israeli_id' || p.type === 'passport')) prefetchFrom(1, p); }).catch(() => {});

  // 3. in page order
  let record: Rec | null = null;
  const out: OutPage[] = [];
  const visas: (Rec | null)[] = [];
  const readPct = (i: number) => Math.round(40 + 50 * (i + 1) / pages.length);
  for (let i = 0; i < pages.length; i++) {
    const it: Img = { b64: pages[i].b64, mediaType: pages[i].mediaType };
    let kind = pages[i].kind, read: Rec | null = null;
    if (kind === 'visa') {
      progress(tr('Reading the visa… (page {0} of {1})', { 0: i + 1, 1: total }), Math.max(60, readPct(i) - 10));
      read = await (visaReads.get(i) || visaRead(it)).catch(() => null);
      visas.push(read);
      out.push({ ...it, kind, read, primary: false, contract: false });
      continue;
    }
    if (!record && !isNonIdKind(kind)) {
      progress(tr('Reading the document… (page {0} of {1})', { 0: i + 1, 1: total }), Math.max(45, readPct(i) - 30));
      try {
        const p = await readDoc(it);
        // a page the scanner took for an ID card or passport that the AI read as something else: said in Admin → Errors
        // (the answer's type and fields' names only — no value)
        if (!isDoc(p) && (kind === 'passport' || kind === 'id_front')) warnNotDoc(kind, p);
        // the full read says it is a visa (the printed visa page has a portrait: taken for a passport), or reads it as a
        // passport the visa's way — its Pass No. with a slash ("4628/90479", which no passport number has) and no
        // machine-readable zone, which every passport's photo page has (owner, 2026-12-17: a rescanned printed visa
        // came back a passport, its number short of a digit, written over the worker's): read as a visa
        if (visaLike(p) && deps.readVisa) {
          kind = 'visa';
          read = await visaRead(it).catch(() => null);
          visas.push(read);
          out.push({ ...it, kind, read, primary: false, contract: false });
          continue;
        }
        // a "passport" with no zone and no slash in its number (not every visa writes one — owner, 2026-12-17): the
        // visa's own read says — a Visa Number, or a valid-until date with the kind of permit, makes it a visa
        if (p && p.type === 'passport' && noZone(p) && deps.readVisa) {
          const v = await visaRead(it).catch(() => null);
          if (visaFound(v)) {
            kind = 'visa';
            read = v;
            visas.push(read);
            out.push({ ...it, kind, read, primary: false, contract: false });
            continue;
          }
        }
        if (isDoc(p)) {
          prefetchFrom(i + 1, p);
          if (p.fieldBoxes) progress(tr('Checking the digits again… (page {0} of {1})', { 0: i + 1, 1: total }), Math.max(55, readPct(i) - 20));
          const v = await verified(it);
          if (v) {
            record = initPrimary(v);
            out.push({ ...it, kind, read: v, primary: true, contract: false });
            continue;
          }
        }
      } catch (e) { console.error(e); }
    } else if (extraReadWanted(record, kind)) {
      progress(tr('Reading the appendix… (page {0} of {1})', { 0: i + 1, 1: total }), Math.max(60, readPct(i) - 10));
      const ws = Date.now();
      const p = extraReads.has(i) ? await extraReads.get(i)! : await extraRead(it, kind);
      tm.extraWaitMs += Date.now() - ws;
      if (p && p.type === 'israeli_id') { record = mergePage(record!, p); read = p; }
    }
    const idLike = read && (read.idNo || read.surname || read.given);
    out.push({ ...it, kind, read, primary: false, contract: kind === 'contract' && !idLike });
  }
  progress(tr('All pages read'), 100);
  const visa = mergeVisa(visas);
  deps.timing?.(Date.now() - t0, { pages: total, kinds: out.map(x => x.kind || '?'), ...tm,
    docType: (record && record.type) || '', ...(visa ? { visa: true } : {}), ...(record || visa ? {} : { aborted: 'no-document' }) });
  return { record, pages: out, visa };
}
