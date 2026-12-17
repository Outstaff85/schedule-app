// The service worker (service-worker.js; docs/app-core.md → PWA), run in node in a vm on a stub `self`, Cache Storage and
// fetch (docs/tests.md → Service worker):
//  - a hashed file of /assets/ is fetched once and then served from its own cache (ASSETS), with no request, online
//    or offline; a failed answer is not kept;
//  - a page and an unhashed file stay network-first (fetch with no-store, every time), the cache only offline;
//  - activate drops the worker's older caches, keeps ASSETS and the scanners' own caches;
//  - the prune drops from ASSETS what neither the live build's asset-list.json nor a page copy in CACHE names, and
//    nothing when the list cannot be read; activate does not wait for it (a list that never answers holds nothing);
//  - a page opened from the network prunes (at most once every 10 minutes);
//  - a page or a CORE file whose request hangs (a connection that carries no data) is served from the cache after
//    NET_WAIT_MS (3–3.5 s; run here with the wait cut to 50 ms), the request runs on and refreshes the cache; with no
//    cached copy it waits for the network; a file outside CORE does not race.
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SRC = fs.readFileSync(path.join(ROOT, 'service-worker.js'), 'utf8');
const ORIGIN = 'https://app.example';
let failed = 0, passed = 0;
function check(label, ok, more = '') {
  if (ok) { passed++; console.log(`PASS ${label}`); }
  else { failed++; console.log((process.env.GITHUB_ACTIONS ? '::error::' : '') + `FAIL ${label} ${more}`); }
}

function world(src = SRC) {
  const stores = new Map(), net = [], files = new Map();
  let online = true, now = 1e12, hang = false;
  const slow = new Map();   // pathname → ms before it answers (Infinity: never)
  const key = r => (typeof r === 'string' ? new URL(r, ORIGIN + '/').href : r.url);
  const mkCache = () => {
    const m = new Map();
    return {
      m,
      match: async (r, o) => { const k = key(r); if (m.has(k)) return m.get(k).clone(); if (o && o.ignoreSearch) { const b = k.split('?')[0]; for (const [kk, v] of m) if (kk.split('?')[0] === b) return v.clone(); } return undefined; },
      put: async (r, res) => { m.set(key(r), res); },
      addAll: async () => {},
      keys: async () => [...m.keys()].map(u => ({ url: u })),
      delete: async r => m.delete(key(r)),
    };
  };
  const caches = {
    open: async n => { if (!stores.has(n)) stores.set(n, mkCache()); return stores.get(n); },
    keys: async () => [...stores.keys()],
    delete: async n => stores.delete(n),
    match: async (r, o) => { for (const c of stores.values()) { const h = await c.match(r, o); if (h) return h; } return undefined; },
  };
  const fetch = async (r, o) => {
    const u = key(r);
    net.push({ url: u.replace(ORIGIN, ''), noStore: !!(o && o.cache === 'no-store') });
    if (!online) throw new TypeError('offline');
    if (hang && u.endsWith('/asset-list.json')) return new Promise(() => {});
    const p = new URL(u).pathname;
    if (slow.has(p)) {
      const ms = slow.get(p);
      if (ms === Infinity) return new Promise(() => {});
      const body = files.get(p);
      return new Promise(res => setTimeout(() => res(new Response(body, { status: 200 })), ms));
    }
    if (!files.has(p)) return new Response('nope', { status: 404 });
    return new Response(files.get(p), { status: 200 });
  };
  const listeners = {};
  const self = { location: { origin: ORIGIN }, addEventListener: (t, f) => { listeners[t] = f; }, skipWaiting() {}, clients: { claim: async () => {} } };
  const ctx = vm.createContext({ self, caches, fetch, URL, Response, Promise, Date: { now: () => now }, Set, Array, JSON, String, console, TypeError, setTimeout, clearTimeout, AbortController });
  vm.runInContext(src, ctx);
  const get = async (pathname, mode = 'cors', o = {}) => {
    let resp, waits = [];
    const req = { url: ORIGIN + pathname, method: 'GET', mode };
    listeners.fetch({ request: req, respondWith: p => { resp = p; }, waitUntil: p => waits.push(p) });
    const r = resp ? await resp : undefined;
    if (o.noWait) return r;
    await Promise.all(waits); for (let i = 0; i < 20; i++) await new Promise(res => setTimeout(res, 0));
    return r;
  };
  const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(res => setTimeout(res, 0)); };
  const activate = async () => { let w; listeners.activate({ waitUntil: p => { w = p; } }); await w; await settle(); };
  return { stores, net, files, slow, get, activate, caches, settle, hangList: () => { hang = true; }, setOnline: v => { online = v; }, tick: ms => { now += ms; } };
}

