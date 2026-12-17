// The scan process's session (src/scan-process/session.ts, docs/scan.md → Reading): a read still in work when
// the scan window closes, or a new scan starts, stores nothing when it ends — no pages for the next worker
// (window.__aiScanImage / __aiPacketOtherPages, sessionPages(), scanDocument()), and a Scan again closed without
// Done keeps the scan already in memory. session.ts is bundled here with Vite, its imports replaced by stubs
// (readPages answers when the test says so).
//
//   node tests/scan/scan-read.test.mjs
import assert from 'node:assert/strict';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const SESSION = path.join(ROOT, 'src/scan-process/session.ts');
let failed = 0, passed = 0;
async function run(label, fn) {
  try { await fn(); passed++; console.log(`PASS ${label}`); }
  catch (e) { failed++; console.log((process.env.GITHUB_ACTIONS ? '::error::' : '') + `FAIL ${label}: ${String(e && e.stack || e).split('\n').slice(0, 8).join(' | ')}`); }
}

// every import of session.ts but itself → a stub; readPages waits for globalThis.__readPages
const STUBS = {
  './read': 'export const readPages = (...a) => globalThis.__readPages(...a);',
  './ai': 'export const readDoc = null, extraPageReader = null, verifierFor = null, verifyOneFor = null, readVisa = null;',
  './worker': 'export const workerFields = r => ({ ...r });',
  './he': 'export const heShadowFields = () => null;',
  './mrz': 'export const mrzFields = m => m; export const parseMrz = (t, y, k) => (k === \'visa\' ? { visaNo: t.split(\'\\n\')[1] } : null);',
  '@/scan/doctype': 'export const detectDoctype = async () => ({ kind: null }); export const rotateImage = async b => b;',
  '@/scan/server': 'export const newScanSession = () => { globalThis.__sessions = (globalThis.__sessions || 0) + 1; };',
  '@/manager/data/telemetry': 'export const reportTiming = () => {};',
};
const res = await build({
  configFile: false, root: ROOT, logLevel: 'silent', publicDir: false, define: { 'process.env.NODE_ENV': '"production"' },
  plugins: [{ name: 'stubs', enforce: 'pre',
    resolveId(id, importer) { return importer && path.resolve(importer) === SESSION && id in STUBS ? '\0stub:' + id : null; },
    load(id) { return id.startsWith('\0stub:') ? STUBS[id.slice(6)] : null; } }],
  build: { write: false, minify: false, emptyOutDir: false, target: 'es2019',
    lib: { entry: SESSION, formats: ['iife'], name: 'ScanSession', fileName: () => 's.js' } },
});
const code = (Array.isArray(res) ? res : [res]).flatMap(r => r.output).find(o => o.type === 'chunk').code;

function fresh() {
  const ctx = { console };
  ctx.window = ctx; ctx.globalThis = ctx;
  let answer = null;
  ctx.__readPages = () => new Promise(resolve => { answer = resolve; });
  vm.createContext(ctx);
  vm.runInContext(code, ctx);
  return { ctx, S: ctx.ScanSession, answer: () => answer };
}
const page = (b64, kind, primary) => ({ b64, mediaType: 'image/jpeg', kind, primary, read: { idNo: b64 }, contract: false });
const reply = name => ({ record: { given: name }, pages: [page(name + '-front', 'id_front', true), page(name + '-back', 'sefach', false)] });
const input = [{ b64: 'x', mediaType: 'image/jpeg', kind: 'id_front', upright: true }];

await run('a read that ends after resetScan() stores nothing for the next worker', async () => {
  const { ctx, S, answer } = fresh();
  S.resetScan();
  const p = S.readScan(input, () => {});
  await Promise.resolve();
  S.resetScan();                 // the window closed; "Add worker" (or a new scan) started over
  answer()(reply('A'));
  assert.equal(await p, null);
  assert.equal(ctx.__aiScanImage, null);
  assert.equal(ctx.__aiPacketOtherPages.length, 0);
  assert.equal(S.sessionPages().length, 0);
  assert.equal(S.scanDocument({}), null);
});

