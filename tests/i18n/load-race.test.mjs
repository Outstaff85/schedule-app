// Only the last language choice is applied (docs/tests.md → Language loads): both copies of the translation
// core — loadI18n of the manager app (src/manager/logic/i18n.ts) and loadLanguage of the new pages
// (src/lib/i18n.tsx, what I18nProvider runs) — bundled here in memory with Vite and run in node on a fake
// fetch whose answers the test releases in any order, a stub localStorage and document:
//  - Hebrew asked first (slow file, no copy on the device), then Russian (fast): Russian stays;
//  - the same with Russian's copy on the device: Hebrew's late file does not replace it, and no redraw is asked;
//  - Hebrew (slow) then English: English stays;
//  - a newer file of the last language asked for still replaces its device copy and asks for a redraw;
//  - the same file as the device copy: nothing written to the device, no redraw (the copy is the file's own text).
import fs from 'node:fs';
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
    lib: { entry: { manager: path.join(ROOT, 'src/manager/logic/i18n.ts'), lib: path.join(ROOT, 'src/lib/i18n.tsx') },
      formats: ['es'], fileName: (_f, name) => name + '.js' } },
});
const outputs = (Array.isArray(res) ? res : [res]).flatMap(r => r.output);
// next to node_modules, so the bundle's `react` import resolves
const TMP = fs.mkdtempSync(path.join(ROOT, 'node_modules', '.i18n-test-'));
for (const o of outputs) { const f = path.join(TMP, o.fileName); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, o.type === 'chunk' ? o.code : o.source); }

// ── stubs: localStorage, document, a fetch whose answers wait until released ──
const store = new Map();
let writes = 0;
globalThis.localStorage = { getItem: k => (store.has(k) ? store.get(k) : null), setItem: (k, v) => { writes++; store.set(k, String(v)); }, removeItem: k => store.delete(k) };
globalThis.document = { documentElement: { lang: 'en' } };
const pending = [];   // {lang, release()}
globalThis.fetch = url => new Promise(resolve => {
  const lang = /([a-z]+)\.json$/.exec(String(url))[1];
  const text = JSON.stringify({ Hello: lang + ':hello' }, null, 2);
  pending.push({ lang, release: () => resolve({ ok: true, text: async () => text, json: async () => JSON.parse(text) }) });
});
const release = lang => { const i = pending.findIndex(p => p.lang === lang); pending.splice(i, 1)[0].release(); };
const settle = () => new Promise(r => setTimeout(r, 0));
const reset = () => { store.clear(); pending.length = 0; };

try {
  const M = await import(pathToFileURL(path.join(TMP, 'manager.js')).href);
  const L = await import(pathToFileURL(path.join(TMP, 'lib.js')).href);
  let redraws = 0;
  M.onNewerDictionary(() => { redraws++; });

  const copies = [
    { name: 'loadI18n (manager)', load: (l, onFresh) => M.loadI18n(l), lang: () => M.currentLang(), tr: s => M.tr(s), newer: () => redraws, resetNewer: () => { redraws = 0; } },
    { name: 'loadLanguage (new pages)', load: (l, onFresh) => L.loadLanguage(l, onFresh), lang: () => L.currentLanguage(), tr: s => L.tr(s), newer: () => libFresh, resetNewer: () => { libFresh = 0; } },
  ];
  let libFresh = 0;
  const onFresh = () => { libFresh++; };

  for (const c of copies) {
    // 1. he slow, ru fast, no copies on the device
    reset(); c.resetNewer();
    const he = c.load('he', onFresh); await settle();
    const ru = c.load('ru', onFresh); await settle();
    release('ru'); await ru; await settle();
    check(`${c.name}: ru applied when its file came first`, c.lang() === 'ru' && c.tr('Hello') === 'ru:hello');
    release('he'); await he; await settle();
    check(`${c.name}: he's late file does not replace ru (no copies)`, c.lang() === 'ru' && c.tr('Hello') === 'ru:hello' && document.documentElement.lang === 'ru');

    // 2. he slow with no copy, ru from the device copy at once
    reset(); c.resetNewer(); store.set('i18n_ru', JSON.stringify({ Hello: 'ru:hello' }));
    const he2 = c.load('he', onFresh); await settle();
    const ru2 = c.load('ru', onFresh); await ru2; await settle();
    check(`${c.name}: ru from the device copy`, c.lang() === 'ru' && c.tr('Hello') === 'ru:hello');
    release('he'); await he2; await settle();
    check(`${c.name}: he's late file does not replace ru (ru's copy shown)`, c.lang() === 'ru' && c.tr('Hello') === 'ru:hello' && document.documentElement.lang === 'ru');
    check(`${c.name}: he's late file asks for no redraw`, c.newer() === 0);
    check(`${c.name}: he's file still kept on the device`, store.has('i18n_he'));
    release('ru'); await settle();

    // 3. he slow, then English
    reset(); c.resetNewer();
    const he3 = c.load('he', onFresh); await settle();
    await c.load('en', onFresh);
    release('he'); await he3; await settle();
    check(`${c.name}: he's late file does not replace English`, c.lang() === 'en' && c.tr('Hello') === 'Hello' && document.documentElement.lang === 'en');

    // 4. a newer file of the last language asked for replaces its device copy and asks for a redraw
    reset(); c.resetNewer(); store.set('i18n_he', JSON.stringify({ Hello: 'old' }));
    await c.load('he', onFresh);
    check(`${c.name}: the device copy at once`, c.lang() === 'he' && c.tr('Hello') === 'old');
    release('he'); await settle(); await settle();
    check(`${c.name}: the newer file replaces it`, c.tr('Hello') === 'he:hello' && c.newer() === 1);

    // 5. the same file again: the device copy is its text, so nothing is written and no redraw is asked
    c.resetNewer(); writes = 0;
    await c.load('he', onFresh);
    release('he'); await settle(); await settle();
    check(`${c.name}: the same file writes nothing and asks for no redraw`, writes === 0 && c.newer() === 0 && c.tr('Hello') === 'he:hello');
  }
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