const ASSET = '/assets/manager-DV17_pWE.js', OLD = '/assets/manager-OLDOLD12.js';
const cacheName = (SRC.match(/const ASSETS = '([^']+)'/) || [])[1];
const mainName = (SRC.match(/const CACHE = '([^']+)'/) || [])[1];
check('the hashed files have their own cache, apart from the versioned one', cacheName && mainName && cacheName !== mainName && !/v\d+$/.test(cacheName));

{
  const w = world();
  w.files.set(ASSET, 'code'); w.files.set('/payroll.js', 'p1'); w.files.set('/schedule-manager.html', '<html>');
  const a = await w.get(ASSET);
  check('a hashed file: fetched the first time', a && a.status === 200 && w.net.filter(x => x.url === ASSET).length === 1);
  const before = w.net.length;
  const b = await w.get(ASSET);
  check('a hashed file: then served from its cache, no request', b && (await b.text()) === 'code' && w.net.length === before);
  check('a hashed file: kept in ASSETS, not in the versioned cache', w.stores.get(cacheName)?.m.has(ORIGIN + ASSET) && !w.stores.get(mainName)?.m.has(ORIGIN + ASSET));
  w.setOnline(false);
  const c = await w.get(ASSET);
  check('a hashed file: served offline', c && (await c.text()) === 'code');
  w.setOnline(true);
  const miss = '/assets/gone-ABCDEFGH.js';
  await w.get(miss); await w.get(miss);
  check('a hashed file: a failed answer is not kept (asked again)', w.net.filter(x => x.url === miss).length === 2);

  await w.get('/schedule-manager.html', 'navigate');
  await w.get('/payroll.js'); await w.get('/payroll.js');
  const pj = w.net.filter(x => x.url === '/payroll.js');
  check('an unhashed file: network-first, every time, with no-store', pj.length === 2 && pj.every(x => x.noStore));
  w.setOnline(false);
  const off = await w.get('/payroll.js');
  check('an unhashed file: from the cache offline', off && (await off.text()) === 'p1');
  const nav = await w.get('/?x=1', 'navigate');
  check('a page offline: the cached manager page', nav && (await nav.text()) === '<html>');
}

{
  const w = world();
  for (const n of ['schedule-mgr-v1', 'schedule-mgr-v137', cacheName, 'scan-models-v5', 'scan-lab-models']) await w.caches.open(n);
  w.files.set('/asset-list.json', JSON.stringify(['manager-DV17_pWE.js']));
  const assets = await w.caches.open(cacheName);
  await assets.put(ORIGIN + ASSET, new Response('new')); await assets.put(ORIGIN + OLD, new Response('old'));
  await w.activate();
  const names = [...w.stores.keys()];
  check('activate: the older versioned caches go, ASSETS and the scanners\' caches stay',
    !names.includes('schedule-mgr-v1') && !names.includes('schedule-mgr-v137') && names.includes(cacheName) && names.includes('scan-models-v5') && names.includes('scan-lab-models'), JSON.stringify(names));
  check('activate: the prune keeps the live build\'s files and drops the others', assets.m.has(ORIGIN + ASSET) && !assets.m.has(ORIGIN + OLD));
  const asked = w.net.filter(x => x.url === '/asset-list.json');
  check('the prune reads the list fresh (no-store)', asked.length === 1 && asked[0].noStore);

  // a page copy in CACHE (not opened online since the deploy) keeps the files it names, for its offline open
  const main = await w.caches.open(mainName);
  await main.put(ORIGIN + '/worker-punch.html?t=OLD', new Response('<script type="module" src="/assets/punch-OLDPUNCH.js"></script>'));
  await assets.put(ORIGIN + '/assets/punch-OLDPUNCH.js', new Response('old punch'));

  // a page opened from the network prunes again, but only after 10 minutes
  await assets.put(ORIGIN + OLD, new Response('old'));
  w.files.set('/schedule-manager.html', '<html>');
  await w.get('/schedule-manager.html', 'navigate');
  check('a page opened within 10 minutes: no prune again', assets.m.has(ORIGIN + OLD) && w.net.filter(x => x.url === '/asset-list.json').length === 1);
  w.tick(11 * 60 * 1000);
  await w.get('/schedule-manager.html', 'navigate');
  check('a page opened later: pruned', !assets.m.has(ORIGIN + OLD) && assets.m.has(ORIGIN + ASSET));
  check('a file a cached page copy names is kept (that page opens offline)', assets.m.has(ORIGIN + '/assets/punch-OLDPUNCH.js'));

  // the list cannot be read: nothing dropped, and the next page opened tries again
  await assets.put(ORIGIN + OLD, new Response('old'));
  w.files.delete('/asset-list.json');
  w.tick(11 * 60 * 1000);
  await w.get('/schedule-manager.html', 'navigate');
  check('no list (404): nothing dropped', assets.m.has(ORIGIN + OLD) && assets.m.has(ORIGIN + ASSET));
  w.files.set('/asset-list.json', '[]');
  await w.get('/schedule-manager.html', 'navigate');
  check('an empty list: nothing dropped', assets.m.has(ORIGIN + OLD) && assets.m.has(ORIGIN + ASSET));
}

