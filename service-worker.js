// Schedule Manager — offline app shell (PWA)
// Strategy: the pages and every file whose name does not change with its content (the HTML, payroll.js, og.css, the
// dictionaries…) are TRUE network-first: every online request goes to the server with {cache:'no-store'} so the
// newest code/data is always used; the cache is only a fallback when offline. The built files in /assets/ carry a
// hash of their content in their name (Vite), so a name never changes its bytes: they are served cache-first from
// their own cache (ASSETS), fetched once and never again (docs/app-core.md → PWA). Data calls (Firebase, Cloud
// Functions) go to other origins and are never touched by the SW.
const CACHE = 'schedule-mgr-v138';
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
      .then(() => prune())
  );
});

// The hashed files no page of the live build uses any more are dropped from ASSETS: the build's list of /assets/
// (asset-list.json, read fresh) is the whole set. Nothing is dropped when the list cannot be read (offline) or is empty.
// At most once every PRUNE_EVERY_MS while this worker runs: on activate and after a page opened from the network.
const PRUNE_EVERY_MS = 10 * 60 * 1000;
let prunedAt = 0;
function prune() {
  if (Date.now() - prunedAt < PRUNE_EVERY_MS) return Promise.resolve();
  prunedAt = Date.now();
  return fetch(ASSET_LIST, { cache: 'no-store' })
    .then(res => (res && res.ok ? res.json() : null))
    .then(list => {
      if (!Array.isArray(list) || !list.length) { prunedAt = 0; return; }
      const live = new Set(list.map(String));
      return caches.open(ASSETS).then(c => c.keys().then(keys => Promise.all(keys
        .filter(r => !live.has(new URL(r.url).pathname.replace(/^\/assets\//, '')))
        .map(r => c.delete(r)))));
    })
    .catch(() => { prunedAt = 0; });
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

  e.respondWith(
    // Bypass the browser HTTP cache so we always get the freshest file from the server.
    fetch(req, { cache: 'no-store' }).then(res => {
      if (res && res.status === 200) {
        const copy = res.clone();
        caches.open(CACHE).then(c => c.put(req, copy)).catch(()=>{});
        if (isNav) { try { e.waitUntil(prune()); } catch (_) { prune(); } }   // a page opened: the hashed files of older builds go
      }
      return res;
    }).catch(() =>
      // Offline: fall back to cache. ignoreSearch so "worker-punch.html?t=TOKEN" matches the cached page.
      caches.match(req, { ignoreSearch: true }).then(r => {
        if (r) return r;
        if (isNav) {
          // workers open /punch?t=… (the Hosting rewrite), not worker-punch.html
          const page = (/^\/punch(\/|$)/.test(url.pathname) || url.pathname.indexOf('worker-punch') !== -1) ? './worker-punch.html'
            : './schedule-manager.html';
          return caches.match(page);
        }
        return undefined;
      })
    )
  );
});
