// The scan process: the old reading vs src/scan-process/ (docs/tests.md → Scan process).
// The old code (tests/scan/legacy.js — scan-pipeline.js as it was before S3, never
// edited) and the scan process (bundled here in memory with Vite) read the same
// generated scans — an ID card with its ספח in parts, a ספח first, a passport alone or
// with a ספח (an Israeli resident), contracts, failed reads, zoomed re-reads that
// disagree, check digits that fail — through the same stand-in AI, and must give the
// same record, the same stored pages (kind, contract) and the same worker-window
// fields, with no more AI calls than the old code made.
//
//   node tests/scan/compare.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
let failed = 0, passed = 0;
async function run(label, fn) {
  try { const r = await fn(); passed++; if (process.env.VERBOSE) console.log(`PASS ${label}${r || ''}`); }
  catch (e) { failed++; console.log((process.env.GITHUB_ACTIONS ? '::error::' : '') + `FAIL ${label}: ${e.message.split('\n').slice(0, 12).join(' | ')}`); }
}

// the scan process → one IIFE with the global ScanProcess
const res = await build({
  configFile: false, root: ROOT, logLevel: 'silent', publicDir: false, define: { 'process.env.NODE_ENV': '"production"' },
  resolve: { alias: { '@': path.join(ROOT, 'src') } },
  build: { write: false, minify: false, emptyOutDir: false, target: 'es2019',
    lib: { entry: path.join(HERE, 'entry.ts'), formats: ['iife'], name: 'ScanProcess', fileName: () => 'scan.js' } },
});
const newCode = (Array.isArray(res) ? res : [res]).flatMap(r => r.output).find(o => o.type === 'chunk').code;
const legacyCode = fs.readFileSync(path.join(HERE, 'legacy.js'), 'utf8');