{
  // the list never answers: activate still ends (the prune is not in its waitUntil)
  const w = world();
  w.hangList();
  let done = false;
  await Promise.race([w.activate().then(() => { done = true; }), new Promise(res => setTimeout(res, 500))]);
  check('activate ends without waiting for the prune', done);
}

{
  // A connection that carries no data: a page or a CORE file is served from the cache after NET_WAIT_MS.
  const wait = Number((SRC.match(/const NET_WAIT_MS = (\d+);/) || [])[1]);
  check('the network wait is 3–3.5 s', wait >= 3000 && wait <= 3500, String(wait));
  const fast = SRC.replace(/const NET_WAIT_MS = \d+;/, 'const NET_WAIT_MS = 50;');
  const w = world(fast);
  w.files.set('/schedule-manager.html', '<html>v1'); w.files.set('/payroll.js', 'p1'); w.files.set('/i18n/he.json', '{}');
  await w.get('/schedule-manager.html', 'navigate'); await w.get('/payroll.js'); await w.get('/i18n/he.json');

  const timed = async (...a) => { const t = Date.now(); const r = await a[0]; return [r, Date.now() - t]; };
  w.slow.set('/payroll.js', Infinity);
  const [pj, pjMs] = await timed(w.get('/payroll.js', 'cors', { noWait: true }));
  check('a CORE file that hangs: the cached copy after the wait', pj && (await pj.text()) === 'p1' && pjMs >= 40 && pjMs < 1000, String(pjMs));

  w.slow.set('/schedule-manager.html', Infinity);
  const [nav, navMs] = await timed(w.get('/schedule-manager.html?t=1', 'navigate', { noWait: true }));
  check('a page that hangs: the cached page after the wait', nav && (await nav.text()) === '<html>v1' && navMs >= 40 && navMs < 1000, String(navMs));

  // the network answers later: the copy was served, and the cache is refreshed by the answer
  w.files.set('/payroll.js', 'p2'); w.slow.set('/payroll.js', 200);
  const late = await w.get('/payroll.js', 'cors', { noWait: true });
  check('a slow answer: the cached copy first', late && (await late.text()) === 'p1');
  await new Promise(res => setTimeout(res, 300)); await w.settle();
  const main = w.stores.get(mainName);
  const kept = main && main.m.get(ORIGIN + '/payroll.js');
  check('a slow answer: the request runs on and refreshes the cache', kept && (await kept.clone().text()) === 'p2');

  // the network answers within the wait: its answer, not the cache
  w.files.set('/payroll.js', 'p3'); w.slow.set('/payroll.js', 10);
  const quick = await w.get('/payroll.js', 'cors', { noWait: true });
  check('an answer within the wait: the network\'s', quick && (await quick.text()) === 'p3');

  // no cached copy: it waits for the network
  const w2 = world(fast);
  w2.files.set('/worker-punch.html', '<punch>'); w2.slow.set('/worker-punch.html', 200);
  const fresh = await w2.get('/worker-punch.html', 'navigate', { noWait: true });
  check('no cached copy: waits for the network', fresh && (await fresh.text()) === '<punch>');

  // a file outside CORE does not race: it waits for the network
  w.files.set('/i18n/he.json', '{"a":1}'); w.slow.set('/i18n/he.json', 200);
  const dict = await w.get('/i18n/he.json', 'cors', { noWait: true });
  check('a file outside CORE: no race, the network\'s answer', dict && (await dict.text()) === '{"a":1}');
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
