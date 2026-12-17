// Schedule Manager — offline app shell (PWA)
// Strategy: the pages and every file whose name does not change with its content (the HTML, payroll.js, og.css, the
// dictionaries…) are TRUE network-first: every online request goes to the server with {cache:'no-store'} so the
// newest code/data is always used; the cache is only a fallback when offline — or, for a page (navigation) and the
// CORE files, when the network has not answered within NET_WAIT_MS (a phone that shows a connection but gets no data
// would otherwise wait tens of seconds): the cached copy is served then, and the request runs on and refreshes the
// cache when it answers; with no cached copy the page waits for the network. The built files in /assets/ carry a
// hash of their content in their name (Vite), so a name never changes its bytes: they are served cache-first from
// their own cache (ASSETS), fetched once and never again (docs/app-core.md → PWA). Data calls (Firebase, Cloud
// Functions) go to other origins and are never touched by the SW.
const CACHE = 'schedule-mgr-v139';
// The hashed files of /assets/: kept across new versions of this worker, so an update does not download them again.
// Pruned (prune below) to the files of the build that is live now — the list the build writes, /asset-list.json
// (scripts/copy-static.mjs) — so the files of older deploys do not pile up.
const ASSETS = 'schedule-mgr-assets';
const ASSET_LIST = './asset-list.json';
// The punch page's manifest is built by Vite under a hashed name in /assets/
// (not listed here: addAll fails on a missing file); like the pages' built
// files, it is kept on its first fetch.
const CORE = [
  './',
  './schedule-manager.html',
  './worker-punch.html',
  './payroll.js',
  './og.css',
  './manifest.json',
  './icon-192.png',
  './icon-512.png',
  './fonts/fonts.css',
  './icons/tabler-icons.css',
  './icons/tabler-icons.woff2'
];
// The CORE files' paths (a page's navigation always races too): served from the cache when the network is this slow.
const NET_WAIT_MS = 3000;
const CORE_PATHS = new Set(CORE.map(p => p.replace(/^\./, '')));

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(CORE)).catch(()=>{}));
  self.skipWaiting();                    // activate the new SW immediately
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      // only this worker's old copies: the scanners keep their models in their own caches
      .then(keys => Promise.all(keys.filter(k => k !== CACHE && k !== ASSETS && k.startsWith('schedule-mgr')).map(k => caches.delete(k))))
      .then(() => self.clients.claim())  // take control of open pages at once
      // the prune is not waited for: a page's requests wait while this worker activates, and the list is read online
      .then(() => { prune(); })
  );
});

