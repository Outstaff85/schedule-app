// Small speedups of the manager app that must give the same results (docs/tests.md → Manager speedups):
// src/manager/contracts.ts, src/manager/workers-core.ts and src/manager/logic/functions.ts, bundled in memory with
// Vite and run in node on a stub localStorage, a stub Firestore backend (its ID token) and a stub fetch:
//  - a worker's template list is read once per login, firm and worker for 5 minutes (worker-window-7); another worker,
//    another firm (a super-admin's switch) or another login reads its own; a save / change / delete / seal change
//    forgets every kept list; a failed read is not kept; Admin's list ('all') and a client's are never kept;
//  - the Workers search through the per-list search text (searchIndex) finds exactly what the old per-key search did
//    (tabs-9): name, document names, phone, the clients' name and object, the ID / passport number without dashes;
//  - the contract functions' warm-up sends one ping each, at most once per 4 minutes (C32);
//  - a field search reads only the pages it sends (worker-window-2): the first page and 3 others, or the ספח pages
//    first for the address fields, never the signature.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'vite';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
let passed = 0, failed = 0;
async function run(label, fn) {
  try { const r = await fn(); passed++; console.log(`PASS ${label}${r ? ' — ' + r : ''}`); }
  catch (e) { failed++; console.log((process.env.GITHUB_ACTIONS ? '::error::' : '') + `FAIL ${label}: ${String(e && e.stack || e).split('\n').slice(0, 12).join(' | ')}`); }
}

class Store {
  constructor() { this.m = new Map(); }
  getItem(k) { return this.m.has(k) ? this.m.get(k) : null; }
  setItem(k, v) { this.m.set(k, String(v)); }
  removeItem(k) { this.m.delete(k); }
  key(i) { return [...this.m.keys()][i] ?? null; }
  get length() { return this.m.size; }
  clear() { this.m.clear(); }
}
const ls = new Store();
globalThis.localStorage = ls;
globalThis.sessionStorage = new Store();
globalThis.window = globalThis;
globalThis.location = { search: '', pathname: '/', href: 'http://localhost/', origin: 'http://localhost', hostname: 'localhost' };
const el = () => ({ style: {}, dataset: {}, setAttribute() {}, appendChild() {}, addEventListener() {}, classList: { add() {}, remove() {}, toggle() {} } });
const head = el();
globalThis.document = { head, createElement: el, createTextNode: () => ({}), getElementsByTagName: () => [head], getElementById: () => null,
  addEventListener() {}, removeEventListener() {}, documentElement: el(), body: el(), querySelector: () => null, querySelectorAll: () => [] };
if (typeof globalThis.navigator === 'undefined') globalThis.navigator = { onLine: true, userAgent: 'node' };
globalThis.addEventListener = globalThis.addEventListener || (() => {});
// the Firestore backend already loaded (data/api.ts takes the page's shared load)
globalThis.__fsBackendLoad = Promise.resolve({ idToken: async () => 'tok' });

// the server: each call recorded; `failNext` makes the next list fail
const calls = [];
let failNext = false;
globalThis.fetch = async (url, init) => {
  const body = JSON.parse(init.body || '{}');
  calls.push({ url: String(url), body });
  if (body.ping) return { ok: true, status: 200, json: async () => ({ ok: true, pong: true }) };
  if (body.action === 'loadWorkerPages') return { ok: true, status: 200, json: async () => ({ ok: true, pages: body.fileIds.map(id => ({ fileId: id, b64: 'B' + id, mediaType: 'image/jpeg' })) }) };
  if (body.action === 'list' && failNext) { failNext = false; return { ok: false, status: 500, json: async () => ({ error: 'boom' }) }; }
  if (body.action === 'list') return { ok: true, status: 200, json: async () => ({ ok: true, templates: [{ id: 't' + calls.length, name: 'T' }], canManage: true }) };
  return { ok: true, status: 200, json: async () => ({ ok: true, template: { id: 'new', name: 'N' } }) };
};
const lists = () => calls.filter(c => c.body.action === 'list').length;

