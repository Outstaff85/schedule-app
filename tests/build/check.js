// The build check (docs/build.md, docs/tests.md), run after `npm run build`:
// dist/ — what Firebase Hosting serves — holds every file of the old pages
// byte for byte (scripts/static-files.mjs: the files Hosting served from the
// repo root before), the pages Vite built, and nothing that must never be
// public (functions, tests, docs, rules, the new stack's sources and config).
const fs = require('fs'), path = require('path');
const ROOT = path.join(__dirname, '..', '..');
const DIST = path.join(ROOT, 'dist');

function walk(dir, base = '') {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = base ? `${base}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...walk(path.join(dir, e.name), rel)); else out.push(rel);
  }
  return out;
}

(async () => {
  if (!fs.existsSync(DIST)) { console.log('dist/ is missing: run `npm run build` at the repo root first'); process.exit(1); }
  const { staticFiles } = await import(require('url').pathToFileURL(path.join(ROOT, 'scripts', 'static-files.mjs')).href);
  const errs = [];
  const old = staticFiles(ROOT);
  for (const f of ['service-worker.js', 'og.css', 'manifest.json', 'payroll.js', 'firestore-backend.js', 'icon-192.png', 'icon-512.png'])
    if (!old.includes(f)) errs.push(`${f} is not in the list of served files (scripts/static-files.mjs)`);
  // The new pages are built by Vite, never copied: /next, the punch page, the manager app, the scanner lab and a client's sign page.
  for (const [f, src] of [['worker-punch.html', 'src/punch/'], ['schedule-manager.html', 'src/manager/page/'], ['scan-lab/index.html', 'src/scan/lab/'], ['client-sign.html', 'src/client-sign/']])
    if (old.includes(f)) errs.push(`${f} is a Vite entry (${src}): it must not be in the copied list`);
  // /supplier and /client (permissions plan, stage 4): small static pages that only send to the manager app.
  for (const f of ['client-portal.html', 'supplier-portal.html']) {
    if (!old.includes(f)) errs.push(`${f} (a page that sends to the manager app) is not in the copied list`);
    const h = fs.existsSync(path.join(DIST, f)) ? fs.readFileSync(path.join(DIST, f), 'utf8') : '';
    if (!/location\.replace\('\/schedule-manager\.html'\)/.test(h) || /type="module"/.test(h)) errs.push(`dist/${f} must only send to /schedule-manager.html`);
  }
  for (const f of old) {
    const to = path.join(DIST, f);
    if (!fs.existsSync(to)) errs.push(`dist/${f} missing`);
    else if (!fs.readFileSync(to).equals(fs.readFileSync(path.join(ROOT, f)))) errs.push(`dist/${f} differs from ${f}`);
  }
  const built = walk(DIST);
  const never = /^(functions|functions-auth|services|tests|docs|src|scripts|node_modules|Tokens)\/|(^|\/)\.|\.(md|rules|py|ts|tsx|mts)$|^(firebase|package|package-lock|tsconfig|components|firestore\.indexes)\.json$/;
  for (const f of built) if (never.test(f)) errs.push(`dist/${f} must never be served`);
  for (const [page, what] of [['next/index.html', 'the /next page'], ['worker-punch.html', 'the punch page'], ['schedule-manager.html', 'the manager app'], ['scan-lab/index.html', 'the scanner lab (/scan-lab/)'], ['client-sign.html', "a client's sign page (/client-sign)"]]) {
    const file = path.join(DIST, page);
    if (!fs.existsSync(file)) { errs.push(`dist/${page} missing (${what})`); continue; }
    const html = fs.readFileSync(file, 'utf8');
    const js = (html.match(/src="\/(assets\/[^"]+\.js)"/) || [])[1];
    if (!js || !fs.existsSync(path.join(DIST, js))) errs.push(`dist/${page}: its script is not in dist/assets`);
    if (/src="\/src\//.test(html)) errs.push(`dist/${page} still points at /src (not built)`);
  }
  // The punch page's manifest: built by Vite (hashed, in assets/), never copied; its paths are absolute,
  // so they resolve from /assets/ too, and every icon it names is served.
  if (old.includes('manifest-punch.json')) errs.push('manifest-punch.json is built by Vite (worker-punch.html): it must not be in the copied list');
  const ph = fs.existsSync(path.join(DIST, 'worker-punch.html')) ? fs.readFileSync(path.join(DIST, 'worker-punch.html'), 'utf8') : '';
  const mf = (ph.match(/<link rel="manifest" href="\/(assets\/manifest-punch-[^"]+\.json)"/) || [])[1];
  if (!mf || !fs.existsSync(path.join(DIST, mf))) errs.push('dist/worker-punch.html: its manifest is not a built file in dist/assets');
  else {
    const m = JSON.parse(fs.readFileSync(path.join(DIST, mf), 'utf8'));
    for (const u of [m.start_url, m.scope, m.id, ...(m.icons || []).map(i => i.src)]) if (!/^\//.test(String(u))) errs.push(`${mf}: "${u}" must be an absolute path`);
    for (const i of m.icons || []) if (!fs.existsSync(path.join(DIST, i.src))) errs.push(`${mf}: icon ${i.src} is not in dist/`);
    if (!fs.existsSync(path.join(DIST, m.start_url))) errs.push(`${mf}: start_url ${m.start_url} is not in dist/`);
  }
  // The manager app (a Vite entry since stage 8c-2): the files it loads as they are (vite-ignore) are copied.
  const mh = fs.existsSync(path.join(DIST, 'schedule-manager.html')) ? fs.readFileSync(path.join(DIST, 'schedule-manager.html'), 'utf8') : '';
  for (const f of ['og.css', 'payroll.js', 'fonts/fonts.css', 'icons/tabler-icons.css', 'manifest.json'])
    if (!mh.includes(`"${f}"`) || !old.includes(f)) errs.push(`dist/schedule-manager.html: ${f} is not loaded as it is (vite-ignore) or not copied`);
  if (/vite-ignore/.test(mh)) errs.push('dist/schedule-manager.html: a vite-ignore attribute was left in the built page');
  // Its head starts the data layer at once: firestore-backend.js preloaded, and the SDK modules of the version the data
  // layer imports (FB_VERSION, src/lib/firestore-backend.ts — one version, or the preloads fetch files nobody uses).
  const fbVersion = (fs.readFileSync(path.join(ROOT, 'src', 'lib', 'firestore-backend.ts'), 'utf8').match(/const FB_VERSION = '([^']+)'/) || [])[1];
  if (!/<link rel="preload" href="firestore-backend\.js" as="script"\s*>/.test(mh)) errs.push('dist/schedule-manager.html: firestore-backend.js is not preloaded');
  const sdkPre = [...mh.matchAll(/<link rel="modulepreload" href="https:\/\/www\.gstatic\.com\/firebasejs\/([^/]+)\/(firebase-[a-z]+\.js)">/g)];
  if (sdkPre.map(m => m[2]).sort().join() !== 'firebase-app.js,firebase-auth.js,firebase-firestore.js') errs.push('dist/schedule-manager.html: the three SDK modules (app, auth, firestore) are not each modulepreloaded');
  for (const m of sdkPre) if (m[1] !== fbVersion) errs.push(`dist/schedule-manager.html: the SDK preload ${m[2]} is version ${m[1]}, the data layer imports ${fbVersion} (FB_VERSION)`);
  // The scanner's surfaces (docs/scan-plan.md → S9, package 8; CLAUDE.md → Scanner: the lab and the site are apart).
  // The chunk graph: a chunk reaches every other chunk of dist/assets it names (its imports, its dynamic imports,
  // Vite's preload lists, the worker's URL); a page loads its module's chunk and everything it reaches.
  const chunkOf = f => fs.existsSync(path.join(DIST, f)) ? fs.readFileSync(path.join(DIST, f), 'utf8') : '';
  const chunks = built.filter(f => /^assets\/[^/]+\.js$/.test(f));
  const named = code => chunks.filter(c => code.includes('/' + c) || code.includes('"' + c) || code.includes('`' + c) || code.includes("'" + c) || code.includes('./' + path.basename(c)));
  const pageModule = page => (chunkOf(page).match(/src="\/(assets\/[^"]+\.js)"/) || [])[1];
  const reach = start => { const seen = new Set(); const todo = start ? [start] : [];
    while (todo.length) { const c = todo.pop(); if (seen.has(c)) continue; seen.add(c); todo.push(...named(chunkOf(c)).filter(n => !seen.has(n))); }
    return seen; };
  const workerOf = code => [...code.matchAll(/new Worker\(new URL\([`'"]\/(assets\/worker-[\w-]+\.js)[`'"][^)]*\)\s*,\s*\{\s*type\s*:\s*[`'"]module[`'"]\s*\}\)/g)].map(m => m[1]);
  // The site never loads from the lab: no chunk the manager page loads names '/scan-lab/'. The one exception is the
  // manager's own module — Admin → Scanner reads the lab's version ('/scan-lab/models.json') and Admin → Scanner lab
  // opens the lab page ('/scan-lab/') in a new tab; neither loads a model. Any other '/scan-lab/…' there fails too.
  const mjs = pageModule('schedule-manager.html'), mReach = reach(mjs);
  for (const c of mReach) {
    const code = chunkOf(c);
    const hits = [...code.matchAll(/\/scan-lab\/[^`'"]*/g)].map(m => m[0]);
    const bad = c === mjs ? hits.filter(h => h !== '/scan-lab/' && h !== '/scan-lab/models.json') : hits;
    if (bad.length) errs.push(`dist/${c}: a chunk the manager page loads names ${[...new Set(bad)].join(', ')} (the site never loads from the scanner lab)`);
  }
  const sReach = reach(pageModule('scan-lab/index.html'));
  // The manager page's scanner (src/scan/open.tsx) and the lab start the same module worker.
  const mWk = [...mReach].flatMap(c => workerOf(chunkOf(c))), sWk = [...sReach].flatMap(c => workerOf(chunkOf(c)));
  if (!mWk.length) errs.push(`dist/schedule-manager.html: no chunk it loads (${mjs || 'none'} and on) starts the scanner's worker as a module worker`);
  if (!sWk.length) errs.push(`dist/scan-lab/index.html: no chunk it loads (${pageModule('scan-lab/index.html') || 'none'} and on) starts the scanner's worker as a module worker`);
  // The worker (vite.config.mts worker.format 'es') is an ES module built into dist/assets: never wrapped as a
  // classic script, no importScripts, and no surface folder of its own (the surface comes in its 'load' message).
  for (const wk of new Set([...mWk, ...sWk])) {
    const code = chunkOf(wk);
    if (!code) { errs.push(`dist/${wk}: the scanner's worker chunk is missing`); continue; }
    if (/^\s*(\(function|\(\(\)\s*=>|!function|var \w+=function)/.test(code)) errs.push(`dist/${wk}: the scanner's worker is built as a classic script, not an ES module`);
    if (/importScripts/.test(code)) errs.push(`dist/${wk}: the scanner's worker calls importScripts (a module worker imports)`);
    if (/['"`]\/scan(-lab)?\//.test(code)) errs.push(`dist/${wk}: the scanner's worker names a surface's folder`);
  }
  // The lab's page names its own folder in its module (src/scan/lab/surface.ts), so it loads the lab's models.
  const ljs = pageModule('scan-lab/index.html');
  if (ljs && !/[`'"]\/scan-lab\/[`'"]/.test(chunkOf(ljs))) errs.push(`dist/${ljs}: the lab page's module does not name '/scan-lab/' (its surface, src/scan/lab/surface.ts)`);
  // The two surfaces' folders hold no copied file: scan-lab/ is the lab page Vite builds, and the deploy puts each
  // surface's models next to it afterwards (scripts/scan-lab/fetch-models.sh, scripts/scan/fetch-models.sh) — so
  // right after the build dist/scan-lab/ is the built page alone and dist/scan/ is not there yet.
  for (const dir of ['scan-lab/', 'scan/']) if (old.some(f => f.startsWith(dir))) errs.push(`${dir} holds no file of its own in the repo (the built lab page, the models put there at deploy): none may be in the copied list`);
  const labBuilt = built.filter(f => f.startsWith('scan-lab/')), siteBuilt = built.filter(f => f.startsWith('scan/'));
  if (labBuilt.join() !== 'scan-lab/index.html') errs.push(`dist/scan-lab/ must be the built lab page alone before the deploy puts its models there: ${labBuilt.join(', ') || 'empty'}`);
  if (siteBuilt.length) errs.push(`dist/scan/ is filled only by the deploy (the site's models): ${siteBuilt.join(', ')}`);
  // No unsigned Form 101 is stored or rebuilt (documents plan N4): the rebuild code and its flags are gone from src/,
  // and nothing in it calls fill_form_101 (an old device gets E_RELOAD).
  const srcFiles = walk(path.join(ROOT, 'src')).filter(f => /\.(ts|tsx)$/.test(f));
  for (const f of srcFiles) {
    const code = fs.readFileSync(path.join(ROOT, 'src', f), 'utf8');
    for (const word of ['regenerateWorkerDoc', 'regenerateAllWorkerDocs', 'maybeRegenAfterFirmEdit', 'form101Regen:', 'fill_form_101', 'FORM101_FN_URL'])
      if (code.includes(word)) errs.push(`src/${f}: "${word}" — no unsigned Form 101 is stored or rebuilt (documents plan N4)`);
    // The code removed in documents plan N6: the Form 101 and sidecar upload kinds, the browser's `applied` call (the
    // server puts a signing on its worker), and every read of a token link — a worker's file opens only through the
    // server: `docUrl` is never read as a link, a `docs[]` entry's `url` only by the worker card for an entry with no file
    // id (a foreign link, or one of ours before the token migration gives it one); the one Storage SDK read
    // (getDownloadURL, a client's files) stays in the backend layer.
    for (const word of ['saveWorkerDoc', 'saveWorkerAssets', 'adoptSigned', "action: 'applied'"])
      if (code.includes(word)) errs.push(`src/${f}: "${word}" — removed in documents plan N6`);
    if (/\b(w|worker)\.docUrl\b/.test(code)) errs.push(`src/${f}: reads a token link (docUrl) — revoked in documents plan N6`);
    if (f !== 'manager/WorkerCard.tsx' && /\bd\.url\b/.test(code)) errs.push(`src/${f}: reads a docs[] entry's link — only the worker card, for an entry with no file id (documents plan N6)`);
    if (f === 'manager/WorkerCard.tsx' && !/if \(d\.fileId\)[^\n]*\n\s*else if \(d\.url\)/.test(code)) errs.push(`src/${f}: a docs[] entry's link opened before its file id (documents plan N6)`);
    if (f !== 'lib/firestore-backend.ts' && /getDownloadURL|getBytes\(|getBlob\(/.test(code)) errs.push(`src/${f}: a Storage read outside the backend layer — a worker's file opens through the server (documents plan N6)`);
  }
  const fb = JSON.parse(fs.readFileSync(path.join(ROOT, 'firebase.json'), 'utf8'));
  if (fb.hosting.public !== 'dist') errs.push(`firebase.json: hosting.public is "${fb.hosting.public}", must be "dist"`);
  // The hashed files (docs/app-core.md → PWA): every name in dist/assets/ carries its content's hash, so Hosting marks
  // them immutable for a year and the service worker serves them cache-first; asset-list.json lists exactly them (the
  // service worker prunes its cache of them to that list); no other rule gives them no-cache.
  const assetFiles = fs.readdirSync(path.join(DIST, 'assets')).sort();
  for (const f of assetFiles) if (!/-[A-Za-z0-9_-]{8}\.[a-z0-9]+$/.test(f)) errs.push(`dist/assets/${f}: not a hashed name — it may not be served immutable`);
  const listFile = path.join(DIST, 'asset-list.json');
  const list = fs.existsSync(listFile) ? JSON.parse(fs.readFileSync(listFile, 'utf8')) : null;
  if (!list || JSON.stringify(list) !== JSON.stringify(assetFiles)) errs.push('dist/asset-list.json does not list exactly dist/assets/ (scripts/copy-static.mjs)');
  const rule = src => (fb.hosting.headers || []).find(h => h.source === src);
  const cc = r => ((r && r.headers || []).find(h => h.key === 'Cache-Control') || {}).value || '';
  if (cc(rule('/assets/**')) !== 'public, max-age=31536000, immutable') errs.push('firebase.json: /assets/** must be "public, max-age=31536000, immutable"');
  // Hosting's globs: ** any folders, * within one name
  const globRe = g => new RegExp('^' + ('/' + g.replace(/^\//, '')).replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\/\*\*\//g, '/(?:.*/)?').replace(/\*\*/g, '.*').replace(/(^|[^.])\*/g, '$1[^/]*') + '$');
  for (const h of fb.hosting.headers || []) {
    if (h.source === '/assets/**' || !/no-cache/.test(cc(h))) continue;
    const hit = assetFiles.find(f => globRe(h.source).test('/assets/' + f));
    if (hit) errs.push(`firebase.json: the no-cache rule "${h.source}" also matches the hashed /assets/${hit}`);
  }
  if (!globRe('/**/*.js').test('/assets/a-12345678.js') || globRe('/*.js').test('/assets/a-12345678.js') || !globRe('/*.js').test('/payroll.js'))
    errs.push('tests/build/check.js: the glob check itself is wrong');
  if (cc(rule('/*.js')) !== 'no-cache, must-revalidate') errs.push('firebase.json: the root scripts (/*.js: payroll.js, firestore-backend.js) must stay no-cache, must-revalidate');
  // payroll.js deferred, before the page's module (they run in document order: window.Payroll is there for it);
  // the text's two DM Sans faces preloaded on the manager and punch pages, at the URLs their CSS asks for
  const mgr = fs.readFileSync(path.join(DIST, 'schedule-manager.html'), 'utf8');
  const payTag = mgr.search(/<script src="payroll\.js" defer\s*><\/script>/), modTag = mgr.search(/<script type="module"[^>]*src="\/assets\/manager-/);
  if (payTag < 0 || modTag < 0 || payTag > modTag) errs.push('dist/schedule-manager.html: payroll.js must be a deferred script before the page\'s module');
  for (const w of ['400', '500']) {
    if (!mgr.includes(`<link rel="preload" href="fonts/dm-sans-latin-${w}-normal.woff2" as="font" type="font/woff2" crossorigin`)) errs.push(`dist/schedule-manager.html: DM Sans ${w} not preloaded from fonts/`);
    const punch = fs.readFileSync(path.join(DIST, 'worker-punch.html'), 'utf8');
    const m = punch.match(new RegExp(`<link rel="preload" href="/assets/(dm-sans-latin-${w}-normal-[A-Za-z0-9_-]+\\.woff2)" as="font" type="font/woff2" crossorigin`));
    if (!m || !assetFiles.includes(m[1]) || !fs.readdirSync(path.join(DIST, 'assets')).filter(f => f.endsWith('.css')).some(f => fs.readFileSync(path.join(DIST, 'assets', f), 'utf8').includes(m[1])))
      errs.push(`dist/worker-punch.html: DM Sans ${w} not preloaded at the hashed name its CSS uses`);
  }
  // A field firestore.indexes.json exempts from the automatic indexes (docs/backend.md → Indexes) is never queried by the
  // site's code (production would refuse the query; the emulators would not notice). The server's code: tests/auth/test_index_exemptions.py.
  const exempt = (JSON.parse(fs.readFileSync(path.join(ROOT, 'firestore.indexes.json'), 'utf8')).fieldOverrides || [])
    .filter(o => Array.isArray(o.indexes) && !o.indexes.length && !o.ttl).map(o => o.fieldPath);
  for (const f of srcFiles) {
    const code = fs.readFileSync(path.join(ROOT, 'src', f), 'utf8');
    for (const m of code.matchAll(/\b(?:where|orderBy)\(\s*['"]([A-Za-z_.]+)['"]/g))
      if (exempt.includes(m[1].split('.')[0])) errs.push(`src/${f}: queries ${m[1]}, which firestore.indexes.json exempts from indexing`);
  }
  // /supplier and /client (docs/portals.md): a Hosting redirect to the manager app, no page served to only send on
  for (const src of ['/supplier', '/client']) {
    const r = (fb.hosting.redirects || []).find(x => x.source === src);
    if (!r || r.destination !== '/schedule-manager.html') errs.push(`firebase.json: ${src} must redirect to /schedule-manager.html`);
    if ((fb.hosting.rewrites || []).some(x => x.source === src)) errs.push(`firebase.json: ${src} is redirected, not rewritten to a page`);
  }
  const sw = fs.readFileSync(path.join(ROOT, 'service-worker.js'), 'utf8');
  if (!/const ASSETS = 'schedule-mgr-assets'/.test(sw) || !/\^\\\/assets\\\//.test(sw)) errs.push('service-worker.js: the hashed /assets/ files are not served from their own cache (ASSETS)');
  console.log(`${old.length} files of the old pages, ${built.length} files in dist/, ${errs.length} problems`);
  errs.forEach(e => console.log('  ' + e));
  process.exit(errs.length ? 1 : 0);
})();