// ── generated scans ──
function rng(seed) { return () => { seed |= 0; seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
const GIVEN = [['משה', 'MOSHE'], ['דוד', 'DAVID'], ['רונית', 'RONIT'], ['יעל', 'YAEL']];
const SUR = [['כהן', 'COHEN'], ['לוי', 'LEVI'], ['ברדוגו', 'BARDUGO'], ['רבינוביץ', 'RABINOVICH']];
const IDS = ['123456782', '039337423', '000000018', '123456789', '0 3933742 3', '12345678'];
const BOX = { x0: 0.1, y0: 0.1, x1: 0.4, y1: 0.15 };

function scan(seed) {
  const R = rng(seed), pick = a => a[Math.floor(R() * a.length)], maybe = (p, v) => (R() < p ? v : undefined);
  const misread = v => v && R() < 0.5 ? v.slice(0, -1) + (v.endsWith('ר') ? 'ד' : 'ר') : v;
  const g = pick(GIVEN), s = pick(SUR);
  const kinds = pick([
    ['id_front'], ['id_front', 'sefach'], ['id_front', 'sefach', 'sefach'], ['sefach', 'id_front'], ['id_front', 'id_back'],
    ['passport'], ['passport', 'sefach'], ['passport', 'contract'], ['contract', 'id_front', 'sefach'], ['id_front', 'contract', 'sefach'],
    ['other', 'id_front'], ['id_front', 'passport'], ['contract'], [null, 'sefach'], ['id_front', null, 'sefach'],
  ]);
  const boxes = fields => (R() < 0.75 ? Object.fromEntries(fields.filter(() => R() < 0.85).map(f => [f, BOX])) : undefined);
  const child = () => ({ name: pick(GIVEN)[0], idNo: pick(IDS), dob: pick(['1.2.2010', '01/02/2010', '']) });
  const pages = kinds.map((kind, i) => {
    const pg = { b64: 'IMG' + seed + '_' + i, kind, doc: null, holder: null, family: null, full: null, verify: {}, verifyOne: null };
    const idDoc = () => ({ type: 'israeli_id', given: misread(g[0]), surname: s[0], idNo: pick(IDS), dob: pick(['5.4.1995', '05/04/1995', '']),
      sex: pick(['M', 'F', '']), expiry: pick(['1.1.2030', '']), address: maybe(0.3, 'הרצל'), city: maybe(0.3, 'חיפה'), houseNumber: maybe(0.3, '12'),
      latinGiven: maybe(0.3, g[1]), latinSurname: maybe(0.3, s[1]), fieldBoxes: boxes(['idNo', 'dob', 'given', 'surname', 'address', 'city', 'houseNumber']) });
    const passDoc = () => ({ type: 'passport', given: g[1], surname: s[1], passportNo: pick(['12 345678', 'X1234567']), dob: '01/02/1980', expiry: '3.3.2031',
      sex: 'F', mrzName: maybe(0.6, 'P<ISR' + s[1] + '<<' + g[1] + '<<<<<<<<'), fieldBoxes: boxes(['passportNo', 'dob', 'expiry', 'given', 'surname']) });
    const holder = () => ({ type: 'israeli_id', given: misread(g[0]), surname: misread(s[0]), idNo: pick(IDS), address: pick(['הרצל', 'בן גוריון', '']), houseNumber: pick(['5', '5א', '']),
      city: pick(['חיפה', 'תל אביב', '']), maritalStatus: pick(['married', 'single', '', 'weird']), sex: pick(['M', '']), fieldBoxes: boxes(['given', 'surname', 'address', 'city', 'houseNumber']) });
    const family = () => ({ spouse: R() < 0.5 ? { surname: s[0], given: pick(GIVEN)[0], idNo: pick(IDS) } : null, children: R() < 0.6 ? [child(), child()] : [] });
    if (kind === 'id_front' || kind === null || kind === 'other') pg.doc = R() < 0.9 ? idDoc() : (R() < 0.5 ? null : { type: 'other' });
    if (kind === 'passport') pg.doc = R() < 0.9 ? passDoc() : null;
    if (kind === 'contract') pg.doc = R() < 0.5 ? { type: 'other' } : null;
    if (kind === 'sefach' || kind === 'id_back' || kind === 'contract' || kind === null || kind === 'other') {
      pg.holder = R() < 0.85 ? holder() : null;
      pg.family = R() < 0.85 ? family() : null;
      pg.full = R() < 0.7 ? { ...holder(), ...family() } : null;
      if (kind === 'contract' && R() < 0.6) { pg.holder = null; pg.full = null; }
    }
    if (kind === 'sefach' && !pg.doc && R() < 0.3) pg.doc = { type: 'other' };
    // zoomed re-reads: the same value, a disagreeing one, an unreadable one, or none
    for (const f of ['idNo', 'dob', 'expiry', 'passportNo', 'given', 'surname', 'address', 'city', 'houseNumber']) {
      const r = R();
      if (r < 0.3) continue;
      pg.verify[f] = f === 'idNo' ? pick(IDS) : f === 'dob' || f === 'expiry' ? pick(['05/04/1995', '5.4.1995', '1995']) : f === 'passportNo' ? pick(['12345678', 'X 1234567<']) :
        f === 'houseNumber' ? pick(['1 2', '12']) : f === 'given' ? pick([g[0], misread(g[0]), 'MOSHE']) : f === 'surname' ? pick([s[0], misread(s[0])]) : pick(['הרצל', 'חיפה', 'הרצל  1']);
    }
    pg.verifyOne = R() < 0.5 ? pick(IDS) : null;
    return pg;
  });
  return pages;
}

const clone = v => (v == null ? v : JSON.parse(JSON.stringify(v)));
const byImg = pages => Object.fromEntries(pages.map(p => [p.b64, p]));
const answer = (pg, part) => clone(part === 'holder' ? pg.holder : part === 'family' ? pg.family : pg.full);
const verifyValues = (pg, jobs) => Object.fromEntries(jobs.filter(j => pg.verify[j.field] != null).map(j => [j.field, pg.verify[j.field]]));

// ── the old code: scan-pipeline.js in a vm, the AI and the page around it stood in ──
async function legacyRun(pages) {
  const imgs = byImg(pages), calls = [];
  let shown = null;
  const ctx = {
    console: { error() {}, warn() {}, log() {} }, JSON, Math, Date, Promise, Map, Set, Object, Array, String, Number, RegExp, Error,
    API_URL: 'api://app', gsAuth: () => ({}),
    document: { getElementById: () => ({ innerHTML: '', classList: { add() {}, remove() {} } }) },
    fetch: async (_u, o) => {
      const b = JSON.parse(o.body), pg = imgs[b.image];
      calls.push(b.action + (b.part ? ':' + b.part : ''));
      const json = b.action === 'aiReadDoc' ? { parsed: clone(pg.doc) } : b.action === 'aiReadSefach' ? { parsed: answer(pg, b.part) } : { error: 'unexpected ' + b.action };
      return { json: async () => json };
    },
    showToast() {}, closeModal() {}, workers: [], workerDocId: w => w.docId,
    showWorkerModal: w => { shown = w; }, blankWorkerDefaults: () => ({}), applyWorkerDraft() {}, autoFindMissingScanFields() {},
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(legacyCode, ctx);
  // the page's pixel work and screens are not part of the reading
  Object.assign(ctx, {
    renderScanProgress() {}, renderScanPagesPrompt() {}, finalTightenPass: async img => img, _hiSource: () => Promise.resolve(null),
    verifyFieldsBatch: async (jobs, b64) => { calls.push('aiVerifyFields'); return verifyValues(imgs[b64], jobs); },
    verifyField: async b64 => { calls.push('aiVerifyField'); return imgs[b64].verifyOne; },
  });
  vm.runInContext('openAiScan=function(){};', ctx);
  ctx.__aiScanPageThumbs = []; ctx.__aiPrimaryParsed = null; ctx.__aiParsed = null; ctx.__aiScanImage = null;
  ctx.__aiPacketOtherPages = []; ctx.__aiPageParsed = []; ctx.__aiAvatarB64 = null;
  ctx.__pendingScanPages = pages.map(p => ({ b64: p.b64, mediaType: 'image/jpeg', hi: null, ready: true, upright: true, blurry: false, kind: p.kind }));
  await vm.runInContext('processAllPendingPages()', ctx);
  const record = ctx.__aiPrimaryParsed;
  if (record) vm.runInContext('openWorkerModalFromScan(__aiPrimaryParsed)', ctx);
  return {
    record: clone(record),
    front: record ? ctx.__aiScanImage.b64 : null,
    others: record ? clone(ctx.__aiPacketOtherPages.map(p => ({ b64: p.b64, kind: p.kind, contract: p.contract }))) : null,
    fields: clone(shown), calls,
  };
}

// ── the scan process ──
const newCtx = { console: { error() {}, warn() {}, log() {} }, localStorage: { getItem: () => null, setItem() {}, removeItem() {} }, sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  navigator: { language: 'en' }, location: { href: 'http://x/', pathname: '/', search: '', hostname: 'x' }, document: { documentElement: {}, addEventListener() {} },
  addEventListener() {}, performance, setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask, URL, URLSearchParams, TextEncoder, TextDecoder, crypto, AbortController };
newCtx.window = newCtx; newCtx.self = newCtx; newCtx.globalThis = newCtx;
vm.createContext(newCtx);
vm.runInContext(newCode, newCtx);
const SP = newCtx.ScanProcess;
async function newRun(pages) {
  const imgs = byImg(pages), calls = [], on = [], asked = new Set(), early = [];
  // the app's readers (ai.ts) over a stand-in for ai_read
  const call = async (action, body) => {
    const pg = imgs[body.image];
    // a ספח half asked again alone (its first answer failed): the scan process's own retry, counted apart
    const k = action + (body.part ? ':' + body.part : '') + '@' + body.image, again = action === 'aiReadSefach' && body.part && asked.has(k);
    asked.add(k);
    // a ספח read started before page 1's full read answered (page 1 the scanner's ID card or passport)
    if (action === 'aiReadSefach' && pg.kind === 'sefach' && pg !== pages[0] && ['id_front', 'passport'].includes(pages[0].kind)) early.push(body.image);
    calls.push(action + (body.part ? ':' + body.part : '') + (again ? ':again' : '')); on.push(body.image);
    return action === 'aiReadDoc' ? { parsed: clone(pg.doc) } : action === 'aiReadSefach' ? { parsed: answer(pg, body.part) } : { error: 'unexpected ' + action };
  };
  const verifierFor = img => async jobs => { calls.push('aiVerifyFields'); on.push(img.b64); return verifyValues(imgs[img.b64], jobs); };
  const rd = SP.readers(call, verifierFor);
  const res = await SP.readPages(pages.map(p => ({ b64: p.b64, mediaType: 'image/jpeg', kind: p.kind, upright: true })), {
    readDoc: rd.readDoc, extraPageReader: rd.extraPageReader, verifierFor,
    verifyOneFor: img => async () => { calls.push('aiVerifyField'); on.push(img.b64); return imgs[img.b64].verifyOne; },
    detect: async () => { throw new Error('no page needs turning here'); },
  });
  const record = res.record;
  return {
    record: clone(record),
    front: record ? res.pages.find(p => p.primary).b64 : null,
    others: record ? clone(res.pages.filter(p => !p.primary).map(p => ({ b64: p.b64, kind: p.kind, contract: p.contract }))) : null,
    fields: record ? clone({ ...SP.workerFields(record, res.pages.filter(p => !p.primary).map(p => p.read)) }) : null,
    calls, on, early,
  };
}

const sortKeys = v => (Array.isArray(v) ? v.map(sortKeys) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().filter(k => v[k] !== undefined).map(k => [k, sortKeys(v[k])])) : v);
const count = a => a.reduce((m, c) => ((m[c] = (m[c] || 0) + 1), m), {});

const N = Number(process.env.SCAN_CASES || 600);
const seen = { record: 0, merged: 0, check: 0, contract: 0, resident: 0, kids: 0 };
for (let seed = 1; seed <= N; seed++) {
  await run('scan ' + seed, async () => {
    const pages = scan(seed);
    const a = await legacyRun(pages), b = await newRun(pages);
    const label = JSON.stringify(pages.map(p => p.kind));
    assert.deepEqual(sortKeys(b.record), sortKeys(a.record), 'record ' + label);
    assert.equal(b.front, a.front, 'primary page ' + label);
    assert.deepEqual(b.others, a.others, 'stored pages ' + label);
    assert.deepEqual(sortKeys(b.fields), sortKeys(a.fields), 'worker fields ' + label);
    if (a.record) seen.record++;
    if (a.calls.some(c => c.startsWith('aiReadSefach'))) seen.merged++;
    if (a.fields && a.fields.__scanCheck.length) seen.check++;
    if ((a.others || []).some(o => o.contract)) seen.contract++;
    if (a.record && a.record.__fromPassport) seen.resident++;
    if (a.fields && a.fields.docChildren) seen.kids++;
    const ca = count(a.calls), cb = count(b.calls);
    // the ספח read started early (beside page 1's full read): a read the old code made too, unless page 1 then read as
    // no ID card or passport — only then may the new code have made ספח reads (and their zoomed re-reads) the old did not
    const page1Doc = !!(pages[0].doc && (pages[0].doc.type === 'israeli_id' || pages[0].doc.type === 'passport'));
    const wasted = new Set(page1Doc ? [] : b.early);
    b.calls.forEach((c, i) => { if (wasted.has(b.on[i]) && (c.startsWith('aiReadSefach') || c === 'aiVerifyFields')) cb[c]--; });
    // a half asked again alone only after its first answer failed
    for (const k of Object.keys(cb).filter(k => k.endsWith(':again'))) delete cb[k];
    for (const k of Object.keys(cb)) assert.ok(cb[k] <= (ca[k] || 0), `AI calls ${k}: ${cb[k]} > ${ca[k] || 0} ` + label);
  });
}
// the pure pieces on their own
await run('check digit', () => {
  for (const [id, ok] of [['123456782', true], ['039337423', true], ['123456789', false], ['12345678', false], ['', false]]) assert.equal(SP.isValidIsraeliId(id), ok, id);
});
await run('names: a reference decides between two readings', () => {
  const r = SP.pickName([{ v: 'משה', src: 'full' }, { v: 'משר', src: 'zoom' }], ['MOSHE'], false);
  assert.deepEqual({ ...r }, { v: 'משה', unsure: false });
  assert.deepEqual({ ...SP.mrzNames('P<ISRCOHEN<<MOSHE<DAVID'.padEnd(44, '<')) }, { surname: 'COHEN', given: 'MOSHE DAVID' });
});
await run('a page read as no ID card or passport is asked again, never answered from the cache', async () => {
  const cache = new Map(), answers = [{ type: 'other' }, { type: 'passport', surname: 'SAMPLE', given: 'TEST', passportNo: 'X0000000' }];
  let asked = 0;
  const deps = { readDoc: async () => answers[Math.min(asked++, 1)], extraPageReader: () => null, verifierFor: () => async () => ({}), verifyOneFor: () => async () => null, detect: async q => ({ img: q, kind: null }) };
  const page = [{ b64: 'AAAA', mediaType: 'image/jpeg', kind: 'passport', upright: true }];
  const con = newCtx.console, warn = con.warn; let said = ''; con.warn = m => { said = String(m); };
  try {
    const a = await SP.readPages(page, deps, cache);
    assert.equal(a.record, null);
    assert.match(said, /took for passport read as type "other"/);
    const b = await SP.readPages(page, deps, cache);
    assert.equal(asked, 2, 'the AI asked again');
    assert.equal(b.record && b.record.type, 'passport');
    await SP.readPages(page, deps, cache);
    assert.equal(asked, 2, 'a passport read is kept');
  } finally { con.warn = warn; }
});
// An ID card short of core fields with a ספח in the scan: a contract or other page is not read ahead as a ספח — the
// ספח fills the fields, and the page is then not read at all; with no ספח or card back it is still read (ahead).
const appendixRun = async pages => {
  const imgs = Object.fromEntries(pages.map(p => [p.b64, p])), calls = [];
  const call = async (action, body) => {
    calls.push(action + ':' + body.image);
    if (action === 'aiReadDoc') return { parsed: { type: 'israeli_id', given: 'דוד', surname: 'כהן', idNo: '123456782' } };
    if (action === 'aiReadSefach') return { parsed: clone(imgs[body.image].read || { type: 'israeli_id' }) };
    return { error: 'unexpected ' + action };
  };
  const rd = SP.readers(call, () => async () => ({}));
  const res = await SP.readPages(pages.map(p => ({ b64: p.b64, mediaType: 'image/jpeg', kind: p.kind, upright: true })), {
    readDoc: rd.readDoc, extraPageReader: rd.extraPageReader, verifierFor: () => async () => ({}),
    verifyOneFor: () => async () => null, detect: async () => { throw new Error('no page needs turning here'); },
  });
  return { res, calls };
};
const SEFACH_READ = { type: 'israeli_id', dob: '01/02/1990', sex: 'M', address: 'הרצל', city: 'תל אביב' };
await run('an ID card with a ספח: the contract and other pages are not read ahead as a ספח', async () => {
  const { res, calls } = await appendixRun([{ b64: 'I', kind: 'id_front' }, { b64: 'C', kind: 'contract' }, { b64: 'S', kind: 'sefach', read: SEFACH_READ }, { b64: 'O', kind: 'other' }]);
  assert.equal(res.record.city, 'תל אביב');
  assert.ok(calls.some(c => c.endsWith(':S')), 'the ספח read');
  assert.ok(!calls.some(c => c.endsWith(':O')), 'the other page after the ספח not read: ' + calls.join());
  // the contract before the ספח: read in its turn (the core still missing then), never ahead of it
  assert.ok(calls.some(c => c.endsWith(':C')), 'the contract before the ספח read in its turn: ' + calls.join());
  // the contract after the ספח: the core is filled by then, so it is not read
  const a = await appendixRun([{ b64: 'I', kind: 'id_front' }, { b64: 'S', kind: 'sefach', read: SEFACH_READ }, { b64: 'C', kind: 'contract' }]);
  assert.ok(!a.calls.some(c => c.endsWith(':C')), 'the contract after the ספח not read: ' + a.calls.join());
  const b = await appendixRun([{ b64: 'I', kind: 'id_front' }, { b64: 'C', kind: 'contract' }]);
  assert.ok(b.calls.some(c => c.endsWith(':C')), 'with no ספח the contract is still read: ' + b.calls.join());
});
// A visa (docs/scan.md → Visas): a visa page is read on its own (aiReadVisa) beside the other pages — never as the
// primary, never by the ספח reader — and its reads make the scan's visa; a scan of a visa alone gives the visa and no
// record. The old code had no visa: these are the scan process's own checks, on the same stand-in AI.
const visaRun = async (pages, docOf) => {
  const imgs = Object.fromEntries(pages.map(p => [p.b64, p])), calls = [];
  let visaAsked; const visaSeen = new Promise(r => { visaAsked = r; });
  const call = async (action, body) => {
    calls.push(action + (body.part ? ':' + body.part : ''));
    const pg = imgs[body.image];
    if (action === 'aiReadVisa') { visaAsked(); return { parsed: { ...pg.visa, fieldBoxes: { passportNo: BOX, validUntil: BOX } } }; }
    // the primary's read waits until the visa's has been asked (at most 2 s): the two run side by side
    if (action === 'aiReadDoc') { await Promise.race([visaSeen, new Promise(r => setTimeout(r, 2000))]); return { parsed: clone(docOf(pg)) }; }
    if (action === 'aiReadSefach') return { parsed: { type: 'israeli_id' } };
    return { error: 'unexpected ' + action };
  };
  const verifierFor = img => async jobs => { calls.push('aiVerifyFields'); return Object.fromEntries(jobs.filter(j => j.field === 'validUntil').map(j => [j.field, '31.12.2027'])); };
  const rd = SP.readers(call, verifierFor);
  const t0 = Date.now();
  const res = await SP.readPages(pages.map(p => ({ b64: p.b64, mediaType: 'image/jpeg', kind: p.kind, upright: true })), {
    readDoc: rd.readDoc, extraPageReader: rd.extraPageReader, readVisa: rd.readVisa, verifierFor,
    verifyOneFor: () => async () => null, detect: async () => { throw new Error('no page needs turning here'); },
  });
  return { res, calls, ms: Date.now() - t0 };
};
const VISA_READ = { type: 'visa', given: 'SAMPLE', surname: 'TESFAY', passportNo: '1234/56789', visaNo: '123-4567890-12', visaType: 'Temp Working Permit', validUntil: '30/12/2027' };
const PASS_READ = { type: 'passport', given: 'SAMPLE', surname: 'TESFAY', passportNo: '123456789', dob: '01/02/1990', expiry: '01/02/2030', mrzName: 'TESFAY<<SAMPLE<<<<<<<<<<<<<<<<<<<<<<<<', mrzLine2: '1234567897ERI9002010M3002016<<<<<<<<<<<<<<04' };
await run('visa: with a passport, read beside it — the passport the primary, the visa its own, no ספח read', async () => {
  const { res, calls, ms } = await visaRun([{ b64: 'P', kind: 'passport' }, { b64: 'V', kind: 'visa', visa: VISA_READ }], () => PASS_READ);
  assert.ok(ms < 1500, 'the visa\'s read started beside the passport\'s, not after it: ' + ms + ' ms');
  assert.equal(res.record.type, 'passport');
  assert.equal(res.pages.map(p => p.kind + (p.primary ? '*' : '')).join(), 'passport*,visa');
  assert.equal(res.visa.passportNo, '1234/56789');
  assert.equal(res.visa.validUntil, '31/12/2027', 'the zoomed re-read of the date');
  assert.deepEqual(count(calls), { aiReadDoc: 1, aiReadVisa: 1, aiVerifyFields: 1 });
});
await run('visa: alone — the visa, no record, no full read', async () => {
  const { res, calls } = await visaRun([{ b64: 'V', kind: 'visa', visa: VISA_READ }], () => null);
  assert.equal(res.record, null);
  assert.equal(res.visa.visaType, 'Temp Working Permit');
  assert.ok(!calls.includes('aiReadDoc') && calls.includes('aiReadVisa'));
});
await run('visa: after an ID card missing fields, the visa page is not read as a ספח', async () => {
  const { res, calls } = await visaRun([{ b64: 'I', kind: 'id_front' }, { b64: 'V', kind: 'visa', visa: VISA_READ }],
    () => ({ type: 'israeli_id', given: 'דוד', surname: 'כהן', idNo: '123456782' }));
  assert.equal(res.record.type, 'israeli_id');
  assert.ok(!calls.some(c => c.startsWith('aiReadSefach')), calls.join());
  assert.equal(res.visa.visaNo, '123-4567890-12');
});
await run('visa: a page taken for a passport that the full read calls a visa is read as one', async () => {
  const { res, calls } = await visaRun([{ b64: 'V', kind: 'passport', visa: VISA_READ }, { b64: 'P', kind: 'passport' }], pg => (pg.b64 === 'V' ? { type: 'visa' } : PASS_READ));
  assert.equal(res.pages.map(p => p.kind + (p.primary ? '*' : '')).join(), 'visa,passport*');
  assert.equal(res.visa.passportNo, '1234/56789');
  assert.equal(count(calls).aiReadVisa, 1);
});
await run('visa: a printed visa the full read calls a passport — a slashed number, no zone — is read as a visa', async () => {
  const asPassport = { type: 'passport', given: 'SAMPLE', surname: 'TESFAY', passportNo: '628/90479', expiry: '02/05/2027' };
  const { res, calls } = await visaRun([{ b64: 'V', kind: 'passport', visa: VISA_READ }], () => asPassport);
  assert.equal(res.record, null, 'no passport record: the worker\'s number is not written over');
  assert.equal(res.pages.map(p => p.kind).join(), 'visa');
  assert.equal(count(calls).aiReadVisa, 1);
  // a real passport — its zone read, or a number with no slash — stays a passport
  assert.equal(SP.visaLike({ type: 'passport', passportNo: '628/90479', mrzLine2: 'X1234567<8ERI9001017M2705021<<<<<<<<<<<<<<04' }), false);
  assert.equal(SP.visaLike({ type: 'passport', passportNo: 'EP1234567' }), false);
  assert.equal(SP.visaLike({ type: 'visa' }), true);
});
await run('visa: a printed visa read as a passport with no slash and no zone — the visa\'s read decides', async () => {
  const asPassport = { type: 'passport', given: 'SAMPLE', surname: 'TESFAY', passportNo: '462890479', expiry: '02/05/2027' };
  let { res, calls } = await visaRun([{ b64: 'V', kind: 'passport', visa: VISA_READ }], () => asPassport);
  assert.equal(res.record, null, 'the visa\'s read found a visa: no passport record');
  assert.equal(res.pages.map(p => p.kind).join(), 'visa');
  assert.equal(res.visa.visaNo, '123-4567890-12');
  assert.equal(count(calls).aiReadVisa, 1);
  // a real passport whose zone the read missed: the visa's read finds no visa — it stays the passport
  ({ res } = await visaRun([{ b64: 'P', kind: 'passport', visa: { type: 'visa' } }], () => asPassport));
  assert.equal(res.record && res.record.type, 'passport');
  assert.equal(res.visa, null);
  // a passport with its zone read: never sent to the visa's read
  ({ res, calls } = await visaRun([{ b64: 'P', kind: 'passport', visa: VISA_READ }], () => ({ ...asPassport, mrzLine2: 'X1234567<8ERI9001017M2705021<<<<<<<<<<<<<<04' })));
  assert.equal(res.record.type, 'passport');
  assert.equal(count(calls).aiReadVisa || 0, 0);
  assert.equal(SP.visaFound({ validUntil: '02/05/2027', visaType: 'Temp Working Permit' }), true);
  assert.equal(SP.visaFound({ validUntil: '02/05/2027' }), false);
});
await run('visa: into the worker window — names only where empty, the passport number compared as letters and digits', () => {
  const plain = v => JSON.parse(JSON.stringify(v));
  // the same number written with a slash: no mark; empty names filled, a name kept
  let r = plain(SP.visaWorkerFields({ docType: 'passport', docId: '462890479', docGiven: 'YONAS', docSurname: '' }, { given: 'SAMPLE', surname: 'TESFAY', passportNo: '4628/90479' }));
  assert.deepEqual(r, { fields: { docSurname: 'TESFAY' }, mismatch: null, notWorkPermit: false });
  // another number: the visa's replaces the worker's (a newer visa may name a new passport — owner, 2026-12-17), framed "check"
  r = plain(SP.visaWorkerFields({ docType: 'passport', docId: 'X0000000', __scanCheck: ['docDob'] }, { passportNo: '4628/90479' }));
  assert.deepEqual(r, { fields: { docId: '4628/90479', __scanCheck: ['docDob', 'docId'] }, mismatch: { visa: '4628/90479', worker: 'X0000000' }, notWorkPermit: false });
  // no number yet: the visa's as printed, as a passport; an Israeli ID's number is never compared
  assert.deepEqual(plain(SP.visaWorkerFields({ docType: 'israeli_id', docId: '' }, { passportNo: '4628/90479' })), { fields: { docId: '4628/90479', docType: 'passport' }, mismatch: null, notWorkPermit: false });
  // a new worker from a visa alone (owner, 2026-12-17): its names, number as printed, birth date, the zone's sex and
  // its valid-until date as the document's expiry
  assert.deepEqual(plain(SP.visaWorkerFields({}, { given: 'SAMPLE', surname: 'OTHERNAME', passportNo: 'ab 12/34', dob: '05/06/1991', sex: 'f', validUntil: '30/12/2027' }, true)),
    { fields: { docGiven: 'SAMPLE', docSurname: 'OTHERNAME', docDob: '05/06/1991', docExpiry: '30/12/2027', docSex: 'F', docId: 'AB12/34', docType: 'passport' }, mismatch: null, notWorkPermit: false });
  // the expiry: a visa alone on a worker with one keeps it; a visa beside a passport never gives it
  assert.deepEqual(plain(SP.visaWorkerFields({ docExpiry: '01/02/2031' }, { validUntil: '30/12/2027' }, true)).fields, {});
  assert.deepEqual(plain(SP.visaWorkerFields({}, { validUntil: '30/12/2027' }, false)).fields, {});
  assert.deepEqual(plain(SP.visaWorkerFields({}, { validUntil: '31/02/2027' }, true)).fields, {});
  // the sex only where the worker has none, and only M / F
  assert.deepEqual(plain(SP.visaWorkerFields({ docSex: 'M' }, { sex: 'F' })).fields, {});
  assert.deepEqual(plain(SP.visaWorkerFields({}, { sex: 'X' })).fields, {});
  assert.deepEqual(plain(SP.visaWorkerFields({ docType: 'israeli_id', docId: '123456782' }, { passportNo: '4628/90479' })), { fields: {}, mismatch: null, notWorkPermit: false });
  // the paper temporary licence: its birth date only where the worker has none; "not a work permit" said
  assert.deepEqual(plain(SP.visaWorkerFields({ docDob: '' }, { dob: '1/2/1990', workAllowed: false })), { fields: { docDob: '01/02/1990' }, mismatch: null, notWorkPermit: true });
  assert.deepEqual(plain(SP.visaWorkerFields({ docDob: '03/04/1991' }, { dob: '01/02/1990', workAllowed: true })), { fields: {}, mismatch: null, notWorkPermit: false });
  assert.deepEqual(plain(SP.visaWorkerFields({ docDob: '' }, { dob: '00/00/1990' })).fields, {});
  // one page that says it is no work permit makes the visa so; a working permit alone makes it one
  assert.equal(SP.mergeVisa([{ visaNo: '1', workAllowed: true }, { workAllowed: false }]).workAllowed, false);
  assert.equal(SP.mergeVisa([{ visaNo: '1', workAllowed: true }, { workAllowed: null }]).workAllowed, true);
  assert.equal('workAllowed' in SP.mergeVisa([{ visaNo: '1', workAllowed: null }]), false);
  assert.equal(SP.passKey(' ab-12/3 '), 'AB123');
  assert.equal(SP.visaDateIso('31/12/2027') + SP.visaDateIso('1.2.2028') + '|' + SP.visaDateIso('31/02/2027') + SP.visaDateIso(''), '2027-12-312028-02-01|');
  assert.equal(SP.mergeVisa([null, { validUntil: '01/01/2027' }, { validUntil: '02/02/2027', visaNo: '1' }]).visaNo, '1');
  assert.equal(SP.mergeVisa([null, {}]), null);
});
// read.ts: a ספח after a page 1 the scanner calls an ID card or passport is asked as soon as both are upright — beside
// page 1's full read, not after it; the record is the same
await run('a ספח read starts beside page 1\'s full read (page 1 an ID card or passport)', async () => {
  for (const kind of ['id_front', 'passport']) {
    let docAnswered = false, sefachAskedEarly = false, release;
    const gate = new Promise(r => { release = r; });
    const call = async (action, body) => {
      if (action === 'aiReadDoc') { await Promise.race([gate, new Promise(r => setTimeout(r, 2000))]); docAnswered = true;
        return { parsed: kind === 'passport' ? { type: 'passport', given: 'A', surname: 'B', passportNo: 'X1234567', mrzLine2: 'X' } : { type: 'israeli_id', given: 'דוד', surname: 'כהן', idNo: '123456782' } }; }
      if (action === 'aiReadSefach') { if (!docAnswered) { sefachAskedEarly = true; release(); } return { parsed: body.part === 'family' ? { spouse: null, children: [] } : { type: 'israeli_id', city: 'חיפה', address: 'הרצל', idNo: '039337423' } }; }
      return { error: 'unexpected ' + action };
    };
    const rd = SP.readers(call, () => async () => ({}));
    const res = await SP.readPages([{ b64: 'P1', mediaType: 'image/jpeg', kind, upright: true }, { b64: 'S', mediaType: 'image/jpeg', kind: 'sefach', upright: true }], {
      readDoc: rd.readDoc, extraPageReader: rd.extraPageReader, verifierFor: () => async () => ({}), verifyOneFor: () => async () => null,
      detect: async () => { throw new Error('no page needs turning here'); } });
    assert.ok(sefachAskedEarly, kind + ': the ספח asked before page 1\'s read answered');
    assert.equal(res.record.city, 'חיפה', kind + ': merged as before');
    assert.equal(res.pages[0].primary, true);
  }
});
// ai.ts readSefachPage: a failed half is asked again alone (the other kept); the full read only when that fails too
await run('ספח: a failed half asked again alone; the full read only when both fail', async () => {
  const run1 = async answers => {
    const calls = [], n = {};
    const call = async (action, body) => {
      const k = body.part || 'full'; n[k] = (n[k] || 0) + 1; calls.push(k);
      return { parsed: answers[k] ? answers[k](n[k]) : null };
    };
    const p = await SP.readers(call, () => async () => ({})).readSefachPage({ b64: 'S', mediaType: 'image/jpeg' });
    return { p, calls };
  };
  const holder = () => ({ type: 'israeli_id', city: 'חיפה' }), family = () => ({ spouse: { surname: 'כהן', given: 'רות', idNo: '' }, children: [{ name: 'דן' }] });
  let r = await run1({ holder, family: k => (k === 1 ? null : family()) });
  assert.deepEqual(r.calls.sort(), ['family', 'family', 'holder']);
  assert.equal(r.p.city, 'חיפה'); assert.equal(r.p.children.length, 1);
  r = await run1({ holder: k => (k === 1 ? null : holder()), family });
  assert.deepEqual(r.calls.sort(), ['family', 'holder', 'holder']);
  assert.equal(r.p.spouse.given, 'רות');
  r = await run1({ holder, full: () => ({ type: 'israeli_id', city: 'עכו' }) });
  assert.deepEqual(r.calls.sort(), ['family', 'family', 'full', 'holder'], 'the half failed again: the full read');
  assert.equal(r.p.city, 'עכו');
  r = await run1({ full: () => ({ type: 'israeli_id', city: 'עכו' }) });
  assert.deepEqual(r.calls.sort(), ['family', 'full', 'holder'], 'both failed: the full read at once');
});
// ai.ts: a whole-page read sends the page's AI copy (shrink.ts: at most 1568 px); the zoomed re-reads cut the full page
await run('AI copy: whole-page reads get the copy, the zoomed re-reads the full page', async () => {
  const sent = [], cut = [];
  const call = async (action, body) => { sent.push(action + ':' + body.image); return { parsed: action === 'aiReadVisa' ? { passportNo: '1', fieldBoxes: { passportNo: BOX } } : { type: 'israeli_id', city: 'חיפה', fieldBoxes: { city: BOX } } }; };
  const verifierFor = img => async () => { cut.push(img.b64); return {}; };
  const rd = SP.readers(call, verifierFor, async img => ({ b64: 'small-' + img.b64, mediaType: 'image/jpeg' }));
  await rd.readDoc({ b64: 'D', mediaType: 'image/png' });
  await rd.readSefachPage({ b64: 'S', mediaType: 'image/png' });
  await rd.readVisa({ b64: 'V', mediaType: 'image/png' });
  assert.deepEqual(sent.sort(), ['aiReadDoc:small-D', 'aiReadSefach:small-S', 'aiReadSefach:small-S', 'aiReadVisa:small-V']);
  assert.deepEqual(cut.sort(), ['S', 'V']);
  // the copy's size: the long side at most 1568 (the AI's own limit), a page that fits sent as it is; Haiku's kind and turn on 800
  assert.equal(SP.AI_COPY_MAX, 1568); assert.equal(SP.DETECT_MAX, 800);
  assert.deepEqual({ ...SP.fitSize(4000, 3000, 1568) }, { w: 1568, h: 1176 });
  assert.deepEqual({ ...SP.fitSize(1190, 3368, 1568) }, { w: 554, h: 1568 });
  assert.equal(SP.fitSize(1280, 960, 1568), null);
  assert.equal(SP.fitSize(1568, 1000, 1568), null);
  assert.deepEqual({ ...SP.fitSize(1280, 960, 800) }, { w: 800, h: 600 });
});
// crop.ts: the zoomed re-reads' boxes cut from the page decoded once (one aiVerifyFields request's)
await run('crops: the page decoded once for all its field boxes', async () => {
  let decoded = 0;
  const doc = newCtx.document, Img = newCtx.Image;
  newCtx.Image = class { constructor() { this.naturalWidth = 1000; this.naturalHeight = 600; } decode() { decoded++; return Promise.resolve(); } };
  newCtx.document = { ...doc, createElement: () => ({ width: 0, height: 0, getContext: () => ({ drawImage() {} }), toDataURL: t => 'data:' + t + ';base64,CROP' }) };
  try {
    const crops = await SP.cropFields({ b64: 'PAGE', mediaType: 'image/jpeg' }, [BOX, undefined, { x0: 0.5, y0: 0.5, x1: 0.9, y1: 0.6 }]);
    assert.equal(decoded, 1, 'one decode for three boxes');
    assert.deepEqual(crops.map(c => c && c.b64), ['CROP', null, 'CROP']);
    assert.deepEqual(await SP.cropFields({ b64: 'PAGE', mediaType: 'image/jpeg' }, [undefined]), [null]);
    assert.equal(decoded, 1, 'no box: nothing decoded');
  } finally { newCtx.Image = Img; newCtx.document = doc; }
});
// ai.ts timedCall: a hung AI request is abandoned (its signal aborted) with a plain error; an answer in time is kept
await run('AI request: abandoned after its time with an error, its fetch aborted; an answer in time kept', async () => {
  let signal = null;
  const warned = [], plain = v => JSON.parse(JSON.stringify(v));
  newCtx.console.warn = m => warned.push(String(m));
  try {
    const hung = await SP.timedCall(s => { signal = s; return new Promise(() => {}); }, 'aiReadDoc', 30);
    assert.deepEqual(plain(hung), { error: SP.AI_TIMEOUT_ERROR });
    assert.equal(signal.aborted, true);
    assert.ok(warned.some(m => m.startsWith('aiReadDoc: ' + SP.AI_TIMEOUT_ERROR)), warned.join(' | '));
    const ok = await SP.timedCall(s => { signal = s; return Promise.resolve(new Response('{"ok":true,"parsed":{"type":"passport"}}')); }, 'aiReadDoc', 1000);
    assert.deepEqual(plain(ok), { ok: true, parsed: { type: 'passport' } });
    assert.equal(signal.aborted, false);
    assert.equal(await SP.timedCall(() => Promise.reject(new Error('down')), 'aiReadDoc', 1000), null);
    assert.equal(SP.AI_ABORT_MS, 100000);
  } finally { newCtx.console.warn = () => {}; }
});
console.log(`scan process: ${passed} passed, ${failed} failed (${N} generated scans: ${JSON.stringify(seen)})`);
process.exit(failed ? 1 : 0);