// The hashed files no page uses any more are dropped from ASSETS: kept are the live build's (asset-list.json, read
// fresh, at most 10 s) and every file a page copy in CACHE names (a page not opened online since a deploy, or an
// older punch link's copy, still opens offline with its own files). Nothing is dropped when the list cannot be read
// (offline) or is empty. At most once every PRUNE_EVERY_MS while this worker runs (a restarted worker may prune
// again sooner): on activate and after a page opened from the network.
const PRUNE_EVERY_MS = 10 * 60 * 1000;
let prunedAt = 0;
function prune() {
  if (Date.now() - prunedAt < PRUNE_EVERY_MS) return Promise.resolve();
  prunedAt = Date.now();
  const ctl = typeof AbortController === 'function' ? new AbortController() : null;
  const stop = ctl ? setTimeout(() => ctl.abort(), 10000) : 0;
  return fetch(ASSET_LIST, ctl ? { cache: 'no-store', signal: ctl.signal } : { cache: 'no-store' })
    .then(res => (res && res.ok ? res.json() : null))
    .then(list => {
      if (!Array.isArray(list) || !list.length) { prunedAt = 0; return; }
      const keep = new Set(list.map(String));
      return pagesNamed(keep).then(() => caches.open(ASSETS)).then(c => c.keys().then(keys => Promise.all(keys
        .filter(r => !keep.has(new URL(r.url).pathname.replace(/^\/assets\//, '')))
        .map(r => c.delete(r)))));
    })
    .catch(() => { prunedAt = 0; })
    .then(() => { if (stop) clearTimeout(stop); });
}
// The /assets/ files named by the pages kept in CACHE (their scripts, styles, preloads and manifest), added to `keep`.
function pagesNamed(keep) {
  return caches.open(CACHE).then(c => c.keys().then(keys => Promise.all(keys
    .filter(r => /\.html$|\/$|^\/punch/.test(new URL(r.url).pathname))
    .map(r => c.match(r).then(res => (res ? res.text() : '')).then(html => {
      for (const m of html.matchAll(/\/assets\/([\w.-]+)/g)) keep.add(m[1]);
    }).catch(() => {})))));
}

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;                               // never touch POSTs
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;                // 3rd-party (fonts/CDN): let the browser handle it

  // The scanners' engine and models (tens of MB): left to the browser's own cache, which
  // asks the server whether they changed (no-cache + ETag → 304) instead of downloading
  // them again on every page load; the models are kept by the scanners themselves.
  if (/^\/scan(-lab)?\//.test(url.pathname)) return;

  const isNav = req.mode === 'navigate';

  // The built files (a hash of their content in the name): cache first, from their own cache; fetched once.
  if (/^\/assets\//.test(url.pathname)) {
    e.respondWith(caches.open(ASSETS).then(c => c.match(req).then(hit => hit || fetch(req).then(res => {
      if (res && res.status === 200) { const copy = res.clone(); c.put(req, copy).catch(()=>{}); }
      return res;
    }))).catch(() => fetch(req)));
    return;
  }

  // Font files never change under the same URL (the icon font's URL carries
  // its version): cache first, so they are not fetched again on every page load.
  if (/\.woff2$/.test(url.pathname)) {
    e.respondWith(caches.match(req).then(hit => hit || fetch(req).then(res => {
      if (res && res.status === 200) { const copy = res.clone(); caches.open(CACHE).then(c => c.put(req, copy)).catch(()=>{}); }
      return res;
    })));
    return;
  }

  // Offline (or slow, below): the cached copy. ignoreSearch so "worker-punch.html?t=TOKEN" matches the cached page.
  const cached = () => caches.match(req, { ignoreSearch: true }).then(r => {
    if (r) return r;
    if (isNav) {
      // workers open /punch?t=… (the Hosting rewrite), not worker-punch.html
      const page = (/^\/punch(\/|$)/.test(url.pathname) || url.pathname.indexOf('worker-punch') !== -1) ? './worker-punch.html'
        : './schedule-manager.html';
      return caches.match(page);
    }
    return undefined;
  });

  // Bypass the browser HTTP cache so we always get the freshest file from the server.
  const net = fetch(req, { cache: 'no-store' }).then(res => {
    if (res && res.status === 200) {
      const copy = res.clone();
      caches.open(CACHE).then(c => c.put(req, copy)).catch(()=>{});
      if (isNav) { try { e.waitUntil(prune()); } catch (_) { prune(); } }   // a page opened: the hashed files of older builds go
    }
    return res;
  });

  if (!isNav && !CORE_PATHS.has(url.pathname)) { e.respondWith(net.catch(cached)); return; }

  // A page or a CORE file: the network against NET_WAIT_MS. No answer by then and a cached copy → the copy, while the
  // request runs on (kept alive by waitUntil) and refreshes the cache; no copy → wait for the network.
  try { e.waitUntil(net.then(() => {}, () => {})); } catch (_) {}
  e.respondWith(new Promise(resolve => {
    let done = false;
    const give = r => { if (!done) { done = true; clearTimeout(timer); resolve(r); } };
    const timer = setTimeout(() => {
      cached().then(r => { if (r) give(r); }, () => {});
    }, NET_WAIT_MS);
    net.then(give, () => cached().then(give, () => give(undefined)));
  }));
});
