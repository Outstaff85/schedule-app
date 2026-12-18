// The supplier portal's lookups and cache patches (docs/tests.md → Supplier data): src/supplier/api.ts and
// money.ts — bundled here in memory with Vite — run in node:
//  - lastEntryFor / clientName / workerById (Maps built once per load) give what a scan of the arrays gives;
//  - punchesOf buckets a worker's punches in their order, so payRows / workerMonthShifts are unchanged;
//  - patchWorker puts a saved worker in its place (or adds it), dropWorkers takes deleted workers and their punches out;
//  - settleLimited runs every item, at most `limit` at once, the results in order (a rejection kept as one).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'vite';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
let failed = 0, passed = 0;
function check(label, ok, extra) {
  if (ok) { passed++; console.log(`PASS ${label}`); }
  else { failed++; console.log((process.env.GITHUB_ACTIONS ? '::error::' : '') + `FAIL ${label}` + (extra ? ' ' + JSON.stringify(extra) : '')); }
}

const ENTRY = "export * from '@/supplier/api'; export { payRows, summaryRows, workerMonthShifts, punchesOf } from '@/supplier/money'; export { groupPunchesIntoShifts, analyzeDayPunches } from '@/lib/payroll';";
const res = await build({
  configFile: false, root: ROOT, logLevel: 'silent', publicDir: false, define: { 'process.env.NODE_ENV': '"production"' },
  resolve: { alias: { '@': path.join(ROOT, 'src') } },
  plugins: [{ name: 'entry', resolveId: id => (id === 'virtual:entry' ? id : null), load: id => (id === 'virtual:entry' ? ENTRY : null) }],
  build: { write: false, minify: false, emptyOutDir: false, target: 'es2022',
    rollupOptions: { input: 'virtual:entry', preserveEntrySignatures: 'strict', external: [/^react(\/.*)?$/, /^react-dom(\/.*)?$/, /^@tanstack\//], output: { format: 'es', entryFileNames: 'supplier.js' } } },
});
const outputs = (Array.isArray(res) ? res : [res]).flatMap(r => r.output);
// next to node_modules, so the bundle's `react` / `@tanstack` imports resolve
const TMP = fs.mkdtempSync(path.join(ROOT, 'node_modules', '.supplier-test-'));
for (const o of outputs) { const f = path.join(TMP, o.fileName); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, o.type === 'chunk' ? o.code : o.source); }
globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
let S;
try { S = await import(pathToFileURL(path.join(TMP, 'supplier.js')).href); }
finally { fs.rmSync(TMP, { recursive: true, force: true }); }

// ── generated data: 6 workers, 3 clients, punches over two months (overnight shifts across the month's end too) ──
let seed = 7; const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
const workers = Array.from({ length: 6 }, (_, i) => ({ id: 'w' + i, name: 'Worker ' + i, hourlyRate: 40 + i, clientIds: ['c' + (i % 3)] }));
const clients = [{ id: 'c0', name: 'Site A' }, { id: 'c1', name: 'Site B' }, { id: 'c2', name: '' }, { id: 'c0', name: 'Dup' }];
const punches = [];
let pid = 0;
for (let day = -40; day <= 0; day++) for (const w of workers) {
  if (rnd() < 0.3) continue;
  const start = new Date(2026, 11, 1 + day, 8 + Math.floor(rnd() * 14), Math.floor(rnd() * 60));
  const end = new Date(start.getTime() + (4 + rnd() * 8) * 3600e3);
  const hm = d => String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  punches.push({ id: 'p' + pid++, workerId: w.id, type: 'in', ts: start.toISOString(), time: hm(start), clientId: w.clientIds[0] });
  if (rnd() < 0.9) punches.push({ id: 'p' + pid++, workerId: w.id, type: 'out', ts: end.toISOString(), time: hm(end), clientId: w.clientIds[0] });
}
punches.push({ id: 'bad', workerId: 'w1', type: 'in', ts: 'not a date' });
for (let i = punches.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [punches[i], punches[j]] = [punches[j], punches[i]]; }
const d = { workers, clients, punches, showPay: true, commission: [{ from: '2026-11-01', mode: 'hour', rate: 6 }] };

// the old scans, as they were before the Maps
const oldLast = (ps, wid) => { let b = null; for (const e of ps) if (e.workerId === wid && (!b || new Date(e.ts).getTime() > new Date(b.ts).getTime())) b = e; return b; };
const oldName = (cs, id) => cs.find(c => c.id === id)?.name || '';
check('lastEntryFor: the same last punch per worker as a scan (an unknown worker: null)',
  [...workers.map(w => w.id), 'nobody'].every(id => S.lastEntryFor(punches, id) === oldLast(punches, id)));
check('clientName: the first client with the id, "" for none or no name',
  ['c0', 'c1', 'c2', 'cX', undefined].every(id => S.clientName(clients, id) === oldName(clients, id)));
check('workerById: the worker with the id', workers.every(w => S.workerById(workers, w.id) === w) && S.workerById(workers, 'x') === undefined);
check('punchesOf: a worker\'s punches in their order, as a filter', workers.every(w => {
  const a = S.punchesOf(punches, w.id), b = punches.filter(e => e.workerId === w.id);
  return a.length === b.length && a.every((e, i) => e === b[i]);
}));

// payRows / summaryRows: the same figures as the old filter per worker (the money code with the filter put back)
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const copy = { ...d, punches: [...punches] }; // a new array: its own bucket
for (const [y, m] of [[2026, 10], [2026, 11]]) {
  check(`payRows ${y}-${m + 1}: equal for the same punches in a new array`, same(S.payRows(d, y, m), S.payRows(copy, y, m)));
  check(`summaryRows ${y}-${m + 1}: equal for the same punches in a new array`, same(S.summaryRows(d, y, m), S.summaryRows(copy, y, m)));
  // the old way: every worker's shifts paired from a filter of all the punches
  const oldHours = w => S.groupPunchesIntoShifts(punches.filter(e => e.workerId === w.id))
    .filter(b => b.date.getFullYear() === y && b.date.getMonth() === m).reduce((t, b) => t + Math.max(0, S.analyzeDayPunches(b.entries, b.date).hours), 0);
  const rows = S.payRows(d, y, m);
  check(`payRows ${y}-${m + 1}: each worker's hours as paired from a filter of all the punches`, rows.length > 0
    && workers.every(w => { const r = rows.find(x => x.w === w), h = oldHours(w); return r ? Math.abs(r.hours - h) < 1e-9 : h === 0; }));
  const ws = workers.map(w => S.workerMonthShifts(punches, w.id, y, m));
  check(`workerMonthShifts ${y}-${m + 1}: some shifts, every one in the month`, ws.some(x => x.length) && ws.flat().every(s => s.date.getFullYear() === y && s.date.getMonth() === m));
}

// the cache patches
S.queryClient.setQueryData(S.DATA_KEY, d);
S.patchWorker({ ...workers[2], name: 'Renamed' });
let now = S.queryClient.getQueryData(S.DATA_KEY);
check('patchWorker: a saved worker in its place, the rest as they were', now.workers.length === 6 && now.workers[2].name === 'Renamed' && now.workers[3] === workers[3] && now.punches === punches);
S.patchWorker({ id: 'wNew', name: 'New one' });
now = S.queryClient.getQueryData(S.DATA_KEY);
check('patchWorker: a new worker added at the end', now.workers.length === 7 && now.workers[6].id === 'wNew');
S.dropWorkers(['w1', 'wNew']);
now = S.queryClient.getQueryData(S.DATA_KEY);
check('dropWorkers: the workers and their punches out', now.workers.length === 5 && !now.workers.some(w => w.id === 'w1' || w.id === 'wNew')
  && !now.punches.some(e => e.workerId === 'w1') && now.punches.length === punches.filter(e => e.workerId !== 'w1').length);
check('the lookups follow the patched data (a new array, its own Map)', S.lastEntryFor(now.punches, 'w1') === null && S.workerById(now.workers, 'w1') === undefined);

// settleLimited
let live = 0, peak = 0;
const ids = Array.from({ length: 12 }, (_, i) => i);
const out = await S.settleLimited(ids, 5, async i => {
  live++; peak = Math.max(peak, live);
  await new Promise(r => setTimeout(r, 5 + (i % 3) * 7));
  live--;
  if (i === 4) throw new Error('no');
  return i * 2;
});
check('settleLimited: at most 5 at once, and it did run side by side', peak === 5, { peak });
check('settleLimited: every item, in order; a rejection kept', out.length === 12 && out.every((r, i) => (i === 4 ? r.status === 'rejected' && r.reason.message === 'no' : r.status === 'fulfilled' && r.value === i * 2)));
check('settleLimited: nothing to run → []', (await S.settleLimited([], 5, async () => 1)).length === 0);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