await run('a Scan again closed without Done: cancelRead() drops the read and keeps the scan before it', async () => {
  const { ctx, S, answer } = fresh();
  S.resetScan();
  const first = S.readScan(input, () => {});
  await Promise.resolve();
  answer()(reply('A'));
  assert.ok(await first);
  assert.equal(ctx.__aiScanImage.b64, 'A-front');
  const again = S.readScan(input, () => {});
  await Promise.resolve();
  S.cancelRead();               // the scanner closed while it read
  answer()(reply('B'));
  assert.equal(await again, null);
  assert.equal(ctx.__aiScanImage.b64, 'A-front');
  assert.equal(S.sessionPages().map(p => p.b64).join(), 'A-front,A-back');
  assert.equal(S.scanDocument({}).read.given, 'A');
});

await run('a read nothing cancelled stores its pages', async () => {
  const { ctx, S, answer } = fresh();
  S.resetScan();
  const p = S.readScan(input, () => {});
  await Promise.resolve();
  answer()(reply('C'));
  assert.equal((await p).record.given, 'C');
  assert.equal(ctx.__aiScanImage.b64, 'C-front');
  assert.equal(ctx.__aiPacketOtherPages.map(p => p.b64).join(), 'C-back');
});

// A visa (docs/scan.md → Visas): its pages go to the save marked with the scan's visa, never into the reads the
// record was made of; a scan of a visa alone is no failure (the manager's, the HR's and the supplier's alike — owner,
// 2026-12-17); a visa page that gave nothing, alone, is.
const visaPage = (b64, read) => ({ ...page(b64, 'visa', false), read });
const VISA = { type: 'visa', given: 'SAMPLE', passportNo: '1234/56789', validUntil: '31/12/2027' };
await run('a visa alone: no record, the visa, its pages kept for the save only', async () => {
  const { ctx, S, answer } = fresh();
  S.resetScan();
  const p = S.readScan([{ b64: 'v', mediaType: 'image/jpeg', kind: 'visa', upright: true, mrz: ['V<ISR', 'B10123456'] }], () => {});
  await Promise.resolve();
  answer()({ record: null, pages: [visaPage('V-1', VISA)], visa: VISA });
  const r = await p;
  assert.equal(r.record, null);
  assert.equal(r.visa.validUntil, '31/12/2027');
  assert.equal(ctx.__aiScanImage, null);
  assert.equal(JSON.stringify(ctx.__aiPacketOtherPages.map(x => [x.b64, x.kind, x.visa.passportNo])), '[["V-1","visa","1234/56789"]]');
  // the full document of a visa alone: its pages only, no read; the visa's read and what its document is saved with
  const d = S.scanDocument({ docGiven: 'x' });
  assert.equal(JSON.stringify([d.pages.map(x => x.doctype + (x.primary ? '*' : '')), d.read, d.reads, d.scanned, d.visa.passportNo, d.visaSaved]),
    '[["visa"],{},[],{},"1234/56789",{"expiry":"2027-12-31"}]');
});

await run('a visa page alone that gave no field is no document', async () => {
  const { ctx, S, answer } = fresh();
  S.resetScan();
  const p = S.readScan(input, () => {});
  await Promise.resolve();
  answer()({ record: null, pages: [visaPage('V-1', null)], visa: null });
  assert.equal(await p, null);
  assert.equal(ctx.__aiPacketOtherPages.length, 0);
});

await run('a passport with its visa: the visa page marked for the save, out of the reads; its zone in shadow', async () => {
  const { ctx, S, answer } = fresh();
  S.resetScan();
  const two = [input[0], { b64: 'v', mediaType: 'image/jpeg', kind: 'visa', upright: true, mrz: ['V<ISR', 'B10123456'] }];
  const p = S.readScan(two, () => {});
  await Promise.resolve();
  answer()({ record: { given: 'P' }, pages: [page('P-front', 'passport', true), visaPage('V-1', VISA)], visa: VISA });
  const r = await p;
  assert.equal(r.record.given, 'P');
  assert.equal(r.reads.length, 0);
  assert.equal(r.visa.passportNo, '1234/56789');
  assert.equal(ctx.__aiScanImage.b64, 'P-front');
  assert.equal(JSON.stringify(ctx.__aiPacketOtherPages.map(x => [x.kind, !!x.visa, x.contract])), '[["visa",true,false]]');
  const d = S.scanDocument({ docGiven: 'P' });
  assert.equal(d.pages.map(x => x.doctype).join(), 'passport,visa');
  assert.equal(d.visaShadow.visaNo, 'B10123456');
  assert.equal(JSON.stringify([d.visa.validUntil, d.visaReads.map(r => r.passportNo), d.visaSaved]), '["31/12/2027",["1234/56789"],{"expiry":"2027-12-31"}]');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