const res = await build({
  configFile: false, root: ROOT, logLevel: 'silent', publicDir: false, define: { 'process.env.NODE_ENV': '"production"' },
  resolve: { alias: { '@': path.join(ROOT, 'src') } },
  build: { write: false, minify: false, emptyOutDir: false, target: 'es2022',
    lib: { entry: path.join(HERE, 'minor-perf-entry.ts'), formats: ['es'], fileName: () => 'minor-perf.js' } },
});
const outputs = (Array.isArray(res) ? res : [res]).flatMap(r => r.output);
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'minor-perf-'));
for (const o of outputs) { const f = path.join(TMP, o.fileName); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, o.type === 'chunk' ? o.code : o.source); }
const M = await import(pathToFileURL(path.join(TMP, 'minor-perf.js')).href);
const setSession = (uid, tenant, viewing) => ls.setItem('schedMgr_session', JSON.stringify({ uid, role: viewing ? 'superadmin' : 'tenant_admin', tenantId: tenant, viewingTenantId: viewing || tenant }));

try {
  await run('a worker\'s template list is read once and kept; another worker reads its own', async () => {
    setSession('u1', 't1'); M.forgetTemplates(); calls.length = 0;
    const a = await M.listTemplates('w1'), b = await M.listTemplates('w1');
    assert.equal(lists(), 1); assert.equal(a, b);
    await Promise.all([M.listTemplates('w2'), M.listTemplates('w2')]);
    assert.equal(lists(), 2, 'two asks at once for w2 share one read');
  });
  await run('a save, a change, a delete and a seal change forget the kept lists', async () => {
    for (const change of [() => M.saveTemplate({ pdfBase64: 'x', name: 'N' }), () => M.updateTemplate('t', { name: 'M' }), () => M.deleteTemplate('t'), () => M.saveSeal('stamp', 'x')]) {
      await M.listTemplates('w1'); const before = lists();
      await M.listTemplates('w1'); assert.equal(lists(), before, 'kept');
      await change();
      await M.listTemplates('w1'); assert.equal(lists(), before + 1, 'read again after the change');
    }
  });
  await run('another firm (a super-admin\'s switch) and another login read their own list', async () => {
    M.forgetTemplates(); calls.length = 0;
    setSession('u1', 't1'); await M.listTemplates('w1');
    setSession('sa', null, 't2'); await M.listTemplates('w1');
    setSession('sa', null, 't3'); await M.listTemplates('w1');
    setSession('u2', 't1'); await M.listTemplates('w1');
    assert.equal(lists(), 4);
    assert.equal(calls[1].body.asTenantId, 't2'); assert.equal(calls[2].body.asTenantId, 't3');
  });
  await run('a failed read is not kept', async () => {
    setSession('u1', 't1'); M.forgetTemplates(); calls.length = 0; failNext = true;
    await assert.rejects(M.listTemplates('w1'));
    await M.listTemplates('w1');
    assert.equal(lists(), 2);
  });
  await run('the kept list is read again after 5 minutes', async () => {
    setSession('u1', 't1'); M.forgetTemplates(); calls.length = 0;
    const now = Date.now; let t = now();
    Date.now = () => t;
    try {
      await M.listTemplates('w1'); t += M.TEMPLATES_TTL_MS - 1000; await M.listTemplates('w1');
      assert.equal(lists(), 1);
      t += 2000; await M.listTemplates('w1');
      assert.equal(lists(), 2);
    } finally { Date.now = now; }
  });
  await run('Admin\'s list and a client\'s are read afresh each time', async () => {
    M.forgetTemplates(); calls.length = 0;
    await M.listTemplates(undefined, { kind: 'all' }); await M.listTemplates(undefined, { kind: 'all' });
    await M.listTemplates(undefined, { clientId: 'c1', kind: 'client' }); await M.listTemplates(undefined, { clientId: 'c1', kind: 'client' });
    assert.equal(lists(), 4);
  });

  await run('the Workers search through searchIndex finds what the per-key search did', () => {
    const clients = [{ id: 'c1', name: 'Site A', object: 'North gate' }, { id: 'c2', name: 'Beta', object: '' }];
    const W = (id, o) => ({ id, name: '', docGiven: '', docSurname: '', phone: '', docId: '', clientIds: [], status: 'active', notices: [], docLevel: 'ok', ...o });
    const list = [W('1', { name: 'Avi Cohen', docId: '12345678-2', clientIds: ['c1'] }), W('2', { name: 'Dana', docGiven: 'DANA', docSurname: 'LEVI', phone: '050-1234567', clientIds: ['c2'] }),
      W('3', { name: 'Ivan', docId: 'P 123 456' }), W('4', { name: 'Old', status: 'fired' })];
    const index = M.searchIndex(list, clients);
    for (const q of ['', 'avi', 'levi', '050', 'site a', 'north', 'beta', '123456782', '12345678-2', 'p123', '1', 'zzz', '  AVI ']) {
      const f = { ...M.NO_FILTERS, q };
      const fast = M.filterWorkers(list, f, clients, index).map(w => w.id).join();
      const slow = M.filterWorkers(list, f, clients).map(w => w.id).join();
      assert.equal(fast, slow, 'q=' + JSON.stringify(q));
    }
    assert.equal(M.filterWorkers(list, { ...M.NO_FILTERS, q: '123456782' }, clients, index).map(w => w.id).join(), '1');
    assert.equal(M.filterWorkers(list, { ...M.NO_FILTERS, q: 'north' }, clients, index).map(w => w.id).join(), '1');
  });

  await run('the contract functions are woken with one ping each, at most once per 4 minutes', async () => {
    calls.length = 0;
    M.warmCloudFunctions(M.CONTRACT_WARM_URLS()); M.warmCloudFunctions(M.CONTRACT_WARM_URLS());
    await new Promise(r => setTimeout(r, 0));
    const pings = calls.filter(c => c.body.ping).map(c => c.url).sort();
    assert.deepEqual(pings, [M.CONTRACTS_FN_URL, M.SIGN_FN_URL].sort());
  });
  await run('a field search reads at most 4 pages and never the signature; the address search the ספח pages first', async () => {
    const w = { id: 'w1', sigFileId: 'sig', scanPages: [{ fileId: 'p0', kind: 'id_front', primary: true }, { fileId: 'p1', kind: 'other' }, { fileId: 'p2', kind: 'other' },
      { fileId: 'p3', kind: 'other' }, { fileId: 'p4', kind: 'sefach' }, { fileId: 'p5', kind: 'other' }] };
    calls.length = 0;
    const a = await M.loadSearchPages(w, false);
    const asked = calls.filter(c => c.body.action === 'loadWorkerPages');
    assert.equal(asked.length, 1);
    assert.deepEqual(asked[0].body.fileIds, ['p0', 'p1', 'p2', 'p3']);
    assert.equal(a.front.b64, 'Bp0'); assert.deepEqual(a.others.map(p => p.b64), ['Bp1', 'Bp2', 'Bp3']);
    calls.length = 0;
    const b = await M.loadSearchPages(w, true);
    const asked2 = calls.filter(c => c.body.action === 'loadWorkerPages')[0].body.fileIds;
    assert.deepEqual(asked2, ['p4', 'p1', 'p2', 'p3'], 'the ספח first, then the others; the first page only when there is room');
    assert.equal(b.front, null); assert.deepEqual(b.others.map(p => p.b64), ['Bp4', 'Bp1', 'Bp2', 'Bp3']);
    calls.length = 0;
    const small = { id: 'w2', sigFileId: 'sig', scanPages: [{ fileId: 'q0', kind: 'id_front', primary: true }, { fileId: 'q1', kind: 'sefach' }] };
    const c = await M.loadSearchPages(small, true);
    assert.deepEqual(calls[0].body.fileIds, ['q1', 'q0']);
    assert.equal(c.front.b64, 'Bq0'); assert.deepEqual(c.others.map(p => p.b64), ['Bq1']);
    assert.ok(!calls.some(x => (x.body.fileIds || []).includes('sig')), 'no signature');
  });
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
