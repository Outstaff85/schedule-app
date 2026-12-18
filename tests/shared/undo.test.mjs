// The Undo snack's delete is never lost (docs/tests.md → Undo snack): src/components/shared/undo.tsx —
// bundled here in memory with Vite — run in node on a stub window and document:
//  - the timer ends → commit; Undo → restore (and no commit);
//  - a second delete commits the first one;
//  - the page hidden (visibilitychange → hidden) commits the delete waiting; visible again does nothing;
//  - pagehide commits it, listened to with capture (so before the store's keepPendingOnDevice);
//  - finishUndo('commit') (sign-out, a firm switch) commits it; nothing when no snack is shown;
//  - finishUndo returns the commit's promise (capped at 10 s), which the sign-out and firm switches await.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'vite';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
let failed = 0, passed = 0;
function check(label, ok) {
  if (ok) { passed++; console.log(`PASS ${label}`); }
  else { failed++; console.log((process.env.GITHUB_ACTIONS ? '::error::' : '') + `FAIL ${label}`); }
}

const res = await build({
  configFile: false, root: ROOT, logLevel: 'silent', publicDir: false, define: { 'process.env.NODE_ENV': '"production"' },
  resolve: { alias: { '@': path.join(ROOT, 'src') } },
  build: { write: false, minify: false, emptyOutDir: false, target: 'es2022',
    rollupOptions: { external: [/^react(\/.*)?$/, /^react-dom(\/.*)?$/] },
    lib: { entry: path.join(ROOT, 'src/components/shared/undo.tsx'), formats: ['es'], fileName: () => 'undo.js' } },
});
const outputs = (Array.isArray(res) ? res : [res]).flatMap(r => r.output);
// next to node_modules, so the bundle's `react` import resolves
const TMP = fs.mkdtempSync(path.join(ROOT, 'node_modules', '.undo-test-'));
for (const o of outputs) { const f = path.join(TMP, o.fileName); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, o.type === 'chunk' ? o.code : o.source); }

// ── a stub window and document: event targets with the timers, a fake clock ──
let now = 0; const timers = new Map(); let tid = 0;
const win = new EventTarget();
win.setTimeout = (fn, ms) => { timers.set(++tid, { at: now + ms, fn }); return tid; };
win.clearTimeout = id => { timers.delete(id); };
const doc = new EventTarget(); doc.visibilityState = 'visible';
globalThis.window = win; globalThis.document = doc;
const tick = ms => { now += ms; for (const [id, t] of [...timers]) if (t.at <= now) { timers.delete(id); t.fn(); } };
// node's EventTarget has no capture phase: the browser runs a capture listener on the target first, so the
// snack's pagehide listener must be added with capture (the store's keepPendingOnDevice, added earlier
// without it, then keeps the save the commit started)
const captured = [];
const add = win.addEventListener.bind(win);
win.addEventListener = (type, fn, opt) => { if (opt === true || (opt && opt.capture)) captured.push(type); add(type, fn, opt); };

try {
  const { undoDelete, finishUndo } = await import(pathToFileURL(path.join(TMP, 'undo.js')).href);
  const log = [];
  const del = name => undoDelete(name, () => log.push('commit ' + name), () => log.push('restore ' + name));

  del('a'); tick(4999); check('nothing before the 5 s', log.length === 0);
  tick(1); check('the timer ends → commit', log.join() === 'commit a');

  log.length = 0; del('b'); del('c');
  check('a second delete commits the first', log.join() === 'commit b');
  finishUndo('restore'); check('Undo → restore, no commit', log.join() === 'commit b,restore c');
  tick(6000); check('nothing after the restore', log.length === 2);

  log.length = 0; del('d');
  doc.visibilityState = 'visible'; doc.dispatchEvent(new Event('visibilitychange'));
  check('visible → nothing', log.length === 0);
  doc.visibilityState = 'hidden'; doc.dispatchEvent(new Event('visibilitychange'));
  check('hidden → commit at once', log.join() === 'commit d');
  tick(6000); check('committed once only', log.length === 1);
  doc.visibilityState = 'visible';

  log.length = 0; del('e'); win.dispatchEvent(new Event('pagehide'));
  check('pagehide → commit', log.join() === 'commit e');
  check('pagehide listened to in the capture phase (before the store keeps the pending save)', captured.includes('pagehide'));

  log.length = 0; del('f'); finishUndo('commit');
  check("finishUndo('commit') (sign-out, firm switch) → commit", log.join() === 'commit f');
  finishUndo('commit'); doc.visibilityState = 'hidden'; doc.dispatchEvent(new Event('visibilitychange'));
  check('no snack → nothing', log.length === 1);

  // a commit's promise (an own-workers HR's client / supplier delete, after its server check) is handed back by
  // finishUndo, so a sign-out or firm switch awaits it before its save; a failed one still ends the wait
  let finishCommit; log.length = 0;
  undoDelete('g', () => new Promise(r => { finishCommit = () => { log.push('commit g'); r(); }; }), () => log.push('restore g'));
  let waited = false; const w = finishUndo('commit').then(() => { waited = true; });
  await Promise.resolve(); await Promise.resolve();
  check('finishUndo waits for the commit\'s promise', !waited && log.length === 0);
  finishCommit(); await w;
  check('…and ends once it has', waited && log.join() === 'commit g');
  undoDelete('h', () => Promise.reject(new Error('x')), () => {});
  check('a failed commit ends the wait too', await finishUndo('commit').then(() => true, () => false));
  undoDelete('i', () => new Promise(() => {}), () => {});
  const hung = finishUndo('commit'); let over = false; hung.then(() => { over = true; });
  tick(10000); await Promise.resolve(); await Promise.resolve();
  check('a commit that never answers holds the wait 10 s at most', over);
  check('a plain commit: finishUndo resolves', (undoDelete('j', () => {}, () => {}), await finishUndo('commit').then(() => true)));
  check('no snack: finishUndo resolves', await finishUndo('commit').then(() => true));
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}

// the manager page commits it before a sign-out and a firm switch
const wiring = fs.readFileSync(path.join(ROOT, 'src/manager/page/wiring.ts'), 'utf8');
for (const fn of ['logout', 'switchToTenant', 'backToFirmsList']) {
  const body = wiring.slice(wiring.search(new RegExp(`function ${fn}\\(`)));
  check(`${fn} commits the waiting delete first`, /^[^]*?\{\s*(?:[^\n]*\n){0,3}?[^\n]*finishUndo\('commit'\)/.test(body.slice(0, 400)));
  check(`${fn} awaits it before its save`, /await finishUndo\('commit'\)/.test(body.slice(0, 400)));
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
