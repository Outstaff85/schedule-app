const { chromium } = require('playwright');
const fs = require('fs');
// Screenshots go to E2E_OUT (default: tests/e2e/out, git-ignored).
const SP = process.env.E2E_OUT || (__dirname + '/out');
fs.mkdirSync(SP, {recursive: true});
const FB = 'https://www.gstatic.com/firebasejs/12.19.0/';
const BUNDLE = fs.readFileSync(__dirname + '/build/firebase-all.js', 'utf8');
// the ports: the usual ones, or a parallel run's own (ports.js, parallel.sh)
const { BASE, FN_URL, EMU_PORTS, FS, ST, portRe } = require('./ports');
let fails = 0;
// A failed check is also printed as a GitHub annotation (::error::), so CI shows it without the log.
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c){ fails++; if (process.env.GITHUB_ACTIONS) console.log('::error::' + String(m).replace(/\r?\n/g, ' ').slice(0, 900)); } };
// Payroll (stage 2): the page runs the one copy, payroll.js (src/lib/payroll.ts),
// through its wrappers — the page's own functions give what Payroll gives.
const payrollCheck = (p, page, fns) => p.evaluate(([fns]) => {
  if (typeof Payroll !== 'object') return {loaded: false};
  const w = {hourlyRate: 40}, d = new Date(2026, 9, 5, 8);
  const r = {loaded: true, wrapped: fns.every(f => typeof window[f] === 'function' && /Payroll\./.test(String(window[f])))};
  if (fns.includes('shiftPay')) r.pay = shiftPay(10, w, false, '') === Payroll.shiftPay(10, w, false, '', []) && shiftPay(10, w, false, '') === 420;
  r.ymd = localYMD(d) === '2026-10-05';
  return r;
}, [fns]).then(r => ok(r.loaded && r.wrapped && r.ymd && r.pay !== false, page + ': shift pairing and pay come from payroll.js ' + JSON.stringify(r)));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const srv = async path => (await fetch(FN_URL + path, {method:'POST', body:'{}'})).json();
// A write the page sends without waiting for it (the language and theme kept on the account, an autosave, a punch)
// is read back on the server until it is there — never after a fixed pause, which a loaded machine outlasts.
// The reading that held, or null when it never did within ms.
const untilSrv = async (path, pred, ms = 15000) => {
  const end = Date.now() + ms;
  for (;;) { try { const v = await srv(path); if (pred(v)) return v; } catch (e) {} if (Date.now() > end) return null; await sleep(200); }
};
// the account's own document (users/<uid> by its username): the language and theme it keeps
const userDoc = username => '/userDoc/' + username;
// an old scan sidecar seeded on the emulator (no browser writes one since documents plan N6: the 'assets' upload kind is gone)
const putSidecar = async body => (await fetch(FN_URL + '/putSidecar', {method:'POST', body: JSON.stringify(body)})).json();

const FS_RE = portRe(FS);
let fsSeen = 0;

(async () => {
  const b = await chromium.launch(process.env.CHROMIUM_PATH ? {executablePath: process.env.CHROMIUM_PATH} : {});
  const external = [];
  // reducedMotion: og.css cuts every animation and transition to .01 ms (prefers-reduced-motion), so a check never
  // waits out a window's slide or a fade; a check of the motion itself turns it back on for its page
  // (p.emulateMedia({reducedMotion: 'no-preference'}): the swipe down, the sign-in screen)
  async function newCtx(opts={}){
    const ctx = await b.newContext({reducedMotion: 'reduce', ...opts});
    // every request to the Firestore emulator, counted (the supplier check's control)
    ctx.on('request', r => { if (FS_RE.test(r.url())) fsSeen++; });
    // the emulators' ports for the page (src/lib/firestore-backend.ts), beside fsEmulator below
    await ctx.addInitScript(ports => localStorage.setItem('fsEmulatorPorts', ports), EMU_PORTS);
    // The page's clock starts at E2E_NOW (run.sh), the day server.py seeds from.
    if (process.env.E2E_NOW) await ctx.clock.install({time: new Date(process.env.E2E_NOW)});
    await ctx.route('**/*', async r => {
      const u = r.request().url();
      // the scanner's ONNX Runtime is fetched at deploy, not in the tests' build: a stand-in whose models never
      // start — the ES modules each surface's scanner imports (<base>ort(130)/ort.all.min.mjs and ort.wasm.min.mjs, src/scan/engine/ort.ts)
      if (/\/scan(-lab)?\/ort(130)?\/ort\.(all|wasm)\.min\.mjs$/.test(u)) return r.fulfill({status:200, contentType:'text/javascript',
        body:"export const env={wasm:{},webgpu:{}};export function Tensor(){};export const InferenceSession={create:async()=>{throw new Error('no models in the tests')}};"});
      if (u.startsWith('http://127.0.0.1')) return r.continue();
      if (u === FB + 'firebase-app.js') return r.fulfill({status:200, contentType:'application/javascript', headers:{'Access-Control-Allow-Origin':'*'}, body:BUNDLE});
      if (u.startsWith(FB)) return r.fulfill({status:200, contentType:'application/javascript', headers:{'Access-Control-Allow-Origin':'*'}, body:`export * from '${FB}firebase-app.js';`});
      const fn = (u.match(/cloudfunctions\.net\/(login|users_admin|punch|supplier|hours|ai_read|weather|contract_templates|sign_documents|worker_docs|archive)$/) || [])[1];
      if (fn) {
        if (r.request().method() === 'OPTIONS') return r.fulfill({status:204, headers:{'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'*','Access-Control-Allow-Methods':'POST'}});
        const h = r.request().headers();
        const res = await fetch(FN_URL + '/' + fn, {method:'POST', body:r.request().postData(), headers: h.authorization ? {Authorization: h.authorization} : {}});
        if (fn === 'worker_docs' || fn === 'archive') {
          // a raw PDF (or an archive's file or zip) with its headers, read by the page through CORS (Access-Control-Expose-Headers), as the function answers it
          const headers = {'Access-Control-Allow-Origin':'*'};
          res.headers.forEach((v, k) => { if (/^(x-|content-type$|access-control-expose-headers$)/i.test(k)) headers[k] = v; });
          return r.fulfill({status:res.status, headers, body: Buffer.from(await res.arrayBuffer())});
        }
        return r.fulfill({status:res.status, contentType:'application/json', headers:{'Access-Control-Allow-Origin':'*'}, body: await res.text()});
      }
      if (/cdnjs\.cloudflare\.com\/.*\/pdf(\.worker)?\.min\.js$/.test(u)) return r.fulfill({status:200, contentType:'application/javascript', body:require('fs').readFileSync(require.resolve('pdfjs-dist/build/' + u.split('/').pop()))});
      if (/xlsx\.full\.min\.js$/.test(u)) return r.fulfill({status:200, contentType:'application/javascript', body:require('fs').readFileSync(require.resolve('xlsx/dist/xlsx.full.min.js'))});
      if (/fonts\.g|cdnjs|tabler|jsdelivr|unpkg/.test(u)) return r.fulfill({status:200, body:''});
      external.push(u);
      return r.fulfill({status:200, body:''});
    });
    await ctx.addInitScript(() => {
      // the scan window's first step (camera or photos / PDF, plates): the camera picked at once, unless a check sets __scanAsk
      window.__tapStart = sel => { const el = document.querySelector(sel + ' [role="button"]'); if (!el) return false;
        for (const t of ['pointerdown', 'pointerup']) el.dispatchEvent(new PointerEvent(t, {bubbles: true, pointerType: 'touch', isPrimary: true, pointerId: 7})); return true; };
      new MutationObserver(() => {
        if (!window.__scanAsk && document.querySelector('[data-testid="scan-start-camera"]') && !window.__tapping) {
          window.__tapping = true; setTimeout(() => { window.__tapping = false; if (!window.__scanAsk) window.__tapStart('[data-testid="scan-start-camera"]'); }, 0);
        }
      }).observe(document, {childList: true, subtree: true});
      // The worker windows are React (stage 6c-2): a field is filled as a person types (the input event),
      // a select shows its value in data-value, a scan field its mark in data-scan.
      window.T = {
        tick: (ms = 0) => new Promise(r => setTimeout(r, ms)),
        async until(fn, ms = 8000){ const end = Date.now() + ms; while (Date.now() < end){ if (fn()) return true; await new Promise(r => setTimeout(r, 100)); } return !!fn(); },
        el: sel => typeof sel === 'string' ? (document.getElementById(sel) || document.querySelector(sel)) : sel,
        // a tap on a React Plate (its pointer handlers): touch down and up on the plate
        tap(sel){ const el = (T.el(sel) || {}).classList && T.el(sel).classList.contains('og-plate') ? T.el(sel) : T.el(sel) && T.el(sel).querySelector('.og-plate'); if(!el) return false;
          for (const t of ['pointerdown', 'pointerup']) el.dispatchEvent(new PointerEvent(t, {bubbles: true, pointerType: 'touch', isPrimary: true})); return true; },
        esc: () => document.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true})),
        // the scan window really gone before the next one opens: the next check waits for a scanner, and the one closing
        // would answer it
        scanClosed: () => T.until(() => !document.querySelector('[data-testid="scanner"]'), 5000),
        // a photo in the scanner's strip opened large (template 6): a tap grows it, a tap on its type and % opens it
        async openThumb(el){ if (!el.dataset.selected) el.click(); await T.until(() => el.querySelector('[data-testid="scan-thumb-open"]'), 3000); el.querySelector('[data-testid="scan-thumb-open"]').click(); },
        fill(sel, v){ const el = T.el(sel); const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, v); el.dispatchEvent(new Event('input', {bubbles: true})); el.dispatchEvent(new Event('change', {bubbles: true})); },
        val: id => { const el = document.getElementById(id); return el ? (el.dataset.value != null ? el.dataset.value : el.value) : undefined; },
        scan: id => ((document.getElementById(id) || {}).dataset || {}).scan || '',
        hint: key => document.querySelector('[data-testid="scan-hint"][data-for="' + key + '"]'),
        // the element is what a person sees at its middle — on top of every window, not behind one (pointer
        // events are counted on for every element meanwhile: an open Radix window turns them off for the page)
        onTop(sel){ const el = T.el(sel); if(!el) return false; const st = document.createElement('style'); st.textContent = '*{pointer-events:auto !important}';
          document.head.append(st); const b = el.getBoundingClientRect(); const hit = document.elementFromPoint(b.left + b.width / 2, b.top + Math.min(b.height / 2, 60)); st.remove();
          return !!hit && el.contains(hit); },
        removeClient: id => document.querySelector('[data-testid="editor-clients"] [data-client="' + id + '"] button').click(),
        async addClient(id){
          document.getElementById('wClientSearch').click();
          await T.until(() => document.querySelector('[cmdk-item]'), 3000);
          const name = clients.find(c => c.id === id).name;
          [...document.querySelectorAll('[cmdk-item]')].find(x => x.textContent.includes(name)).click();
          await T.until(() => document.querySelector('[data-testid="editor-clients"] [data-client="' + id + '"]'), 3000);
        },
      };
      localStorage.setItem('fsEmulator', '127.0.0.1');
      window.FIREBASE_WEB_CONFIG = {apiKey:'fake-key', projectId:'demo-schedule', authDomain:'demo-schedule.firebaseapp.com', storageBucket:'demo-schedule.appspot.com'};
      // A real-looking geolocation reply: not instant (the page flags < 800 ms).
      const pos = {coords:{latitude:32.0, longitude:34.8, accuracy:10, speed:null, altitude:null}, timestamp:Date.now()};
      Object.defineProperty(navigator, 'geolocation', {value:{getCurrentPosition:(ok)=>setTimeout(()=>ok(Object.assign({}, pos, {timestamp:Date.now()})), 900)}});
      // The location permission: given (a worker who allowed GPS before); localStorage gpsPerm changes it.
      const pq = navigator.permissions && navigator.permissions.query.bind(navigator.permissions);
      if (pq) navigator.permissions.query = d => d && d.name === 'geolocation' ? Promise.resolve({state: localStorage.getItem('gpsPerm') || 'granted', onchange: null}) : pq(d);
    });
    return ctx;
  }
  // a way to run the scanner's models that fails on the ONNX Runtime stand-in (no models here) is the engine's own
  // business (its log), not a page error — as in scanner.test.js
  // A page's own route is never really removed: unroute only turns it off (it passes the request on, as if gone).
  // A real unroute raced a request the page's route had passed on to the context's (r.fallback()) and that was still
  // waiting for the functions' answer: Playwright sent it to the network at the unroute, and the context's
  // r.fulfill() then threw "Route is already handled!" — an unhandled rejection that ended the whole file.
  const keepRoutes = p => {
    const mine = [], route = p.route.bind(p);
    p.route = (url, handler, opts) => {
      const h = Object.assign((r, req) => h.off ? r.fallback() : handler(r, req), {url: String(url), handler});
      mine.push(h);
      return route(url, h, opts);
    };
    p.unroute = async (url, handler) => { for (const h of mine) if (h.url === String(url) && (!handler || h.handler === handler)) h.off = true; };
  };
  const page = async ctx => { const p = await ctx.newPage(); keepRoutes(p); p.errs = []; p.on('pageerror', e => { if (!/ort\.all\.min\.mjs/.test(e.stack || '')) p.errs.push(e.message); }); p.on('dialog', d => d.accept()); return p; };
  const waitFor = async (p, fn, ms=10000) => { const end = Date.now()+ms; while (Date.now() < end) { try { if (await p.evaluate(fn)) return true; } catch (e) {} await sleep(150); } return false; };
  // An action that reloads the page (a sign-in, a firm opened: location.reload()). The wait is started before the
  // action, so a reload that comes at once is never missed (a wait started after it sat out its whole timeout).
  // true once the page has reloaded, false when it did not within ms (the checks after it then show where it stood)
  const reloadOf = async (p, act, ms = 30000) => { const nav = p.waitForNavigation({timeout: ms}).then(() => true, () => false); await act(); return nav; };
  // a sign-in: the page reloads signed in (signIn, src/manager/page/wiring.ts) — this returns once it has
  const login = async (p, url, u, pw) => {
    await p.goto(url);
    await p.waitForSelector('#loginScreen', {state:'visible'});
    await p.fill('#loginUsername', u); await p.fill('#loginPassword', pw);
    const btn = await p.$('#loginBtn') ? '#loginBtn' : 'button[onclick="submitLogin()"]';
    await reloadOf(p, () => p.click(btn));
  };

  // ── Manager app, firm owner ──
  let ctx = await newCtx(); let p = await page(ctx);
  await login(p, BASE + 'schedule-manager.html', 'owner1', 'owner-pass-1');
  ok(await waitFor(p, () => typeof workers !== 'undefined' && workers.length === 2), 'owner: workers load from Firestore');
  ok(await p.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches), 'tests: the pages run with reduced motion (newCtx), so no check waits out an animation');
  const idle = await p.evaluate(() => { switchTab('admin'); return {none: !!document.querySelector('#adminRoot [data-testid="admin-tiles"]') || !window.ManagerIsland, rows: document.querySelectorAll('#adminRoot [data-testid="punch-row"]').length, pane: __adminPane}; });
  ok(idle.none && idle.rows === 0 && idle.pane === null, 'admin opens with no section: punch log not drawn until tapped ' + JSON.stringify(idle));
  ok(await p.evaluate(() => typeof BACKEND === 'undefined' && typeof API_SECRET === 'undefined' && API_URL === 'api://app'), 'no BACKEND switch, no API_SECRET');
  ok(await waitFor(p, () => getPunchLog().length >= 2), 'owner: punches load (live window)');
  // save round-trip
  ok(await p.evaluate(async () => { clients[1].name = 'Site B2'; const ok = await gsSave(getDataObj()); const d = await (await loadFirestoreBackend()).loadSchedule(fsTenantId(), false); return ok && d.clients.find(c=>c.id==='c2').name === 'Site B2'; }), 'owner: save reaches Firestore');
  // Finance lives in Accounting → Worker pay: the worker modal has no rate; the pay modal sets it all.
  const rt = await p.evaluate(async () => {
    const out = {};
    const c1 = clients.find(c => c.id === 'c1'); c1.defaultHourlyRate = 60;
    const wi = workers.findIndex(w => w.id === 'w2'); window.__keepW2 = JSON.parse(JSON.stringify(workers[wi]));
    openEditWorker(wi);
    out.noRateInModal = !document.getElementById('wRate') && !document.getElementById('wBank') && !document.getElementById('wTravelAllowance');
    closeModal('workerOverlay');
    switchTab('accounting');
    out.listed = !!document.querySelector('#accountingRoot [data-testid="acc-salary"]') && !document.getElementById('workerPayWrap');  // one Salary section, no Worker pay
    openPayModal('w2'); await T.until(() => document.getElementById('payOverlay').classList.contains('open') && !!document.querySelector('#payModal [data-testid="pay-window"]'), 3000);
    out.open = document.getElementById('payOverlay').classList.contains('open') && !!document.querySelector('#payModal [data-testid="pay-window"]');
    return out;
  });
  // The pay window is React (stage 6e): its Paid select through the page, the fields as a person types.
  await p.click('#payModal [data-testid="pay-mode"]'); await p.click('[role="option"]:has-text("By the day")');
  await waitFor(p, () => !document.querySelector('#payModal [data-testid="pay-ot-row"]') && !!document.getElementById('payDays'), 5000);
  Object.assign(rt, await p.evaluate(async () => {
    const out = {};
    const wi = workers.findIndex(w => w.id === 'w2');
    out.otHidden = !document.querySelector('#payModal [data-testid="pay-ot-row"]') && !!document.getElementById('payDays');
    T.fill('payRate', '400'); T.fill('payTravelDay', '20'); T.fill('payTravelMonth', '150');
    T.fill('payBank', 'Leumi'); T.fill('payBankAccount', '123'); await T.until(() => T.val('payBank') === 'Leumi' && T.val('payBankAccount') === '123' && T.val('payRate') === '400', 3000);
    document.querySelector('#payModal [data-testid="pay-save"]').click(); await T.until(() => !document.getElementById('payOverlay').classList.contains('open'), 3000);
    out.closed = !document.getElementById('payOverlay').classList.contains('open');
    const w = workers[wi];
    out.saved = {mode: w.payMode, rate: w.hourlyRate, td: w.travelAllowance, tm: w.travelMonthly, bank: w.bank, acc: w.bankAccountNumber, reg: w.regRate};
    out.travel = travelPay(w, 3, 2);
    await ManagerBridge.setPeriod('all'); setAccTab('salary');
    const salRow = () => [...document.querySelectorAll('#accountingRoot [data-testid="sal-table"] tbody tr')].find(r => r.textContent.includes(w.name));
    await T.until(() => salRow(), 3000);
    const row = salRow();
    out.card = row ? row.textContent.replace(/\s+/g, ' ') : '';
    const salDet = () => document.querySelector('[data-testid="window"] [data-testid="sal-det"]');
    if (row) { row.querySelector('td:nth-child(2)').click(); await T.until(() => salDet(), 3000); }
    out.card += ' ' + ((salDet() || {}).textContent || '');
    document.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true})); await T.until(() => !salDet(), 3000);
    await ManagerBridge.setPeriod('week');
    return out;
  }));
  Object.assign(rt, await p.evaluate(async () => {
    const out = {};
    const wi = workers.findIndex(w => w.id === 'w2');
    const c1 = clients.find(c => c.id === 'c1');
    // An edit in the worker modal keeps the pay fields.
    const editorOpen = () => document.getElementById('workerOverlay').classList.contains('open') && !!document.querySelector('#workerModal [data-testid="worker-editor"]');
    const chipC2 = () => document.querySelector('[data-testid="editor-clients"] [data-client="c2"] button');
    openEditWorker(wi); await T.until(editorOpen, 3000); await saveWorker();
    out.keptAfterEdit = workers[wi].hourlyRate === 400 && workers[wi].travelMonthly === 150 && workers[wi].bank === 'Leumi';
    // Moved to a client with its own rate: an hourly worker's own rate gives way to the client's.
    delete workers[wi].payMode; workers[wi].hourlyRate = 70;
    const c2 = clients.find(c => c.id === 'c2'); c2.defaultHourlyRate = 55;
    openEditWorker(wi); await T.until(() => editorOpen() && chipC2(), 3000); T.removeClient('c2'); await T.until(() => !chipC2(), 3000); await saveWorker();
    openEditWorker(wi); await T.until(() => editorOpen() && document.getElementById('wClientSearch') && !chipC2(), 3000); await T.addClient('c2'); await saveWorker();
    out.moved = workers[wi].hourlyRate; delete c2.defaultHourlyRate;
    delete c1.defaultHourlyRate; workers[wi] = window.__keepW2; await gsSave(getDataObj());
    switchTab('schedule');
    return out;
  }));
  ok(rt.noRateInModal && rt.listed && rt.open && rt.otHidden && rt.closed && rt.saved.reg === null, 'worker pay: no money fields in the worker modal; one Salary section; the pay modal opens', JSON.stringify(rt));
  ok(rt.saved.mode === 'daily' && rt.saved.rate === 400 && rt.saved.td === 20 && rt.saved.tm === 150 && rt.saved.bank === 'Leumi' && rt.saved.acc === '123' && rt.travel === 360 && /₪400\/day/.test(rt.card) && /Leumi/.test(rt.card), 'worker pay: the pay modal saves mode, rate, travel per day and per month, bank; the Salary row shows them', JSON.stringify(rt));
  // Salary: one compact line per worker; a tap opens its details. The header: one account menu.
  const sc = await p.evaluate(async () => {
    switchTab('accounting'); setAccTab('salary'); await ManagerBridge.setPeriod('all');
    await T.until(() => { const x = document.querySelector('#accountingRoot [data-testid="sal-table"] tbody tr'); return x && x.getBoundingClientRect().height > 0; }, 3000);
    const row = document.querySelector('#accountingRoot [data-testid="sal-table"] tbody tr'); if(!row) return {};
    const det = () => !!document.querySelector('[data-testid="window"] [data-testid="sal-det"]');
    const r = {h: row.getBoundingClientRect().height, before: det()};
    row.querySelector('td:nth-child(2)').click(); await T.until(det, 3000); r.after = det();
    document.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true})); await T.until(() => !det(), 3000); r.closedDet = !det();
    await ManagerBridge.setPeriod('week');
    // The account menu is the React frame's (AccountMenu): it opens on a press of its button.
    const acct = document.querySelector('[data-testid=account-btn]');
    acct.dispatchEvent(new PointerEvent('pointerdown', {bubbles: true, button: 0, pointerType: 'mouse'})); await T.until(() => document.querySelector('[data-testid=account-menu]'), 3000);
    const m = document.querySelector('[data-testid=account-menu]');
    r.menu = {open: !!m, lang: !!m && !m.querySelector('.lang-btn, select') && !!acct.previousElementSibling?.matches('[data-testid=lang-btn]'), out: !!m && /Sign out/.test(m.innerText), name: !!m && /My name/.test(m.innerText)};
    document.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true})); await T.until(() => !document.querySelector('[data-testid=account-menu]'), 3000); r.closed = !document.querySelector('[data-testid=account-menu]');
    return r;
  });
  ok(sc.h > 0 && sc.h < 60 && !sc.before && sc.after && sc.closedDet, 'salary: one compact line per worker (the Data Table), a tap opens its details in a window ' + JSON.stringify(sc));
  ok(sc.menu && sc.menu.open && sc.menu.lang && sc.menu.out && sc.menu.name && sc.closed, 'header: one account menu with my name and sign out; the Language button beside it ' + JSON.stringify(sc.menu));
  // An inactive worker leaves the everyday lists and comes back when set Active; a contract warning is a bell notice
  // only — no banner at the top (removed, owner 2026-10-26).
  const ia = await p.evaluate(async () => {
    const w = workers.find(x => x.id === 'w2'), keep = JSON.parse(JSON.stringify(w)), r = {};
    const names = () => [...document.querySelectorAll('#workersRoot [data-testid="worker-name"]')].map(x => x.title).join(' ');
    const link = () => document.querySelector('#workersRoot [data-testid="workers-inactive"]');
    const statusChip = () => document.querySelector('#workersRoot [data-testid="workers-chips"] button[data-key="status"]');
    const bell = () => ManagerBridge.bellItems().some(x => x.title === 'Contract ended' && /Dana Levi/.test(x.detail));
    switchTab('workers');
    w.status = 'fired'; render(); await T.until(() => !/Dana Levi/.test(names()) && link(), 3000);
    r.hidden = !/Dana Levi/.test(names()) && !!link() && /Inactive: 1/.test(link().innerText);
    link().click(); await T.until(() => /Dana Levi/.test(names()) && !link(), 3000); r.shown = /Dana Levi/.test(names()) && !link();
    w.status = 'active'; statusChip().click(); render(); await T.until(() => !statusChip() && /Dana Levi/.test(names()), 3000); r.back = /Dana Levi/.test(names());
    const d = new Date(); d.setMonth(d.getMonth() - 2);
    Object.assign(w, {expiryEnabled: true, expiryMonths: 1, expiryWarnMonths: 1, startDate: localYMD(d)});
    render(); await T.until(bell, 3000);
    r.bell = bell();
    r.noBanner = !document.getElementById('contractNotice') && !/Contracts:/.test(document.getElementById('appMain').innerText) && typeof window.showContractNotice === 'undefined';
    Object.keys(w).forEach(k => delete w[k]); Object.assign(w, keep); render();
    return r;
  });
  ok(ia.hidden && ia.shown && ia.back, 'workers: an inactive worker leaves the lists, "Inactive: N — show" brings them, Active returns them ' + JSON.stringify(ia));
  ok(ia.bell && ia.noBanner, 'contracts: an expired contract is a bell notice; no banner at the top of the page ' + JSON.stringify(ia));
  // V7 (stage 6a): the frame on a computer — the sections in a side menu, no breadcrumb (removed, owner
  // 2026-10-26: the lit section says where you are), the date / greeting / weather in the middle, no page
  // titles, no side panel (removed, owner 2026-10-18) on any tab, the page at most 1200px; Today drawn in React.
  const v7 = await p.evaluate(async () => {
    const r = {};
    const box = q => document.querySelector(q).getBoundingClientRect(), shown = q => { const el = document.querySelector(q); return !!el && getComputedStyle(el).display !== 'none'; };
    const noCrumb = () => !document.querySelector('[data-testid=shell-crumb]');
    const lit = () => (document.querySelector('[data-testid=shell-menu] button[aria-current=page] > span:last-child') || {}).innerText?.trim();
    switchTab('dashboard'); await T.until(() => lit() === 'Today' && document.querySelectorAll('#todayRoot [data-slot=figures] > button').length === 4 && document.querySelector('#todayRoot section[data-panel]'), 3000);
    const nav = box('[data-testid=shell-menu]'), t = box('[data-testid=shell-menu] button:nth-child(1)'), s2 = box('[data-testid=shell-menu] button:nth-child(2)');
    r.menu = nav.left < 2 && Math.abs(nav.width - 210) < 2 && s2.top > t.top && Math.abs(s2.left - t.left) < 2;
    r.crumbToday = noCrumb() && lit() === 'Today';
    r.noTitle = [...document.querySelectorAll('.page-title')].every(e => getComputedStyle(e).display === 'none');
    r.center = /\d/.test(document.querySelector('[data-testid=shell-date]').innerText) && /^Good /.test(document.querySelector('[data-testid=shell-greet-text]').textContent);
    r.noSidebarToday = !document.querySelector('.sidebar, #workerList, #sidebarClientList');
    r.react = !!document.querySelector('#todayRoot [data-testid=today]') && document.querySelectorAll('#todayRoot [data-slot=figures] > button').length === 4 && document.querySelectorAll('#todayRoot section[data-panel]').length >= 1;
    r.panelNoShadow = [...document.querySelectorAll('#todayRoot section[data-panel]')].every(e => getComputedStyle(e).boxShadow === 'none');
    r.width = getComputedStyle(document.getElementById('sectionDashboard')).maxWidth === '1200px';
    switchTab('workers'); await T.until(() => lit() === 'Workers', 3000);
    r.sidebarWorkers = !document.querySelector('.sidebar'); r.crumbWorkers = noCrumb() && lit() === 'Workers';
    switchTab('accounting'); setAccTab('salary'); await T.until(() => lit() === 'Accounting' && document.querySelector('#accountingRoot [data-testid=acc-salary]') && document.querySelector('#accountingRoot [data-testid=acc-figs]') && document.getElementById('accTabs'), 3000);
    const accLayout = () => ({tabs: Math.round(box('#accTabs').top), figs: Math.round(box('#accountingRoot [data-testid=acc-figs]').top),
      labels: [...document.querySelectorAll('#accountingRoot [data-testid=acc-figs] [data-slot=figures] span.truncate')].map(x => x.textContent).join()});
    r.crumbAcc = noCrumb() && lit() === 'Accounting'; const lSal = accLayout(); r.noRepeat = !shown('#accountingRoot [data-testid=sal-sum]') && lSal.figs > lSal.tabs;
    setAccTab('billing'); document.body.click(); await T.until(() => document.querySelector('#accountingRoot [data-testid=acc-billing], #accountingRoot [data-testid=acc-billing-empty]') && !document.querySelector('#accountingRoot [data-testid=acc-salary]') && document.querySelector('#accountingRoot [data-testid=acc-period-nav]'), 3000);
    r.crumbBill = noCrumb() && lit() === 'Accounting'; const lBill = accLayout(); r.figsBack = JSON.stringify(lSal) === JSON.stringify(lBill);
    const pnav = box('[data-testid=acc-period-nav]'), first = box('[data-testid=acc-earlier]'), last = box('[data-testid=acc-later]');
    r.navCentred = Math.abs((first.left - pnav.left) - (pnav.right - last.right)) < 3;
    setAccTab('salary'); switchTab('dashboard'); await T.until(() => lit() === 'Today', 3000);
    return r;
  });
  ok(v7.menu && v7.crumbToday && v7.noTitle && v7.center && v7.noSidebarToday && v7.react && v7.width && v7.sidebarWorkers && v7.crumbWorkers
    && v7.crumbAcc && v7.noRepeat && v7.crumbBill && v7.figsBack && v7.navCentred && v7.panelNoShadow,
    'V7 frame: side menu (the open section lit), no breadcrumb, date / greeting / weather in the middle, no page titles, no side panel, the glass panels cast no shadow on the background; Accounting: one layout on every section (the tabs, then the same figures, in the same place), the period centred ' + JSON.stringify(v7));
  // Hebrew mirrors the frame only: the menu on the right, the account on the left, the page left to right.
  await p.evaluate(() => setLanguage('he', {save:false})); await waitFor(p, () => I18N_LANG === 'he' && document.documentElement.lang === 'he');
  // the frame mirrored and Today's words in Hebrew drawn
  await waitFor(p, () => document.querySelector('[data-testid=shell-menu]').getBoundingClientRect().right > innerWidth - 2
    && (document.querySelector('#todayRoot [data-testid=today] p') || {}).textContent === 'נוכחות בזמן אמת', 5000);
  const v7he = await p.evaluate(() => {
    const box = q => document.querySelector(q).getBoundingClientRect();
    return {menuRight: box('[data-testid=shell-menu]').right > innerWidth - 2, acctLeft: box('[data-testid=account-btn]').left < box('[data-testid=app-brand]').left, brandRight: box('[data-testid=app-brand]').left > innerWidth / 2, noCrumb: !document.querySelector('[data-testid=shell-crumb]'),
      pageLtr: getComputedStyle(document.querySelector('#todayRoot')).direction === 'ltr', today: document.querySelector('#todayRoot [data-testid=today] p').textContent};
  });
  await p.evaluate(() => setLanguage('en', {save:false})); await waitFor(p, () => I18N_LANG === 'en');
  ok(v7he.menuRight && v7he.acctLeft && v7he.brandRight && v7he.noCrumb && v7he.pageLtr && v7he.today === 'נוכחות בזמן אמת', 'V7 Hebrew: the side menu on the right, the brand right (no breadcrumb), the account left; Today\'s content stays left to right, in Hebrew ' + JSON.stringify(v7he));
  // Today, drawn in React (stage 6a): the figures as glass tiles, the sections as panels; a figure filters
  // to its section ("Show all" brings the rest back), the arrow folds a section (kept on this device).
  const tf = await p.evaluate(async () => {
    const r = {};
    switchTab('dashboard'); await T.until(() => document.querySelectorAll('#todayRoot [data-slot=figures] > button').length === 4 && document.querySelector('#todayRoot section[data-sec=log] button[aria-expanded]'), 3000);
    const root = document.getElementById('todayRoot'), secs = () => [...root.querySelectorAll('section[data-sec]')].map(x => x.dataset.sec);
    const figs = [...root.querySelectorAll('[data-slot=figures] > button')];
    r.figs = figs.map(b => b.querySelector('span').textContent).join();
    r.tiles = figs.every(b => getComputedStyle(b).borderTopStyle === 'solid' && parseFloat(getComputedStyle(b.querySelector('b')).fontSize) >= 26);
    r.all = secs().join();
    const notices = figs[3]; r.noticeN = Number(notices.querySelector('b').textContent);
    notices.click(); await T.until(() => secs().join() === 'notices' && root.querySelector('[data-testid=today-filter-note] button'), 3000);
    r.only = secs().join() === 'notices' && /Show all/.test((root.querySelector('[data-testid=today-filter-note]') || {}).textContent || '');
    root.querySelector('[data-testid=today-filter-note] button').click(); await T.until(() => secs().join() === r.all, 3000);
    r.back = secs().join() === r.all;
    const logHead = () => root.querySelector('section[data-sec=log] button[aria-expanded]');
    const folded = () => JSON.parse(localStorage.getItem('dashFolded') || '[]').includes('log');
    // the body collapses to no height (under the test's fake clock Motion's fade-out never ends, so it may stay in the DOM)
    const bodyGone = () => { const body = logHead().closest('section').children[1]; return !body || body.getBoundingClientRect().height < 1; };
    logHead().click(); await T.until(() => logHead().getAttribute('aria-expanded') === 'false' && bodyGone() && folded(), 3500);
    r.folded = logHead().getAttribute('aria-expanded') === 'false' && bodyGone() && folded();
    logHead().click(); await T.until(() => logHead().getAttribute('aria-expanded') === 'true' && !folded() && root.querySelector('[data-testid=today-log-empty]'), 3000);
    r.open = logHead().getAttribute('aria-expanded') === 'true' && JSON.parse(localStorage.getItem('dashFolded') || '[]').indexOf('log') < 0;
    r.emptyFrame = getComputedStyle(root.querySelector('[data-testid=today-log-empty]')).borderTopStyle === 'dashed';
    // a notice chip opens the worker's notices sheet; a plate opens the worker card
    const noticesOpen = () => document.getElementById('noticesOverlay').classList.contains('open');
    root.querySelector('section[data-sec=notices] [data-slot=badge]').click(); await T.until(noticesOpen, 3000);
    r.sheet = noticesOpen(); closeModal('noticesOverlay'); await T.until(() => !noticesOpen(), 3000);
    const sr = () => document.querySelector('#accountingRoot [data-testid=sal-search]'), btn = () => document.querySelector('#accountingRoot [data-testid=sal-search-btn]');
    switchTab('accounting'); setAccTab('salary'); await T.until(() => currentTab === 'accounting' && btn(), 3000);
    r.hidden = !sr(); btn().click(); await T.until(() => sr() && document.activeElement === sr(), 3000); r.shown = !!sr() && document.activeElement === sr(); btn().click(); await T.until(() => !sr(), 3000); r.closed = !sr();
    switchTab('dashboard');
    return r;
  });
  ok(tf.figs === 'On shift,Late,No punch,Notices' && tf.tiles && /notices/.test(tf.all) && /log/.test(tf.all) && tf.noticeN >= 1 && tf.only && tf.back && tf.folded && tf.open && tf.emptyFrame && tf.sheet && tf.hidden && tf.shown && tf.closed,
    'today (React): figures as glass tiles, a figure filters to its section and Show all brings the rest back, the arrow folds a section (kept), the empty log in a dashed frame, a chip opens the notices; salary search opens from its icon ' + JSON.stringify(tf));
  // Today keeps up by itself (perf review tabs-today-schedule-workers-7): the minute tick draws it again with the time
  // now while it is shown. New punches redraw Workers too (…-8), a burst of them once (debounced with the other tabs).
  const tick = {};
  await p.evaluate(async () => {
    const I = window.ManagerIsland; window.__draws = {today: 0, workers: 0};
    const t = I.renderToday, w = I.renderWorkers;
    I.renderToday = () => { window.__draws.today++; return t(); };
    I.renderWorkers = () => { window.__draws.workers++; return w(); };
    switchTab('dashboard'); await T.until(() => document.querySelector('#todayRoot [data-slot=figures]'), 3000);
    window.__draws.today = 0;
  });
  await p.clock.fastForward(61000);
  tick.today = await waitFor(p, () => window.__draws.today >= 1, 3000);
  Object.assign(tick, await p.evaluate(async () => {
    switchTab('workers'); await T.until(() => document.querySelector('#workersRoot [data-testid]'), 3000);
    // quiet first: the tab's own loads (its sign requests) redraw it once more when they answer
    for (let i = 0, n = -1; i < 16 && n !== window.__draws.workers; i++) { n = window.__draws.workers; await T.tick(700); }
    window.__draws.workers = 0;
    const log = getPunchLog(); mergeRemotePunches(log); mergeRemotePunches(log); mergeRemotePunches(log);
    const now = window.__draws.workers;
    await T.until(() => window.__draws.workers >= 1, 3000); await T.tick(400);
    return {workersNow: now, workers: window.__draws.workers};
  }));
  ok(tick.today && tick.workersNow === 0 && tick.workers === 1, 'today redraws itself on the minute tick; new punches redraw Workers, a burst once ' + JSON.stringify(tick));
  await p.evaluate(() => switchTab('dashboard'));
  // Today's hours and who is on shift: a shift open since 4 hours ago shows 4h (not twice that), and a
  // forgotten IN 20 hours ago (yesterday's or a double tap today) adds nothing — only the last shift runs;
  // a night shift opened yesterday at 23:00 is still on shift after midnight (its IN only in the last 24 hours)
  // while it is under 16 hours old, with its hours up to now.
  const tn = await p.evaluate(async () => {
    const r = {};
    const onsiteText = () => (document.querySelector('#todayRoot section[data-sec=onsite]') || {}).textContent || '';
    const onsiteWas = onsiteText();
    const base = getPunchLog().slice(), now = new Date(), y = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 23, 0);
    r.danaH = (now - y) / 36e5; r.danaOn = r.danaH <= 16;
    const p = (id, wid, name, ts) => ({id, workerId: wid, workerName: name, type: 'in', ts: ts.toISOString(), time: String(ts.getHours()).padStart(2, '0') + ':' + String(ts.getMinutes()).padStart(2, '0'), site: '', clientId: 'c1'});
    try { savePunchLog(base.concat([p('t-avi0', 'w1', 'Avi Cohen', new Date(now.getTime() - 20 * 36e5)), p('t-avi', 'w1', 'Avi Cohen', new Date(now.getTime() - 4 * 36e5)), p('t-dana', 'w2', 'Dana Levi', y)])); } catch (e) {}
    const snap = ManagerBridge.today();
    r.recent = snap.recent.some(e => e.id === 't-dana') && !snap.log.some(e => e.id === 't-dana');
    // Today drawn again with the new punches: Avi's plate there, the section not as it was before them
    switchTab('dashboard'); render(); await T.until(() => onsiteText() !== onsiteWas && /Avi Cohen/.test(onsiteText()), 3000);
    // the plate's hours (its right side: the figure in .text-fig)
    const plate = name => { const x = [...document.querySelectorAll('#todayRoot section[data-sec=onsite] [data-slot=plate]')].find(el => el.textContent.includes(name));
      return x ? ((x.querySelector('.text-fig') || {}).textContent || '') : ''; };
    r.avi = plate('Avi Cohen'); r.dana = plate('Dana Levi');
    r.onsite = (document.querySelector('#todayRoot section[data-sec=onsite]') || {}).textContent || '';
    try { savePunchLog(base); } catch (e) {}
    // drawn again without the check's punches
    render(); await T.until(() => onsiteText() !== r.onsite, 2000);
    return r;
  });
  const hoursOf = t => Number(((t || '').match(/(\d+(?:\.\d+)?)h/) || [])[1]);
  ok(tn.recent && /Avi Cohen/.test(tn.onsite) && hoursOf(tn.avi) >= 4 && hoursOf(tn.avi) < 4.2
    && (tn.danaOn ? /Dana Levi/.test(tn.onsite) && Math.abs(hoursOf(tn.dana) - tn.danaH) < 0.2 : !/Dana Levi/.test(tn.onsite)),
    'today: a shift open 4h shows 4h (a forgotten IN before it adds nothing), a night shift from before midnight is on shift with its hours while under 16h ' + JSON.stringify(tn));
  // The worker card's head (workerHeadOf) pairs only that worker's punches: its month hours and today's punch are the
  // Workers list's figures (workersMonthHours over the whole firm), with punches of several workers this month and today.
  const head = await p.evaluate(() => {
    const base = getPunchLog().slice(), now = new Date(), d1 = new Date(now.getFullYear(), now.getMonth(), 1, 8, 0);
    const p = (id, wid, type, ts) => ({id, workerId: wid, workerName: wid, type, ts: ts.toISOString(), time: String(ts.getHours()).padStart(2, '0') + ':' + String(ts.getMinutes()).padStart(2, '0'), site: '', clientId: 'c1'});
    const at = (d, h) => new Date(d.getFullYear(), d.getMonth(), d.getDate(), h, 0);
    try { savePunchLog(base.concat([p('h-a1', 'w1', 'in', at(d1, 8)), p('h-a2', 'w1', 'out', at(d1, 13)), p('h-d1', 'w2', 'in', at(d1, 9)), p('h-d2', 'w2', 'out', at(d1, 12)),
      p('h-a3', 'w1', 'in', new Date(now.getTime() - 2 * 36e5))])); } catch (e) {}
    const list = ManagerBridge.workers().workers, r = {};
    for (const w of list) { const c = ManagerBridge.card(w.id), n = ManagerBridge.notices(w.id);
      r[w.id] = {list: [w.monthHours, w.today.k, w.today.time || ''], card: c && [c.monthHours, c.today.k, c.today.time], notices: n && [n.monthHours, n.today.k, n.today.time]}; }
    try { savePunchLog(base); } catch (e) {}
    return r;
  });
  ok(Object.keys(head).length > 1 && head.w1 && head.w1.list[0] > 0 && head.w1.list[1] === 'in'
    && Object.values(head).every(x => JSON.stringify(x.card) === JSON.stringify(x.list) && JSON.stringify(x.notices) === JSON.stringify(x.list)),
    'worker card / notices head: one worker\'s month hours and today\'s punch, the same as the Workers list\'s ' + JSON.stringify(head));
  // Template 3 on a phone: Today (figures, colored lines), Workers, Accounting — screenshots for review.
  await p.setViewportSize({width: 390, height: 844});
  // the phone's frame drawn: the bottom bar instead of the side menu, Today's tiles
  const t3 = await p.evaluate(async () => { switchTab('dashboard'); await T.until(() => document.querySelector('[data-testid=shell-bar]') && !document.querySelector('[data-testid=shell-menu]')
      && document.querySelectorAll('#todayRoot [data-slot=figures] > button').length === 4, 3000);
    const box = q => document.querySelector(q).getBoundingClientRect(), figs = [...document.querySelectorAll('#todayRoot [data-slot=figures] > button')];
    const c = box('[data-testid=shell-greeting]'), hd = box('[data-slot=shell] > header'), br = box('[data-testid=app-brand]'), a = document.querySelector('[data-testid=account-btn]').parentElement.getBoundingClientRect(), tb = getComputedStyle(document.querySelector('[data-slot=shell] > header'));
    return {stats: figs.length, row: figs.every(f => Math.abs(f.getBoundingClientRect().top - figs[0].getBoundingClientRect().top) < 1), lines: document.querySelectorAll('#todayRoot .og-plate').length,
      oneRow: !document.querySelector('[data-testid=shell-crumb]') && Math.abs(c.top - a.top) < 12 && Math.abs(br.top - a.top) < 12 && hd.height < 70, fixed: tb.position === 'sticky' && tb.top === '0px',
      greetHidden: getComputedStyle(document.querySelector('[data-testid=shell-greet-text]')).display === 'none' && !!document.querySelector('[data-testid=shell-greeting] svg.gic'),
      shortDate: getComputedStyle(document.querySelector('[data-testid=shell-date] > span:last-child')).display !== 'none' && getComputedStyle(document.querySelector('[data-testid=shell-date] > span:first-child')).display === 'none',
      noMenu: !document.querySelector('[data-testid=shell-menu]') && box('[data-testid=shell-bar]').bottom > innerHeight - 2,
      // the day and month only (no weekday), the theme switch not in the title bar, and the date and weather never
      // under the buttons (owner, 2026-12-10: they ran under the account on a phone)
      dayMonth: (() => { const t = document.querySelector('[data-testid=shell-date] > span:last-child').innerText.trim(); return /^\d{1,2} \S+$/.test(t) ? t : 'bad:' + t; })(),
      noHeadTheme: !document.querySelector('[data-testid=header-theme]').getClientRects().length,
      clear: (() => { const tools = [...document.querySelectorAll('[data-slot=shell] > header [data-testid=shell-bell], [data-slot=shell] > header [data-testid=lang-btn], [data-testid=account-btn]')]
        .filter(e => e.getClientRects().length).map(e => e.getBoundingClientRect().left); return tools.length >= 2 && c.right <= Math.min(...tools) + 1; })()}; });
  // on a phone the theme switch is in the account menu: shown there, and it works
  const t3m = await p.evaluate(async () => {
    const menu = () => document.querySelector('[data-testid=account-menu]');
    document.querySelector('[data-testid=account-btn]').dispatchEvent(new PointerEvent('pointerdown', {bubbles: true, button: 0, pointerType: 'mouse'})); await T.until(menu, 3000);
    const sw = () => menu() && menu().querySelector('[data-testid=theme-switch]');
    const r = {shown: !!sw() && sw().getClientRects().length > 0};
    if (r.shown) { sw().querySelector('[data-testid=theme-light]').click(); await T.until(() => document.documentElement.dataset.theme === 'light', 3000); r.light = document.documentElement.dataset.theme;
      sw().querySelector('[data-testid=theme-dark]').click(); await T.until(() => document.documentElement.dataset.theme === 'dark', 3000); r.dark = document.documentElement.dataset.theme; }
    document.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true})); await T.until(() => !menu(), 2000);
    return r; });
  await p.screenshot({path: SP + '/t3-today.png'}).catch(()=>{});
  // A long list on a phone scrolls to its end above the bottom bar: the page keeps room for the bar under its last row.
  const endGap = await p.evaluate(async () => {
    const keep = workers.slice(); for (let i = 0; i < 12; i++) workers.push({...workers[0], id: 'tall' + i, name: 'Tall ' + i});
    switchTab('workers'); await T.until(() => [...document.querySelectorAll('#workersRoot .og-plate')].some(x => x.textContent.includes('Tall 11') && x.getBoundingClientRect().height > 0), 3000);
    // scrolled to the page's end
    window.scrollTo(0, 1e6); await T.until(() => scrollY > 0 && Math.ceil(innerHeight + scrollY) >= document.documentElement.scrollHeight - 1, 3000);
    const rows = [...document.querySelectorAll('#workersRoot .og-plate')], bar = document.querySelector('[data-testid=shell-bar]').getBoundingClientRect();
    const r = {rows: rows.length, lastBottom: Math.round(rows[rows.length - 1].getBoundingClientRect().bottom), barTop: Math.round(bar.top)};
    // back on Today, its button lit in the bottom bar (the next check reads its colour)
    workers.length = 0; workers.push(...keep); window.scrollTo(0, 0); switchTab('dashboard');
    await T.until(() => scrollY === 0 && (document.querySelector('[data-testid=shell-bar] > button') || {getAttribute: () => null}).getAttribute('aria-current') === 'page', 3000);
    return r;
  });
  ok(endGap.rows >= 10 && endGap.lastBottom <= endGap.barTop, 'phone: a long list scrolls to its last row above the bottom bar ' + JSON.stringify(endGap));
  // The phone bottom bar (variant 11): Today, Schedule, Workers, Accounting, More; More opens a sheet with the other tabs.
  const bb = await p.evaluate(async () => {
    const btns = () => [...document.querySelectorAll('[data-testid=shell-bar] > button')], more = () => btns()[btns().length - 1];
    const shown = btns().map(t => t.querySelector('.lb').textContent.trim());
    const bar = document.querySelector('[data-testid=shell-bar]').getBoundingClientRect(), fixed = Math.abs(bar.bottom - innerHeight) < 2 && Math.abs(bar.width - innerWidth) < 2;
    const todayColor = getComputedStyle(btns()[0]).color;
    const win = () => document.querySelector('[data-testid=window]');
    more().click(); await T.until(() => win() && win().querySelector('[data-testid=more-item]'), 3000);
    const sheet = !!win(), items = win() ? [...win().querySelectorAll('button span.flex-1')].map(b => b.textContent.trim()) : [];
    // the items are plates of the list template: the bar, no browser border (the page has no preflight)
    const it0 = win() && win().querySelector('[data-testid=more-item]'), ics = it0 && getComputedStyle(it0);
    const plate = !!it0 && it0.classList.contains('og-plate') && ics.borderTopWidth === '0px' && /4px 0px 0px( 0px)? inset/.test(ics.boxShadow);
    // the sheet lies over the bottom bar (the bar never covers its last item): at the bar's middle the sheet is on top
    // (the open sheet turns the page's pointer events off; turned back on for the look, the topmost element is hit)
    const pe = document.body.style.pointerEvents; document.body.style.pointerEvents = 'auto';
    const barHit = document.elementFromPoint(innerWidth / 2, innerHeight - 20); document.body.style.pointerEvents = pe;
    const onTop = !!win() && !!barHit && win().contains(barHit);
    if(win()) win().querySelectorAll('button span.flex-1')[0].closest('button').click();
    await T.until(() => currentTab === 'clients' && more().getAttribute('aria-current') === 'page' && (!win() || win().dataset.state === 'closed'), 3000);
    const r = {shown, fixed, todayColor, sheet, items, plate, onTop, tab: currentTab, moreOn: more().getAttribute('aria-current') === 'page', closed: !win() || win().dataset.state === 'closed'};
    switchTab('dashboard'); await T.until(() => more().getAttribute('aria-current') !== 'page', 3000); r.moreOff = more().getAttribute('aria-current') !== 'page';
    return r;
  });
  ok(bb.shown.join() === 'Today,Schedule,Workers,Accounting,More' && bb.fixed && bb.todayColor === 'rgb(34, 211, 238)' && bb.sheet && bb.items.join() === 'Clients,Suppliers,HR,Admin' && bb.plate && bb.onTop && bb.tab === 'clients' && bb.moreOn && bb.closed && bb.moreOff,
    'phone bottom bar: Today, Schedule, Workers, Accounting, More (the active one in its color); More opens Clients, Suppliers, HR, Admin as plates of the list template, all of them above the bar ' + JSON.stringify(bb));
  // Schedule (stage 6b: React, src/manager/Schedule.tsx): a plate per worker with its week; a tap opens its 7 days, a day opens the shift window.
  const W0 = await p.evaluate(async () => {
    const w0 = workers.find(w => isActiveWorker(w)); window.__keepSched = JSON.stringify(w0.schedule || []);
    w0.schedule = [{type:'off'}, {type:'work', start:'09:00', end:'17:00'}, {type:'work', start:'22:00', end:'06:00'}, {type:'off'}, {type:'off'}, {type:'off'}, {type:'off'}];
    filterByClient(null); switchTab('schedule'); render();
    // the worker's line drawn with the week just set (off, a day, a night, off…)
    await T.until(() => { const line = document.querySelector(`#scheduleRoot [data-testid="sched-worker"][data-id="${w0.id}"]`);
      return !!line && [...line.querySelectorAll('[data-testid="daymarks"] i')].map(i => i.dataset.k).join('') === '-wn----'; }, 3000);
    return w0.id;
  });
  const schedPlate = `#scheduleRoot [data-testid="sched-worker"][data-id="${W0}"] > [data-slot="plate"] > [role="button"]`;
  const sch = await p.evaluate(sel => {
    const line = document.querySelector(sel), q = s => document.querySelectorAll('#scheduleRoot ' + s);
    return {sum: line ? line.querySelector('small').innerText : '', arrows: q('[data-testid="week-prev"]').length + q('[data-testid="week-next"]').length,
      marks: line ? line.querySelectorAll('[data-testid="daymarks"] i').length : 0, hrs: line ? (line.querySelector('[data-testid="week-hours"]') || {}).textContent : '',
      kinds: line ? [...line.querySelectorAll('[data-testid="daymarks"] i')].map(i => i.dataset.k).join('') : '',
      week: (document.querySelector('#scheduleRoot [data-testid="week-range"]') || {}).innerText || '', noCrumb: !document.querySelector('[data-testid=shell-crumb]'),
      old: !!document.getElementById('ganttBody')};
  }, schedPlate);
  await p.click(schedPlate, {position: {x: 30, y: 14}});
  sch.days = await waitFor(p, () => document.querySelectorAll('#scheduleRoot [data-testid="sched-day"]').length === 7, 3000);
  await p.screenshot({path: SP + '/t3-schedule-days.png', animations: 'disabled'}).catch(()=>{});
  await p.click('#scheduleRoot [data-testid="sched-day"][data-date] >> nth=1');
  sch.editor = await waitFor(p, () => !!document.querySelector('[data-testid="shift-window"]') && /09:00/.test(document.getElementById('shiftFrom').value), 3000);
  await p.keyboard.press('Escape'); await waitFor(p, () => !document.querySelector('[data-testid="shift-window"]'), 3000);
  // Another day's window shows its own shift from its very first frame: the fields never hold the previous edit's
  // values (09:00–17:00) for a frame. Every change of the time fields' value attribute is recorded with its old value
  // from before the window opens, so a stale first frame shows up as a change from 09:00 / 17:00.
  await p.evaluate(() => {
    const seen = window.__shiftFirst = {first: null, changes: []};
    const mo = new MutationObserver(recs => {
      for (const r of recs) {
        if (r.type === 'attributes' && (r.target.id === 'shiftFrom' || r.target.id === 'shiftTo')) seen.changes.push(r.target.id + ':' + r.oldValue + '>' + r.target.getAttribute('value'));
      }
      const f = document.getElementById('shiftFrom'), t = document.getElementById('shiftTo');
      if (!seen.first && f && t) seen.first = f.getAttribute('value') + '-' + t.getAttribute('value');
    });
    mo.observe(document.body, {subtree: true, childList: true, attributes: true, attributeFilter: ['value'], attributeOldValue: true});
    window.__shiftFirstStop = () => mo.disconnect();
  });
  await p.click('#scheduleRoot [data-testid="sched-day"][data-date] >> nth=2');
  sch.second = await waitFor(p, () => !!document.querySelector('[data-testid="shift-window"]') && document.getElementById('shiftFrom').value === '22:00' && document.getElementById('shiftTo').value === '06:00', 3000);
  sch.firstFrame = await p.evaluate(() => { window.__shiftFirstStop(); return window.__shiftFirst; });
  await p.keyboard.press('Escape'); await waitFor(p, () => !document.querySelector('[data-testid="shift-window"]'), 3000);
  ok(sch.second && sch.firstFrame.first === '22:00-06:00' && !sch.firstFrame.changes.some(c => /^shift(From|To):(09:00|17:00)>/.test(c)),
    'schedule: the shift window of another day shows that day\'s shift from its first frame, never the previous edit\'s ' + JSON.stringify(sch.firstFrame));
  await p.click(schedPlate, {position: {x: 30, y: 14}});
  sch.closedNow = await waitFor(p, () => document.querySelectorAll('#scheduleRoot [data-testid="sched-day"]').length === 0, 3000);
  ok(/shift/.test(sch.sum) && sch.days && sch.editor && sch.closedNow && /–/.test(sch.week) && !sch.old && sch.noCrumb, 'schedule: a plate per worker, a tap opens its 7 days, a day opens the shift window ' + JSON.stringify(sch));
  await p.screenshot({path: SP + '/t3-schedule.png'}).catch(()=>{});
  // Glass week arrows, one site select (owner, 2026-10-26: no row of tabs; no breadcrumb — the select shows the pick), 7 day marks per worker (green work, blue a night).
  const sc6 = await p.evaluate(() => ({
    noTabs: !document.querySelector('#scheduleRoot [data-testid="site-tabs"]') && !document.querySelector('#scheduleRoot .og-tabs'),
    shown: document.querySelector('#scheduleRoot [data-testid="site-select"]').innerText.trim(),
    crumbAll: !document.querySelector('[data-testid=shell-crumb]'),
    site: [...clients].sort((a, b) => (a.name || '').localeCompare(b.name || ''))[0],
    names: [...clients].map(c => c.name).sort((a, b) => (a || '').localeCompare(b || '')),
  }));
  await p.click('#scheduleRoot [data-testid="site-select"]'); await p.waitForSelector('[role="option"]');
  sc6.opts = await p.evaluate(() => [...document.querySelectorAll('[role="option"]')].map(o => o.innerText.trim()));
  await p.click('[role="option"]:has-text("' + sc6.site.name + '")');
  await p.waitForFunction(([id, name]) => selectedClientId === id && document.querySelector('#scheduleRoot [data-testid="site-select"]').innerText.trim() === name,
    [sc6.site.id, sc6.site.name], {timeout: 5000}).catch(() => {});
  Object.assign(sc6, await p.evaluate(id => ({
    filtered: selectedClientId === id,
    crumbSite: !document.querySelector('[data-testid=shell-crumb]') && document.querySelector('#scheduleRoot [data-testid="site-select"]').innerText.trim(),
  }), sc6.site.id));
  await p.click('#scheduleRoot [data-testid="site-select"]'); await p.click('[role="option"]:has-text("All sites")');
  await waitFor(p, () => selectedClientId === null && document.querySelector('#scheduleRoot [data-testid="site-select"]').innerText.trim() === 'All sites', 5000);
  sc6.back = await p.evaluate(() => selectedClientId === null && document.querySelector('#scheduleRoot [data-testid="site-select"]').innerText.trim() === 'All sites');
  ok(sch.arrows === 2 && sch.marks === 7 && /h$/.test(sch.hrs) && sch.kinds === '-wn----' && sc6.noTabs && sc6.shown === 'All sites'
    && sc6.opts.join() === ['All sites', ...sc6.names].join() && sc6.filtered && sc6.back
    && sc6.crumbAll && sc6.crumbSite === sc6.site.name,
    'schedule: glass arrows, one site select (All sites, then the sites by name) filters (the pick shown in the select, no breadcrumb), 7 day marks and the week\'s hours per worker ' + JSON.stringify({sch, sc6}));
  await p.evaluate(() => { workers.find(w => isActiveWorker(w)).schedule = JSON.parse(window.__keepSched); render(); });
  await p.evaluate(async () => { localStorage.setItem('workersView', 'cards'); switchTab('workers');
    await T.until(() => currentTab === 'workers' && [...document.querySelectorAll('#workersRoot [data-testid="worker-plate"]')].some(c => c.getBoundingClientRect().height > 0), 3000); });
  await p.screenshot({path: SP + '/t3-workers.png'}).catch(()=>{});
  // Salary on a phone: the Data Table becomes plates; a tap opens a plate's details under it.
  const salPhone = await p.evaluate(async () => { switchTab('accounting'); setAccTab('salary'); await ManagerBridge.setPeriod('all');
    await T.until(() => currentTab === 'accounting' && document.querySelector('#accountingRoot [data-slot=data-table]') && document.querySelector('#accountingRoot [data-testid=sal-row] .og-plate')
      && document.querySelector('#accountingRoot [data-testid=acc-period-nav]'), 3000);
    const r = {kind: (document.querySelector('#accountingRoot [data-slot=data-table]') || {dataset: {}}).dataset.kind};
    const tabs = document.getElementById('accTabs'), tb = tabs.getBoundingClientRect(), btns = [...tabs.querySelectorAll('button')];
    r.tabsFit = tabs.scrollWidth <= tabs.clientWidth + 1 && btns.every(b => { const x = b.getBoundingClientRect(); return x.left >= tb.left - 1 && x.right <= tb.right + 1 && Math.abs(x.top - btns[0].getBoundingClientRect().top) < 1; });
    const nav = document.querySelector('#accountingRoot [data-testid=acc-period-nav]').getBoundingClientRect(), e0 = document.querySelector('#accountingRoot [data-testid=acc-earlier]').getBoundingClientRect(), e1 = document.querySelector('#accountingRoot [data-testid=acc-later]').getBoundingClientRect();
    r.navCentred = Math.abs((e0.left - nav.left) - (nav.right - e1.right)) < 3;
    const plate = document.querySelector('#accountingRoot [data-testid=sal-row] .og-plate');
    if (plate) { plate.dispatchEvent(new PointerEvent('pointerdown', {bubbles: true, pointerType: 'touch', isPrimary: true})); plate.dispatchEvent(new PointerEvent('pointerup', {bubbles: true, pointerType: 'touch', isPrimary: true})); }
    const detOf = () => document.querySelector('#accountingRoot [data-testid=sal-row] [data-testid=sal-det]');
    await T.until(() => detOf() && detOf().getBoundingClientRect().height > 40, 3000);
    const det = detOf(); r.open = !!det && det.getBoundingClientRect().height > 40;
    // the scroll is instant (no smooth scrolling on the page): one frame for the screenshot below
    window.scrollTo(0, 0); document.querySelector('#sectionAccounting').scrollIntoView(); await new Promise(res => requestAnimationFrame(() => requestAnimationFrame(res))); return r; });
  await p.screenshot({path: SP + '/t3-accounting.png', animations: 'disabled'}).catch(()=>{});
  ok(salPhone.kind === 'cards' && salPhone.open, 'salary on a phone: plates, a tap opens the details under the plate ' + JSON.stringify(salPhone));
  ok(salPhone.tabsFit && salPhone.navCentred, 'accounting on a phone: Salary / Billing / Approvals / Alerts fit whole on one line, the period centred ' + JSON.stringify(salPhone));
  // A narrow phone (360px): the tabs still fit whole, Alerts not cut.
  await p.setViewportSize({width: 360, height: 800}); await waitFor(p, () => innerWidth === 360 && document.getElementById('accTabs').clientWidth <= 360, 5000);
  const tabs360 = await p.evaluate(() => { const tabs = document.getElementById('accTabs'), tb = tabs.getBoundingClientRect(), btns = [...tabs.querySelectorAll('button')];
    return {fit: tabs.scrollWidth <= tabs.clientWidth + 1 && btns.every(b => { const x = b.getBoundingClientRect(); return x.left >= tb.left - 1 && x.right <= tb.right + 1 && Math.abs(x.top - btns[0].getBoundingClientRect().top) < 1; }),
      sw: tabs.scrollWidth, cw: tabs.clientWidth}; });
  ok(tabs360.fit, 'accounting at 360px: every tab fits whole on one line ' + JSON.stringify(tabs360));
  await p.setViewportSize({width: 390, height: 844}); await waitFor(p, () => innerWidth === 390, 5000);
  await p.evaluate(async () => { await ManagerBridge.setPeriod('week'); });
  await p.setViewportSize({width: 1280, height: 720});
  ok(t3.stats === 4 && t3.row && t3.lines >= 1, 'today: four figure tiles in one row on a phone and colored plates ' + JSON.stringify(t3));
  ok(t3.oneRow && t3.fixed && t3.greetHidden && t3.shortDate && t3.noMenu, 'V7 on a phone: one header row fixed at the top (logo · short date and weather · buttons; no breadcrumb), the greeting\'s words hidden, the bottom bar stays ' + JSON.stringify(t3));
  ok(!/^bad/.test(t3.dayMonth) && t3.noHeadTheme && t3.clear && t3m.shown && t3m.light === 'light' && t3m.dark === 'dark',
    'title bar on a phone: the day and month only, the date and weather clear of the buttons; the theme switch in the account menu, not the title bar, and it works ' + JSON.stringify({t3, t3m}));
  // On a phone a worker card is compact: one summary line instead of the detail rows.
  await p.setViewportSize({width: 390, height: 800});
  const wc = await p.evaluate(async () => { switchTab('workers');
    await T.until(() => { const c = document.querySelector('#workersRoot [data-testid="worker-plate"]'); return c && c.getBoundingClientRect().height > 0 && c.querySelector('[data-testid="worker-hours"]'); }, 3000);
    const c = document.querySelector('#workersRoot [data-testid="worker-plate"]'); return c ? {h: c.getBoundingClientRect().height, name: c.querySelector('[data-testid="worker-name"]').textContent, full: c.querySelector('[data-testid="worker-name"]').title, hrs: (c.querySelector('[data-testid="worker-hours"]') || {}).textContent, kb: !!c.querySelector('button[aria-label="Actions"]'), sw: c.classList.contains('og-sw')} : {}; });
  await p.setViewportSize({width: 1280, height: 720});
  ok(wc.h > 0 && wc.h < 100 && wc.name && wc.name === wc.full && /h$/.test(wc.hrs) && wc.kb && wc.sw, 'workers: on a phone a worker is one plate — the full name (… when it does not fit), the month\'s hours, ⋮, swipe ' + JSON.stringify(wc));
  // On a phone the worker, client and supplier windows open at one size, the full sheet (owner).
  await p.setViewportSize({width: 390, height: 800});
  const wsz = await p.evaluate(async () => { const h = id => Math.round(document.getElementById(id).getBoundingClientRect().height);
    const shown = (ov, m) => T.until(() => document.getElementById(ov).classList.contains('open') && h(m) > 0, 3000);
    // each window closed and gone before the next opens: one opened over a closing one would go back to it (__returnTo)
    const gone = () => T.until(() => !document.querySelector('.overlay.open'), 3000);
    openEditWorker(0); await shown('workerOverlay', 'workerModal'); const worker = h('workerModal'); closeModal('workerOverlay'); await gone();
    openEditClient(clients[0].id); await shown('clientOverlay', 'clientModal'); const client = h('clientModal'); closeModal('clientOverlay'); await gone();
    openEditSupplier(suppliers[0].id); await shown('supplierOverlay', 'supplierModal'); const supplier = h('supplierModal'); closeModal('supplierOverlay'); await gone();
    // negative: no window comes back after the last one closed (a window goes back to the one it was opened from
    // 60 ms after it closes, MODAL_CHAIN_MS 250 in src/manager/page/windows.ts) — a quiet moment longer than that
    await T.tick(400);
    return {worker, client, supplier, left: [...document.querySelectorAll('.overlay.open')].map(o => o.id)}; });
  await p.setViewportSize({width: 1280, height: 720});
  ok(wsz.worker > 600 && wsz.client === wsz.worker && wsz.supplier === wsz.worker && !wsz.left.length, 'windows: on a phone the worker, client and supplier windows are one size ' + JSON.stringify(wsz));
  // A very long name stays inside the phone's screen in the worker window: the title and every section's summary end
  // in … and no section plate is wider than the window (owner, 2026-12-18: the plates ran off the screen).
  await p.setViewportSize({width: 390, height: 800});
  const longW = await p.evaluate(async () => {
    const w = workers[0], keep = {name: w.name, docGiven: w.docGiven, docSurname: w.docSurname};
    const long = 'CHAMILA LALINDA ATTANAYAKA DUNWATTE GEDARA WICKRAMASINGHE';
    Object.assign(w, {name: long, docGiven: 'CHAMILA LALINDA ATTANAYAKA', docSurname: 'DUNWATTE GEDARA WICKRAMASINGHE'});
    openEditWorker(0);
    await T.until(() => document.getElementById('workerOverlay').classList.contains('open') && !!document.querySelector('#workerModal [data-testid="worker-editor"]'), 3000);
    const modal = document.getElementById('workerModal').getBoundingClientRect();
    const plates = [...document.querySelectorAll('#workerModal [data-slot="accordion-item"]')].map(x => x.getBoundingClientRect());
    const title = document.querySelector('#workerModal [data-testid="editor-title"]');
    const summ = [...document.querySelectorAll('#workerModal [data-slot="accordion-trigger"] small')];
    const out = {plates: plates.length, inside: plates.every(r => r.left >= modal.left - 1 && r.right <= modal.right + 1), inScreen: modal.right <= innerWidth + 1,
      titleCut: title.scrollWidth > title.clientWidth && getComputedStyle(title).textOverflow === 'ellipsis',
      summCut: summ.every(s => getComputedStyle(s).textOverflow === 'ellipsis' && s.getBoundingClientRect().right <= modal.right + 1)};
    closeModal('workerOverlay'); await T.until(() => !document.querySelector('.overlay.open'), 3000);
    Object.assign(w, keep);
    return out;
  });
  await p.setViewportSize({width: 1280, height: 720});
  ok(longW.plates > 3 && longW.inside && longW.inScreen && longW.titleCut && longW.summCut,
    'worker window on a phone: a very long name stays on the screen — the title and the sections\' lines end in …, no section wider than the window ' + JSON.stringify(longW));
  ok(rt.keptAfterEdit, 'worker pay: an edit in the worker modal keeps the pay fields', JSON.stringify(rt));
  ok(rt.moved === 0, "worker pay: moved to a client with a rate, the worker takes the client's rate", JSON.stringify(rt));
  // Commission for a worker paid by the day: a fixed ₪ per day when set, else hours × ₪/h.
  const dc = await p.evaluate(() => {
    const w = {id: 'x', payMode: 'daily', supplierRates: {s1: {rate: 6, dayRate: 70}}};
    const e = {hours: 20, daysUsed: 3};
    return {
      sup: commissionFor(w, e, ManagerAcc.supplierCommissionRate(w, 's1'), ManagerAcc.supplierDayCommission(w, 's1')),
      noDay: commissionFor({...w, supplierRates: {s1: {rate: 6}}}, e, 6, ManagerAcc.supplierDayCommission({supplierRates: {s1: {rate: 6}}}, 's1')),
      hourly: commissionFor({id: 'y'}, e, 6, 70),
      hr: commissionFor(w, e, 4, 40)};
  });
  ok(dc.sup === 210 && dc.noDay === 120 && dc.hourly === 120 && dc.hr === 120, 'commission: a daily worker counts days × ₪/day when set, else hours × ₪/h ' + JSON.stringify(dc));
  // Hours sent for review: a live count on the Accounting tab and the latest status on the worker card.
  const hb = await p.evaluate(async () => {
    const r = {};
    const wait = async (fn) => { for(let i = 0; i < 60 && !fn(); i++) await new Promise(res => setTimeout(res, 150)); };
    // the count on the React frame's Accounting section (its side menu or bottom bar button)
    const badge = () => document.querySelector('button:has([data-testid=tab-accounting]) [data-testid=shell-count]');
    const before = (__hoursBatches || []).filter(b => b.status === 'pending').length;
    await fetch(API_URL, {method: 'POST', body: JSON.stringify({action: 'savePendingHoursBatch', fileName: 'e2e', entries: [{workerId: 'w2', date: '03/10/2026', inTime: '08:00', outTime: '12:00'}]})});
    await wait(() => badge() && badge().textContent === String(before + 1));
    r.badge = badge() ? badge().textContent : null; r.before = before;
    openWorkerCard(workers.findIndex(w => w.id === 'w2'));
    const hs = () => (document.querySelector('#workerCardModal [data-testid="card-hours-status"]') || {}).textContent || '';
    r.card = hs();
    const b = latestHoursBatch('w2');
    await rejectHoursBatch(b.batchId);
    await wait(() => /Rejected/.test(hs()));
    r.after = hs();
    r.badgeAfter = badge() ? Number(badge().textContent) : 0;
    closeModal('workerCardOverlay');
    return r;
  });
  ok(hb.badge === String(hb.before + 1) && /Sent for review/.test(hb.card) && /Rejected/.test(hb.after) && hb.badgeAfter === hb.before, 'hours review: a live count on the Accounting tab and the status on the worker card ' + JSON.stringify(hb));
  // The worker window saves itself when closed by a tap outside.
  const as = await p.evaluate(async () => {
    const r = {}, tap = () => { const ov = document.getElementById('workerOverlay'); ov.dispatchEvent(new PointerEvent('pointerdown', {bubbles: true})); ov.click(); };
    const wi = workers.findIndex(w => w.id === 'w2'), keepPhone = workers[wi].phone;
    openEditWorker(wi); r.noSaveBtn = !!document.querySelector('#workerModal [data-testid="worker-editor"]') && ![...document.querySelectorAll('#workerModal button')].some(b => /^\s*(Save|Create|שמור|צור עובד)/.test(b.textContent));
    // the window closes once its save is done (src/manager/worker-save.ts closes it last)
    const closed = () => !document.getElementById('workerOverlay').classList.contains('open');
    T.fill('wPhone', '0547770000'); tap();
    await T.until(() => closed() && workers[wi].phone === '0547770000', 3000);
    r.saved = workers[wi].phone; r.closed = closed();
    openEditWorker(wi); T.fill('wPhone', keepPhone || ''); tap(); await T.until(() => closed() && (workers[wi].phone || '') === (keepPhone || ''), 3000);
    openEditWorker(wi); T.fill('wGiven', ''); T.fill('wSurname', ''); tap(); await T.until(closed, 3000);
    // an empty name closes the window at once, inside the save's first step: the page's one-save-at-a-time flag
    // is only dropped by the save's promise chain, which every microtask has run by the next task — let it, so
    // the new worker's tap below is not refused as a second save
    await new Promise(res => setTimeout(res, 0));
    r.nameKept = workers[wi].name; r.closedEmpty = closed();
    const n = workers.length; openAddWorker(); tap(); await T.until(closed, 3000);
    r.noNew = workers.length === n && !document.getElementById('workerOverlay').classList.contains('open');
    return r;
  });
  ok(as.noSaveBtn && as.saved === '0547770000' && as.closed, 'worker window: no Save button; a tap outside saves and closes ' + JSON.stringify(as));
  ok(as.nameKept === 'Dana Levi' && as.closedEmpty && as.noNew, 'worker window: an empty name is not saved; an empty new worker is not created ' + JSON.stringify(as));
  // The header's language select: English by default; Hebrew from i18n/he.json, Russian from i18n/ru.json.
  // The Language button is the React frame's (LanguageButton): its window lists every language, with a search.
  const hdrLang = 'header [data-testid=lang-btn]', list = '[data-testid=lang-list]';
  const lg = await p.evaluate(() => ({def: I18N_LANG, firmField: !!document.getElementById('firmEditLanguage')}));
  await p.click(hdrLang); await p.waitForSelector(list);
  lg.sheet = await p.evaluate(l => { const el = document.querySelector(l); return {open: !!el, all: [...el.querySelectorAll('.lang-li')].map(b => b.querySelector('b').textContent + '/' + b.querySelector('small').textContent).join(), ticked: el.querySelector('.lang-li.on').dataset.lang}; }, list);
  await p.fill('#lang-search', 'hebr'); lg.sheet.found = await p.evaluate(l => [...document.querySelectorAll(l + ' .lang-li')].map(b => b.dataset.lang).join(), list);
  await p.fill('#lang-search', 'zz'); lg.sheet.none = await p.evaluate(l => document.querySelectorAll(l + ' .lang-li').length === 0 && !!document.querySelector(l + ' .lang-none'), list);
  await p.keyboard.press('Escape'); await waitFor(p, () => { const w = document.querySelector('[data-testid=window]'); return !w || w.dataset.state === 'closed'; }, 5000);
  lg.sheet.closed = await p.evaluate(() => { const w = document.querySelector('[data-testid=window]'); return !w || w.dataset.state === 'closed'; });
  const setLang = async l => {
    await p.click(hdrLang); await p.waitForSelector(list); await p.click(list + ' .lang-li[data-lang="' + l + '"]');
    return p.evaluate(async l => {
      for(let i = 0; i < 40 && I18N_LANG !== l; i++) await new Promise(res => setTimeout(res, 150));
      // Accounting drawn in the picked language (its menu button's word), the language window closed
      switchTab('accounting');
      await T.until(() => { const w = document.querySelector('[data-testid=window]'), b = document.querySelector('[data-testid=shell-menu] button:has([data-testid=tab-accounting])');
        return currentTab === 'accounting' && !!b && b.innerText.trim() === tr('Accounting') && !!document.querySelector('#accountingRoot [data-testid=sal-table] thead th')
          && !!document.querySelector('#accountingRoot [data-testid=acc-period]') && (!w || w.dataset.state === 'closed'); }, 5000);
      const w = document.querySelector('[data-testid=window]');
      return {lang: I18N_LANG, tab: document.querySelector('[data-testid=shell-menu] button:has([data-testid=tab-accounting])').innerText.trim(),
        head: ((document.querySelector('#accountingRoot [data-testid=sal-table] thead th') || {}).textContent || '').trim(),
        sec: ((document.querySelector('#accSecSalary [data-slot=section] > div > button span span') || {}).firstChild || {}).textContent,
        period: document.querySelector('#accountingRoot [data-testid=acc-period]').innerText.trim(),
        stored: localStorage.getItem('uiLang'), selects: document.querySelectorAll('.lang-btn').length === 1 && (!w || w.dataset.state === 'closed')};
    }, l);
  };
  lg.he = await setLang('he');
  lg.ru = await setLang('ru');
  lg.en = await setLang('en');
  // each pick is also sent to the account unawaited: the last one (English) is there before the next pick, so an
  // earlier one can never land after it
  await untilSrv(userDoc('owner1'), d => d.language === 'en');
  ok(lg.sheet.open && lg.sheet.all === 'English/English,עברית/Hebrew,Русский/Russian' && lg.sheet.ticked === 'en' && lg.sheet.found === 'he' && lg.sheet.none && lg.sheet.closed, 'language: the Language button opens a window with every language (own name + English), the current one ticked, a search, closes with Escape ' + JSON.stringify(lg.sheet));
  ok(lg.he.lang === 'he' && lg.he.tab === 'חשבונות' && lg.he.head === 'עובד' && lg.he.sec === 'חישוב שכר' && lg.he.period === 'השבוע' && lg.he.stored === 'he' && lg.he.selects && lg.def === 'en' && !lg.firmField, 'language: English by default; the header Language button switches to Hebrew sees Accounting in Hebrew ' + JSON.stringify(lg.he));
  ok(lg.ru.lang === 'ru' && lg.ru.tab === 'Бухгалтерия' && lg.ru.head === 'Работник' && lg.ru.sec === 'Расчёт зарплаты' && lg.ru.stored === 'ru', 'language: Russian shows Accounting in Russian ' + JSON.stringify(lg.ru));
  ok(lg.en.lang === 'en' && lg.en.tab === 'Accounting' && lg.en.sec === 'Salary Calculation' && lg.en.period === 'This Week', 'language: back to English ' + JSON.stringify(lg.en));
  // One Language button per page; the user's last choice follows them to a new device.
  await p.evaluate(() => setLanguage('he'));
  ok(!!(await untilSrv(userDoc('owner1'), d => d.language === 'he')), 'language: the pick is kept on the account (updateMyLanguage)');
  {
    // the sign-in screen as most people see it: with its motion (the background, the rotating titles — SignIn.tsx's still())
    const c2 = await newCtx({reducedMotion: 'no-preference'}); const p2 = await page(c2);
    await p2.goto(BASE + 'schedule-manager.html'); await p2.waitForSelector('#loginScreen', {state:'visible'});
    const onLogin = await p2.evaluate(() => ({card: (() => { const c = document.querySelector('.login-card'), cs = getComputedStyle(c); return cs.position === 'fixed' && cs.borderRadius === '22px' && !!c.querySelector('.og-mark') && /gbtn/.test(document.getElementById('loginBtn').className); })(), n: document.querySelectorAll('.lang-btn').length, selects: document.querySelectorAll('select.lang-select').length, inLogin: !!document.querySelector('#loginScreen [data-testid=lang-btn].on-cover'), lang: I18N_LANG,
      moving: !matchMedia('(prefers-reduced-motion: reduce)').matches && getComputedStyle(document.getElementById('loginFx')).display !== 'none'}));
    await p2.fill('#loginUsername', 'owner1'); await p2.fill('#loginPassword', 'owner-pass-1');
    await reloadOf(p2, () => p2.click('#loginBtn'));
    const after = await waitFor(p2, () => I18N_LANG === 'he' && !!document.querySelector('header [data-testid=lang-btn]') && document.querySelectorAll('.lang-btn').length === 1, 15000);
    ok(onLogin.card && onLogin.moving, 'sign-in: a compact glass card pinned over the site, with the logo and a glass Sign in; its moving background on ' + JSON.stringify(onLogin));
    ok(onLogin.n === 1 && !onLogin.selects && onLogin.inLogin && onLogin.lang === 'en' && after, 'language: one Language button per page (login screen, then the title bar); the user\'s last choice comes back on a new device ' + JSON.stringify(onLogin));
    await p2.evaluate(() => setLanguage('en'));
    ok(!!(await untilSrv(userDoc('owner1'), d => d.language === 'en')), 'language: English again, kept on the account');
    await c2.close();
  }
  await p.evaluate(() => setLanguage('en', {save:false}));
  // The theme (docs/redesign.md → Light theme): Dark by default; the account menu's switch turns the light
  // theme on and keeps it on the device and on the account — login brings it back on a new device.
  {
    const th = await p.evaluate(async () => {
      const r = {def: document.documentElement.dataset.theme, stored: localStorage.getItem('uiTheme')};
      const menu = () => document.querySelector('[data-testid=account-menu]');
      document.querySelector('[data-testid=account-btn]').dispatchEvent(new PointerEvent('pointerdown', {bubbles: true, button: 0, pointerType: 'mouse'})); await T.until(menu, 3000);
      const sw = () => document.querySelector('header [data-testid=header-theme] [data-testid=theme-switch]');
      // on a computer the menu's own switch is not shown (it is there only for a phone — theme="phone")
      r.notInMenu = [...document.querySelectorAll('[data-testid=account-menu] [data-testid=theme-switch]')].every(e => !e.getClientRects().length);
      r.items = [...sw().querySelectorAll('button[data-theme-v]')].map(b => b.dataset.testid.slice(6) + '/' + b.innerText.trim()).join();
      // the menu in the windows' glass (owner 2026-10-26): the sheet gradient and the glass edge, its tail in the same
      // fill (never black) with the same edge; Dark / Light / System fit inside the menu, none cut off
      { const m = document.querySelector('[data-testid=account-menu]'), cs = getComputedStyle(m), root = getComputedStyle(document.documentElement);
        const rgb = v => { const d = document.createElement('i'); d.style.color = v; document.body.appendChild(d); const c = getComputedStyle(d).color; d.remove(); return c; };
        const tail = m.querySelector('[data-slot=pop-tail] polygon'), edge = m.querySelector('[data-slot=pop-tail] polyline');
        r.menuGlass = /gradient/.test(cs.backgroundImage) && cs.borderTopColor === rgb(root.getPropertyValue('--glass-edge').trim());
        r.tail = !!tail && getComputedStyle(tail).fill === rgb(root.getPropertyValue('--plate-top').trim()) && getComputedStyle(tail).fill !== 'rgb(0, 0, 0)' && getComputedStyle(edge).stroke === cs.borderTopColor;
        const mb = m.getBoundingClientRect();
        r.fits = mb.width > 0 && sw().getBoundingClientRect().width > 0;
        // no words beside it (owner, 2026-12-09): the moon and the sun inside the switch, no Theme label
        r.noWords = [...sw().querySelectorAll('*')].every(e => e.closest('.sr-only') || ![...e.childNodes].some(n => n.nodeType === 3 && n.textContent.trim())) && sw().querySelectorAll('svg').length >= 3 && !/Theme/i.test(document.querySelector('[data-testid=header-theme]').innerText); }
      sw().querySelector('[data-testid=theme-light]').click();
      await T.until(() => document.documentElement.dataset.theme === 'light' && (sw().querySelector('button[data-theme-v][data-state=on]') || {}).dataset?.testid === 'theme-light'
        && sw().querySelector('[data-testid=theme-toggle]')?.dataset.state === 'checked', 3000);
      r.light = document.documentElement.dataset.theme; r.saved = localStorage.getItem('uiTheme');
      r.on = (sw().querySelector('button[data-theme-v][data-state=on]') || {}).dataset?.testid?.slice(6); r.toggle = sw().querySelector('[data-testid=theme-toggle]')?.dataset.state === 'checked'; // the knob at the right once Light is picked
      r.open = !!document.querySelector('[data-testid=account-menu]');
      r.ground = getComputedStyle(document.documentElement).getPropertyValue('--ground').trim();
      document.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true})); await T.until(() => !menu(), 3000);
      return r;
    });
    ok(th.def === 'dark' && th.notInMenu && th.items === 'dark/Dark,light/Light' && th.toggle && th.light === 'light' && th.saved === 'light' && th.on === 'light' && th.open && th.ground === '#eef1f7', 'theme: Dark by default; the title bar\'s one switch beside the bell (Dark / Light), none in the account menu, turns the light theme on, on this device ' + JSON.stringify(th));
    ok(th.menuGlass && th.tail && th.fits && th.noWords, 'menus: the account menu in the windows\' glass and edge, its tail in the same fill and edge (not black), the theme switch shown ' + JSON.stringify(th));
    ok(!!(await untilSrv(userDoc('owner1'), d => d.theme === 'light')), 'theme: the light theme is kept on the account (updateMyTheme)');
    const c3 = await newCtx(); const p3 = await page(c3);
    await p3.goto(BASE + 'schedule-manager.html'); await p3.waitForSelector('#loginScreen', {state:'visible'});
    const before = await p3.evaluate(() => ({look: document.documentElement.dataset.theme, sw: document.querySelectorAll('#loginTheme [data-theme-v]').length, on: (document.querySelector('#loginTheme [data-theme-v][data-state=on]') || {}).dataset?.themeV}));
    await p3.fill('#loginUsername', 'owner1'); await p3.fill('#loginPassword', 'owner-pass-1'); await p3.click('#loginBtn');
    const back = await waitFor(p3, () => !!document.querySelector('header [data-testid=lang-btn]') && document.documentElement.dataset.theme === 'light' && localStorage.getItem('uiTheme') === 'light', 15000);
    await p3.screenshot({path: SP + '/theme-light-manager.png'});
    ok(before.look === 'dark' && before.sw === 2 && before.on === 'dark' && back, 'theme: the sign-in screen has the same switch (Dark on a new device); the user\'s light theme comes back with the login ' + JSON.stringify(before));
    // and back: Dark again, on the account too
    await p3.evaluate(async () => { const menu = () => document.querySelector('[data-testid=account-menu]');
      document.querySelector('[data-testid=account-btn]').dispatchEvent(new PointerEvent('pointerdown', {bubbles: true, button: 0, pointerType: 'mouse'})); await T.until(menu, 3000);
      document.querySelector('[data-testid=header-theme] [data-testid=theme-dark]').click(); await T.until(() => document.documentElement.dataset.theme === 'dark', 3000);
      document.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true})); await T.until(() => !menu(), 3000); });
    ok(await waitFor(p3, () => document.documentElement.dataset.theme === 'dark' && localStorage.getItem('uiTheme') === 'dark' && getComputedStyle(document.documentElement).getPropertyValue('--ground').trim() === '#10141f', 5000), 'theme: Dark switches the light theme off again');
    ok(!!(await untilSrv(userDoc('owner1'), d => d.theme === 'dark')), 'theme: Dark is kept on the account too');
    await c3.close();
    await p.evaluate(() => setTheme('dark', {save:false}));
  }
  // Schedule: a shift for one date only wins over the weekly roster on that date (set in the React shift window).
  const dsKey = await p.evaluate(async () => {
    filterByClient('c1'); switchTab('schedule');
    await T.until(() => currentTab === 'schedule' && selectedClientId === 'c1' && document.querySelector('#scheduleRoot [data-testid="sched-worker"][data-id="w1"] > [data-slot="plate"] > [role="button"]'), 3000);
    const wi = workers.findIndex(w => w.id === 'w1'), d = new Date(weekStart); d.setDate(d.getDate() + 3);
    window.__dsWeekly = JSON.stringify(workers[wi].schedule[3]);
    return localYMD(d);
  });
  const w1Plate = '#scheduleRoot [data-testid="sched-worker"][data-id="w1"] > [data-slot="plate"] > [role="button"]';
  if (!(await p.$(`#scheduleRoot [data-testid="sched-day"][data-date="${dsKey}"]`))) await p.click(w1Plate, {position: {x: 30, y: 14}});
  await p.click(`#scheduleRoot [data-testid="sched-worker"][data-id="w1"] [data-testid="sched-day"][data-date="${dsKey}"]`);
  await p.waitForSelector('[data-testid="shift-window"]');
  await p.click('[data-testid="shift-type"] [role="radio"]:first-child');
  await p.click('[data-testid="shift-scope"]'); await p.click('[role="option"]:has-text("Only")');
  await p.fill('#shiftFrom', '10:00'); await p.fill('#shiftTo', '14:00');
  await p.click('[data-testid="shift-save"]');
  await waitFor(p, () => !document.querySelector('[data-testid="shift-window"]'), 3000);
  const ds = await p.evaluate(key => {
    const w = workers.find(x => x.id === 'w1'), d = new Date(weekStart); d.setDate(d.getDate() + 3);
    const r = {weeklySame: JSON.stringify(w.schedule[3]) === window.__dsWeekly, dated: (w.dateShifts || {})[key], week: weekShifts(w)[3]};
    const next = new Date(d); next.setDate(next.getDate() + 7); r.nextWeek = shiftOn(w, next);
    r.dot = !!document.querySelector(`#scheduleRoot [data-testid="sched-day"][data-date="${key}"] [data-testid="sched-dated"]`);
    return r;
  }, dsKey);
  await p.click(`#scheduleRoot [data-testid="sched-worker"][data-id="w1"] [data-testid="sched-day"][data-date="${dsKey}"]`);
  await p.click('[data-testid="shift-back"]');
  await waitFor(p, () => !document.querySelector('[data-testid="shift-window"]'), 3000);
  ds.cleared = await p.evaluate(key => !(workers.find(x => x.id === 'w1').dateShifts || {})[key], dsKey);
  await p.evaluate(() => filterByClient(null));
  ok(ds.weeklySame && ds.dated && ds.dated.start === '10:00' && ds.week.dated && ds.week.end === '14:00' && !ds.nextWeek.dated && ds.dot && ds.cleared, 'schedule: a one-date shift overrides the weekly day only on that date; back to weekly removes it ' + JSON.stringify(ds));
  // Copy last week / Repeat for N weeks (stage 6b): only empty days get a shift, the list shows before anything is saved, Undo takes it back; never punches.
  const cpDays = await p.evaluate(async () => {
    filterByClient('c1'); switchTab('schedule');
    const w = workers.find(x => x.id === 'w1'), ymd = n => { const d = new Date(weekStart); d.setDate(d.getDate() + n); return localYMD(d); };
    window.__cpKeep = JSON.stringify(w.dateShifts || {}); window.__cpPunches = getPunchLog().length;
    // last week: Mon 08–12 and Tue 09–13; this week's Tue is already a day off for that date
    w.dateShifts = Object.assign({}, w.dateShifts, {[ymd(-6)]: {type:'work', start:'08:00', end:'12:00'}, [ymd(-5)]: {type:'work', start:'09:00', end:'13:00'}, [ymd(2)]: {type:'off', start:null, end:null}});
    render(); await T.until(() => currentTab === 'schedule' && document.querySelector('#scheduleRoot [data-testid="copy-last"]'), 3000);
    return {mon: ymd(1), tue: ymd(2), mon1: ymd(8), mon2: ymd(15)};
  });
  const cw = {};
  await p.click('#scheduleRoot [data-testid="copy-last"]');
  cw.preview = await waitFor(p, () => document.querySelectorAll('[data-testid="copy-item"]').length === 1, 3000);
  cw.item = await p.evaluate(() => (document.querySelector('[data-testid="copy-item"]') || {}).innerText || '');
  cw.notYet = await p.evaluate(k => !(workers.find(x => x.id === 'w1').dateShifts || {})[k], cpDays.mon);
  await p.click('[data-testid="copy-apply"]');
  cw.added = await p.evaluate(d => { const ds = workers.find(x => x.id === 'w1').dateShifts || {}; return ds[d.mon] && ds[d.mon].start === '08:00' && ds[d.mon].end === '12:00' && ds[d.tue].type === 'off'; }, cpDays);
  cw.snack = await waitFor(p, () => /added/.test((document.querySelector('[data-testid="undo-snack"]') || {}).innerText || ''), 3000);
  await p.click('[data-testid="undo-snack"] button');
  cw.undone = await p.evaluate(k => !(workers.find(x => x.id === 'w1').dateShifts || {})[k], cpDays.mon);
  // Again, kept; then Select → tick Avi → Repeat for 2 weeks
  await p.click('#scheduleRoot [data-testid="copy-last"]'); await p.click('[data-testid="copy-apply"]');
  await waitFor(p, () => !document.querySelector('[data-testid="copy-window"]'), 3000);
  await p.click('#scheduleRoot [data-testid="sched-workers"] button:has-text("Select")');
  await p.click('#scheduleRoot [data-testid="sched-worker"][data-id="w1"] > [data-slot="plate"] > [role="button"]', {position: {x: 30, y: 14}});
  await p.click('[data-testid="sel-copy-repeat"]');
  await p.waitForSelector('[data-testid="copy-window"]');
  await p.click('[data-testid="copy-weeks"] [role="radio"]:has-text("2")');
  cw.repeatList = await waitFor(p, () => document.querySelectorAll('[data-testid="copy-item"]').length === 2, 3000);
  await p.click('[data-testid="copy-apply"]');
  cw.repeated = await p.evaluate(d => { const ds = workers.find(x => x.id === 'w1').dateShifts || {}; return !!(ds[d.mon1] && ds[d.mon2] && ds[d.mon2].start === '08:00'); }, cpDays);
  cw.punches = await p.evaluate(() => getPunchLog().length === window.__cpPunches);
  // autoSave's debounce, then the emulator's write: wait for the repeated week to reach the server (up to 10 s)
  let cpSrv;
  for (let i = 0; i < 50; i++) { cpSrv = await srv('/swapState'); if ((cpSrv.dateShifts.w1 || {})[cpDays.mon2]) break; await sleep(200); }
  cw.saved = !!((cpSrv.dateShifts.w1 || {})[cpDays.mon2]);
  await p.evaluate(async () => { workers.find(x => x.id === 'w1').dateShifts = JSON.parse(window.__cpKeep); filterByClient(null); await gsSave(getDataObj()); });
  ok(cw.preview && /08:00–12:00/.test(cw.item) && cw.notYet && cw.added && cw.snack && cw.undone && cw.repeatList && cw.repeated && cw.punches && cw.saved,
    'schedule: Copy last week fills only empty days, shows the shifts before saving, Undo takes them back; Repeat for N weeks on the selected workers is saved; punches untouched ' + JSON.stringify(cw));
  const xl = await p.evaluate(async () => {
    const atStart = typeof XLSX === 'undefined';
    await loadXlsx();
    const ws = XLSX.utils.aoa_to_sheet([['Date','In','Out'],['01/10/2026','08:00','12:00']]); const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, ws, 'S');
    const rows = await parseHoursExcelFile(new File([XLSX.write(wb, {type:'array', bookType:'xlsx'})], 'h.xlsx'));
    return {atStart, rows: rows.map(r => r.date + ' ' + r.inTime + ' ' + r.outTime)};
  });
  ok(xl.atStart && xl.rows.length === 1 && xl.rows[0] === '01/10/2026 08:00 12:00', 'excel: the library is not loaded with the page; an hours file still reads after loading it ' + JSON.stringify(xl));
  // The hours import's dates (docs/workers.md → Hours import / export): day-first and year-first dates become
  // dd/MM/yyyy, a CSV is read as text (5/10 is the 5th of October), a date that is not one stays red and nothing is sent.
  const hd = await p.evaluate(async () => {
    const r = {};
    const ws = XLSX.utils.aoa_to_sheet([['Date','In','Out'],['1/10/2026','08:00','12:00'],['2026-10-02','09:00','13:00']]); const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, ws, 'S');
    r.xlsx = (await parseHoursExcelFile(new File([XLSX.write(wb, {type:'array', bookType:'xlsx'})], 'h.xlsx'))).map(x => x.date).join();
    const csv = 'Date,In,Out\n5/10/2026,08:00,12:00\n31/02/2026,08:00,12:00\n';
    r.csv = (await parseHoursExcelFile(new File([csv], 'h.csv'))).map(x => x.date).join();
    const pend = async () => ((await (await fetch(API_URL,{method:'POST',body:JSON.stringify({action:'loadPendingHours'})})).json()).batches||[]).length;
    const before = await pend();
    openHoursImportModal('w1'); await T.until(() => document.getElementById('hoursImportOverlay').classList.contains('open') && document.getElementById('hoursImportFile'), 3000);
    const inp = document.getElementById('hoursImportFile'), dt = new DataTransfer();
    dt.items.add(new File([csv], 'bad.csv', {type: 'text/csv'}));
    inp.files = dt.files; inp.dispatchEvent(new Event('change', {bubbles: true}));
    r.red = await T.until(() => document.querySelector('#hoursImportPreview [data-testid="hours-bad-rows"]'), 5000)
      && document.querySelectorAll('#hoursImportPreview [data-bad]').length === 1;
    document.getElementById('hoursImportSubmitBtn').click();
    // the refusal is the window's own (its toast); a moment more for a request that should never start
    r.refused = await T.until(() => /could not be read/.test(document.getElementById('toast').textContent), 3000);
    await T.tick(600);  // negative: no request starts within it
    r.notSent = (await pend()) === before;
    closeModal('hoursImportOverlay');
    // times in other forms become HH:MM; a day with no times is dropped; a time that is not one is red and nothing is sent
    const tcsv = 'Date,In,Out\n01/10/2026,8.30,1700\n02/10/2026,8,16:30:00\n03/10/2026,,\n04/10/2026,abc,12:00\n';
    r.times = (await parseHoursExcelFile(new File([tcsv], 't.csv'))).map(x => x.inTime + '-' + x.outTime).join();
    // opened anew: the last file's red rows gone
    openHoursImportModal('w1'); await T.until(() => document.getElementById('hoursImportOverlay').classList.contains('open') && document.getElementById('hoursImportFile')
      && !document.querySelector('#hoursImportPreview [data-testid="hours-bad-rows"]'), 3000);
    const inp2 =document.getElementById('hoursImportFile'), dt2 = new DataTransfer();
    dt2.items.add(new File([tcsv], 'badtime.csv', {type: 'text/csv'}));
    inp2.files = dt2.files; inp2.dispatchEvent(new Event('change', {bubbles: true}));
    r.redTime = await T.until(() => document.querySelector('#hoursImportPreview [data-testid="hours-bad-rows"]'), 5000)
      && document.querySelectorAll('#hoursImportPreview [data-bad]').length === 1;
    document.getElementById('hoursImportSubmitBtn').click();
    r.refusedTime = await T.until(() => /could not be read/.test(document.getElementById('toast').textContent), 3000);
    await T.tick(600);  // negative: no request starts within it
    r.timeNotSent = (await pend()) === before;
    closeModal('hoursImportOverlay');
    // the server refuses a time that is not HH:MM, and an OUT with no IN
    const st1 = await (await fetch(API_URL, {method:'POST', body: JSON.stringify({action:'savePendingHoursBatch', fileName:'x', entries:[{workerId:'w1', date:'01/10/2026', inTime:'8.30', outTime:'12:00'}]})})).json();
    const st2 = await (await fetch(API_URL, {method:'POST', body: JSON.stringify({action:'savePendingHoursBatch', fileName:'x', entries:[{workerId:'w1', date:'01/10/2026', inTime:'', outTime:'12:00'}]})})).json();
    r.serverRefusesTime = !!st1.error && !!st2.error && (await pend()) === before;
    // the server side refuses a date that is not dd/MM/yyyy (it would never become a punch on its day)
    const sv = await (await fetch(API_URL, {method:'POST', body: JSON.stringify({action:'savePendingHoursBatch', fileName:'x', entries:[{workerId:'w1', date:'1/10/2026', inTime:'08:00', outTime:'12:00'}]})})).json();
    r.serverRefuses = !!sv.error && (await pend()) === before;
    return r;
  });
  ok(hd.xlsx === '01/10/2026,02/10/2026' && hd.csv === '05/10/2026,31/02/2026' && hd.red && hd.refused && hd.notSent && hd.serverRefuses,
    'upload hours: dates in other forms become dd/MM/yyyy, a CSV is read day first, a date that is not one is red and nothing is sent ' + JSON.stringify(hd));
  ok(hd.times === '08:30-17:00,08:00-16:30,abc-12:00' && hd.redTime && hd.refusedTime && hd.timeNotSent && hd.serverRefusesTime,
    'upload hours: times in other forms become HH:MM, a day with no times is dropped, a time that is not one is red and nothing is sent ' + JSON.stringify(hd));
  // The worker window's save (docs/workers.md → Saving): closed with nothing changed it writes nothing; an edited
  // number that another worker has is refused for every login; a rescan that finds a passport stores its scan as one.
  const ws4 = await p.evaluate(async () => {
    const r = {}, B = ManagerBridge, keep = {commit: B.commitEdit, sig: B.saveSignature, alert: window.alert, upload: window.autoUploadWithRetry};
    let commits = 0, sigs = 0; const alerts = [], uploads = [];
    B.commitEdit = (...a) => { commits++; return keep.commit.apply(B, a); };
    B.saveSignature = () => { sigs++; return Promise.resolve(true); };
    window.alert = m => alerts.push(String(m));
    window.autoUploadWithRetry = async (isId, id) => { uploads.push([isId, id]); return true; };
    const off = () => [0, 1, 2, 3, 4, 5, 6].map(() => ({type: 'off', start: null, end: null}));
    // the page's own save state (its 800 ms autosave, then the save under way): the cleanup below deletes only once no
    // save holding these workers is left to land after the delete and write them back (seen under load, 2026-12-10)
    let saveNow = 'saved'; ManagerData.on('save', s => { saveNow = s; });
    workers.push({id: 'wa4n', name: 'Noop Four', docGiven: 'Noop', docSurname: 'Four', clientIds: [], schedule: off()},
      {id: 'wa4a', name: 'Dup A', docGiven: 'Dup', docSurname: 'A', docId: '111111118', docType: 'israeli_id', clientIds: [], schedule: off()},
      {id: 'wa4b', name: 'Dup B', docGiven: 'Dup', docSurname: 'B', docId: '022222222', docType: 'israeli_id', clientIds: [], schedule: off()},
      {id: 'wa4p', name: 'Hand Added', docGiven: 'Hand', docSurname: 'Added', docId: '1234567', docType: 'israeli_id', clientIds: [], schedule: off()},
      {id: 'wa4s', name: 'Eight Digits', docGiven: 'Eight', docSurname: 'Digits', docId: '33333334', docType: 'israeli_id', clientIds: [], schedule: off()});
    const idx = id => workers.findIndex(w => w.id === id), rec = id => workers[idx(id)];
    // the worker window open on this record (its given name in the form), and closed again
    const isOpen = () => document.getElementById('workerOverlay').classList.contains('open');
    const shows = given => T.until(() => isOpen() && T.val('wGiven') === given, 3000);
    const closed = () => T.until(() => !isOpen(), 3000);
    try {
      // 1. opened and closed: no save, no start date of today, nothing stored
      openEditWorker(idx('wa4n')); await shows('Noop');
      await saveWorker({auto: true}); await closed();
      r.noop = commits === 0 && sigs === 0 && uploads.length === 0 && !rec('wa4n').startDate && !document.getElementById('workerOverlay').classList.contains('open');
      // 2. an edited number (typed without its leading 0) that worker B has: refused, the record keeps its number
      openEditWorker(idx('wa4a')); await shows('Dup');
      T.fill('wDocId', '22222222'); await T.until(() => T.val('wDocId') === '22222222', 3000);
      await saveWorker({auto: true}); await T.until(() => alerts.length === 1, 3000);
      r.dup = alerts.length === 1 && rec('wa4a').docId === '111111118' && commits === 0;
      closeModal('workerOverlay');
      // 2b. an older 8-digit number, another field edited: the number is written as stored (the signed print's hash stays)
      openEditWorker(idx('wa4s')); await shows('Eight');
      T.fill('wPhone', '0501234567'); await T.until(() => T.val('wPhone') === '0501234567', 3000);
      await saveWorker({auto: true}); await closed();
      r.keepId = commits === 1 && rec('wa4s').docId === '33333334' && rec('wa4s').phone === '0501234567' && sigs === 0 && uploads.length === 0;
      closeModal('workerOverlay');
      // 3. a worker added by hand (Israeli ID), rescanned: the passport found is stored as its scan and the type is kept
      window.__aiRescanWorkerId = 'wa4p';
      openWorkerModalFromScan({type: 'passport', given: 'HAND', surname: 'ADDED', passportNo: 'AB1234567'});
      await shows('HAND');
      await saveWorker({auto: true}); await closed();
      r.passport = uploads.length === 1 && uploads[0][0] === false && uploads[0][1] === 'wa4p' && rec('wa4p').docType === 'passport';
      closeModal('workerOverlay'); window.__aiRescanWorkerId = null;
      // 4. a new worker from a foreign passport: single unless set (owner, 2026-12-06); from an ID card: left for its ספח
      openWorkerModalFromScan({type: 'passport', given: 'NEW', surname: 'PASS', passportNo: 'ZZ7654321'}); await shows('NEW');
      r.single = (document.getElementById('wMaritalStatus') || {}).dataset?.value === 'marital_single';
      // and Maccabi unless set (owner, 2026-12-17)
      r.maccabi = (document.getElementById('wHealthFund') || {}).dataset?.value === 'Maccabi';
      closeModal('workerOverlay');
      openWorkerModalFromScan({type: 'israeli_id', given: 'חדש', surname: 'תז'}); await shows('חדש');
      r.idEmpty = !(document.getElementById('wMaritalStatus') || {}).dataset?.value && !(document.getElementById('wHealthFund') || {}).dataset?.value;
      closeModal('workerOverlay');
      // an existing foreign worker keeps its health fund as stored (none here: wa4p, rescanned as a passport above)
      openEditWorker(idx('wa4p')); await shows('HAND');
      r.keptFund = !(document.getElementById('wHealthFund') || {}).dataset?.value && !rec('wa4p').healthFund;
      closeModal('workerOverlay');
      // 5. a rescan closed with an empty name drops its rescan marker: a later plain edit of that worker, closed
      // with nothing changed, stores nothing (before, the scan then in memory — another worker's — was stored on it)
      window.__aiRescanWorkerId = 'wa4n';
      openWorkerModalFromScan({type: 'israeli_id', given: 'Noop', surname: 'Four'}); await shows('Noop');
      const marked = window.__aiRescannedWorkerId === 'wa4n';
      T.fill('wGiven', ''); T.fill('wSurname', ''); await T.until(() => T.val('wGiven') === '' && T.val('wSurname') === '', 3000);
      await saveWorker({auto: true}); await closed();
      const cleared = !window.__aiRescannedWorkerId;
      const up5 = uploads.length, c5 = commits;
      window.__aiRescannedWorkerId = 'wa4n';  // even a marker still left over: a plain edit never counts as a rescan
      openEditWorker(idx('wa4n')); await shows('Noop');
      await saveWorker({auto: true}); await closed();
      r.staleMarker = marked && cleared && uploads.length === up5 && commits === c5 && !window.__aiRescannedWorkerId;
      closeModal('workerOverlay');
    } finally {
      B.commitEdit = keep.commit; B.saveSignature = keep.sig; window.alert = keep.alert; window.autoUploadWithRetry = keep.upload;
      window.__aiRescannedWorkerId = null; window.__aiRescanWorkerId = null;
      document.querySelectorAll('.overlay.open').forEach(o => closeModal(o.id));
      // removed on the server (a save never deletes a worker: Delete worker is the server's)
      r.savesIdle = await T.until(() => saveNow === 'saved', 15000);
      await ManagerBridge.deleteWorkers(['wa4n', 'wa4a', 'wa4b', 'wa4p', 'wa4s'].filter(id => idx(id) >= 0));
      await gsSave(getDataObj());
    }
    r.alerts = alerts; r.uploads = uploads;
    return r;
  });
  ok(ws4.noop, 'worker window: opened and closed with nothing changed — nothing saved, no start date set, nothing stored ' + JSON.stringify(ws4));
  ok(ws4.dup, 'worker window: an edited document number that another worker has is refused (the number matched without its leading 0) ' + JSON.stringify(ws4));
  ok(ws4.keepId, 'worker window: an older 8-digit ID is kept as stored when another field is edited (no new signature asked, no Form 101 stored or rebuilt) ' + JSON.stringify(ws4));
  ok(ws4.passport, 'worker window: a hand-added worker rescanned with a passport stores its scan as a passport and keeps the type ' + JSON.stringify(ws4));
  ok(ws4.staleMarker, 'worker window: a rescan closed with an empty name drops its marker, and a later plain edit of that worker stores no scan on it ' + JSON.stringify(ws4));
  // the check's own workers gone from the server again (the later checks count Firm One's workers), the seeded ones kept
  const wa4Left = await untilSrv('/workerIds', v => Array.isArray(v.ids) && !v.ids.some(id => /^wa4/.test(id)) && v.ids.includes('w1'));
  ok(ws4.savesIdle && !!wa4Left, 'worker window: the check\'s workers removed on the server, no save left to write them back ' + JSON.stringify({savesIdle: ws4.savesIdle, ids: wa4Left && wa4Left.ids}));
  ok(ws4.single && ws4.maccabi && ws4.idEmpty && ws4.keptFund,'worker window: a new worker from a foreign passport is single (רווק) and Maccabi (מכבי) unless set; from an ID card the status and fund are left empty; an existing worker keeps its fund ' + JSON.stringify(ws4));
  // Scan again from the worker modal: typed values stay, empty ones take the scan's
  const rs = await p.evaluate(async () => {
    openEditWorker(0);
    T.fill('wGiven', 'Typed');
    T.fill('wCity', '');
    T.fill('wPhone', 'P-123');
    // the scan window opens over the worker window; closed with nothing scanned, the draft stays for the scan
    const going = rescanFromWorkerModal();
    await T.until(() => document.querySelector('[data-testid="scanner"]'));
    const scanOpen = !!document.querySelector('[data-testid="scanner"]');
    T.esc(); await going;
    openWorkerModalFromScan({type:'israeli_id', given:'FromScan', surname:'Scan', city:'Haifa'});
    // the scan's empty field filled in the window (the typed ones are read below)
    await T.until(() => document.getElementById('workerOverlay').classList.contains('open') && T.val('wCity') === 'Haifa', 3000);
    const r = {scanOpen, given: T.val('wGiven'), city: T.val('wCity'), phone: T.val('wPhone'), rescanned: window.__aiRescannedWorkerId === workers[0].id, draft: window.__wDraft};
    closeModal('workerOverlay'); window.__aiRescannedWorkerId = null;
    openWorkerCard(0);
    r.card = !!document.querySelector('#workerCardModal [data-testid="card-scan"]');
    closeModal('workerCardOverlay');
    return r;
  });
  ok(rs.scanOpen && rs.given === 'Typed' && rs.city === 'Haifa' && rs.phone === 'P-123' && rs.rescanned && rs.draft === null && rs.card, 'scan again from the worker modal keeps typed values, fills empty ones; card has the button');
  // The address suggestions (src/lib/addresses.ts over /addresses/, the official list of data.gov.il): the city from
  // what is typed, then the streets of that city; a pick fills the field, which stays free text.
  const addr = await p.evaluate(async () => {
    openEditWorker(0); await T.until(() => document.getElementById('workerOverlay').classList.contains('open') && document.getElementById('wCity') && document.getElementById('wAddress'), 3000);
    const was = {city: T.val('wCity'), street: T.val('wAddress')};
    const opts = k => [...document.querySelectorAll(`[data-testid="suggest-${k}-list"] [role="option"]`)];
    document.getElementById('wCity').focus(); T.fill('wCity', 'תל אב');
    const r = {cityList: await T.until(() => opts('city').some(o => o.dataset.value === 'תל אביב - יפו'), 8000)};
    // seen, not only there: the first option is what lies on its spot (the section's clipping once hid the list)
    { const o = opts('city')[0], b = o.getBoundingClientRect(); r.seen = b.height > 0 && o.contains(document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2)); }
    opts('city').find(o => o.dataset.value === 'תל אביב - יפו').dispatchEvent(new PointerEvent('pointerdown', {bubbles: true}));
    await T.until(() => T.val('wCity') === 'תל אביב - יפו' && !opts('city').length, 3000);
    r.city = T.val('wCity'); r.closed = !opts('city').length;
    document.getElementById('wAddress').focus(); T.fill('wAddress', 'הרצ');
    r.streetList = await T.until(() => opts('address').some(o => o.dataset.value === 'הרצל'), 8000);
    T.fill('wAddress', 'My own street');   // free text stays
    await T.until(() => T.val('wAddress') === 'My own street' && !opts('address').length, 3000);
    r.free = T.val('wAddress') === 'My own street' && !opts('address').length;
    T.fill('wCity', was.city || ''); T.fill('wAddress', was.street || '');
    closeModal('workerOverlay'); await T.until(() => !document.getElementById('workerOverlay').classList.contains('open'), 3000);
    return r;
  });
  ok(addr.cityList && addr.seen && addr.city === 'תל אביב - יפו' && addr.closed && addr.streetList && addr.free,
    'worker window: the city and street fields suggest from the official list (the streets of the picked city), and stay free text ' + JSON.stringify(addr));
  // A scan's city and street in the official list's spelling (owner, 2026-12-08): the same name written otherwise is
  // put in silently, the one name it most likely is with before / after, a name the list lacks stays, framed "check".
  const snap = await p.evaluate(async () => {
    const r = {};
    const open = async (city, address) => {
      window.__aiRescanWorkerId = workers[1].id;
      openWorkerModalFromScan({type:'israeli_id', given:'Avi', city, address}, [{type:'israeli_id', given:'Avi', city, address}]);
      await T.until(() => document.getElementById('workerOverlay').classList.contains('open') && document.getElementById('wCity'), 3000);
    };
    const shut = () => { closeModal('workerOverlay'); window.__aiRescannedWorkerId = null; return T.until(() => !document.getElementById('workerOverlay').classList.contains('open'), 3000); };
    const settle = () => T.until(() => !document.querySelector('#workerModal [data-k="busy"]'), 3000);
    await open('תל אביב-יפו', 'הרצל'); await T.until(() => T.val('wCity') === 'תל אביב - יפו', 8000); await settle();
    r.same = T.val('wCity') === 'תל אביב - יפו' && T.scan('wCity') !== 'check' && T.val('wAddress') === 'הרצל' && T.scan('wAddress') !== 'check';
    await shut();
    await open('תל אביב', 'דיזנגוב'); await T.until(() => T.val('wCity') === 'תל אביב - יפו' && T.val('wAddress') === 'דיזנגוף' && T.scan('wCity') === 'check' && T.scan('wAddress') === 'check', 8000);
    r.close = T.val('wCity') === 'תל אביב - יפו' && T.scan('wCity') === 'check' && /תל אביב/.test(T.hint('city') ? T.hint('city').innerText : '')
      && T.val('wAddress') === 'דיזנגוף' && T.scan('wAddress') === 'check';
    await shut();
    // this scan's own city (the last one's was framed "check" too)
    await open('Nowhereville', ''); await T.until(() => T.val('wCity') === 'Nowhereville' && T.scan('wCity') === 'check', 8000);
    r.none = T.val('wCity') === 'Nowhereville' && T.scan('wCity') === 'check';
    await shut();
    return r;
  });
  ok(snap.same && snap.close && snap.none, "worker window: a scan's city and street are put into the official list's spelling (silently when only written otherwise, with before / after when likely, kept and framed when not in the list) " + JSON.stringify(snap));
  // The scanner opened from the worker card or the worker window is on top of them, not behind (owner, 2026-10-25:
  // "the scan button does not open" — it opened behind the worker window, the camera running unseen and the page dead).
  const scanTop = await p.evaluate(async () => {
    const r = {};
    openWorkerCard(0); await T.until(() => document.getElementById('workerCardOverlay').classList.contains('open') && document.querySelector('#workerCardModal [data-testid="card-scan"]'), 3000);
    document.querySelector('#workerCardModal [data-testid="card-scan"]').click();
    r.cardOpened = await T.until(() => document.querySelector('[data-testid="scanner"]'));
    // on top once it has settled (a slow device draws it in a few frames): never behind, however long it waits
    r.cardTop = await T.until(() => T.onTop('[data-testid="scanner"]'), 5000);
    r.under = document.getElementById('workerOverlay').classList.contains('open'); // the worker window waits under it for the scan
    T.esc(); await T.until(() => !document.querySelector('[data-testid="scanner"]'));
    document.querySelector('#workerModal [data-testid="editor-scan"]').click();
    r.editorOpened = await T.until(() => document.querySelector('[data-testid="scanner"]'));
    r.editorTop = await T.until(() => T.onTop('[data-testid="scanner"]'), 5000);
    T.esc(); await T.until(() => !document.querySelector('[data-testid="scanner"]'));
    closeModal('workerOverlay'); window.__aiRescanWorkerId = null; window.__wDraft = null;
    return r;
  });
  ok(scanTop.cardOpened && scanTop.cardTop && scanTop.under && scanTop.editorOpened && scanTop.editorTop,
    'scan buttons: the scanner from the worker card and from the worker window opens on top of the worker window ' + JSON.stringify(scanTop));
  // The scan window (src/scan/Scanner.tsx, docs/scan.md → The scan window): the full-screen scanner (src/scan/ui/,
  // mode 'site') in a full Window, on a scan session of the site's own surface (/scan/). CI has no camera and no
  // models, so the pages are given to the session as a shot or a pick would give them (ManagerScan.hooks().inject,
  // src/scan/hooks.ts) — first as cut, then with what the readers read; each gets its kind (the model's when Mixed
  // is sure of it, else Haiku's); Done reads them in the window (src/scan-process/) and opens the worker window.
  const JPG = '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDABALDA4MChAODQ4SERATGCgaGBYWGDEjJR0oOjM9PDkzODdASFxOQERXRTc4UG1RV19iZ2hnPk1xeXBkeFxlZ2P/2wBDARESEhgVGC8aGi9jQjhCY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2P/wAARCAAIAAgDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDpKKKKAP/Z';
  const feedbackCalls = [];
  let attemptsOffline = false;
  const CORS = {'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'*','Access-Control-Allow-Methods':'POST'};
  // Haiku's page kinds (aiDetectAlign): the page it is asked about is the ספח (the ID card is the model's, in Mixed); the ID card's read (aiReadDoc)
  let kindCalls = 0, alignTurn = 0;  // Haiku's turn (the upright turn checks below set it)
  const readCalls = [];
  let haikuTurn = 90;   // Haiku's turn for the ספח in the first scan below (none after it)
  await p.route(/cloudfunctions\.net\/ai_read$/, async r => {
    if (r.request().method() === 'OPTIONS') return r.fulfill({status:204, headers:CORS});
    const body = JSON.parse(r.request().postData() || '{}');
    if (body.action === 'aiReadDoc') {
      readCalls.push(body.action);
      return r.fulfill({status:200, contentType:'application/json', headers:CORS, body: JSON.stringify({parsed: {type: 'israeli_id', given: 'Scanned', surname: 'Person', idNo: '1234567 8 2',
        dob: '1.2.1990', sex: 'M', address: 'Herzl', houseNumber: '5', city: 'Haifa'}})});
    }
    if (body.action !== 'aiDetectAlign') return r.fallback();
    kindCalls++;
    // the ספח is said to need a quarter turn (haikuTurn, this scan only; alignTurn for the upright turn checks below): the face finder set it upright already (its
    // turn 0, given below), so it is not turned
    return r.fulfill({status:200, contentType:'application/json', headers:CORS, body: JSON.stringify({ok: true, align: {kind: 'sefach', rotate: haikuTurn || alignTurn}})});
  });
  await p.route(/cloudfunctions\.net\/scan_feedback$/, async r => {
    if (r.request().method() === 'OPTIONS') return r.fulfill({status:204, headers:CORS});
    const body = JSON.parse(r.request().postData() || '{}');
    if (body.action === 'attempt' && attemptsOffline) return r.abort('internetdisconnected');
    feedbackCalls.push(body);
    if (body.action === 'attempt') return r.fulfill({status:200, contentType:'application/json', headers:CORS,
      body: JSON.stringify({ok: true, dirs: Object.fromEntries((body.attempts || []).map(a => [a.id, 'attempts/new/' + a.source + '/2026-10-20/' + a.id]))})});
    // Admin → Scanner set to Mixed: a page the document type model is sure of needs no Haiku
    return r.fulfill({status:200, contentType:'application/json', headers:CORS, body: JSON.stringify(body.action === 'mode' ? {ok: true, doctypeMode: 'mixed'} : {ok: true})});
  });
  // every request while the scan window is used: none may go to the lab's folder (the site loads only /scan/)
  const scanUrls = [];
  const onScanReq = r => scanUrls.push(r.url());
  ctx.on('request', onScanReq);
  await p.evaluate(() => { localStorage.removeItem('scanFeedbackQueue'); window.__scanGoing = startNewScan(); });
  await p.waitForSelector('[data-testid="scanner"] [data-testid="scan-status"]');
  const look = await p.evaluate(async () => {
    const w = document.querySelector('[data-testid="window"][data-kind="full"]'), r = w ? w.getBoundingClientRect() : {}, de = document.documentElement;
    const H = await ManagerScan.hooks(), s = H.session();
    return {full: !!w && r.left === 0 && r.top === 0 && r.width >= de.clientWidth - 1 && r.height >= de.clientHeight - 1, site: !!(w && w.querySelector('[data-testid="scanner"][data-mode="site"]')),
      parts: ['scan-status', 'scan-bar', 'scan-shutter', 'scan-pick', 'scan-auto', 'scan-done'].filter(t => w && w.querySelector('[data-testid="' + t + '"]')).join(),
      noFrame: !document.querySelector('iframe'), base: s && s.surface.base, source: s && s.surface.source};
  });
  // the shot: first one page (the document type model sure of the ID card), then — its corners refined, a second
  // document found on it — two (the ספח, which the model does not know: Haiku types it)
  const JPG2 = '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAIBAQEBAQIBAQECAgICAgQDAgICAgUEBAMEBgUGBgYFBgYGBwkIBgcJBwYGCAsICQoKCgoKBggLDAsKDAkKCgr/2wBDAQICAgICAgUDAwUKBwYHCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgr/wAARCAAIAAgDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD2yiiiv2Q/kM//2Q==';
  // the document type model's answer on the ID card (sure: 0.97 of the type, 0.99 of the turn)
  const sure = {doctype: 'id_front', conf: 0.97, turn: 0, turnConf: 0.99};
  // the passport zone reader's lines on the first page (docs/hf-plan.md → H8b), read with an O for a 0
  // in the number and in the birth date — the parser mends them by position and by the check digit
  const zones = ['P<UKRBONDARENKO<<ANDREI<NATALIIA<<<<<<<<<<<<', 'NW259O50<6UKR84O3124M29051983631000292908728'];
  // the Hebrew field reader's fields on the first page (docs/hf-plan.md → H8c), as the card prints them
  const hes = {layout: 'new', surname: 'כהן', given: 'דוד', idNo: '1 2345678 2', dob: '1.2.1990', idOk: true};
  const shot = await p.evaluate(async ([a, b, sure, zones, hes]) => {
    const H = await ManagerScan.hooks(), r = {};
    const first = {b64: a, doctype: sure, mrz: zones, he: hes};
    const s = await H.inject({pics: [first]});
    r.one = await T.until(() => document.querySelectorAll('[data-testid="scan-thumb"][data-kind]').length === 1, 15000);
    // the ספח set upright by its face (the face finder's turn 0): Haiku's quarter turn is not applied to it
    const two = await H.inject({attempt: s.attempt, pics: [first, {b64: b, turn: 0}]});
    const c2 = H.session().pages.get(two.ids[1]).canvas;
    r.two = await T.until(() => document.querySelectorAll('[data-testid="scan-thumb"][data-kind]').length === 2, 15000);
    await T.tick(300);  // negative: the ספח's page is not turned (replaced) by Haiku's quarter turn within it
    r.unturned = !!H.session().pages.get(two.ids[1]) && H.session().pages.get(two.ids[1]).canvas === c2;
    r.kinds0 = [...document.querySelectorAll('[data-testid="scan-thumb"]')].map(e => e.dataset.kind).join(',');
    r.attempt = s.attempt;
    return r;
  }, [JPG, JPG2, sure, zones, hes]);
  // A photo in the strip opens the page large (grown, then its type tapped): one set to Other is not saved (Done counts one); set to Contract it is again.
  // Looks good on both pages keeps the shot's attempt — held until Done (owner, 2026-10-21).
  const view = await p.evaluate(async () => {
    const H = await ManagerScan.hooks(), r = {};
    const open = async i => { await T.openThumb(document.querySelectorAll('[data-testid="scan-thumb"]')[i]); return T.until(() => document.querySelector('[data-testid="page-view"]'), 3000); };
    const chipOn = k => (document.querySelector('[data-testid="kind-chip"][data-kind="' + k + '"]') || {dataset: {}}).dataset.state === 'on';
    const view = () => document.querySelector('[data-testid="page-view"]');
    const looked = i => !!(document.querySelectorAll('[data-testid="scan-thumb"]')[i] || {dataset: {}}).dataset.looked;
    r.opened = await open(1);
    document.querySelector('[data-testid="kind-chip"][data-kind="other"]').click(); await T.until(() => chipOn('other'), 3000);
    view().click(); await T.until(() => !view() && document.querySelector('[data-testid="scan-not-saved"]'), 3000);  // a tap on the dimmed ground: back to the camera
    r.back = !view();
    r.otherDone = document.querySelector('[data-testid="scan-done"]').textContent;
    r.notSaved = !!document.querySelector('[data-testid="scan-not-saved"]');
    await open(1);
    document.querySelector('[data-testid="kind-chip"][data-kind="contract"]').click(); await T.until(() => chipOn('contract'), 3000);
    // Looks good closes the page and marks it looked at
    document.querySelector('[data-testid="page-keep"]').click(); await T.until(() => !view() && looked(1), 3000);
    await open(0);
    document.querySelector('[data-testid="page-keep"]').click(); await T.until(() => !view() && looked(0), 3000);
    r.looked = document.querySelectorAll('[data-testid="scan-thumb"][data-looked]').length;
    // the shot's attempt decided (kept) and held on the phone for Done
    await T.until(() => H.attempts().heldForDone.length >= 1, 7500);
    r.held = H.attempts().heldForDone.length;
    return r;
  });
  const sentBeforeDone = feedbackCalls.some(c => c.action === 'attempt' && (c.attempts || []).some(x => x.id === shot.attempt));
  const scw = await p.evaluate(async () => {
    const r = {done: document.querySelector('[data-testid="scan-done"]').textContent};
    document.querySelector('[data-testid="scan-done"]').click();
    await window.__scanGoing;
    r.closed = await T.until(() => !document.querySelector('[data-testid="scanner"]'), 4000);
    r.worker = document.getElementById('workerOverlay').classList.contains('open');
    r.given = T.val('wGiven'); r.docId = T.val('wDocId'); r.city = T.val('wCity');
    r.front = !!window.__aiScanImage;
    r.kinds = ['front', ...(window.__aiPacketOtherPages || []).map(x => x.kind + (x.contract ? ':contract' : ''))].join(',');
    r.otherTail = (window.__aiPacketOtherPages || []).map(x => x.b64.slice(-24));
    // the save after a scan sends the document with what was saved (docs/hf-plan.md → H8a)
    ManagerBridge.sendScanDocument('w-test', {docType: 'israeli_id', docGiven: 'Scanned', docSurname: 'Persson', docId: '123456782'});
    closeModal('workerOverlay'); window.__aiScanImage = null; window.__aiPacketOtherPages = [];
    return r;
  });
  // kept as a pause: the Haiku calls of this scan come in this window (kindAtDone below counts them; there is no event
  // for "no more calls", the next checks' own calls must not be counted)
  await p.waitForTimeout(800);
  // the attempts held on the phone go at Done, a request of their own: wait for this shot's to arrive (up to 10 s)
  for (let i = 0; i < 100 && !feedbackCalls.some(c => c.action === 'attempt' && (c.attempts || []).some(a => a.id === shot.attempt)); i++) await p.waitForTimeout(100);
  const kindAtDone = kindCalls; // the Haiku calls of this scan, before the next checks give their own pages
  haikuTurn = 0;
  const sentAtDone = feedbackCalls.filter(c => c.action === 'attempt').flatMap(c => c.attempts || []).find(x => x.id === shot.attempt) || {};
  ok(look.full && look.site && look.parts === 'scan-status,scan-bar,scan-shutter,scan-pick,scan-auto,scan-done' && look.noFrame && look.base === '/scan/' && look.source === 'site'
    && shot.one && shot.two && shot.kinds0 === 'id_front,sefach' && view.back && /· 1/.test(view.otherDone) && view.notSaved && /· 2/.test(scw.done)
    && scw.closed && scw.worker && scw.front && scw.given === 'Scanned' && scw.docId === '123456782' && scw.city === 'Haifa' && scw.kinds === 'front,contract:contract' && readCalls.length === 1,
    'scan window: the full-screen scanner (status line, bar, Done) on the site\'s own session (/scan/, no frame); a shot\'s pages (a refined shot gives them again under their ids), each with its kind; Other is not saved, Contract is the contract; Done reads them in the window (one full read of the ID card) and opens the worker window with what was read ' + JSON.stringify({look, shot, view, scw, readCalls, kindCalls: kindAtDone}));
  ok(view.looked === 2 && view.held === 1 && !sentBeforeDone && sentAtDone.outcome === 'kept' && sentAtDone.source === 'site',
    'scan window: Looks good on every page of a shot keeps its attempt, held on the phone until Done, then sent ' + JSON.stringify({looked: view.looked, held: view.held, sentBeforeDone, outcome: sentAtDone.outcome}));
  // The session stays (keep.ts): closed, its camera is stopped and it is kept; opened again within 3 minutes it is
  // the same session (the models not started again). Batches (owner, 2026-10-20): the pages are kept on this phone
  // until Done has read them — closed and opened again, they come back first in the strip; Auto reaches the session.
  const batches = await p.evaluate(async ([a, b]) => {
    const H = await ManagerScan.hooks(), r = {};
    const s0 = H.session();
    r.keptAfterDone = !!s0 && !s0.camera.on;
    const thumbs = sel => document.querySelectorAll('[data-testid="scan-thumb"]' + (sel || '')).length;
    let going = startNewScan();
    await T.until(() => document.querySelector('[data-testid="scanner"] [data-testid="scan-status"]'));
    r.same = H.session() === s0 && thumbs() === 0;
    await H.inject({pics: [{b64: a}]});                 // a camera shot (s<n>)
    await H.inject({pics: [{b64: b}], camera: false});  // a picked picture (f<n>)
    r.typed = await T.until(() => thumbs('[data-kind]') === 2, 15000);
    // a type picked by hand is kept on the phone with its page (Haiku said ספח: set to Passport)
    await T.openThumb(document.querySelectorAll('[data-testid="scan-thumb"]')[0]);
    await T.until(() => document.querySelector('[data-testid="page-view"]'), 3000);
    document.querySelector('[data-testid="kind-chip"][data-kind="passport"]').click(); await T.tick(200);
    document.querySelector('[data-testid="page-view"]').click(); await T.tick(200);
    r.picked = [...document.querySelectorAll('[data-testid="scan-thumb"]')].map(e => e.dataset.kind).join();
    document.querySelector('[data-testid="scan-auto"]').click();
    r.autoOff = await T.until(() => H.session().auto === false, 3000);
    document.querySelector('[data-testid="scan-auto"]').click();
    r.autoOn = await T.until(() => H.session().auto === true, 3000);
    r.done = document.querySelector('[data-testid="scan-done"]').textContent;
    await T.tick(700); // kept on the phone a moment after a change
    T.esc(); await going; r.closed = await T.until(() => !document.querySelector('[data-testid="scanner"]'), 4000); await T.scanClosed();
    r.camOff = !H.session().camera.on;
    await T.tick(500); // the window gone, as a person opens it again
    going = startNewScan();
    await T.until(() => document.querySelector('[data-testid="scanner"] [data-testid="scan-status"]'));
    r.restored = await T.until(() => thumbs('[data-kept]') === 2, 4000);
    r.keptKinds = [...document.querySelectorAll('[data-testid="scan-thumb"][data-kept]')].map(e => e.dataset.kind).sort().join();
    r.same2 = H.session() === s0;
    T.esc(); await going; await T.scanClosed();
    // the batches belong to this login in this firm: another login's or firm's are not given back (and are cleared)
    await T.tick(700);
    // src/scan/store.ts: IndexedDB 'scanner' version 2 — one row per page ('pages') and whose they are ('meta', key 'current')
    const idb = (mode, fn) => new Promise((res, rej) => { const o = indexedDB.open('scanner', 2); o.onerror = () => rej(o.error);
      o.onsuccess = () => { const q = fn(o.result.transaction('meta', mode).objectStore('meta')); q.onsuccess = () => { o.result.close(); res(q.result); }; q.onerror = () => rej(q.error); }; });
    const row = await idb('readonly', st => st.get('current'));
    const me = JSON.parse(localStorage.getItem('schedMgr_session'));
    r.owner = !!row && row.owner === me.uid + '|' + (me.viewingTenantId || me.tenantId || '');
    await idb('readwrite', st => st.put({ ...row, owner: 'another-login|another-firm' }, 'current'));
    going = startNewScan();
    await T.until(() => document.querySelector('[data-testid="scanner"] [data-testid="scan-status"]'));
    await T.tick(1500);
    r.notOthers = thumbs('[data-kept]') === 0;
    T.esc(); await going; await T.scanClosed();
    r.othersCleared = (await idb('readonly', st => st.get('current'))) === undefined;
    await new Promise(res => { const d = indexedDB.deleteDatabase('scanner'); d.onsuccess = d.onerror = d.onblocked = res; setTimeout(res, 1000); });
    return r;
  }, [JPG, JPG2]);
  ok(batches.owner && batches.notOthers && batches.othersCleared,
    'scan window: the batches kept on the phone carry their login and firm; those of another login or firm are not brought back and are cleared ' + JSON.stringify({owner: batches.owner, notOthers: batches.notOthers, othersCleared: batches.othersCleared}));
  ok(batches.keptAfterDone && batches.same && batches.typed && batches.autoOff && batches.autoOn && /· 2/.test(batches.done) && batches.closed && batches.camOff && batches.restored && batches.same2
    && batches.picked === 'passport,sefach' && batches.keptKinds === 'passport,sefach',
    'scan window: the session is kept after the window closes (its camera stopped) and is the same when it opens again; the batches are kept on the phone and come back first in the strip, with the type picked by hand on a page; Auto reaches the session ' + JSON.stringify(batches));
  // The upright turn of a page (src/scan/turn.ts): a ספח (no face) lying on its side or upside down ends upright —
  // by the document type model's turn when it is sure of the turn though not of the type (Haiku's wrong 0 not
  // taken), else by Haiku's (180° and 270° too); a page the face set upright is not turned by Haiku. The page: a
  // 300×500 picture with a red square in its top left corner — where the square is on the page the session holds
  // afterwards says how it was turned (90° clockwise: top right; 180°: bottom right; 270°: bottom left).
  const turnPic = await p.evaluate(async () => {
    const c = new OffscreenCanvas(300, 500), g = c.getContext('2d');
    g.fillStyle = '#ffffff'; g.fillRect(0, 0, 300, 500); g.fillStyle = '#e00000'; g.fillRect(0, 0, 60, 60);
    const u8 = new Uint8Array(await (await c.convertToBlob({type: 'image/jpeg', quality: 0.95})).arrayBuffer());
    let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode(...u8.subarray(i, i + 0x8000));
    return btoa(s);
  });
  await p.evaluate(async () => { window.__turnGoing = startNewScan(); await T.until(() => document.querySelector('[data-testid="scanner"] [data-testid="scan-status"]')); });
  const turnCase = async (haiku, doctype, faceTurn) => {
    alignTurn = haiku; const before = kindCalls;
    const r = await p.evaluate(async ([pic, doctype, faceTurn]) => {
      const H = await ManagerScan.hooks(), s = H.session();
      const {ids} = await H.inject({pics: [{b64: pic, doctype, ...(faceTurn == null ? {} : {faceTurn})}], camera: false});
      const id = ids[0], out = {typed: await T.until(() => document.querySelector('[data-testid="scan-thumb"][data-id="' + id + '"][data-kind]'), 15000)};
      // the turned page is given back to the session before its type is shown (src/scan/Scanner.tsx classify)
      await T.until(() => s.pages.get(id) && s.pages.get(id).canvas, 3000);
      const c = s.pages.get(id).canvas, g = c.getContext('2d'), W = c.width, Hh = c.height;
      const red = (x, y) => { const d = g.getImageData(x, y, 1, 1).data; return d[0] > 170 && d[1] < 100 && d[2] < 100; };
      out.size = W + 'x' + Hh;
      out.corner = red(15, 15) ? 'tl' : red(W - 15, 15) ? 'tr' : red(W - 15, Hh - 15) ? 'br' : red(15, Hh - 15) ? 'bl' : '-';
      return out;
    }, [turnPic, doctype, faceTurn]);
    r.haiku = kindCalls - before;
    return r;
  };
  const turns = {
    modelSure: await turnCase(0, {doctype: 'sefach', conf: 0.6, turn: 1, turnConf: 0.97}),
    haiku180: await turnCase(180, null),
    haiku270: await turnCase(270, null),
    face: await turnCase(90, null, 0),
    mixedSure: await turnCase(90, {doctype: 'sefach', conf: 0.96, turn: 2, turnConf: 0.95}),
  };
  alignTurn = 0;
  await p.evaluate(async () => {
    T.esc(); await window.__turnGoing; await T.scanClosed();
    await new Promise(res => { const d = indexedDB.deleteDatabase('scanner'); d.onsuccess = d.onerror = d.onblocked = res; setTimeout(res, 1000); });
  });
  const tc = t => [t.typed ? 'typed' : 'untyped', t.size, t.corner, 'haiku' + t.haiku].join(' ');
  ok(tc(turns.modelSure) === 'typed 500x300 tr haiku1' && tc(turns.haiku180) === 'typed 300x500 br haiku1' && tc(turns.haiku270) === 'typed 500x300 bl haiku1'
    && tc(turns.face) === 'typed 300x500 tl haiku1' && tc(turns.mixedSure) === 'typed 300x500 br haiku0',
    'scan window, the upright turn: a ספח with no face is turned by the model\'s sure turn (90°, Haiku asked only for the type, its 0 not taken), else by Haiku\'s (180°, 270°); a page the face set upright is not turned by Haiku; Mixed sure of the type and the turn (180°) needs no Haiku '
    + JSON.stringify(Object.fromEntries(Object.entries(turns).map(([k, v]) => [k, tc(v)]))));
  // Photos/PDF: several files at once, a PDF split into its pages (pdf.js), in the files' order (the engine's
  // pickedPictures); the window's one file input has no type (the phone's chooser: photos and PDFs side by side)
  const PDF2 = (() => {
    const objs = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>',
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 280] >>', '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 280] >>'];
    let out = '%PDF-1.4\n'; const offs = [];
    objs.forEach((o, i) => { offs.push(out.length); out += (i + 1) + ' 0 obj\n' + o + '\nendobj\n'; });
    const x = out.length;
    return out + 'xref\n0 ' + (objs.length + 1) + '\n0000000000 65535 f \n' + offs.map(o => String(o).padStart(10, '0') + ' 00000 n \n').join('')
      + 'trailer\n<< /Size ' + (objs.length + 1) + ' /Root 1 0 R >>\nstartxref\n' + x + '\n%%EOF';
  })();
  const picked = await p.evaluate(async ([jpg, pdf]) => {
    const H = await ManagerScan.hooks();
    const files = [new File([Uint8Array.from(atob(jpg), c => c.charCodeAt(0))], 'a.jpg', {type: 'image/jpeg'}), new File([pdf], 'b.pdf', {type: 'application/pdf'})];
    const out = [];
    try { for await (const pic of H.engine.pickedPictures(files, H.engine.filesEnv(), () => {})) out.push(pic.tag + ' ' + pic.url.slice(0, 10)); } catch (e) { out.push('error ' + e.message); }
    // the other documents on a photo must have a document's shape: this frame (two corners on one point,
    // from a real scan) was cut into a smeared third page; a skewed card is still one
    const shape = [H.engine.docShape([[0.255, 0.162], [0.997, 0], [0.248, 0.425], [0.255, 0.163]], 1002, 1045),
      H.engine.docShape([[0.687, 0.461], [0.936, 0.462], [0.938, 0.795], [0.537, 0.803]], 1600, 1200)];
    // the window: its one Photos/PDF input; a pick and a shot in it (no models here: they fail, and say so)
    const going = startNewScan();
    await T.until(() => document.querySelector('[data-testid="scanner"] [data-testid="scan-status"]'));
    const input = document.querySelector('[data-testid="scan-files"]');
    const r = {out, shape, multiple: input.multiple, accept: input.accept, inputs: document.querySelectorAll('[data-testid="scanner"] input[type=file]').length, button: document.querySelector('[data-testid="scan-pick"]').textContent};
    const dt = new DataTransfer(); files.forEach(f => dt.items.add(f)); input.files = dt.files; input.dispatchEvent(new Event('change', {bubbles: true}));
    r.pickSaid = await T.until(() => /could not|from your files/.test(document.querySelector('[data-testid="scan-status"]').textContent), 30000);
    await T.until(() => !document.querySelector('[data-testid="scan-shutter"]').disabled, 10000);
    document.querySelector('[data-testid="scan-shutter"]').click();
    // kept as a fixed pause: the shot runs its own course (no models here: it fails) and nothing of it is read —
    // only that the window loads none of the lab's files meanwhile (labUrls below)
    await T.tick(1000);
    T.esc(); await going; await T.scanClosed();
    return r;
  }, [JPG, PDF2]);
  ctx.off('request', onScanReq);
  const labUrls = scanUrls.filter(u => u.includes('/scan-lab/')), siteUrls = scanUrls.filter(u => /\/scan\/(models\.json|ort(130)?\/|[\w-]+\.onnx)/.test(u));
  ok(picked.multiple && picked.accept === '' && picked.inputs === 1 && picked.button === 'Photos/PDF' && picked.pickSaid
    && picked.out.join('|') === 'file 1 of 2 blob:http:|file 2 of 2, page 1 of 2 blob:http:|file 2 of 2, page 2 of 2 blob:http:',
    'scan window: one Photos/PDF (no file type: the phone\'s file chooser, photos and PDFs side by side) takes several files at once, a PDF page by page, in the files\' order ' + JSON.stringify(picked));
  ok(!labUrls.length && siteUrls.length > 0,
    'scan window: picking files and shooting load only the site\'s scanner (/scan/) — no request to /scan-lab/ ' + JSON.stringify({lab: labUrls.slice(0, 5), site: [...new Set(siteUrls.map(u => u.replace(/^.*\/scan\//, '/scan/')))]}));
  ok(picked.shape.join() === 'false,true', 'scan window: another document found on a photo needs a document\'s shape (no triangle, no sliver) ' + JSON.stringify(picked.shape));
  // Picked files are worked on by several threads at once (analyzePicture on any engine, no screen): a stand-in
  // engine finds one document and no more; a picture with no frame found is the page as it is
  const apic = await p.evaluate(async jpg => {
    const H = await ManagerScan.hooks(), calls = [];
    const stub = pts => ({hasCap: () => false, stop() {}, detect: async which => { calls.push(which); return {res: calls.length === 1 ? {pts, conf: 0.9} : {pts: [null, null, null, null], conf: 0}, ms: 1}; },
      warp: async () => ({width: 4, height: 3, data: new Uint8ClampedArray(48), turn: 0})});
    const url = 'data:image/jpeg;base64,' + jpg, env = {decode: H.engine.filesEnv().decode, log: () => {}, now: () => performance.now()};
    const one = await H.engine.analyzePicture(url, false, stub([[0.1, 0.1], [0.9, 0.1], [0.9, 0.9], [0.1, 0.9]]), () => {}, env);
    calls.length = 0;
    const none = await H.engine.analyzePicture(url, false, stub([null, null, null, null]), () => {}, env);
    // a document lying on the one found: looked for on that one's cut, its corners taken back onto the photo
    const outer = [[0.1, 0.1], [0.9, 0.1], [0.9, 0.9], [0.1, 0.9]];
    const inner = {hasCap: () => false, stop() {}, detect: async () => ({res: {pts: [[0.25, 0.5], [0.75, 0.5], [0.75, 0.8], [0.25, 0.8]], conf: 0.9}, ms: 1}),
      warp: async () => ({width: 800, height: 500, data: new Uint8ClampedArray(800 * 500 * 4), turn: 0})};
    const c = await H.engine.findInside(new Uint8ClampedArray(16), 2, 2, outer, inner, [outer]);
    const big = await H.engine.findInside(new Uint8ClampedArray(16), 2, 2, outer, {...inner, detect: async () => ({res: {pts: [[0.02, 0.02], [0.98, 0.02], [0.98, 0.98], [0.02, 0.98]], conf: 0.9}, ms: 1})}, [outer]);
    return {parts: one.parts.length, docs: one.parts[0].docs.length, first: one.parts[0].docs[0].pts[2].join(), whole: none.parts[0].docs[0].pts.map(q => q.join()).join(';'),
      inside: c && c.map(q => q.map(v => Math.round(v * 100)).join()).join(';'), big,
      kinds: [H.engine.failKind('WebGPU device was lost'), H.engine.failKind('RangeError: Array buffer allocation failed'), H.engine.failKind('no answer for 25 s'), H.engine.failKind('model download failed: HTTP 404')].join()};
  }, JPG);
  ok(apic.parts === 1 && apic.docs === 1 && apic.first === '0.9,0.9' && apic.whole === '0,0;1,0;1,1;0,1' && apic.inside === '30,50;70,50;70,74;30,74' && apic.big === null && apic.kinds === 'GPU,memory,hang,error',
    'scanner engine, picked files: a picture is worked on any engine with no screen — the document found, else the picture as it is; a document lying on another is found on its cut and taken back onto the photo, one covering it all is not; a way failure\'s kind ' + JSON.stringify(apic));
  // Every scan attempt goes for training (docs/scan-plan.md → S8): a retake shares its group with the next shot, the
  // photo at most 1600 px, source "site"; a kept one waits for Done; a kept page deleted later is told by its folder
  const att = await p.evaluate(async () => {
    const H = await ManagerScan.hooks();
    const going = startNewScan();
    await T.until(() => document.querySelector('[data-testid="scanner"] [data-testid="scan-status"]'));
    const A = H.attempts();
    const shot = src => { const c = new OffscreenCanvas(3200, 2400), g = c.getContext('2d'); g.fillStyle = '#ddd'; g.fillRect(0, 0, 3200, 2400); return A.newAttempt(c, 3200, 2400, 'camera', {src}); };
    const a = shot({edgesModel: [[0.1, 0.1], [0.9, 0.1], [0.9, 0.9], [0.1, 0.9]], edgesMore: [], pages: 1});
    A.decide('retaken', [a]);
    const b = shot({edgesModel: null, edgesMore: [[[0.5, 0.5], [0.8, 0.5], [0.8, 0.8], [0.5, 0.8]]], pages: 2});
    A.decide('kept', [b]);
    // the retake is sent at once (its folder back from the server); the kept one meanwhile stays held for Done
    await T.until(() => A.attemptDirs.has(a), 8000);
    const r = {a, b, held: A.heldForDone.length};
    A.done();
    r.sent = await T.until(() => A.attemptDirs.has(b), 8000);
    await A.pageDeleted(b, 1);
    T.esc(); await going; await T.scanClosed();
    return r;
  });
  const sent = feedbackCalls.filter(c => c.action === 'attempt').flatMap(c => c.attempts);
  const atA = sent.find(x => x.id === att.a) || {}, atB = sent.find(x => x.id === att.b) || {};
  const outc = feedbackCalls.find(c => c.action === 'attemptOutcome' && c.outcome !== 'saved') || {};
  const sizeB = atB.picture ? await p.evaluate(b64 => JSON.stringify(ManagerScan.jpegSize(Uint8Array.from(atob(b64), ch => ch.charCodeAt(0)))), atB.picture) : '';
  ok(att.held === 1 && att.sent && atA.group === atB.group && atA.outcome === 'retaken' && atB.outcome === 'kept' && atA.source === 'site' && atB.input === 'camera' && atB.pages === 2 && (atB.edgesMore || []).length === 1
    && sizeB === '{"h":1200,"w":1600}' && outc.dir === 'attempts/new/site/2026-10-20/' + att.b && outc.outcome === 'deleted' && outc.page === 1,
    'scan attempts: a retake sent at once, a kept one only on Done (a retake and the next shot one group, the photo at most 1600 px), a page deleted later told by its folder '
    + JSON.stringify({att, a: {o: atA.outcome, g: atA.group}, b: {o: atB.outcome, g: atB.group, p: atB.pages}, sizeB, outc}));
  // With no network the attempts wait on the phone, 5 at most — the window says so — and go when it is back
  attemptsOffline = true;
  const queue = await p.evaluate(async () => {
    const H = await ManagerScan.hooks();
    window.__queueGoing = startNewScan();
    await T.until(() => document.querySelector('[data-testid="scanner"] [data-testid="scan-status"]'));
    const A = H.attempts();
    for (let i = 0; i < 7; i++) { A.newAttempt(new OffscreenCanvas(40, 30), 40, 30, 'photo'); A.done(); }
    const shown = await T.until(() => (document.querySelector('[data-testid="scan-queue"]') || {}).textContent === 'In queue: 5 / 5', 10000);
    // the waiting ones only (an undecided row of the open scan is no queued attempt — the line counts the same way), read
    // once the store settles: it is trimmed to 5 a moment after the 6th lands
    const n = async () => (await A.queued()).filter(x => !x.undecided).length;
    let waiting = await n();
    for (let t = 0; t < 40 && waiting > 5; t++) { await new Promise(r => setTimeout(r, 100)); waiting = await n(); }
    return {shown, text: (document.querySelector('[data-testid="scan-queue"]') || {}).textContent || '', waiting};
  });
  attemptsOffline = false;
  const online = await p.evaluate(async () => {
    const H = await ManagerScan.hooks(), A = H.attempts();
    await A.flush();
    const r = {gone: await T.until(() => !document.querySelector('[data-testid="scan-queue"]'), 8000), waiting: (await A.queued()).length};
    T.esc(); await window.__queueGoing; await T.scanClosed();
    return r;
  });
  ok(queue.shown && queue.waiting === 5 && online.gone && online.waiting === 0,
    'scan attempts: with no network they wait on the phone, 5 at most ("In queue: 5 / 5" in the window), and go when it is back ' + JSON.stringify({queue, online}));
  // The corner editor (S8-3): Fix corners on a page opens the editor on its photo; a corner dragged and Apply make
  // the moved corners the attempt's answer (edgesFixed), sent with it
  const fixed = await p.evaluate(async jpg => {
    const H = await ManagerScan.hooks();
    const going = startNewScan();
    await T.until(() => document.querySelector('[data-testid="scanner"] [data-testid="scan-status"]'));
    const before = H.session();
    const give = () => H.inject({pics: [{b64: jpg}], w: 800, h: 600, edges: [[0.1, 0.1], [0.9, 0.1], [0.9, 0.9], [0.1, 0.9]]});
    // the pages kept on the phone by the batches check above come first in the strip: this shot's page is the one not kept
    const a = await give();
    const thumb = () => document.querySelector(`[data-testid="scan-thumb"][data-id^="${a.attempt}:"]:not([data-kept])`);
    await T.until(() => { const t = thumb(); return t && t.dataset.kind; }, 6000);
    if (!thumb()) throw new Error('corner editor check: no page of ' + a.attempt + ' in the strip ' + JSON.stringify({
      scanner: !!document.querySelector('[data-testid="scanner"]'), status: (document.querySelector('[data-testid="scan-status"]') || {}).textContent,
      held: [...H.session().pages.keys()].slice(-4), same: H.session() === before,
      thumbs: [...document.querySelectorAll('[data-testid="scan-thumb"]')].slice(-4).map(t => [t.dataset.id, t.dataset.kept || '', t.dataset.kind || '']) }));
    // its Edit corners button on the photo grown in the strip (template 6)
    thumb().click();
    const r = {button: await T.until(() => document.querySelector('[data-testid="scan-thumb"][data-selected] [data-testid="scan-thumb-fix"]'), 4000)};
    document.querySelector('[data-testid="scan-thumb"][data-selected] [data-testid="scan-thumb-fix"]').click();
    r.editor = await T.until(() => document.querySelector('[data-testid="corner-canvas"][data-fit]'), 4000);
    const c = document.querySelector('[data-testid="corner-canvas"]'), b = c.getBoundingClientRect(), [ox, oy, iw, ih] = c.dataset.fit.split(',').map(Number);
    const ev = (type, x, y) => c.dispatchEvent(new PointerEvent(type, {bubbles: true, pointerId: 7, pointerType: 'touch', isPrimary: true, clientX: b.left + ox + x * iw, clientY: b.top + oy + y * ih}));
    ev('pointerdown', 0.1, 0.1); ev('pointermove', 0.15, 0.12); ev('pointermove', 0.2, 0.15); ev('pointerup', 0.2, 0.15);
    document.querySelector('[data-testid="corner-apply"]').click();
    r.closed = await T.until(() => !document.querySelector('[data-testid="corner-editor"]'), 3000);
    r.fixed = (H.attempts().cornersOf(a.attempt, 0) || [[]])[0].map(v => Math.round(v * 100)).join();
    r.id = a.attempt;
    H.attempts().done();
    r.sent = await T.until(() => H.attempts().attemptDirs.has(a.attempt), 8000);
    T.esc(); await going; await T.scanClosed();
    return r;
  }, JPG);
  const sentFix = feedbackCalls.filter(c => c.action === 'attempt').flatMap(c => c.attempts).find(x => x.id === fixed.id) || {};
  ok(fixed.button && fixed.editor && fixed.closed && fixed.fixed === '20,15' && fixed.sent && sentFix.edgesFixed && Math.round(sentFix.edgesFixed[0][0] * 100) === 20 && Math.round(sentFix.edgesFixed[0][1] * 100) === 15,
    'scan corner editor: Fix corners opens the editor on the page\'s photo; a dragged corner is the attempt\'s answer (edgesFixed), sent with it ' + JSON.stringify({fixed, sent: sentFix.edgesFixed}));
  // A window opened while the closed one's history.go is under way (src/scan/ui/back.ts): that step's popstate closes
  // nothing, the new window stays, and its history entry comes once it has landed
  const backGap = await p.evaluate(async () => {
    const going = startNewScan();
    await T.until(() => document.querySelector('[data-testid="scanner"] [data-testid="scan-status"]'));
    const r = {depthOpen: (history.state || {}).scanBack || 0, hit: false};
    let again = null;
    const go = history.go;
    history.go = function (n) {
      history.go = go;
      // that history.go's popstate (src/scan/ui/back.ts onPop runs first: it closes nothing and pushes the new entry)
      window.addEventListener('popstate', () => { r.popped = true; }, {once: true});
      go.call(history, n); r.hit = true; again = startNewScan();
    };
    T.esc(); await going;
    await T.until(() => r.hit, 4000);
    // the history.go landed and the new window has its own entry
    await T.until(() => r.popped && ((history.state || {}).scanBack || 0) === 1, 4000);
    r.open = !!document.querySelector('[data-testid="scanner"] [data-testid="scan-status"]');
    r.depthAgain = (history.state || {}).scanBack || 0;
    T.esc(); await again; await T.scanClosed();
    return r;
  });
  ok(backGap.hit && backGap.open && backGap.depthOpen === 1 && backGap.depthAgain === 1, 'scan window: one opened while the last one\'s history.go is under way stays open, with its own history entry ' + JSON.stringify(backGap));
  // The scanner lab (/scan-lab/, src/scan/lab/; docs/scan-plan.md → S9): the same
  // full-screen scanner in lab mode, on the lab's own surface (/scan-lab/ and its models — never the site's /scan/),
  // with the Lab tools drawer — the figures, the Errors block (this opening's only; why a way to run the models
  // failed stays kept on the phone, the last 8) — and the lab's training collection: a page's document type is
  // the model's answer, sent only when the user ticks it (keep) or picks another (once, later or when the page is
  // left), never untouched and never with no model; Looks good sends the attempt at once (no Done in the lab).
  const labPage = await page(ctx);
  await labPage.setViewportSize({width: 390, height: 844});
  const labCalls = [], labReqs = [];
  labPage.on('request', r => labReqs.push(r.url()));
  await labPage.route(/cloudfunctions\.net\/scan_feedback$/, async r => {
    if (r.request().method() === 'OPTIONS') return r.fulfill({status:204, headers:CORS});
    const body = JSON.parse(r.request().postData() || '{}');
    labCalls.push(body);
    if (body.action === 'attempt') return r.fulfill({status:200, contentType:'application/json', headers:CORS,
      body: JSON.stringify({ok: true, dirs: Object.fromEntries((body.attempts || []).map(a => [a.id, 'attempts/new/' + a.source + '/2026-10-20/' + a.id]))})});
    return r.fulfill({status:200, contentType:'application/json', headers:CORS, body: JSON.stringify(body.action === 'stats' ? {ok: true, attemptsSince: 3, attemptsAt: 15} : {ok: true})});
  });
  // a failure of an earlier opening, on the phone before this page's code runs: Errors must not show it
  await labPage.addInitScript(() => {
    if (sessionStorage.getItem('oldFailSeeded')) return;
    sessionStorage.setItem('oldFailSeeded', '1');
    localStorage.setItem('scanWayFails', JSON.stringify([{at: '2026-10-01T10:00:00.000Z', way: 'A way of an earlier opening', kind: 'GPU', text: 'an old failure', mem: null}]));
    window.oldFailSeeded = true;
  });
  await labPage.goto(BASE + 'scan-lab/');
  await labPage.waitForFunction(() => window.ScanLab && document.querySelector('[data-testid="scanner"][data-mode="lab"] [data-testid="scan-status"]'), null, {timeout: 20000}).catch(() => {});
  const labLook = await labPage.evaluate(async () => {
    const s = document.querySelector('[data-testid="scanner"][data-mode="lab"]'), b = s ? s.getBoundingClientRect() : {}, S = window.ScanLab && ScanLab.session;
    const r = {full: !!s && b.left === 0 && b.top === 0 && b.width === 390 && b.height === 844, noScroll: document.documentElement.scrollWidth <= 390,
      parts: ['scan-status', 'scan-bar', 'scan-shutter', 'scan-pick', 'scan-auto', 'scan-done', 'lab-tools'].filter(t => s && s.querySelector('[data-testid="' + t + '"]')).join(),
      show: s && s.querySelector('[data-testid="scan-done"]') ? s.querySelector('[data-testid="scan-done"]').getAttribute('aria-label') : null, surface: S && [S.surface.base, S.surface.cache, S.surface.source].join()};
    // the models start (and fail here: no models in the tests) before the way failures are looked at
    await T.until(() => ['failed', 'ready'].includes(ScanLab.session.engines.state.phase), 20000);
    document.querySelector('[data-testid="lab-tools"]').click();
    r.open = await T.until(() => document.querySelector('[data-testid="lab-drawer"]'), 4000);
    r.blocks = ['lab-figures', 'lab-errors', 'lab-log', 'lab-settings', 'lab-readouts'].filter(t => document.querySelector('[data-testid="' + t + '"]')).join();
    r.first = [...document.querySelectorAll('[data-testid="lab-figures"] [data-slot="figures"] > button')].some(b => /first frame, s/.test(b.textContent));
    r.tiles = document.querySelectorAll('[data-testid="lab-figures"] [data-slot="figures"] > button').length;
    return r;
  }).catch(e => ({error: e.message}));
  ok(labLook.full && labLook.noScroll && labLook.parts === 'scan-status,scan-bar,scan-shutter,scan-pick,scan-auto,scan-done,lab-tools' && labLook.show === 'Show what the models read'
    && labLook.surface === '/scan-lab/,scan-lab-models,lab' && labLook.open && labLook.blocks === 'lab-figures,lab-errors,lab-settings,lab-readouts' && labLook.tiles === 11 && labLook.first,
    'scanner lab (/scan-lab/): the full-screen scanner in lab mode at 390×844 on the lab\'s surface; Show what the models read in Done\'s place; the Lab tools drawer opens with the figures (11 tiles, the first frame among them), Errors, Settings and the readouts — no loading log ' + JSON.stringify(labLook));
  const wayFails = await labPage.evaluate(async () => {
    const L = ScanLab, ls = localStorage, atOpen = document.querySelector('[data-testid="lab-errors"]').textContent;
    const seeded = window.oldFailSeeded === true;
    ls.removeItem('scanWayFails');
    for (let i = 0; i < 9; i++) L.log.noteFail('CPU ×1 · bg', 'no answer for 25 s');
    L.log.noteFail('GPU live + CPU capture · bg', 'WebGPU device was lost');
    L.log.noteFail('CPU · 3 bg threads + 1', 'RangeError: Array buffer allocation failed');
    const list = JSON.parse(ls.getItem('scanWayFails'));
    L.clearLogs();
    L.log.noteFail('CPU ×1 · bg', 'no answer for 25 s');
    await T.until(() => /Failed — CPU ×1 · bg: hang/.test(document.querySelector('[data-testid="lab-errors"]').textContent), 3000);
    const errs = document.querySelector('[data-testid="lab-errors"]').textContent, stored = JSON.parse(ls.getItem('scanWayFails')).length;
    ls.removeItem('scanWayFails');
    // the probe's words reach the screen (a phone has no console): a pick with no frames.json
    const probeFiles = new DataTransfer(), probeInput = document.querySelector('[data-testid="lab-probe"] input');
    probeFiles.items.add(new File(['x'], 'frame.png', {type: 'image/png'}));
    probeInput.files = probeFiles.files;
    probeInput.dispatchEvent(new Event('change', {bubbles: true}));
    await T.until(() => document.querySelector('[data-testid="lab-probe-line"]'), 3000);
    const probe = (document.querySelector('[data-testid="lab-probe-line"]') || {}).textContent;
    return {n: list.length, kinds: [...new Set(list.map(f => f.kind))].sort().join(), last: list[7].kind, stored, seeded, probe,
      earlier: /Earlier failures|an old failure|earlier opening/.test(atOpen + errs), older: /GPU live \+ CPU capture|bg threads \+ 1/.test(errs),
      now: /^\d\d:\d\d:\d\d Failed — CPU ×1 · bg: hang/m.test(errs)};
  }).catch(e => ({error: e.message}));
  ok(wayFails.n === 8 && wayFails.kinds === 'GPU,hang,memory' && wayFails.last === 'memory' && wayFails.stored === 8 && wayFails.seeded && !wayFails.earlier && !wayFails.older && wayFails.now && /^Probe: pick frames\.json/.test(wayFails.probe),
    'scanner lab (/scan-lab/): a way that failed is kept with its reason (GPU, memory, hang), the last 8, in the phone\'s storage; the drawer\'s Errors block shows only this opening\'s, with its time — a failure kept from an earlier opening not among them; the resampling probe\'s line shows under its button ' + JSON.stringify(wayFails));
  // the types: the model's answer on each page; only the user's tick (keep) or pick is sent, once — never an
  // untouched answer, no tick with no model; then Show what the models read, and Looks good sending the attempt
  const labKinds = await labPage.evaluate(async jpg => {
    T.esc();
    await T.until(() => !document.querySelector('[data-testid="lab-drawer"]'), 3000);
    const sure = {doctype: 'sefach', conf: 0.9, turn: 0, turnConf: 1};
    const a = await ScanLab.inject({pics: [{b64: jpg, doctype: sure}]}), b = await ScanLab.inject({pics: [{b64: jpg, doctype: sure}]});
    const quiet = await ScanLab.inject({pics: [{b64: jpg, doctype: sure}]}), none = await ScanLab.inject({pics: [{b64: jpg}]});
    const r = {thumbs: await T.until(() => document.querySelectorAll('[data-testid="scan-thumb"][data-kind="sefach"]').length === 3 && document.querySelectorAll('[data-testid="scan-thumb"]').length === 4, 8000)};
    const open = async id => { await T.openThumb(document.querySelector('[data-testid="scan-thumb"][data-id="' + id + '"]')); return T.until(() => document.querySelector('[data-testid="page-view"][data-id="' + id + '"]'), 3000); };
    const close = async () => { const v = document.querySelector('[data-testid="page-view"]'); if (v) v.click(); await T.until(() => !document.querySelector('[data-testid="page-view"]'), 3000); };
    await open(a.ids[0]);
    r.chosen = (document.querySelector('[data-testid="kind-chip"][data-state="on"]') || {dataset: {}}).dataset.kind;
    r.pct = (document.querySelector('[data-testid="kind-model"]') || {}).textContent;
    const tick = document.querySelector('[data-testid="kind-tick"]');
    r.tick = !!tick;
    // two taps a moment apart, as a person's double tap (a fixed gap, not a wait for anything): sent once
    if (tick) { tick.click(); await T.tick(50); tick.click(); }  // once
    r.sentShown = await T.until(() => document.querySelector('[data-testid="kind-tick"][data-sent]'), 3000);
    await close();
    await open(b.ids[0]);
    document.querySelector('[data-testid="kind-chip"][data-kind="id_front"]').click();
    await close();
    await open(none.ids[0]);
    r.noTick = !document.querySelector('[data-testid="kind-tick"]');
    document.querySelector('[data-testid="kind-chip"][data-kind="passport"]').click();
    await close();
    await open(quiet.ids[0]); await close();  // looked at, untouched
    // Show what the models read: a sheet with each page's readouts
    document.querySelector('[data-testid="scan-done"]').click();
    r.show = await T.until(() => document.querySelectorAll('[data-testid="lab-show-page"]').length === 4, 4000);
    r.showType = [...document.querySelectorAll('[data-testid="lab-show"] [data-testid="lab-readout-type"]')].map(x => x.textContent).join('|');
    T.esc();
    await T.until(() => !document.querySelector('[data-testid="lab-show"]'), 3000);
    // Looks good on the untouched page: its attempt is sent at once (the lab has no Done)
    await open(quiet.ids[0]);
    document.querySelector('[data-testid="page-keep"]').click();
    r.ids = {a: a.attempt, b: b.attempt, quiet: quiet.attempt, none: none.attempt};
    return r;
  }, JPG).catch(e => ({error: e.message}));
  for (let i = 0; i < 60 && !labCalls.some(c => c.action === 'attempt'); i++) await sleep(150);
  // kept as a fixed pause: a window in which nothing more may be sent (the pages left alone are not)
  await sleep(500);
  const labAtt = labCalls.filter(c => c.action === 'attempt').flatMap(c => c.attempts || []);
  // the lab has no Retake button: deleting every page of a camera shot still undecided is its Retake (sent
  // retaken, a hard example with no label; the next shot shares its group) — never kept with its pages deleted
  const labRetake = await labPage.evaluate(async jpg => {
    const one = await ScanLab.inject({pics: [{b64: jpg}], camera: true});
    ScanLab.session.remove(one.ids[0]);
    const next = await ScanLab.inject({pics: [{b64: jpg}], camera: true});
    ScanLab.session.keep(next.ids[0]);
    return {one: one.attempt, next: next.attempt};
  }, JPG).catch(e => ({error: e.message}));
  // picked photos: a new pick or camera shot decides nothing — the pages before it stay undecided and fixable
  // (owner, 2026-10-24) —; with no Done, the attempts still undecided go as kept when the page is left — then
  // the types still waiting go too
  const labPicks = await labPage.evaluate(async jpg => {
    const p1 = await ScanLab.inject({pics: [{b64: jpg}], camera: false}), p2 = await ScanLab.inject({pics: [{b64: jpg}], camera: false});
    await ScanLab.view.pick([]);
    const shot = await ScanLab.inject({pics: [{b64: jpg}], camera: true});
    const p3 = await ScanLab.inject({pics: [{b64: jpg}], camera: false});
    const A = ScanLab.session.attempts;
    const undecidedAfter = [p1, p2, shot].every(x => A.undecided(x.attempt));
    const fixableAfter = [p1, p2].every(x => !!ScanLab.view.fixable(x.ids[0]));
    const undecidedBefore = A.undecided(p3.attempt);
    window.dispatchEvent(new Event('pagehide'));
    return {p1: p1.attempt, p2: p2.attempt, shot: shot.attempt, p3: p3.attempt, undecidedAfter, fixableAfter, undecidedBefore};
  }, JPG).catch(e => ({error: e.message}));
  const attSent = () => labCalls.filter(c => c.action === 'attempt').flatMap(c => c.attempts || []);
  for (let i = 0; i < 60 && !attSent().some(a => a.id === labPicks.p3); i++) await sleep(150);
  // the types still waiting go after the attempts when the page is left: both of them (the tick and the pick) arrive
  for (let i = 0; i < 60 && labCalls.filter(c => c.action === 'add').flatMap(c => c.examples || []).length < 2; i++) await sleep(150);
  // kept as a fixed pause: a window in which no third type may come (an untouched answer is never sent)
  await sleep(300);
  const labAdds = labCalls.filter(c => c.action === 'add').flatMap(c => c.examples || []);
  const allAtt = attSent(), byId = id => allAtt.find(a => a.id === id) || {};
  const ex0 = labAdds[0] || {}, ex1 = labAdds[1] || {};
  ok(labKinds.thumbs && labKinds.chosen === 'sefach' && labKinds.pct === '90%' && labKinds.tick && labKinds.sentShown && labKinds.noTick && labAdds.length === 2
    && [ex0.source, ex0.doctypeModel, ex0.doctypeFixed, ex0.keep, !!ex0.pageImage, ex0.doctypeBy].join() === 'page,sefach,sefach,true,true,model'
    && [ex1.doctypeModel, ex1.doctypeFixed, ex1.keep === undefined, !!ex1.pageImage].join() === 'sefach,id_front,true,true'
    && labKinds.show && (labKinds.showType.match(/Appendix \(ספח\) 90%/g) || []).length === 3,
    'scanner lab (/scan-lab/): a page\'s type chips start on the model\'s answer; only the user\'s tick (keep) or pick is sent, once — never an untouched answer, no tick with no model; Show what the models read lists each page\'s readouts '
    + JSON.stringify({labKinds, adds: labAdds.map(e => ({m: e.doctypeModel, f: e.doctypeFixed, keep: e.keep, by: e.doctypeBy, copy: !!e.pageImage}))}));
  ok(labAtt.length === 1 && labAtt[0].id === (labKinds.ids || {}).quiet && labAtt[0].source === 'lab' && labAtt[0].outcome === 'kept',
    'scanner lab (/scan-lab/): Looks good sends the page\'s attempt at once with source "lab" (no Done in the lab); the pages left alone are not sent ' + JSON.stringify(labAtt.map(x => ({id: x.id, source: x.source, outcome: x.outcome}))));
  const r1 = byId(labRetake.one), r2 = byId(labRetake.next);
  ok(r1.outcome === 'retaken' && (r1.deletedPages || []).length === 0 && r2.outcome === 'kept' && r2.group === labRetake.one && r1.source === 'lab',
    'scanner lab (/scan-lab/): every page of an undecided camera shot deleted is its Retake — sent retaken, the next shot sharing its group ' + JSON.stringify({labRetake, one: {o: r1.outcome, d: r1.deletedPages}, next: {o: r2.outcome, g: r2.group}}));
  const pk1 = byId(labPicks.p1), pk2 = byId(labPicks.p2), pk3 = byId(labPicks.p3), pkShot = byId(labPicks.shot);
  ok([pk1, pk2, pk3].every(a => a.outcome === 'kept' && a.source === 'lab' && a.input === 'photo') && pkShot.outcome === 'kept' && pkShot.input === 'camera'
    && labPicks.undecidedAfter && labPicks.fixableAfter && labPicks.undecidedBefore
    && ['a', 'b', 'none'].every(k => byId((labKinds.ids || {})[k]).outcome === 'kept'),
    'scanner lab (/scan-lab/): a new pick or camera shot leaves the pages before it undecided and fixable; with no Done, the attempts still undecided go as kept when the page is left (source "lab") ' + JSON.stringify({labPicks, sent: [pk1, pk2, pkShot, pk3].map(a => a.outcome + ':' + a.source + ':' + a.input)}));
  const labSite = labReqs.filter(u => /\/scan\/(models\.json|ort(130)?\/|[\w-]+\.onnx)/.test(u)), labOwn = labReqs.filter(u => /\/scan-lab\//.test(u));
  ok(!labSite.length && labOwn.length > 0,
    'scanner lab (/scan-lab/): it loads only the lab\'s own files (/scan-lab/) — no request to the site\'s scanner (/scan/) ' + JSON.stringify({site: labSite.slice(0, 5), lab: [...new Set(labOwn.map(u => u.replace(/^.*\/scan-lab\//, '/scan-lab/')))]}));
  await labPage.close();
  // Done sent the pages' document type examples (source "page"): the ID card typed by the model, the ספח
  // by Haiku and changed to Contract — with a copy of the page
  const ex = feedbackCalls.filter(c => c.action === 'add').flatMap(c => c.examples || []);
  const exOk = ex.length === 2 && ex.every(e => e.source === 'page')
    && ex[0].doctypeBy === 'model' && ex[0].doctypeModel === 'id_front' && ex[0].doctypeFixed === 'id_front'
    && ex[1].doctypeBy === 'haiku' && ex[1].doctypeModel === 'sefach' && ex[1].doctypeFixed === 'contract' && !!ex[1].pageImage
    // each carries its scan's session and who set its turn (the training audit, 2026-10-24)
    && typeof ex[0].sessionId === 'string' && !!ex[0].sessionId && ex[1].sessionId === ex[0].sessionId && ex[0].turnBy === 'model'
    // the ספח set upright by the face finder: turnBy "face", and Haiku's quarter turn not applied (the page as cut)
    && ex[1].turnBy === 'face' && shot.unturned;
  ok(exOk && kindAtDone === 1 && feedbackCalls.some(c => c.action === 'mode'),
    'scan window, Mixed: the page the document type model is sure of needs no Haiku (one Haiku call, for the other page); Done sends each page\'s document type example ' + JSON.stringify({kindCalls: kindAtDone, ex: ex.map(e => ({by: e.doctypeBy, m: e.doctypeModel, f: e.doctypeFixed, copy: !!e.pageImage, keep: !!e.keep, session: !!e.sessionId, turnBy: e.turnBy})), unturned: shot.unturned}));
  const docCall = feedbackCalls.find(c => c.action === 'document') || {};
  const zs = docCall.mrzShadow || {};
  ok((zs.lines || []).length === 2 && zs.docId === 'NW259050' && zs.docDob === '12/03/1984' && zs.docExpiry === '19/05/2029' && zs.docSex === 'M'
    && zs.docSurname === 'BONDARENKO' && zs.docGiven === 'ANDREI NATALIIA' && zs.nationality === 'UKR' && zs.allChecks === true,
    'scan, the passport zone reader in shadow (H8b): its lines on the primary page go with the document, mended (O → 0) and taken where the check digits agree ' + JSON.stringify(zs));
  const hs = docCall.heShadow || {};
  ok(hs.layout === 'new' && hs.idOk === true && hs.docSurname === 'כהן' && hs.docGiven === 'דוד' && hs.docId === '123456782' && hs.docDob === '01/02/1990' && !('docExpiry' in hs),
    'scan, the Hebrew field reader in shadow (H8c): its fields on the primary page go with the document in the worker fields\' forms ' + JSON.stringify(hs));
  ok(docCall.workerId === 'w-test' && (docCall.pages || []).length === 1 && docCall.pages[0].primary && docCall.pages[0].doctype === 'id_front' && docCall.pages[0].b64
    && docCall.read.given === 'Scanned' && docCall.scanned.docGiven === 'Scanned' && docCall.scanned.docSurname === 'Person' && docCall.saved.docSurname === 'Persson',
    'scan, the save after it: the document goes to scan_feedback (H8a) — its own pages (not the contract), the AI\'s read, the fields the scan filled and the ones saved '
    + JSON.stringify({workerId: docCall.workerId, pages: (docCall.pages || []).map(x => x.doctype + (x.primary ? '*' : '')), scanned: docCall.scanned, saved: docCall.saved}));
  // the scan's attempts told "saved" with the worker's id once the worker window saved (src/scan/server.ts), so the
  // deletion of a worker's data on request finds them (delete_data.py --worker); each scan has its own session id
  const savedOut = feedbackCalls.filter(c => c.action === 'attemptOutcome' && c.outcome === 'saved');
  ok(savedOut.some(c => c.workerId === 'w-test' && c.dir === 'attempts/new/site/2026-10-20/' + shot.attempt) && typeof docCall.sessionId === 'string' && docCall.sessionId === (ex[0] || {}).sessionId,
    "scan, the save after it: the scan's attempts are told 'saved' with the worker's id, and the document carries the scan's session id " + JSON.stringify({savedOut, attempt: shot.attempt, session: docCall.sessionId}));
  await p.unroute(/cloudfunctions\.net\/scan_feedback$/); await p.unroute(/cloudfunctions\.net\/ai_read$/);
  // The contract pages of a scan become one PDF, a page per photo (src/scan/pdf.ts).
  const cpdf = await p.evaluate(async jpg => {
    const b64 = await ManagerScan.imagesToPdf([{b64: jpg, mediaType: 'image/jpeg'}, {b64: jpg, mediaType: 'image/jpeg'}]);
    const txt = atob(b64);
    // A camera-sized page (3000 px wide) is scaled down to A4 at 200 dpi (1654 px); the small one goes in as it is.
    const cv = document.createElement('canvas'); cv.width = 3000; cv.height = 4000;
    const g = cv.getContext('2d'); g.fillStyle = '#eee'; g.fillRect(0, 0, 3000, 4000); g.fillStyle = '#000'; g.font = '80px sans-serif'; g.fillText('Contract', 200, 400);
    const big = cv.toDataURL('image/jpeg', 0.95).split(',')[1];
    const txt2 = atob(await ManagerScan.imagesToPdf([{b64: big, mediaType: 'image/jpeg'}, {b64: jpg, mediaType: 'image/jpeg'}]));
    const widths = [...txt2.matchAll(/\/Subtype \/Image \/Width (\d+) \/Height (\d+)/g)].map(m => m[1] + 'x' + m[2]).join(',');
    return {head: txt.slice(0, 8), pages: (txt.match(/\/Type \/Page\b/g) || []).length, count: /\/Count 2\b/.test(txt), images: (txt.match(/\/DCTDecode/g) || []).length, eof: /%%EOF\s*$/.test(txt),
      size: JSON.stringify(ManagerScan.jpegSize(Uint8Array.from(atob(jpg), c => c.charCodeAt(0)))), widths, smaller: txt2.length < atob(big).length};
  }, JPG);
  ok(cpdf.head === '%PDF-1.4' && cpdf.pages === 2 && cpdf.count && cpdf.images === 2 && cpdf.eof && cpdf.size === '{"h":8,"w":8}' && cpdf.widths === '1654x2205,8x8' && cpdf.smaller,
    'scan contract: its pages become one PDF, a page per photo; a camera-sized page is scaled down to A4 at 200 dpi, a small one goes in as it is ' + JSON.stringify(cpdf));
  // A scanned contract that could not be saved marks the worker until a contract document is added.
  const cfail = await p.evaluate(() => {
    const w = workers[1]; w.contractUploadFailed = true;
    const n = workerNotices(w).find(x => x.title === 'Contract not saved');
    const r = {notice: !!n && n.lvl === 'red' && !!n.act, bar: workerBarColor(w, workerNotices(w))};
    ManagerBridge.addDocs(w.id, [{id: 'dc1', type: 'contract', name: 'c.pdf', fileId: 'f', url: 'u', mediaType: 'application/pdf', uploadedAt: new Date().toISOString(), expiry: ''}]);
    r.cleared = !w.contractUploadFailed && !workerNotices(w).some(x => x.title === 'Contract not saved');
    w.docs = (w.docs || []).filter(d => d.id !== 'dc1'); render();
    return r;
  });
  ok(cfail.notice && cfail.bar === 'var(--bad)' && cfail.cleared, 'scan contract not saved: a red notice on the worker until a contract document is added ' + JSON.stringify(cfail));
  // A visa in the scan (docs/scan.md → Visas): a page typed Visa is read on its own (aiReadVisa, mocked here — every value
  // made up) and saved as the worker's visa document whose expiry is its valid-until date. (a) a visa with the passport of
  // a new worker: the passport is the primary, the visa its document; (b) a visa alone on Rescan of an existing worker:
  // the document added, the worker's data as it was; (c) a visa whose passport number is not the worker's: the document
  // number framed "check", with a toast.
  const visaCalls = [];
  const VISA_READ = {type: 'visa', given: 'SAMPLE', surname: 'OTHERNAME', passportNo: '4628/90479', nationality: 'אריתראה', visaNo: '366-0000000-25',
    visaType: 'Temp Working Permit', category: "ס' 2(א)(5) לחוק", issueDate: '01/01/2026', validUntil: '30/12/2027'};
  await p.route(/cloudfunctions\.net\/ai_read$/, async r => {
    if (r.request().method() === 'OPTIONS') return r.fulfill({status:204, headers:CORS});
    const body = JSON.parse(r.request().postData() || '{}'), json = o => r.fulfill({status:200, contentType:'application/json', headers:CORS, body: JSON.stringify(o)});
    visaCalls.push(body.action);
    if (body.action === 'aiReadDoc') return json({ok: true, parsed: {type: 'passport', given: 'YONAS', surname: 'TESFAY', passportNo: '462890479', dob: '01/02/1990', sex: 'M', expiry: '01/02/2031', nationality: 'ERI', mrzName: 'TESFAY<<YONAS<<<<<<<<<<<<<<<<<<<<<<<<<<', mrzLine2: '4628904797ERI9002010M3102013<<<<<<<<<<<<<<04'}});
    // the rescan's visa (the second read) is the paper temporary licence: not a work permit, with a birth date; the
    // fifth another person's visa (a new worker made from a visa alone), with the sex its zone gave
    const nVisa = visaCalls.filter(c => c === 'aiReadVisa').length;
    if (body.action === 'aiReadVisa') return json({ok: true, parsed: nVisa === 2
      ? {...VISA_READ, visaType: 'Temporary license', category: 'CONDITIONAL RELEASE', dob: '05/06/1991', workAllowed: false}
      : nVisa === 5 ? {...VISA_READ, given: 'NEWVISA', surname: 'ONLY', passportNo: '7777/12345', validUntil: '15/03/2028', dob: '07/08/1992', sex: 'F', workAllowed: true}
      : {...VISA_READ, workAllowed: true}});
    // Haiku calls every page of the first scan a passport (the visa page set to Visa on its chips), the later scans'
    // visa pages a visa
    if (body.action === 'aiDetectAlign') return json({ok: true, align: {kind: visaCalls.includes('aiReadVisa') ? 'visa' : 'passport', rotate: 0}});
    if (body.action === 'aiVerifyFields') return json({ok: true, values: {}});
    if (body.action === 'aiFindField') return json({ok: true, found: {}});
    return r.fallback();
  });
  const visaFeedback = [];
  await p.route(/cloudfunctions\.net\/scan_feedback$/, async r => {
    if (r.request().method() === 'OPTIONS') return r.fulfill({status:204, headers:CORS});
    visaFeedback.push(JSON.parse(r.request().postData() || '{}'));
    return r.fulfill({status:200, contentType:'application/json', headers:CORS, body: JSON.stringify({ok: true, doctypeMode: 'off', dirs: {}})});
  });
  const visa = await p.evaluate(async ([a, b]) => {
    const r = {}, H = await ManagerScan.hooks();
    const toastEl = document.getElementById('toast'), toasts = [];
    const seen = new MutationObserver(() => { const t = toastEl.textContent; if (t && toasts[toasts.length - 1] !== t) toasts.push(t); });
    seen.observe(toastEl, {childList: true, subtree: true, characterData: true});
    const thumbs = () => [...document.querySelectorAll('[data-testid="scan-thumb"]')];
    // the scan window's pages given as a shot gives them, each typed; the visa's set to Visa on its chips; Done
    // the pages an earlier scan kept on the phone (src/scan/store.ts) are not this scan's: the store emptied first
    const noKept = () => new Promise(res => { const d = indexedDB.deleteDatabase('scanner'); d.onsuccess = d.onerror = d.onblocked = res; setTimeout(res, 1000); });
    const scan = async (going, pics, visaAt) => {
      window.__visaGoing = going;
      await T.until(() => document.querySelector('[data-testid="scanner"] [data-testid="scan-status"]'), 15000);
      // a page restored from an earlier scan: deleted from this one (the window's own Delete)
      await T.tick(500);
      for (const t of thumbs()) { await T.openThumb(t); await T.until(() => document.querySelector('[data-testid="page-view"]'), 3000);
        const del = document.querySelector('[data-testid="page-view"] [data-testid="page-delete"]'); if (del) del.click();
        await T.until(() => !document.querySelector('[data-testid="page-view"]'), 3000); }
      await T.until(() => thumbs().length === 0, 5000);
      await H.inject({pics: pics.map(b64 => ({b64}))});
      await T.until(() => document.querySelectorAll('[data-testid="scan-thumb"][data-kind]').length === pics.length, 15000);
      await T.openThumb(thumbs()[visaAt]);
      await T.until(() => document.querySelector('[data-testid="page-view"]'), 3000);
      // Haiku's own Visa is left as it is (no pick: not "confirmed"), its Passport changed to Visa
      const chip = () => document.querySelector('[data-testid="kind-chip"][data-kind="visa"]') || {dataset: {}};
      if (chip().dataset.state !== 'on') chip().click();
      await T.until(() => chip().dataset.state === 'on', 3000);
      document.querySelector('[data-testid="page-view"]').click(); await T.until(() => !document.querySelector('[data-testid="page-view"]'), 3000);
      const kinds = thumbs().map(e => e.dataset.kind).join();
      document.querySelector('[data-testid="scan-done"]').click();
      await window.__visaGoing;
      await T.scanClosed();
      await T.until(() => document.getElementById('workerOverlay').classList.contains('open') && document.getElementById('wGiven'), 8000);
      return kinds;
    };
    const visaDoc = w => (w.docs || []).find(d => d.type === 'visa');
    const byId = id => workers.find(x => x.id === id);
    // (a) a new worker: the passport and its visa in one scan
    await noKept();
    r.kindsA = await scan(startNewScan(), [a, b], 1);
    r.formA = [T.val('wGiven'), T.val('wSurname'), T.val('wDocId'), T.scan('wDocId')].join('|');
    r.packet = (window.__aiPacketOtherPages || []).map(x => x.kind + (x.visa ? ':visa' : '')).join();
    r.expA = T.val('wDocExpiry');   // the passport's expiry, never the visa's
    await saveWorker({auto: true});
    await T.until(() => !document.getElementById('workerOverlay').classList.contains('open'), 15000);
    const wa = workers.find(x => x.docId === '462890479' && x.docGiven === 'YONAS');
    if (!wa) { r.last = workers.slice(-3).map(x => [x.docGiven, x.docSurname, x.docId, x.docType].join('|')); seen.disconnect(); r.toasts = toasts; return r; }
    r.savedA = await T.until(() => wa && visaDoc(byId(wa.id)), 20000);
    const da = wa ? visaDoc(byId(wa.id)) || {} : {};
    r.docA = [da.type, da.expiry, da.name, da.mediaType, !!da.fileId].join('|');
    r.pagesA = wa ? (byId(wa.id).scanPages || []).map(x => x.kind + (x.primary ? '*' : '')).join() : '';
    const ia = workers.findIndex(x => wa && x.id === wa.id);
    openWorkerCard(ia);
    r.cardA = await T.until(() => document.querySelector('#workerCardModal [data-testid="worker-doc"][data-doc="' + da.id + '"]'), 5000);
    closeModal('workerCardOverlay');
    // (b) an existing worker: a visa alone on Rescan — the document added, nothing of the worker changed
    const before = JSON.stringify(['docGiven', 'docSurname', 'docId', 'docDob', 'docType', 'docExpiry'].map(k => byId(wa.id)[k]));
    const docsBefore = (byId(wa.id).docs || []).length;
    openEditWorker(ia); await T.until(() => document.querySelector('#workerModal [data-testid="worker-editor"]'), 5000);
    await noKept();
    r.kindsB = await scan(rescanFromWorkerModal(), [b], 0);
    r.formB = [T.val('wGiven'), T.val('wSurname'), T.val('wDocId'), T.scan('wDocId')].join('|');
    r.toastB = await T.until(() => toasts.some(t => /This document is not a work permit/.test(t)), 5000);
    await saveWorker({auto: true});
    await T.until(() => !document.getElementById('workerOverlay').classList.contains('open'), 15000);
    // the licence replaces the first visa (owner, 2026-12-17): one visa left, the new one
    r.savedB = await T.until(() => { const v = (byId(wa.id).docs || []).filter(d => d.type === 'visa'); return v.length === 1 && v[0].workAllowed === false; }, 20000);
    r.sameB = JSON.stringify(['docGiven', 'docSurname', 'docId', 'docDob', 'docType', 'docExpiry'].map(k => byId(wa.id)[k])) === before && (byId(wa.id).docs || []).length === docsBefore;
    r.pagesB = (byId(wa.id).scanPages || []).map(x => x.kind + (x.primary ? '*' : '')).join();
    const vdocs = (byId(wa.id).docs || []).filter(d => d.type === 'visa');
    r.workB = vdocs.map(d => String(d.workAllowed)).sort().join();   // the licence replaced the first visa (owner, 2026-12-17): one left, not a work permit
    r.dobB = byId(wa.id).docDob;   // the passport's birth date kept: the licence's fills only an empty one
    // (c) a worker whose passport is another: the visa's number differs — it replaces the worker's, framed "check", a toast (owner, 2026-12-17)
    const wc = {id: 'wvisa' + Date.now(), name: 'Other Passport', docType: 'passport', docGiven: 'OTHER', docSurname: 'PASSPORT', docId: 'X0000000', clientIds: [], schedule: []};
    workers.push(wc); render();
    openEditWorker(workers.length - 1); await T.until(() => document.querySelector('#workerModal [data-testid="worker-editor"]'), 5000);
    toasts.length = 0;
    await noKept();
    r.kindsC = await scan(rescanFromWorkerModal(), [b], 0);
    r.formC = [T.val('wGiven'), T.val('wDocId'), T.scan('wDocId')].join('|');
    r.toastC = await T.until(() => toasts.some(t => /4628\/90479/.test(t) && /X0000000/.test(t)), 5000);
    closeModal('workerOverlay'); window.__aiRescannedWorkerId = null; window.__aiScanImage = null; window.__aiPacketOtherPages = [];
    // (e) a new scan of a visa alone whose passport number is a worker's (written otherwise: 4628/90479 = 462890479):
    // that worker opens (owner, 2026-12-17: a visa is an identity document too)
    toasts.length = 0;
    await noKept();
    r.kindsE = await scan(startNewScan(), [b], 0);
    r.dupE = toasts.some(t => /Existing worker found/.test(t)) && T.val('wGiven') === 'YONAS' && T.val('wDocId') === '462890479' && window.__aiRescannedWorkerId === wa.id;
    closeModal('workerOverlay'); window.__aiRescannedWorkerId = null; window.__aiScanImage = null; window.__aiPacketOtherPages = [];
    // (d) a new worker from a visa alone: its names, passport number as printed, birth date, sex; its valid-until date
    // the document's expiry; a foreign worker: single and Maccabi; the visa its document; the full document sent
    await noKept();
    r.kindsD = await scan(startNewScan(), [b], 0);
    r.formD = [T.val('wGiven'), T.val('wSurname'), T.val('wDocId'), T.val('wDocExpiry'), T.val('wDob'),
      (document.getElementById('wSex') || {dataset: {}}).dataset.value, (document.getElementById('wHealthFund') || {dataset: {}}).dataset.value].join('|');
    await saveWorker({auto: true});
    await T.until(() => !document.getElementById('workerOverlay').classList.contains('open'), 15000);
    const wd = workers.find(x => x.docGiven === 'NEWVISA');
    r.savedD = !!wd && await T.until(() => visaDoc(byId(wd.id)), 20000);
    const dd = wd ? visaDoc(byId(wd.id)) || {} : {};
    r.recD = wd ? [wd.docType, wd.docId, wd.docExpiry, wd.healthFund, wd.maritalStatus, dd.expiry].join('|') : '';
    // (f) the passport scanned later: its own expiry replaces the visa's
    if (wd) {
      window.__aiRescanWorkerId = wd.id;
      openWorkerModalFromScan({type: 'passport', given: 'NEWVISA', surname: 'ONLY', passportNo: '777712345', expiry: '01/01/2033'});
      await T.until(() => document.getElementById('workerOverlay').classList.contains('open') && T.val('wGiven') === 'NEWVISA', 5000);
      r.expF = T.val('wDocExpiry');
      closeModal('workerOverlay'); window.__aiRescannedWorkerId = null; window.__aiRescanWorkerId = null;
    }
    seen.disconnect();
    await ManagerBridge.deleteWorkers([wa.id, wc.id, ...(wd ? [wd.id] : [])]);
    return r;
  }, [JPG, JPG2]);
  const vc = n => visaCalls.filter(c => c === n).length;
  ok(visa.kindsA === 'passport,visa' && visa.formA === 'YONAS|TESFAY|462890479|' && visa.packet === 'visa:visa' && visa.savedA
    && visa.docA === 'visa|2027-12-30|Visa YONAS TESFAY.pdf|application/pdf|true' && visa.pagesA === 'passport*' && visa.cardA,
    'scan visa: with the passport of a new worker — the passport the primary, the visa (typed Visa) its document of type visa, its expiry the valid-until date, on the card ' + JSON.stringify(visa));
  ok(visa.kindsB === 'visa' && visa.formB === 'YONAS|TESFAY|462890479|' && visa.savedB && visa.sameB && visa.pagesB === 'passport*'
    && visa.toastB && visa.workB === 'false' && visa.dobB === '01/02/1990',
    'scan visa: alone on Rescan of an existing worker — no "no document", the visa document added, the worker\'s names, number, birth date and pages as they were; a document that is no work permit said in a toast and kept on its document (workAllowed: false) ' + JSON.stringify(visa));
  ok(visa.expA === '01/02/2031', 'scan visa: with a passport the document\'s expiry is the passport\'s, the visa only its own document ' + JSON.stringify(visa));
  ok(visa.kindsE === 'visa' && visa.dupE, 'scan visa: a new scan of a visa alone whose passport number is a worker\'s (as letters and digits) opens that worker ' + JSON.stringify(visa));
  ok(visa.kindsD === 'visa' && visa.formD === 'NEWVISA|ONLY|7777/12345|15/03/2028|07/08/1992|F|Maccabi' && visa.savedD
    && visa.recD === 'passport|7777/12345|15/03/2028|Maccabi|marital_single|2028-03-15' && visa.expF === '01/01/2033',
    'scan visa: a new worker from a visa alone — names, passport number as printed, birth date and sex from the visa, its valid-until date the document\'s expiry, Maccabi and single, the visa its document; a passport scanned later puts its own expiry ' + JSON.stringify(visa));
  ok(visa.formC === 'OTHER|4628/90479|check' && visa.toastC,
    'scan visa: a visa whose passport number is not the worker\'s — the visa\'s number replaces the worker\'s, framed "check", a toast ' + JSON.stringify(visa));
  // the training (docs/scan.md → Training examples): every visa page's example carries its copy (KEEP_ALL — not one in
  // five), Haiku's untouched Visa too; the full documents carry the visa's read, each page's read and what its
  // document was saved with — the passport's with its pages, the visa alone's with the visa's only
  const vex = visaFeedback.filter(b => b.action === 'add').flatMap(b => b.examples || []).filter(e => e.doctypeFixed === 'visa');
  const vdoc = visaFeedback.filter(b => b.action === 'document');
  ok(vex.length === 5 && vex.every(e => !!e.pageImage) && vex.filter(e => e.doctypeModel === 'visa' && e.keep === true && !e.doctypeConfirmed).length === 4,
    'scan visa, training: every visa page sends its type with a copy of the page — a changed one, and each of Haiku\'s untouched Visas (keep, not one in five) ' + JSON.stringify(vex.map(e => ({m: e.doctypeModel, keep: e.keep, copy: !!e.pageImage, c: e.doctypeConfirmed}))));
  const d1 = vdoc[0] || {}, d2 = vdoc[1] || {};
  const d3 = vdoc[2] || {};
  ok(vdoc.length === 3 && (d3.pages || []).map(x => x.doctype + (x.primary ? '*' : '')).join() === 'visa' && (d3.saved || {}).docId === '7777/12345' && (d3.visaSaved || {}).expiry === '2028-03-15',
    'scan visa, training: a new worker made from a visa alone sends its full document too ' + JSON.stringify(vdoc.map(d => ({pages: (d.pages || []).map(x => x.doctype), saved: d.saved && d.saved.docId}))));
  ok(vdoc.length >= 2 && d1.pages.map(x => x.doctype + (x.primary ? '*' : '')).join() === 'passport*,visa' && d1.visa.visaNo === '366-0000000-25'
    && d1.visaReads.length === 1 && d1.visaSaved.expiry === '2027-12-30' && !('workAllowed' in d1.visaSaved)
    && d2.pages.map(x => x.doctype + (x.primary ? '*' : '')).join() === 'visa' && d2.visa.workAllowed === false && d2.visaSaved.workAllowed === false
    && JSON.stringify(d2.read) === '{}' && d2.saved.docId === '462890479',
    'scan visa, training: the full document carries the visa pages, the visa\'s read and each page\'s, and its document\'s expiry and workAllowed — with the passport, and for a visa alone ' + JSON.stringify(vdoc.map(d => ({pages: (d.pages || []).map(x => x.doctype), visa: d.visa, saved: d.visaSaved}))));
  ok(vc('aiReadVisa') === 5 && vc('aiReadDoc') === 1,
    'scan visa: each visa page read by aiReadVisa, never as an ID card or passport (one full read: the passport) ' + JSON.stringify({aiReadVisa: vc('aiReadVisa'), aiReadDoc: vc('aiReadDoc')}));
  await p.unroute(/cloudfunctions\.net\/scan_feedback$/); await p.unroute(/cloudfunctions\.net\/ai_read$/);
  // A scanned visa that could not be saved marks the worker until a visa document is added.
  const vfail = await p.evaluate(() => {
    const w = workers[1]; w.visaUploadFailed = true;
    const n = workerNotices(w).find(x => x.title === 'Visa not saved');
    const r = {notice: !!n && n.lvl === 'red' && !!n.act, bar: workerBarColor(w, workerNotices(w))};
    ManagerBridge.addDocs(w.id, [{id: 'dv1', type: 'visa', name: 'v.pdf', fileId: 'f', mediaType: 'application/pdf', uploadedAt: new Date().toISOString(), expiry: '2030-01-01'}]);
    r.cleared = !w.visaUploadFailed && !workerNotices(w).some(x => x.title === 'Visa not saved');
    w.docs = (w.docs || []).filter(d => d.id !== 'dv1'); render();
    return r;
  });
  ok(vfail.notice && vfail.bar === 'var(--bad)' && vfail.cleared, 'scan visa not saved: a red notice on the worker until a visa document is added ' + JSON.stringify(vfail));
  // Field search: the card's missing rows and the modal's marked fields search the saved scan
  // real pictures: this worker signs later on, and a signed Form 101 is never built without a page it cannot place
  const fsSide = await putSidecar({workerId:'w1', scanB64:JPG, scanMediaType:'image/jpeg', sigPng:null, extraPages:[{b64:JPG2, mediaType:'image/jpeg'}]});
  const fs = await p.evaluate(async ({jpg, jpg2, sideId}) => {
    const a = {id: sideId};
    const w = workers[0]; w.assetsFileId = a.id; w.docType = 'israeli_id'; w.city = ''; w.address = '';
    openWorkerCard(0);
    const rowsBefore = ['city','address'].map(k => !!document.getElementById('cardMiss_'+k));
    document.getElementById('cardMiss_city').click();
    await T.until(() => w.city && !document.getElementById('cardMiss_city'));
    const r = {rowsBefore, city: w.city, cityRowGone: !document.getElementById('cardMiss_city'), addrRow: !!document.getElementById('cardMiss_address')};
    closeModal('workerCardOverlay');
    openEditWorker(0); await T.until(() => T.scan('wAddress'), 3000);
    r.marked = T.scan('wAddress') === 'missing' && !T.scan('wCity');
    document.getElementById('wAddress').click();
    await T.until(() => T.hint('address'));
    r.hint = !!T.hint('address') && T.val('wAddress') === '';
    T.fill('wAddress', 'Typed'); await T.until(() => !T.scan('wAddress') && !T.hint('address'), 3000);
    r.cleared = !T.scan('wAddress') && !T.hint('address');
    closeModal('workerOverlay');
    return r;
  }, {jpg: JPG, jpg2: JPG2, sideId: fsSide.id});
  await p.setViewportSize({width:420, height:900});
  // the screenshots wait for what they show: the card with its missing rows, the worker window with its fields
  const cardShown = () => document.getElementById('workerCardOverlay').classList.contains('open') && !!document.getElementById('cardMiss_address');
  const editorShown = () => document.getElementById('workerOverlay').classList.contains('open') && !!document.getElementById('wAddress');
  await p.evaluate(() => { workers[0].city=''; workers[0].address=''; openWorkerCard(0); });
  await waitFor(p, cardShown, 5000);
  await p.screenshot({path: SP + '/shot_card.png'});
  await p.evaluate(() => { closeModal('workerCardOverlay'); openEditWorker(0); document.getElementById('wAddress').scrollIntoView({block:'center'}); });
  await waitFor(p, editorShown, 5000);
  await p.screenshot({path: SP + '/shot_modal.png'});
  await p.evaluate(() => closeModal('workerOverlay'));
  await p.setViewportSize({width:1280, height:720});
  await p.evaluate(() => openWorkerCard(0)); await waitFor(p, cardShown, 5000);
  await p.screenshot({path: SP + '/shot_card_1280.png'});
  await p.evaluate(() => { closeModal('workerCardOverlay'); openEditWorker(0); }); await waitFor(p, editorShown, 5000);
  await p.screenshot({path: SP + '/shot_modal_1280.png'});
  await p.evaluate(() => closeModal('workerOverlay')); await waitFor(p, () => !document.querySelector('.overlay.open'), 3000);
  ok(fs.rowsBefore.every(Boolean) && fs.city === 'חיפה' && fs.cityRowGone && fs.addrRow, 'card: tapping a missing row finds the city in the saved scan and saves it ' + JSON.stringify(fs));
  ok(fs.marked && fs.hint && fs.cleared, 'modal: empty scan field marked; not found shows a hint; typing clears the mark');
  // A field whose zoomed re-read disagreed is framed "check this" until edited
  const uc = await p.evaluate(() => {
    window.__aiRescanWorkerId = workers[1].id;
    openWorkerModalFromScan({type:'israeli_id', given:'Avi', city:'חיפה', __uncertain:['city']}, [{type:'israeli_id', given:'Avi', city:'חיפה', __uncertain:['city']}]);
    const r = {marked: T.scan('wCity') === 'check' && !!T.hint('city'), given: T.scan('wGiven') === 'check'};
    T.fill('wCity', 'Haifa');
    return T.until(() => !T.scan('wCity') && !T.hint('city'), 3000).then(() => {
      r.cleared = !T.scan('wCity') && !T.hint('city');
      closeModal('workerOverlay'); window.__aiRescannedWorkerId = null;
      return r;
    });
  });
  ok(uc.marked && !uc.given && uc.cleared, 'modal: a field the two scan reads disagree on is marked "check" until edited');
  // Second pass right after a scan: empty fields are searched for on their own
  await srv('/aicalls');
  const af = await p.evaluate(async () => {
    window.__aiRescanWorkerId = null;
    window.__aiScanImage = {b64:'FRONT', mediaType:'image/jpeg'}; window.__aiPacketOtherPages = [{b64:'SEF', mediaType:'image/jpeg'}];
    openWorkerModalFromScan({type:'israeli_id', given:'Neo', surname:'Test', dob:'01/01/1990', sex:'M'});
    await T.until(() => T.val('wCity') && T.hint('address'));
    const r = {city: T.val('wCity'), addrHint: !!T.hint('address'), given: T.val('wGiven')};
    closeModal('workerOverlay'); window.__aiScanImage = null; window.__aiPacketOtherPages = [];
    return r;
  });
  ok(af.city === 'חיפה' && af.addrHint && af.given === 'Neo', 'after a scan, empty fields are searched automatically (city found, street not found → hint)');
  const calls = await srv('/aicalls');
  ok(calls.filter(c => c.includes('city')).length === 1 && calls.some(c => c.includes('city') && c.includes('address') && c.includes('houseNumber')), 'the empty fields go in ONE AI search ('+JSON.stringify(calls)+')');
  // A field search always ends (owner, 2026-10-25: it hung on "searching"): a search that does not answer in its
  // time, or that fails, gives the field back to be searched again, with a note — in the worker window and on the card.
  const fh = await p.evaluate(async () => {
    const keep = {...SCAN_FIND_MS}; SCAN_FIND_MS.find = 400;
    const orig = window.fetch, toastEl = document.getElementById('toast'), notes = [];
    const seen = new MutationObserver(() => { const t = toastEl.textContent; if(t && notes[notes.length - 1] !== t) notes.push(t); });
    seen.observe(toastEl, {childList: true, subtree: true, characterData: true});
    let mode = 'hang';
    window.fetch = function(url, opts){
      if (typeof url === 'string' && url.startsWith('api://') && /"aiFindField"/.test(String(opts && opts.body)))
        return mode === 'hang' ? new Promise(() => {}) : Promise.resolve(new Response(JSON.stringify({error: 'AI overloaded'}), {headers: {'Content-Type': 'application/json'}}));
      return orig.apply(this, arguments);
    };
    const r = {};
    try {
      workers[0].address = ''; workers[0].city = '';
      openEditWorker(0); await T.until(() => T.scan('wAddress'), 3000);
      r.marked = T.scan('wAddress') === 'missing';
      // busy only until the search's 400 ms run out: looked for within that time
      document.getElementById('wAddress').click(); await T.until(() => T.scan('wAddress') === 'busy', 350);
      r.busy = T.scan('wAddress') === 'busy';
      r.ended = await T.until(() => T.scan('wAddress') === 'missing', 3000);
      r.timeNote = notes.some(t => /did not answer/.test(t));
      mode = 'error';
      document.getElementById('wAddress').click();
      r.errEnded = await T.until(() => notes.some(t => /AI overloaded/.test(t)), 3000) && T.scan('wAddress') === 'missing';
      closeModal('workerOverlay'); await T.tick(100);  // kept: the closed window settles (nothing to read)
      mode = 'hang';
      openWorkerCard(0); await T.until(() => document.getElementById('cardMiss_address'), 3000);
      document.getElementById('cardMiss_address').click(); await T.until(() => document.querySelector('#cardMiss_address .animate-spin'), 350);
      r.rowBusy = !!document.querySelector('#cardMiss_address .animate-spin');
      r.rowEnded = await T.until(() => { const el = document.getElementById('cardMiss_address'); return !!el && el.getAttribute('role') === 'button' && !el.querySelector('.animate-spin'); }, 3000);
      closeModal('workerCardOverlay');
    } finally { window.fetch = orig; Object.assign(SCAN_FIND_MS, keep); seen.disconnect(); }
    return r;
  });
  ok(fh.marked && fh.busy && fh.ended && fh.timeNote && fh.errEnded && fh.rowBusy && fh.rowEnded,
    'field search: a search with no answer in its time, or a failed one, ends — the field (and the card\'s row) can be searched again, with a note ' + JSON.stringify(fh));
  // Documents: a newer visa (work permit) replaces the older one — its expiry no longer warns; a contract has no expiry,
  // so an old contract entry's `expiry` (from before 2026-10-25) is never a document reminder.
  const dx = await p.evaluate(() => {
    const w = workers[1], keepDocs = w.docs;
    const day = n => { const d = new Date(); d.setDate(d.getDate() + n); return localYMD(d); };
    w.docs = [{id: 'dx1', type: 'visa', name: 'old.pdf', fileId: 'f1', url: 'u', mediaType: 'application/pdf', uploadedAt: '2026-01-01T00:00:00.000Z', expiry: day(-5)},
      {id: 'dx2', type: 'other', name: 'note.pdf', fileId: 'f2', url: 'u', mediaType: 'application/pdf', uploadedAt: '2026-01-01T00:00:00.000Z', expiry: day(-3)},
      {id: 'dx4', type: 'contract', name: 'c.pdf', fileId: 'f4', url: 'u', mediaType: 'application/pdf', uploadedAt: '2026-01-01T00:00:00.000Z', expiry: day(-4)}];
    const expired = () => workerNotices(w).filter(n => n.icon === 'ti-id-badge-2' && /expired/.test(n.word)).map(n => n.title);
    const r = {before: expired().join()};
    ManagerBridge.addDocs(w.id, [{id: 'dx3', type: 'visa', name: 'new.pdf', fileId: 'f3', url: 'u', mediaType: 'application/pdf', uploadedAt: new Date().toISOString(), expiry: day(300)}]);
    r.after = expired().join();
    r.level = workerDocStatus(w).level;
    // the older visa's entry is gone (its file deleted), the other document and the contract stay (owner, 2026-12-17)
    r.kept = w.docs.map(d => d.id).join();
    w.docs = keepDocs; render();
    return r;
  });
  ok(dx.before === 'Visa,Other' && dx.after === 'Other' && dx.level === 'error' && dx.kept === 'dx2,dx4,dx3',
    'documents: a new visa uploaded replaces the old one — the old one\'s expiry no longer warns; another document still does; a contract\'s old expiry never warns ' + JSON.stringify(dx));
  // The contract term (owner, 2026-10-25): a contract has no end date; the worker's term option (months, warn ahead)
  // counts from the latest contract's date — a new contract restarts it — or from the start date with no contract.
  const ct0 = await p.evaluate(() => {
    const w = workers[1]; window.__termKeep = JSON.stringify(w);
    const d = new Date(); d.setMonth(d.getMonth() - 14);
    Object.assign(w, {status: 'active', expiryEnabled: true, expiryMonths: 12, expiryWarnMonths: 1, startDate: localYMD(d), docs: []});
    document.querySelectorAll('.overlay.open').forEach(o => closeModal(o.id)); switchTab('workers'); render();
    const ex = workerExpiryStatus(w);
    openWorkerCard(1);
    return {level: ex && ex.level, notice: workerNotices(w).filter(n => n.icon === 'ti-file-certificate').map(n => n.title + ':' + (n.act || {}).label).join()};
  });
  await p.waitForSelector('#workerCardModal [data-testid="worker-card"]');
  ct0.card = await p.evaluate(() => /Contract\s*Expired —/.test(document.querySelector('#workerCardModal [data-testid="worker-card"]').innerText));
  await p.click('#workerCardModal [data-testid="card-docs-add"]');
  await p.waitForSelector('#workerDocModal [data-testid="doc-upload"]');
  const ctToday = await p.evaluate(() => { const d = new Date(); window.__ctYmd = localYMD(d); return String(d.getDate()).padStart(2, '0') + '/' + String(d.getMonth() + 1).padStart(2, '0') + '/' + d.getFullYear(); });
  ct0.label = await p.evaluate(() => document.getElementById('wdContractDate').closest('.grid').innerText);
  ct0.shown = await p.evaluate(() => document.getElementById('wdContractDate').innerText.trim());
  ct0.noExpiry = await p.evaluate(() => !document.getElementById('wdExpiry'));
  await p.setInputFiles('#wdFiles', {name: 'new-contract.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4\n%%EOF\n')});
  await p.click('#wdSubmit');
  ct0.saved = await waitFor(p, () => (workers[1].docs || []).some(d => d.type === 'contract' && d.contractDate === window.__ctYmd && !d.expiry) && !document.getElementById('workerDocOverlay').classList.contains('open'), 20000);
  await p.waitForSelector('#workerCardModal [data-testid="worker-doc"]', {timeout: 10000}).catch(() => {});
  const ct1 = await p.evaluate(want => {
    const w = workers[1], card = document.querySelector('#workerCardModal [data-testid="worker-card"]');
    const r = {status: workerExpiryStatus(w), cardTerm: !!card && /Contract\s*(Expired|Expiring soon) —/.test(card.innerText),
      docRow: [...document.querySelectorAll('#workerCardModal [data-testid="worker-doc"]')].map(x => x.innerText).join('|').includes('Contract date ' + want),
      notices: workerNotices(w).filter(n => n.icon === 'ti-file-certificate' || n.icon === 'ti-id-badge-2').length};
    const day = n => { const d = new Date(); d.setDate(d.getDate() + n); return localYMD(d); };
    window.__ctReal = (w.docs || []).filter(d => d.type === 'contract');  // the contract added above: the adds below replace it
    const add = (id, at, more) => ManagerBridge.addDocs(w.id, [{id, type: 'contract', name: 'c.pdf', fileId: 'f', url: 'u', mediaType: 'application/pdf', uploadedAt: at, ...more}]);
    // an old entry with an expiry (before contracts lost theirs): the term counts from its upload, it is no document reminder
    add('cold', new Date(Date.now() + 1000).toISOString(), {expiry: day(-5)});
    r.oldExpiry = workerExpiryStatus(w); r.oldNotes = workerDocExpiries(w).length;
    // a contract dated 11.5 months ago, warn 1 month ahead: the term ends in about two weeks — warning
    add('c350', '2999-01-01T00:00:00.000Z', {contractDate: day(-350)}); const s = workerExpiryStatus(w);
    const want350 = new Date(day(-350) + 'T00:00:00'); want350.setMonth(want350.getMonth() + 12);
    r.warn = !!s && s.level === 'warning' && localYMD(s.deadline) === localYMD(want350);
    r.notice = workerNotices(w).filter(n => n.icon === 'ti-file-certificate').map(n => n.title + ':' + (n.act || {}).label).join();
    add('c400', '2999-01-02T00:00:00.000Z', {contractDate: day(-400)}); const so = workerExpiryStatus(w); r.over = so && so.level;
    // a signed contract counts from its signing day
    const keepSign = w.signDate, sd = new Date(day(-400) + 'T00:00:00');
    w.signDate = String(sd.getDate()).padStart(2, '0') + '/' + String(sd.getMonth() + 1).padStart(2, '0') + '/' + sd.getFullYear();
    add('csig', '2999-01-03T00:00:00.000Z', {signed: true}); const ss = workerExpiryStatus(w); r.signedOver = ss && ss.level;
    w.signDate = keepSign;
    // the term option off: no warning whatever the contract
    w.expiryEnabled = false; r.off = workerExpiryStatus(w);
    return r;
  }, ctToday);
  // The worker window's contract-expiry section says where the term counts from.
  const ct3 = await p.evaluate(async () => {
    const w = workers[1];
    w.docs = [...(w.docs || []).filter(d => d.type !== 'contract'), ...window.__ctReal]; w.expiryEnabled = true;
    document.querySelectorAll('.overlay.open').forEach(o => closeModal(o.id)); openEditWorker(1);
    await T.until(() => !!document.querySelector('#workerModal [data-testid="editor-expiry-btn"]'), 5000);
    const btn = document.querySelector('#workerModal [data-testid="editor-expiry-btn"]');
    if (btn.getAttribute('aria-expanded') !== 'true') btn.click();
    await T.until(() => /Counted from/.test(btn.parentElement.textContent), 3000);
    const t = btn.parentElement.textContent;
    closeModal('workerOverlay');
    return t;
  });
  // A fresh window: today as the contract date; its picker shows the month and the year as fields, above the window.
  await p.evaluate(() => { document.querySelectorAll('.overlay.open').forEach(o => closeModal(o.id)); ManagerBridge.openDocUpload(workers[1].id); });
  await p.waitForSelector('#workerDocModal [data-testid="doc-upload"]');
  const ct2 = await p.evaluate(() => ({date: document.getElementById('wdContractDate').innerText.trim(), type: document.getElementById('wdType').innerText.trim()}));
  const ctY = new Date().getFullYear() - 1;
  await p.click('#wdContractDate');
  await p.waitForSelector('[data-slot="popover-content"] select.rdp-years_dropdown');
  // the popover is placed a frame after it is drawn (Radix's popper measures first): polled until it stands where it opens
  ct2.onTop = await p.evaluate(() => T.until(() => T.onTop('[data-slot="popover-content"]'), 3000));
  await p.selectOption('[data-slot="popover-content"] select.rdp-years_dropdown', String(ctY));
  await p.click('[data-slot="popover-content"] button:text-is("15")');
  await waitFor(p, () => !document.querySelector('[data-slot="popover-content"]'), 3000);
  ct2.picked = await p.evaluate(() => document.getElementById('wdContractDate').innerText.trim());
  ct2.pickedWant = '15/' + ctToday.slice(3, 5) + '/' + ctY;
  await p.evaluate(() => { closeModal('workerDocOverlay'); const w = workers[1], k = JSON.parse(window.__termKeep); Object.keys(w).forEach(x => delete w[x]); Object.assign(w, k); render(); autoSave(); });
  ok(ct0.level === 'overdue' && ct0.notice === 'Contract ended:Extend' && ct0.card && /Contract date/.test(ct0.label) && !/optional/i.test(ct0.label) && ct0.shown === ctToday && ct0.noExpiry && ct0.saved
    && ct1.status === null && !ct1.cardTerm && ct1.docRow && ct1.notices === 0 && ct1.oldExpiry === null && ct1.oldNotes === 0
    && ct1.warn && ct1.notice === 'Contract ending:Extend' && ct1.over === 'overdue' && ct1.signedOver === 'overdue' && ct1.off === null
    && ct3.includes('Counted from the latest contract (' + ctToday + ')')
    && ct2.date === ctToday && ct2.type === 'Contract' && ct2.onTop && ct2.picked === ct2.pickedWant,
    'contract term: counted from the latest contract (Add document\'s Contract date, today by default; a signed one\'s signing day; an old one\'s upload), else the start date — '
    + 'a new contract ends the overdue warning, 11.5 months into a 12-month term warns, the option off never warns; the window opens with today again ' + JSON.stringify({ct0, ct1, ct2, ct3, ctToday}));
  // A visa warns two months ahead (WORKER_DOC_WARN_DAYS: 60 days — owner, 2026-12-17): 59 days left warns, 61 not yet,
  // a day past is expired; only the latest visa upload counts, and the bell lists it as Visa expiring
  const visaWarn = await p.evaluate(() => {
    const day = n => { const d = new Date(); d.setDate(d.getDate() + n); return localYMD(d); };
    const lv = (...docs) => workerDocExpiries({docs}).map(x => x.doc.id + ':' + x.level).join() || 'none';
    const v = (id, n, at) => ({id, type: 'visa', name: 'v.pdf', fileId: 'f' + id, uploadedAt: at || '2026-01-01T00:00:00Z', expiry: day(n)});
    return {d59: lv(v('a', 59)), d61: lv(v('a', 61)), past: lv(v('a', -1)),
      newer: lv(v('old', 10), v('new', 300, '2026-06-01T00:00:00Z'))};
  });
  ok(visaWarn.d59 === 'a:warn' && visaWarn.d61 === 'none' && visaWarn.past === 'a:error' && visaWarn.newer === 'none',
    'visa reminder: two months (60 days) ahead it warns, a day past it is expired; a newer visa ends the older one\'s warning ' + JSON.stringify(visaWarn));
  // A worker whose only missing document is the signature: its notice's action opens the worker card with Documents to sign, not the camera.
  const so = await p.evaluate(async () => {
    const w = workers[1], keep = JSON.stringify(w);
    // from data (documents plan N4): the ID card and its ספח stored, no signature
    Object.assign(w, {docId: w.docId || '123456782', scanPages: [{fileId: 'tenants/tenant-one/workers/' + w.id + '/pages/p.jpg', kind: 'id_front', primary: true},
      {fileId: 'tenants/tenant-one/workers/' + w.id + '/pages/s.jpg', kind: 'sefach'}], sigFileId: '', docFileId: '', assetsFileId: ''});
    const n = workerNotices(w).find(x => x.title === 'Missing documents');
    const r = {detail: n && n.detail, label: n && n.act && n.act.label};
    if (n && n.act) { n.act.fn(); await T.until(() => document.getElementById('workerOverlay').classList.contains('open'), 3000); }
    r.window = document.getElementById('workerOverlay').classList.contains('open');
    r.noScanner = !document.querySelector('[data-testid="scanner"]');
    closeModal('workerOverlay'); await T.tick(100);  // kept: the closed window settles before the worker is put back (nothing to read)
    workers[workers.indexOf(w)] = JSON.parse(keep); render();
    return r;
  });
  ok(so.detail === 'signature' && so.label === 'Sign' && so.window && so.noScanner,
    'notices: only the signature missing — Sign opens the worker window, not the scanner ' + JSON.stringify(so));
  // The worker window's Documents section (docs/workers.md → Documents): the ID / Passport line shows only the ID's own
  // problems (red expired, amber missing or expiring, Upload for any of them — a 2-digit year counts too);
  // the Form 101 line its own, from data (Sign when only the signature is missing; nothing stored yet); every file of a
  // multi-file document warns; the document lines page by 10.
  const dsx = await p.evaluate(async () => {
    const i = 1, w = workers[i]; window.__dsKeep = JSON.stringify(w);
    const day = n => { const d = new Date(); d.setDate(d.getDate() + n); return localYMD(d); };
    const dmy = n => { const d = new Date(); d.setDate(d.getDate() + n); return String(d.getDate()).padStart(2, '0') + '/' + String(d.getMonth() + 1).padStart(2, '0') + '/' + d.getFullYear(); };
    const P = 'tenants/tenant-one/workers/' + w.id + '/';
    const full = {docId: w.docId || '123456782', scanPages: [{fileId: P + 'pages/p.jpg', kind: 'id_front', primary: true}, {fileId: P + 'pages/s.jpg', kind: 'sefach'}],
      sigFileId: P + 'signature/s.png', docFileId: '', assetsFileId: '', docType: 'israeli_id', docExpiry: '', docs: []};
    const row = k => document.querySelector(`#workerModal [data-testid="editor-doc"][data-doc="${k}"]`);
    const look = async more => {
      document.querySelectorAll('.overlay.open').forEach(o => closeModal(o.id)); await T.tick(80);  // kept: the closed window settles (nothing to read)
      Object.assign(w, JSON.parse(window.__dsKeep), full, more); openEditWorker(i);
      await T.until(() => !!row('id'), 5000);
      const id = row('id'), f = row('form101');
      return id.dataset.color + (id.querySelector('[data-testid="editor-doc-upload"]') ? '+upload' : '') + ' / ' + f.dataset.color + (f.querySelector('[data-testid="editor-doc-sign"]') ? '+sign' : '');
    };
    const r = {};
    r.ok = await look({});
    r.expired = await look({docExpiry: dmy(-3)});
    r.expiring = await look({docExpiry: dmy(20)});
    r.twoDigit = await look({docExpiry: dmy(-3).slice(0, 6) + dmy(-3).slice(8)});
    r.isoShort = parseDocDate('2027-2-1') && localYMD(parseDocDate('2027-2-1'));
    r.sig = await look({sigFileId: ''});
    r.noSefach = await look({scanPages: full.scanPages.slice(0, 1)});
    r.noF101 = await look({scanPages: [], sigFileId: '', docUrl: '', docFileId: '', signedAt: ''});
    const at = new Date().toISOString();
    const visa = id => ({id, type: 'visa', name: id + '.jpg', fileId: 'f', url: 'u', mediaType: 'image/jpeg', uploadedAt: at, expiry: day(-2)});
    await look({docs: [visa('vfront'), visa('vback')]});
    r.map = Object.keys(workerDocExpiryMap(w)).sort().join();
    r.renews = document.querySelectorAll('#workerModal [data-testid="editor-doc-renew"]').length;
    const other = n => ({id: 'o' + n, type: 'other', name: 'o' + n + '.pdf', fileId: 'f', url: 'u', mediaType: 'application/pdf', uploadedAt: at, expiry: ''});
    await look({docs: Array.from({length: 13}, (_, n) => other(n))});
    r.paged = document.querySelectorAll('#workerModal [data-testid="editor-doc"]').length - 2;
    r.more = !!document.querySelector('#workerModal [data-sec="documents"] [data-slot="paged-more"]');
    document.querySelectorAll('.overlay.open').forEach(o => closeModal(o.id));
    const k = JSON.parse(window.__dsKeep); Object.keys(w).forEach(x => delete w[x]); Object.assign(w, k); render();
    return r;
  });
  const OK = 'var(--ok)', WARN = 'var(--warn)', BAD = 'var(--bad)';
  ok(dsx.ok === OK + ' / ' + OK && dsx.expired === BAD + '+upload / ' + OK && dsx.expiring === WARN + '+upload / ' + OK && dsx.twoDigit === BAD + '+upload / ' + OK
    && dsx.isoShort === '2027-02-01' && dsx.sig === OK + ' / ' + WARN + '+sign' && dsx.noSefach === WARN + '+upload / ' + OK && dsx.noF101 === WARN + '+upload / ' + WARN
    && dsx.map === 'vback,vfront' && dsx.renews === 2 && dsx.paged === 10 && dsx.more,
    'worker window → Documents: the ID line red / amber with Upload for its own expiry or gap (a 2-digit year read; the ספח from the stored pages), the Form 101 line amber with Sign for the signature (from data), amber with nothing stored, '
    + 'both files of a visa warn with Renew, the lines page by 10 ' + JSON.stringify(dsx));
  // Renew opens Add document on the row's type; an upload from the worker window goes back to it (no card over it),
  // its new document listed at once.
  await p.evaluate(async () => {
    const w = workers[1], at = new Date(Date.now() - 864e5).toISOString(), d = new Date(); d.setDate(d.getDate() - 2);
    w.docs = [{id: 'vren', type: 'visa', name: 'old.jpg', fileId: 'f', url: 'u', mediaType: 'image/jpeg', uploadedAt: at, expiry: localYMD(d)}]; render();
    document.querySelectorAll('.overlay.open').forEach(o => closeModal(o.id)); openEditWorker(1);
    await T.until(() => !!document.querySelector('#workerModal [data-testid="editor-doc-renew"]'), 5000);
    document.querySelector('#workerModal [data-testid="editor-doc-renew"]').click();
  });
  await p.waitForSelector('#workerDocModal [data-testid="doc-upload"]');
  const rn = {type: await p.evaluate(() => document.getElementById('wdType').innerText.trim()), expiryField: await p.evaluate(() => !!document.getElementById('wdExpiry'))};
  await p.setInputFiles('#wdFiles', {name: 'visa-new.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4\n%%EOF\n')});
  await p.click('#wdSubmit');
  rn.saved = await waitFor(p, () => (workers[1].docs || []).some(d => d.type === 'visa' && d.name === 'visa-new.pdf') && !document.getElementById('workerDocOverlay').classList.contains('open'), 20000);
  // back in the worker window, the new visa listed in it
  await waitFor(p, () => document.getElementById('workerOverlay').classList.contains('open')
    && [...document.querySelectorAll('#workerModal [data-testid="editor-doc"]')].some(x => /visa-new\.pdf/.test(x.textContent) || x.dataset.doc && workers[1].docs.some(d => String(d.id) === x.dataset.doc && d.name === 'visa-new.pdf')), 5000);
  Object.assign(rn, await p.evaluate(() => ({editor: document.getElementById('workerOverlay').classList.contains('open'), card: document.getElementById('workerCardOverlay').classList.contains('open'),
    listed: [...document.querySelectorAll('#workerModal [data-testid="editor-doc"]')].some(x => /visa-new\.pdf/.test(x.textContent) || x.dataset.doc && workers[1].docs.some(d => String(d.id) === x.dataset.doc && d.name === 'visa-new.pdf')),
    renews: document.querySelectorAll('#workerModal [data-testid="editor-doc-renew"]').length})));
  // A partly failed upload retried (Upload again): every file of the window shares one upload time, so all count as the current document.
  await p.evaluate(() => {
    document.querySelectorAll('.overlay.open').forEach(o => closeModal(o.id));
    const B = ManagerBridge; window.__realUp = B.uploadWorkerFile; window.__upN = 0;
    B.uploadWorkerFile = (body, prog) => (++window.__upN === 2 ? Promise.resolve({error: 'test failure'}) : window.__realUp(body, prog));
    B.openDocUpload(workers[1].id, 'work_permit');
  });
  await p.waitForSelector('#workerDocModal [data-testid="doc-upload"]');
  rn.permitType = await p.evaluate(() => document.getElementById('wdType').innerText.trim());
  await p.setInputFiles('#wdFiles', [{name: 'wp-1.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4\n%%EOF\n')}, {name: 'wp-2.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4\n%%EOF\n')}]);
  await p.click('#wdSubmit');
  rn.partFail = await waitFor(p, () => /failed/.test(document.getElementById('wdStatus').textContent) && !document.getElementById('wdSubmit').disabled, 20000);
  await p.waitForSelector('#wdSubmit:not([disabled])', {timeout: 5000}).catch(() => {});
  await p.click('#wdSubmit');
  rn.retried = await waitFor(p, () => !document.getElementById('workerDocOverlay').classList.contains('open'), 20000);
  Object.assign(rn, await p.evaluate(() => {
    ManagerBridge.uploadWorkerFile = window.__realUp;
    const wp = (workers[1].docs || []).filter(d => d.type === 'work_permit');
    const r = {permits: wp.map(d => d.name).sort().join(), times: new Set(wp.map(d => d.uploadedAt)).size};
    document.querySelectorAll('.overlay.open').forEach(o => closeModal(o.id));
    const w = workers[1], k = JSON.parse(window.__dsKeep); Object.keys(w).forEach(x => delete w[x]); Object.assign(w, k); render(); autoSave();
    return r;
  }));
  ok(rn.type === 'Visa' && rn.expiryField && rn.saved && rn.editor && !rn.card && rn.listed && rn.renews === 0
    && rn.permitType === 'Work permit' && rn.partFail && rn.retried && rn.permits === 'wp-1.pdf,wp-2.pdf' && rn.times === 1,
    'Documents: Renew opens Add document on the row\'s type; an upload from the worker window goes back to it, the new visa listed and the old one no longer warning; '
    + 'a retried upload keeps one upload time ' + JSON.stringify(rn));
  // A login without Edit workers: no worker window from Schedule (double click) or the bridge, no Upload / Renew / Add document in the notices.
  const noEd = await p.evaluate(async () => {
    const keep = JSON.stringify(getSession()), s = JSON.parse(keep), w = workers[1], keepW = JSON.stringify(w);
    const d = new Date(); d.setDate(d.getDate() - 2);
    w.docs = [{id: 'vperm', type: 'visa', name: 'v.jpg', fileId: 'f', url: 'u', mediaType: 'image/jpeg', uploadedAt: new Date().toISOString(), expiry: localYMD(d)}];
    // Schedule lists only the workers with a shift this week: give this one a week of work (put back below)
    w.schedule = Array.from({length: 7}, () => ({type: 'work', start: '08:00', end: '16:00'})); render();
    const plateSel = `#scheduleRoot [data-testid="sched-worker"][data-id="${w.id}"] > [data-slot="plate"] > [role="button"]`;
    const opened = () => document.getElementById('workerOverlay').classList.contains('open');
    const dbl = async expectOpen => {
      document.querySelectorAll('.overlay.open').forEach(o => closeModal(o.id)); switchTab('schedule');
      await T.until(() => document.querySelector(plateSel), 3000);
      const pl = document.querySelector(plateSel);
      if (!pl) return 'no plate';
      pl.dispatchEvent(new MouseEvent('dblclick', {bubbles: true}));
      // the window awaited where it must open; where it must not, a fixed pause in which nothing may open
      if (expectOpen) await T.until(opened, 3000); else await T.tick(300);
      return opened();
    };
    const r = {adminDbl: await dbl(true)};
    saveSession(Object.assign({}, s, {role: 'staff', rights: ['today', 'schedule', 'workers', 'editSchedule']}));
    r.staffDbl = await dbl(false);
    document.querySelectorAll('.overlay.open').forEach(o => closeModal(o.id));
    ManagerBridge.editWorker(w.id); await T.tick(200);  // kept: a fixed pause in which no window may open
    r.bridge = document.getElementById('workerOverlay').classList.contains('open');
    r.acts = workerNotices(w).filter(n => n.icon === 'ti-id-badge-2').map(n => !!n.act).join();
    saveSession(JSON.parse(keep));
    r.adminActs = workerNotices(w).filter(n => n.icon === 'ti-id-badge-2').map(n => n.act && n.act.label).join();
    document.querySelectorAll('.overlay.open').forEach(o => closeModal(o.id));
    workers[workers.indexOf(w)] = JSON.parse(keepW); switchTab('workers'); render();
    return r;
  });
  ok(noEd.adminDbl === true && noEd.staffDbl === false && noEd.bridge === false && noEd.acts === 'false' && noEd.adminActs === 'Renew',
    'no Edit workers: Schedule\'s double click and the bridge open no worker window, the notices offer no Renew ' + JSON.stringify(noEd));
  // Every growing list pages by 10; the next 10 come only when the user scrolls to the end
  for (const [w, h] of [[1280, 800], [390, 800]]) {
    await p.setViewportSize({width:w, height:h});
    const pg = await p.evaluate(async () => {
      const real = workers.slice();
      // the 40 made-up workers live only in memory: an earlier step's save still waiting for its 800 ms (its
      // autoSave) would write them to the firm — the header's save state says when nothing is waiting any more
      const ind = () => document.querySelector('[data-testid="save-indicator"]');
      for (let i = 0; i < 300 && (!ind() || ind().classList.contains('saving')); i++) await new Promise(r => setTimeout(r, 100));
      const idle = !!ind() && !ind().classList.contains('saving');
      for (let i = 0; i < 40; i++) workers.push({id:'fake' + i, name:'Worker ' + i, colorIdx:i % 8, clientIds:[], schedule:DAYS.map(() => ({type:'work', start:'09:00', end:'17:00'}))});
      const out = {idle};
      const wait = ms => new Promise(r => setTimeout(r, ms));
      switchTab('workers');
      const until = async (fn, ms) => { const end = Date.now() + ms; while (Date.now() < end && !fn()) await wait(100); return !!fn(); };
      for (const view of ['cards', 'list']) {
        const btn = document.querySelector(`#workersRoot [data-testid="workers-view"] [aria-label="${view === 'cards' ? 'Cards' : 'List'}"]`);
        // the list view is a table on a computer, plates on a phone
        const sel = '#workersRoot [data-testid="worker-plate"], #workersRoot tbody tr';
        btn.click(); await until(() => btn.dataset.state === 'on' && document.querySelectorAll(sel).length > 0, 3000);
        const first = document.querySelectorAll(sel).length;
        // kept as a fixed pause: a window in which no more rows may come on their own (no pre-load)
        await wait(600);
        const stillFirst = document.querySelectorAll(sel).length;
        const pm = document.querySelector('#workersRoot [data-slot="paged-more"]');
        if (!pm) { out[view] = [first, stillFirst, -1, workers.length]; continue; }
        pm.scrollIntoView({block:'end'});
        window.dispatchEvent(new WheelEvent('wheel'));
        window.dispatchEvent(new Event('scroll'));
        await until(() => document.querySelectorAll(sel).length > stillFirst, 3000);
        out[view] = [first, stillFirst, document.querySelectorAll(sel).length];
      }
      switchTab('schedule'); render(); await until(() => document.querySelectorAll('#scheduleRoot [data-testid="sched-worker"]').length > 0, 3000);
      out.gantt = document.querySelectorAll('#scheduleRoot [data-testid="sched-worker"]').length;
      workers.length = 0; real.forEach(x => workers.push(x)); document.querySelector('#workersRoot [data-testid="workers-view"] [aria-label="Cards"]').click(); render();
      return out;
    });
    console.log('PAGING', w, JSON.stringify(pg));
    // the Workers list pages by 19 (owner, 2026-12-09), the other lists by 10
    ok(pg.idle, `workers at ${w}px: no save waiting before the made-up workers are added ` + JSON.stringify(pg));
    ok(pg.cards[0] === 19 && pg.cards[1] === 19 && pg.cards[2] === 38 && pg.list[0] === 19 && pg.list[1] === 19 && pg.list[2] === 38,
      `workers at ${w}px: 19 at first, no auto pre-load, +19 after scrolling to the end`);
    ok(pg.gantt === 10, `schedule rows: 10 at first at ${w}px`);
  }
  for (const [w, h] of [[390, 760], [1280, 700]]) {
    await p.setViewportSize({width:w, height:h});
    await p.evaluate(() => { switchTab('workers'); window.scrollTo(0, 0); });
    await p.waitForSelector('#workersRoot [data-testid="worker-plate"]', {timeout: 5000}).catch(() => {});
    await p.screenshot({path: SP + '/shot_workers_' + w + '.png'});
  }
  await p.setViewportSize({width:1280, height:720});
  // Firm owner: one Firms section with their own firm (no separate Profile), fresh profile for Form 101
  const fm = await p.evaluate(async () => {
    switchTab('admin');
    const btns = [...document.querySelectorAll('#adminRoot [data-testid="admin-tabs"] button')].map(b => b.dataset.k);
    switchAdminPane('firms');
    // the own firm's plate with its loaded profile (name and deductions file)
    await T.until(() => { const o = document.querySelector('#adminRoot [data-testid="own-firm"]'); return !!o && /Firm One/.test(o.innerText) && /012345678/.test(o.innerText); }, 10000);
    const own = document.querySelector('#adminRoot [data-testid="own-firm"]');
    const txt = own ? own.innerText : '';
    const prof = await refreshTenantProfile(0);
    // the React Firms section (stage 6f-2): one plate for the own firm, no super-admin bar, a tap edits it
    T.tap(own); await T.until(() => document.querySelector('#firmModal [data-testid="firm-window"]'), 3000);
    const win = document.querySelector('#firmModal [data-testid="firm-window"]');
    const edit = !!win && win.dataset.mode === 'mine' && document.getElementById('editFirmOverlay').classList.contains('open') && document.getElementById('fCompanyName').value === 'Firm One';
    closeModal('editFirmOverlay');
    return {btns, txt: txt.slice(0, 200), superBar: document.querySelector('#adminRoot [data-testid="firms-bar"]') ? 'flex' : 'none', prof: prof && prof.companyName, profile: !!document.getElementById('adminPane_profile'), edit};
  });
  console.log('FIRMS', JSON.stringify(fm));
  ok(fm.btns.includes('firms') && !fm.btns.includes('profile') && !fm.profile && /Firm One/.test(fm.txt) && /012345678/.test(fm.txt) && fm.superBar === 'none' && fm.prof === 'Firm One' && fm.edit,
    'owner: Firms shows own firm card (Form 101 fields), no Profile pane, a tap edits it; profile refreshes from the server ' + JSON.stringify(fm));
  // Uploads to Storage: a worker document, an old sidecar read back (seeded: no browser writes one since N6), then deleted
  const upSide = await putSidecar({workerId:'w1', scanB64:'SCAN', scanMediaType:'image/jpeg', sigPng:null, extraPages:[{b64:'P2'}]});
  const up = await p.evaluate(async (sideId) => {
    const r = await uploadWorkerFile({action:'saveWorkerFile', workerId:'w1', fileBase64:btoa('hello'), fileName:'contract.pdf', mimeType:'application/pdf'}, ()=>{});
    // the upload kinds gone in documents plan N6: refused before anything is written
    const gone = await Promise.all(['saveWorkerDoc', 'saveWorkerAssets'].map(action => uploadWorkerFile({action, workerId:'w1', fileBase64:btoa('x'), fileName:'x.pdf', scanB64:'S'}, ()=>{})));
    const back = await (await fetch(API_URL, {method:'POST', body: JSON.stringify({action:'loadWorkerAssets', fileId:sideId})})).json();
    const del = await (await fetch(API_URL, {method:'POST', body: JSON.stringify({action:'deleteWorkerDoc', fileId:r.id})})).json();
    const old = await (await fetch(API_URL, {method:'POST', body: JSON.stringify({action:'deleteWorkerDoc', fileId:'1AbCdriveId'})})).json();
    // a document sent as the file itself (Add document's PDFs: no base64 made and decoded — fileForStorage's blob)
    const rb = await uploadWorkerFile({action:'saveWorkerFile', workerId:'w1', file:new Blob(['%PDF-1.4 blob'], {type:'application/pdf'}), fileName:'blob.pdf'}, ()=>{});
    const pick = await ManagerBridge.fileForStorage(new File(['%PDF-1.4 picked'], 'picked.pdf', {type:'application/pdf'}));
    const blob = {ok: !!rb.ok && /^tenants\/tenant-one\/workers\/w1\/docs\/.*blob\.pdf$/.test(rb.id || ''), asIs: pick.blob instanceof Blob && !pick.b64 && pick.mediaType === 'application/pdf' && pick.fileName === 'picked.pdf'};
    if (rb.id) await fetch(API_URL, {method:'POST', body: JSON.stringify({action:'deleteWorkerDoc', fileId:rb.id})});
    return {r, gone, back, del, old, blob};
  }, upSide.id);
  ok(up.blob.ok && up.blob.asIs, 'upload: a document picked as a PDF goes up as the file itself (fileForStorage blob → uploadWorkerFile file), no base64 ' + JSON.stringify(up.blob));
  ok(up.r.ok && /^tenants\/tenant-one\/workers\/w1\/docs\//.test(up.r.id) && !up.r.url, 'upload: worker document to Storage, no token link (opened through worker_docs)');
  ok(up.gone.every(g => !g.ok && !g.id), 'upload: the Form 101 and sidecar upload kinds are gone (documents plan N6) ' + JSON.stringify(up.gone));
  ok(up.back.ok && up.back.scanB64 === 'SCAN' && up.back.extraPages.length === 1, 'loadWorkerAssets reads the sidecar back');
  ok(up.del.ok && up.old.ok, 'deleteWorkerDoc: Storage file deleted; a non-Storage id is a no-op');
  // N2b (docs/documents-plan.md → N2): a worker's document opens through worker_docs `file` — no token link — and comes
  // back as stored, in a new tab; the record must name the file (the save reaches the server first: tried until it has)
  await p.evaluate(async () => {
    const r = await uploadWorkerFile({action:'saveWorkerFile', workerId:'w1', fileBase64:btoa('%PDF-1.4 visa'), fileName:'visa.pdf', mimeType:'application/pdf'}, ()=>{});
    const i = workers.findIndex(x => x.id === 'w1');
    window.__wfKeep = (workers[i].docs || []).map(d => d.id);
    ManagerBridge.addDocs('w1', [{id:'dv', type:'visa', name:'visa.pdf', fileId:r.id, mediaType:'application/pdf', uploadedAt:new Date().toISOString(), expiry:''}]);
    openWorkerCard(i); await T.until(() => document.querySelector('#workerCardModal [data-testid="worker-doc"][data-doc="dv"]'), 5000);
    // the file the app hands to the new tab (a blob URL), kept to read back
    window.__blobs = []; const make = URL.createObjectURL.bind(URL);
    URL.createObjectURL = b => { window.__blobs.push(b); return make(b); };
  });
  const wfo = {tries: 0};
  for (; wfo.tries < 12 && wfo.status !== 200; wfo.tries++) {
    if (wfo.tries) await sleep(1000);  // kept: the gap between tries of a loop that ends on its condition (status 200)
    const resp = p.waitForResponse(r => /cloudfunctions\.net\/worker_docs$/.test(r.url()) && r.request().method() === 'POST' && /"file"/.test(r.request().postData() || ''), {timeout: 15000}).catch(() => null);
    const pop = p.waitForEvent('popup', {timeout: 15000}).catch(() => null);
    await p.click('#workerCardModal [data-testid="worker-doc"][data-doc="dv"] button[aria-label="Actions"]');
    await p.waitForSelector('[role="menuitem"]:has-text("Open")', {state: 'visible', timeout: 5000});
    await p.click('[role="menuitem"]:has-text("Open")');
    const r = await resp;
    wfo.status = r && r.status(); wfo.type = r && r.headers()['content-type'];
    if (wfo.status === 200) { const w = await pop; wfo.popup = !!w; await waitFor(p, () => (window.__blobs || []).length > 0, 10000); wfo.body = await p.evaluate(async () => { const b = window.__blobs[window.__blobs.length - 1]; return b.type + ' ' + await b.text(); }); if (w) await w.close().catch(() => {}); }
    else { const w = await Promise.race([pop, sleep(300).then(() => null)]); if (w) await w.close().catch(() => {}); }
  }
  await p.evaluate(async () => { ManagerBridge.removeDocs('w1', ['dv']); closeModal('workerCardOverlay'); await T.until(() => !document.querySelector('#workerCardModal [data-testid="worker-doc"][data-doc="dv"]'), 3000); });
  ok(wfo.status === 200 && /application\/pdf/.test(wfo.type || '') && wfo.body === 'application/pdf %PDF-1.4 visa' && wfo.popup,
    'worker documents: Open goes through worker_docs `file` (no token link) and opens the stored file in a new tab ' + JSON.stringify(wfo));
  // Scan pages (docs/contracts.md → Scanned pages, D1): each page its own JPEG, the signature a PNG. No Form 101 is built
  // or stored on the way (documents plan N4): fill_form_101 is never called, no docFileId / docUrl is written.
  const f101Calls = [];
  await p.route(/cloudfunctions\.net\/fill_form_101$/, r => { f101Calls.push(r.request().postData() || ''); return r.fulfill({status: 410, contentType: 'application/json',
    headers: {'Access-Control-Allow-Origin': '*'}, body: JSON.stringify({error: 'E_RELOAD'})}); });
  const spId = 'wpages' + Date.now();
  const spSide = await putSidecar({workerId: spId, scanB64: JPG, scanMediaType:'image/jpeg', sigPng:'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', extraPages:[{b64: JPG2, mediaType:'image/jpeg'}]});
  const sp = await p.evaluate(async ([jpg, jpg2, id, sideId]) => {
    const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
    const load = async ids => (await fetch(API_URL, {method:'POST', body: JSON.stringify({action:'loadWorkerPages', fileIds: ids})})).json();
    // saveScanPages deletes the replaced files (and the old sidecar) without awaiting it: poll up to ~5 s
    const settle = async f => { for (let i = 0; i < 25; i++) { if (await f()) return true; await new Promise(res => setTimeout(res, 200)); } return !!(await f()); };
    workers.push({id, name:'Pages Test', docType:'israeli_id', docGiven:'Pages', docSurname:'Test', docId:'123456782', clientIds:[], schedule:[]});
    const w = () => workers.find(x => x.id === id);
    const noDoc = () => !w().docFileId && !w().docUrl && !w().docSavedAt && w().docHasSignature === undefined && w().docExtraPages === undefined && w().docUploadFailed === undefined;
    // 1. a new worker from a scan: the front, the ספח and the signature
    window.__aiScanImage = {b64: jpg, mediaType:'image/jpeg', kind:'id_front'};
    window.__aiPacketOtherPages = [{b64: jpg2, mediaType:'image/jpeg', kind:'sefach'}];
    window.__wCapturedSigPng = 'data:image/png;base64,' + PNG;
    const ok1 = await autoUploadWithRetry(true, id);
    const r = {ok1, kinds: (w().scanPages || []).map(x => x.kind + (x.primary ? '*' : '')).join(','), sig: !!w().sigFileId && !!w().sigSavedAt,
      noSidecar: !w().assetsFileId, paths: (w().scanPages || []).every(x => /\/workers\/wpages\d+\/pages\/\d+-\d-(id_front|sefach)\.jpg$/.test(x.fileId)),
      sigPath: /\/signature\/\d+-signature\.png$/.test(w().sigFileId || ''), noDoc1: noDoc(),
      status: workerDocStatus(w()).f101Missing.join() + '|' + workerDocStatus(w()).idMissing.join()};
    const first = w().scanPages.slice(), firstSig = w().sigFileId;
    const back = await load([...first.map(x => x.fileId), firstSig]);
    r.back = back.ok && back.pages.length === 3 && back.pages[0].b64 === jpg && back.pages[1].b64 === jpg2 && back.pages[2].mediaType === 'image/png' && back.pages[2].b64 === PNG;
    // 2. a rescan of the front only: the ספח and the signature are kept as stored, the old front is deleted
    window.__aiScanImage = {b64: jpg2, mediaType:'image/jpeg', kind:'id_front'};
    window.__aiPacketOtherPages = [];
    const ok2 = await autoUploadWithRetry(true, id);
    const now = w().scanPages;
    r.rescan = ok2 && now.length === 2 && now[0].fileId !== first[0].fileId && now[1].fileId === first[1].fileId && w().sigFileId === firstSig && noDoc();
    r.oldFrontGone = await settle(async () => { const gone = await load([first[0].fileId]); return gone.ok && gone.missing.length === 1; });
    // 3. a worker still on the old sidecar: a signature drawn for it splits the sidecar into pages (the sidecar deleted)
    window.__aiScanImage = null; window.__aiPacketOtherPages = [];
    const a = {id: sideId};  // seeded: no browser writes a sidecar since documents plan N6
    const before = w().scanPages.map(x => x.fileId).concat(w().sigFileId);
    delete w().scanPages; delete w().sigFileId; delete w().sigSavedAt; w().assetsFileId = a.id;
    // the card's field search reads the old sidecar too
    r.legacyRead = !!(await ManagerBridge.findScanFields(id, ['city'], 'israeli_id'));
    const ok3 = await storeWorkerSignature(id, 'data:image/png;base64,' + PNG);
    const sidecarGone = await settle(async () => (await (await fetch(API_URL, {method:'POST', body: JSON.stringify({action:'loadWorkerAssets', fileId:a.id})})).json()).error === 'File not found');
    r.split = ok3 && !w().assetsFileId && (w().scanPages || []).map(x => x.kind + (x.primary ? '*' : '')).join(',') === 'id_front*,other' && !!w().sigFileId && sidecarGone;
    // a signature drawn again keeps the split pages as they are and replaces only the signature
    const keep = w().scanPages.map(x => x.fileId).join(), sig1 = w().sigFileId;
    const ok4 = await storeWorkerSignature(id, 'data:image/png;base64,' + PNG);
    r.sigAgain = ok4 && w().scanPages.map(x => x.fileId).join() === keep && !!w().sigFileId && w().sigFileId !== sig1 && noDoc();
    r.newRead = !!(await ManagerBridge.findScanFields(id, ['city'], 'israeli_id'));
    // 4. deleting the worker deletes its pages and signature
    const all = w().scanPages.map(x => x.fileId).concat(w().sigFileId);
    ManagerBridge.deleteWorkers([id]);
    let after = null;
    for (let i = 0; i < 40; i++) { after = await load(all); if (after.ok && after.missing.length === all.length) break; await new Promise(res => setTimeout(res, 200)); }
    r.deleted = after.ok && after.missing.length === all.length && !workers.some(x => x.id === id);
    r.before = before.length;
    return r;
  }, [JPG, JPG2, spId, spSide.id]);
  // A signature still uploading while a merged save replaces every worker object (applyData): it lands on the worker
  // the list holds now, not on the replaced object (which the save would drop).
  // (the pattern from the Storage emulator's port, ports.js; the control below: it caught the upload, never an empty route)
  const SIG_RE = portRe(ST, 'v0\\/b\\/[^?]+\\/o\\?.*signature');
  let sigSlowed = 0;
  const slowSig = async r => { sigSlowed++; await sleep(1500); await r.continue(); };
  await p.route(SIG_RE, slowSig);
  await p.evaluate(() => {
    const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
    const id = 'wrepl' + Date.now();
    workers.push({id, name: 'Replaced Test', docType: 'israeli_id', docGiven: 'Replaced', docSurname: 'Test', clientIds: [], schedule: []});
    window.__rplId = id; window.__rplRun = storeWorkerSignature(id, 'data:image/png;base64,' + PNG);
  });
  // the merged save comes while the signature is uploading: once the slowed route holds the upload (1.5 s)
  for (let i = 0; i < 200 && !sigSlowed; i++) await sleep(50);
  const rpl = await p.evaluate(async () => {
    const id = window.__rplId, run = window.__rplRun;
    applyData(JSON.parse(JSON.stringify(getDataObj())));
    const done = await run;
    const w = workers.find(x => x.id === id);
    const r = {done, sig: /\/signature\//.test(w.sigFileId || ''), at: !!w.sigSavedAt, noDoc: !w.docFileId && !w.docUrl};
    ManagerBridge.deleteWorkers([id]);
    await T.until(() => !workers.some(x => x.id === id), 5000);
    return r;
  });
  await p.unroute(SIG_RE, slowSig);
  await p.unroute(/cloudfunctions\.net\/fill_form_101$/);
  ok(sigSlowed > 0, 'scan pages (control): the slowed route caught the signature upload on the Storage emulator (:' + ST + ') ' + sigSlowed);
  ok(rpl.done && rpl.sig && rpl.at && rpl.noDoc, 'scan pages: a signature saved while a merged save replaced the worker objects lands on the live worker ' + JSON.stringify(rpl));
  ok(sp.ok1 && sp.kinds === 'id_front*,sefach' && sp.sig && sp.noSidecar && sp.paths && sp.sigPath && sp.back,
    'scan pages: a new worker from a scan stores each page as its own JPEG (with its kind, the ID card first) and the signature as a PNG, read back in one call ' + JSON.stringify(sp));
  ok(sp.noDoc1 && f101Calls.length === 0 && sp.status === '|',
    'scan pages: no Form 101 is built or stored (no fill_form_101 call, no docFileId / docUrl / flags); its status comes from the stored pages and signature ' + JSON.stringify({sp, f101Calls: f101Calls.length}));
  ok(sp.rescan && sp.oldFrontGone, 'scan pages: a rescan of the front keeps the stored ספח and signature, the replaced front is deleted ' + JSON.stringify(sp));
  ok(sp.legacyRead && sp.split && sp.sigAgain && sp.newRead, 'scan pages: a worker on the old sidecar is read, and split into pages when a signature is saved for it (the sidecar deleted); a signature drawn again keeps the pages ' + JSON.stringify(sp));
  ok(sp.deleted, 'scan pages: deleting the worker deletes its pages and signature ' + JSON.stringify(sp));
  // Contract templates (docs/contracts.md → Contract templates, D2): Admin → Contract templates, a PDF made light, its marks, the sample, Save.
  const cpdf2 = Buffer.from(await (await fetch(FN_URL + '/contractPdf', {method: 'POST'})).arrayBuffer());
  await p.evaluate(() => { window.__opened = []; window.__origOpen = window.open; window.open = (u) => { window.__opened.push(String(u)); return {}; }; switchTab('admin'); switchAdminPane('contracts'); });
  await p.waitForSelector('[data-testid="contracts-empty"]', {timeout: 30000});
  const ctTiles = await p.evaluate(() => { switchAdminPane(null); return [...document.querySelectorAll('[data-testid="admin-tile"]')].map(t => t.dataset.k).join(); });
  await p.evaluate(() => switchAdminPane('contracts'));
  await p.waitForSelector('[data-testid="contracts-empty"]');
  await p.setInputFiles('[data-testid="contract-file"]', {name: 'Hourly contract.pdf', mimeType: 'application/pdf', buffer: cpdf2});
  await p.waitForSelector('[data-testid="contract-upload"][data-state="ready"]', {timeout: 60000});
  const ct = await p.evaluate(async () => {
    const r = {sizes: document.querySelector('[data-testid="contract-sizes"]').innerText,
      marks: [...document.querySelectorAll('[data-testid="contract-marks"] [data-mark]')].map(b => b.dataset.mark).join(),
      unknown: (document.querySelector('[data-testid="contract-unknown"]') || {}).innerText || '', name: T.val('') };
    r.name = document.querySelector('[data-testid="contract-name"]').value;
    T.fill('[data-testid="contract-category-input"]', 'hourly'); await T.tick(50);
    document.querySelector('[data-testid="contract-sample"]').click();
    r.sampleOpened = window.__opened.length === 1 && /^blob:/.test(window.__opened[0]);
    document.querySelector('[data-testid="contract-save"]').click();
    await T.until(() => document.querySelector('[data-testid="contract-row"]'), 20000);
    const row = document.querySelector('[data-testid="contract-row"]');
    r.row = row.innerText; r.def = !!row.querySelector('[data-testid="contract-default"]');
    r.cat = (row.querySelector('[data-testid="contract-category"]') || {}).innerText;
    T.tap('[data-testid="contract-row"]');
    await T.until(() => window.__opened.length === 2, 20000);
    r.tapSample = /^blob:/.test(window.__opened[1] || '');
    return r;
  });
  const ctStored = await (await fetch(FN_URL + '/contractTemplates', {method: 'POST'})).json();
  ok(/→/.test(ct.sizes) && ct.marks === 'given,surname,full_name,id,signature,sign_date' && /tpyo/.test(ct.unknown) && ct.name === 'Hourly contract' && ct.sampleOpened,
    'contract templates: a PDF is made light (both sizes), its marks found — the Hebrew line too — and a typo listed; the sample opens ' + JSON.stringify(ct));
  ok(ct.def && ct.cat === 'hourly' && /Hourly contract/.test(ct.row) && /0 signed/.test(ct.row) && ct.tapSample && /contracts/.test(ctTiles)
    && ctStored.length === 1 && /^tenants\/tenant-one\/contracts\//.test(ctStored[0].fileId) && ctStored[0].category === 'hourly' && ctStored[0].isDefault,
    'contract templates: saved — the category\'s default, its line shows the category, size, date and signed count; a tap opens its sample; an Admin tile ' + JSON.stringify({ct, ctTiles, stored: ctStored.map(x => ({f: x.fileId, c: x.category, d: x.isDefault}))}));
  // The worker window's Contract section: the category's default, the worker's own terms saved on the worker.
  const wct = await p.evaluate(async () => {
    openEditWorker(1); await T.until(() => document.getElementById('workerOverlay').classList.contains('open') && document.querySelector('[data-sec="contract"] button'), 5000);
    document.querySelector('[data-sec="contract"] button').click();
    await T.until(() => /Hourly contract/.test((document.getElementById('wContractTemplate') || {}).innerText || '') || false, 3000);
    T.fill('wContractCategory', 'hourly'); await T.tick(50);
    await T.until(() => /The default: Hourly contract/.test(document.getElementById('wContractTemplate').innerText), 15000);
    const r = {trigger: document.getElementById('wContractTemplate').innerText};
    T.fill('wTerms1', 'Trial period: 3 months'); await T.tick(50);
    await saveWorker();
    await T.until(() => workers[1].contractCategory === 'hourly' && JSON.stringify(workers[1].contractTerms) === '["Trial period: 3 months"]', 5000);
    const w = workers[1];
    document.querySelectorAll('.overlay.open').forEach(o => closeModal(o.id)); await T.tick(200);  // kept: the closed window settles (nothing to read)
    r.saved = w.contractCategory === 'hourly' && JSON.stringify(w.contractTerms) === '["Trial period: 3 months"]' && !w.contractTemplateId;
    return r;
  });
  ok(wct.saved && /The default: Hourly contract/.test(wct.trigger), 'contract templates: the worker window\'s Contract section — the category\'s default, the worker\'s own terms saved ' + JSON.stringify(wct));
  // One signature for Form 101 and the contract (docs/contracts.md → Signing, D3): Send to sign → the worker's own page.
  const sg = {};
  await p.evaluate(() => { document.querySelectorAll('.overlay.open').forEach(o => closeModal(o.id)); switchTab('workers'); openWorkerCard(workers.findIndex(w => w.id === 'w1')); });
  await p.waitForSelector('[data-testid="card-sign"]');
  await p.click('[data-testid="card-sign"]');
  await p.waitForSelector('[data-testid="sign-window"][data-state="ready"]', {timeout: 30000});
  sg.form = await p.evaluate(() => ({tpl: document.querySelector('[data-testid="sign-template"]').innerText, date: !!document.getElementById('signDate'), top: T.onTop('[data-testid="sign-window"]')}));
  ok(sg.form.top, 'documents to sign: the window opened from the worker card is on top of the card, not behind it');
  await p.click('[data-testid="sign-send"]');
  await p.waitForSelector('[data-testid="sign-sent"]', {timeout: 30000});
  sg.sent = await p.evaluate(() => ({wa: (document.querySelector('[data-testid="sign-whatsapp"]') || {}).href || '', chip: (document.querySelector('[data-testid="card-sign-state"]') || {}).dataset?.state}));
  const sgReqs1 = await (await fetch(FN_URL + '/signRequests', {method: 'POST'})).json();
  ok(/Hourly contract/.test(sg.form.tpl) && sg.form.date && /^https:\/\/wa\.me\/[\s\S]*tok-avi/.test(decodeURIComponent(sg.sent.wa)) && /documents to sign\. Open your personal account/.test(decodeURIComponent(sg.sent.wa)) && sg.sent.chip === 'sent'
    && sgReqs1.length === 1 && sgReqs1[0].status === 'sent' && sgReqs1[0].workerId === 'w1' && sgReqs1[0].values.full_name !== undefined && /\/contracts\/[^/]+\/v\d+\.pdf$/.test(sgReqs1[0].templatePath) && !!sgReqs1[0].templateSha256,
    'signing: Documents to sign — the category\'s default picked, the date for a login with the right; Send to sign signs on the own file of the template version (N3), offers the link for WhatsApp, the card says Sent to sign ' + JSON.stringify({sg, sgReqs1: sgReqs1.map(r => ({s: r.status, w: r.workerId, t: r.templatePath}))}));
  await p.evaluate(() => document.querySelectorAll('.overlay.open').forEach(o => closeModal(o.id)));
  await p.keyboard.press('Escape');
  await waitFor(p, () => !document.querySelector('.overlay.open') && !document.querySelector('[data-testid="sign-window"]'), 3000);
  // The worker signs in their own page: both documents, the end of both, one signature.
  const wpg = await page(ctx);
  await wpg.goto(BASE + 'worker-punch.html?t=tok-avi');
  await wpg.waitForSelector('[data-testid="tile-documents"][data-state="sent"]', {timeout: 30000});
  await wpg.click('[data-testid="tile-documents"]');
  ok(await waitFor(wpg, () => [...document.querySelectorAll('#screenDocuments [data-testid="pdf-doc"]')].every(d => Number(d.dataset.pages) > 0) && document.querySelectorAll('#screenDocuments [data-testid="pdf-doc"]').length === 2, 40000),
    'signing: the worker\'s page shows Form 101 and the contract filled, page by page');
  sg.locked = await wpg.evaluate(() => !!document.querySelector('[data-testid="sign-locked"]') && /Signing date/.test(document.querySelector('[data-testid="sign-date"]').innerText));
  await wpg.evaluate(() => document.querySelector('#screenDocuments [data-testid="pdf-end"]').scrollIntoView());
  await wpg.waitForSelector('#screenDocuments [data-testid="sign-button"]', {timeout: 10000});
  const sgPad = await wpg.$('#screenDocuments [data-testid="sign-documents"] canvas:not([data-page])');
  const sbb = await sgPad.boundingBox();
  await wpg.mouse.move(sbb.x + 20, sbb.y + 30); await wpg.mouse.down();
  for (let i = 1; i <= 10; i++) await wpg.mouse.move(sbb.x + 20 + i * 15, sbb.y + 30 + (i % 2 ? 15 : -10));
  await wpg.mouse.up();
  await wpg.click('#screenDocuments [data-testid="sign-button"]');
  await wpg.waitForSelector('[data-testid="documents"][data-state="signed"]', {timeout: 60000});
  sg.after = await wpg.evaluate(() => ({opens: document.querySelectorAll('[data-testid="documents-open"]').length, errs: 0}));
  await waitFor(wpg, () => document.querySelectorAll('[data-testid="documents-open"]').length === 2, 20000);
  sg.opens = await wpg.evaluate(() => document.querySelectorAll('[data-testid="documents-open"]').length);
  const sgReqs2 = await (await fetch(FN_URL + '/signRequests', {method: 'POST'})).json();
  const sgR2 = sgReqs2.find(r => r.workerId === 'w1');
  const sgF101 = await (await fetch(FN_URL + '/signedPdf/' + sgR2.id + '/form101', {method: 'POST'})).json();
  const sgCtr = await (await fetch(FN_URL + '/signedPdf/' + sgR2.id + '/contract', {method: 'POST'})).json();
  ok(sg.locked && sgR2.status === 'signed' && sgR2.signedAt && sgR2.signDate && sgF101.text.includes(sgR2.signDate) && sgF101.images >= 1 && sgCtr.text.includes(sgR2.signDate) && sgCtr.images === 1 && !/\{\{/.test(sgCtr.text.replace(/tpyo/, '')) && sg.opens === 2 && !wpg.errs.length,
    'signing: the signature opens only after both documents; one signature and the same date in both signed PDFs; afterwards the page keeps them to read ' + JSON.stringify({sg, status: sgR2.status, signDate: sgR2.signDate, sgF101: {i: sgF101.images, p: sgF101.pages}, sgCtr: {i: sgCtr.images, p: sgCtr.pages}, errs: wpg.errs}));
  // the current builder version, read from the code (a new version needs no edit here)
  const BUILDER_NOW = /BUILDER_VERSION = "(b\d+)"/.exec(require('fs').readFileSync(require('path').join(__dirname, '..', '..', 'functions', 'builders', '__init__.py'), 'utf8'))[1];
  ok(sgR2.frozen && sgR2.frozen.lang === 'en' && sgR2.frozen.builder === BUILDER_NOW && sgR2.parts.form101.builder === BUILDER_NOW,
    "signing: the attached sheet's language is the signing page's, frozen at the signature, with the builder version " + JSON.stringify({lang: (sgR2.frozen || {}).lang, builder: (sgR2.frozen || {}).builder}));
  await wpg.close();
  // The manager app takes the signed documents onto the worker; Form 101 is never built again. It only reads the record
  // back: the server put them on (documents plan N6: no browser `applied` call is left).
  const appliedCalls = [];
  const onSignReq = r => { if (/cloudfunctions\.net\/sign_documents$/.test(r.url()) && /"applied"/.test(r.postData() || '')) appliedCalls.push(r.postData()); };
  p.on('request', onSignReq);
  const sgTook = await p.evaluate(async () => {
    await ManagerBridge.reloadSignRequests();
    const w = workers.find(x => x.id === 'w1');
    const signedDoc = (w.docs || []).find(d => d.signed);
    const r = {docFile: /\/form101\//.test(w.docFileId || ''), noUrl: !w.docUrl, contract: !!signedDoc && /\/docs\//.test(signedDoc.fileId) && !signedDoc.url, signedAt: !!w.signedAt, signDate: w.signDate, sig: /\/signature\//.test(w.sigFileId || '')};
    // a signature drawn later for a signed worker changes nothing: its signing's signature and Form 101 stay
    const before = w.docFileId, sigBefore = w.sigFileId;
    r.regen = await storeWorkerSignature('w1', 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==');
    r.kept = w.docFileId === before && w.sigFileId === sigBefore;
    openWorkerCard(workers.findIndex(x => x.id === 'w1'));
    await T.until(() => /Signed/.test((document.querySelector('[data-testid="card-sign-state"]') || {}).innerText || ''), 5000);
    r.chip = (document.querySelector('[data-testid="card-sign-state"]') || {}).innerText || '';
    closeModal('workerCardOverlay');
    return r;
  });
  p.off('request', onSignReq);
  ok(!appliedCalls.length, 'signing: the manager app sends no `applied` call — the server puts a signing on its worker (N6) ' + appliedCalls.length);
  ok(sgTook.docFile && sgTook.noUrl && sgTook.contract && sgTook.signedAt && sgTook.sig && sgTook.regen && sgTook.kept && /Signed/.test(sgTook.chip),
    'signing: the manager app puts the signed Form 101 and contract on the worker (and the signature); a signature drawn later leaves them as they are; the card says Signed with the date ' + JSON.stringify(sgTook));
  // A firm with a default contract template expects a contract: Missing and Documents incomplete, the signed, added or scanned one counting.
  const ctMiss = await p.evaluate(async () => {
    await ManagerBridge.reloadSignRequests();
    const w = workers[1], keep = JSON.stringify(w);
    const full = {docId: '123456782', scanPages: [{fileId: 'x/p.jpg', kind: 'id_front', primary: true}, {fileId: 'x/s.jpg', kind: 'sefach'}], sigFileId: 'x/s.png', docExpiry: ''};
    Object.assign(w, full, {docs: []});
    const st = workerDocStatus(w), n = workerNotices(w).find(x => x.title === 'Missing documents');
    const r = {missing: st.missing.join(), level: st.level, line: st.lines.join(), act: n && n.act && n.act.label};
    const counted = t => { w.docs = [{id: 'dx', type: 'contract', name: 'c', uploadedAt: '2026-01-01T00:00:00.000Z', ...t}]; return workerDocStatus(w).missing.length; };
    r.signed = counted({signed: true}); r.added = counted({}); r.noDate = counted({uploadedAt: ''});
    w.docs = [];
    // stored pages with no signature and no contract: Sign, as with the signature alone; the Missing line names both
    Object.assign(w, {sigFileId: ''});
    const n2 = workerNotices(w).find(x => x.title === 'Missing documents');
    r.both = {act: n2 && n2.act && n2.act.label, detail: n2 && n2.detail};
    Object.keys(w).forEach(k => delete w[k]); Object.assign(w, JSON.parse(keep));
    return r;
  });
  ok(ctMiss.missing === 'contract' && ctMiss.level === 'warn' && /Missing: contract/.test(ctMiss.line) && ctMiss.act === 'Add document' && ctMiss.signed === 0 && ctMiss.added === 0 && ctMiss.noDate === 0
    && ctMiss.both.act === 'Sign' && /signature/.test(ctMiss.both.detail) && /contract/.test(ctMiss.both.detail),
    'documents: with a default contract template a worker with no contract shows Missing: contract, its notice opens Add document; any contract ends it ' + JSON.stringify(ctMiss));
  // A signature whose documents could not be saved (docs/contracts.md → Signing): the worker's page never says Signed, retries by
  // itself once and by Try again; the manager's card says Not saved, with the reason, Try again and Withdraw.
  const STUCK = 'The signed documents could not be built: withdraw them and send the documents again';
  const stuckCalls = [];
  const stuckRoute = async r => {
    const b = JSON.parse(r.request().postData() || '{}');
    const answer = o => r.fulfill({status: 200, contentType: 'application/json', headers: {'Access-Control-Allow-Origin': '*'}, body: JSON.stringify(o)});
    if (['build', 'withdraw', 'mine', 'list'].includes(b.action)) stuckCalls.push(b.action + (b.transfer ? '-transfer' : ''));
    if (b.action === 'build') return answer({error: STUCK});
    if (b.action === 'withdraw') return answer({ok: true});
    if (b.action === 'mine') return answer({ok: true, request: {id: 'r-stuck', status: 'signing', templateName: 'Hourly contract', buildError: STUCK}, transfer: null});
    if (b.action === 'list') return answer({ok: true, requests: [{id: 'r-stuck', workerId: 'w2', status: 'signing', signDate: '01/11/2026', sentAt: '2026-10-31T10:00:00.000Z',
      signedAtIso: new Date().toISOString(), buildError: STUCK}]});
    return r.fallback();
  };
  const spg = await page(ctx);
  await spg.route(/cloudfunctions\.net\/sign_documents$/, stuckRoute);
  await spg.goto(BASE + 'worker-punch.html?t=tok-avi');
  await spg.waitForSelector('[data-testid="tile-documents"][data-state="signing"]', {timeout: 30000});
  ok(await waitFor(spg, () => /could not be saved/.test(document.querySelector('[data-testid="tile-documents"]').innerText), 15000)
    && !/Signed/.test(await spg.innerText('[data-testid="tile-documents"]')), "signing: a signature whose documents could not be saved: the worker's tile says so, not Signed");
  await spg.click('[data-testid="tile-documents"]');
  await spg.waitForSelector('[data-testid="documents-not-saved"]', {timeout: 10000});
  const autoBuilds = stuckCalls.filter(x => x === 'build').length;
  await spg.click('[data-testid="documents-retry"]');
  ok(autoBuilds === 2 && await waitFor(spg, () => !document.querySelector('[data-testid="documents-retry"]')?.disabled, 10000) && stuckCalls.filter(x => x === 'build').length === 4
    && !(await spg.$('[data-testid="documents-signed"]')), "signing: the worker's page built it again once by itself, and Try again builds it again " + JSON.stringify(stuckCalls));
  // the page's open asks once (the sign `mine` carries another firm's request too — perf review C27), never the transfer `mine` apart
  ok(!stuckCalls.includes('mine-transfer') && stuckCalls[0] === 'mine', "signing: the worker's page reads its documents and a move's request in one call " + JSON.stringify(stuckCalls));
  await spg.close();
  stuckCalls.length = 0;
  await p.route(/cloudfunctions\.net\/sign_documents$/, stuckRoute);
  const stuckCard = await p.evaluate(async () => {
    await ManagerBridge.reloadSignRequests();
    openWorkerCard(workers.findIndex(x => x.id === 'w2'));
    await T.until(() => (document.querySelector('#workerCardModal [data-testid="card-sign-state"]') || {dataset: {}}).dataset.state === 'stuck' && document.querySelector('[data-testid="card-sign-error"]'), 5000);
    const c = document.querySelector('#workerCardModal [data-testid="card-sign-state"]') || {dataset: {}};
    return {state: c.dataset.state, text: c.innerText || '', why: (document.querySelector('[data-testid="card-sign-error"]') || {}).innerText || ''};
  });
  await p.click('[data-testid="card-sign-retry"]');
  await waitFor(p, () => !document.querySelector('[data-testid="card-sign-retry"]')?.disabled, 8000);
  await p.click('[data-testid="card-sign-withdraw"]');
  for (let i = 0; i < 50 && !(stuckCalls.includes('withdraw') && stuckCalls.filter(x => x === 'build').length === 2); i++) await sleep(100);
  ok(stuckCard.state === 'stuck' && /Not saved/.test(stuckCard.text) && !/Signed/.test(stuckCard.text) && /withdraw them/.test(stuckCard.why)
    && stuckCalls.filter(x => x === 'build').length === 2 && stuckCalls.includes('withdraw'),
    "signing: the manager's card says Not saved with the reason, offers Try again and Withdraw " + JSON.stringify({stuckCard, stuckCalls}));
  await p.unroute(/cloudfunctions\.net\/sign_documents$/, stuckRoute);
  // A date that cannot be read counts as stuck, as on the server (signing.stuck).
  await p.route(/cloudfunctions\.net\/sign_documents$/, async r => {
    const b = JSON.parse(r.request().postData() || '{}');
    if (b.action !== 'list') return r.fallback();
    return r.fulfill({status: 200, contentType: 'application/json', headers: {'Access-Control-Allow-Origin': '*'},
      body: JSON.stringify({ok: true, requests: [{id: 'r-odd', workerId: 'w2', status: 'signing', sentAt: '2026-10-31T10:00:00.000Z', signedAtIso: 'not a date'}]})});
  });
  const oddDate = await p.evaluate(async () => {
    await ManagerBridge.reloadSignRequests();
    await T.until(() => (document.querySelector('#workerCardModal [data-testid="card-sign-state"]') || {dataset: {}}).dataset.state === 'stuck', 5000);
    return (document.querySelector('#workerCardModal [data-testid="card-sign-state"]') || {dataset: {}}).dataset.state;
  });
  await p.unroute(/cloudfunctions\.net\/sign_documents$/);
  ok(oddDate === 'stuck', 'signing: a signature date that cannot be read counts as stuck, as on the server ' + oddDate);
  await p.evaluate(async () => { closeModal('workerCardOverlay'); await ManagerBridge.reloadSignRequests(); });
  // Signed files are kept (documents plan S0b; docs/contracts.md → Signed files are kept).
  const keep = await p.evaluate(async () => {
    const w = workers.find(x => x.id === 'w1');
    const sd = (w.docs || []).find(d => d.signed);
    const call = async b => (await fetch(API_URL, {method: 'POST', body: JSON.stringify(b)})).json();
    const r = {};
    // a delete on its own (a file replaced, a rescan: no manual) never removes a signed Form 101, contract or signature
    r.refused = [];
    for (const f of [w.docFileId, sd.fileId, w.sigFileId]) r.refused.push((await call({action: 'deleteWorkerDoc', fileId: f})).error || 'deleted');
    r.sigBack = ((await call({action: 'loadWorkerPages', fileIds: [w.sigFileId]})).pages || []).length;
    // a person's own delete removes signed files too (owner, 2026-10-25): Remove on a signed document, then Delete worker
    const f0 = window.fetch, asked = [];
    window.fetch = (u, o) => { try { const b = JSON.parse((o && o.body) || '{}'); if (b.action === 'deleteWorkerDoc') asked.push(b.fileId + (b.manual === true ? ' manual' : '')); if (b.action === 'deleteWorker') asked.push('deleteWorker ' + b.workerId); } catch (e) {} return f0(u, o); };
    const P = 'tenants/tenant-one/workers/wS/';
    workers.push({id: 'wS', name: 'Signed Test', status: 'active', clientIds: [], schedule: [], signedAt: '2026-10-20T10:00:00Z', signedRequestId: 'rS',
      docFileId: P + 'form101/s.pdf', sigFileId: P + 'signature/s.png', scanPages: [{fileId: P + 'pages/1-0-id_front.jpg', kind: 'id_front', savedAt: ''}],
      docs: [{id: 'dS', type: 'contract', fileId: P + 'docs/c.pdf', signed: true}, {id: 'dU', type: 'visa', fileId: P + 'docs/v.pdf'}]});
    ManagerBridge.removeDocs('wS', ['dS']);
    r.entry = !workers.find(x => x.id === 'wS').docs.some(d => d.id === 'dS');
    await ManagerBridge.deleteWorkers(['wS']);
    // the two calls asked for, read once they are sent (Remove's is not awaited) ...
    await T.until(() => asked.some(a => /^deleteWorker /.test(a)) && asked.some(a => / manual$/.test(a)) && !workers.some(x => x.id === 'wS'), 5000);
    // ... then a pause in which nothing else may be sent: the check below wants exactly these two
    await T.tick(200);
    window.fetch = f0;
    r.gone = !workers.some(x => x.id === 'wS');
    r.asked = [...new Set(asked)].sort();   // a delete passes fetch twice: the page's call and the backend's call to the function
    return r;
  });
  const keepF101 = await (await fetch(FN_URL + '/signedPdf/' + sgR2.id + '/form101', {method: 'POST'})).json();
  const keepCtr = await (await fetch(FN_URL + '/signedPdf/' + sgR2.id + '/contract', {method: 'POST'})).json();
  ok(keep.refused.every(e => /signed document is kept/.test(e)) && keep.sigBack === 1 && keepF101.pages > 0 && keepCtr.pages > 0,
    'signed files are kept: a delete on its own (no manual) is refused for the signed Form 101, contract and signature ' + JSON.stringify(keep));
  const kP = 'tenants/tenant-one/workers/wS/';
  ok(keep.entry && keep.gone && JSON.stringify(keep.asked) === JSON.stringify(['deleteWorker wS', kP + 'docs/c.pdf manual']),
    "a person's own delete: Remove takes a signed document off (sent as manual), Delete worker is one server call (documents plan N1: the archive, the files, the record) " + JSON.stringify(keep));
  // D4: a change to what the signed documents print asks for a new signature; the firm's own details don't.
  const d4 = await p.evaluate(async () => {
    const w = workers.find(x => x.id === 'w1');
    const has = () => workerNotices(w).some(n => n.title === 'Documents changed — needs a new signature');
    const r = {fresh: has()};
    const key = 'schedMgr_session', raw = localStorage.getItem(key), s = JSON.parse(raw);
    (s.tenantProfile || (s.tenantProfile = {})).companyName = 'Renamed Firm Ltd'; localStorage.setItem(key, JSON.stringify(s));
    r.firm = has();
    localStorage.setItem(key, raw);
    const phone = w.phone; w.phone = '0509999999';
    const n = workerNotices(w).find(x => x.title === 'Documents changed — needs a new signature');
    r.changed = !!n && n.lvl === 'amber' && !!n.act;
    n.act.fn();
    await T.until(() => document.querySelector('[data-testid="sign-window"]') && T.onTop('[data-testid="sign-window"]'), 5000);
    r.window = !!document.querySelector('[data-testid="sign-window"]') && T.onTop('[data-testid="sign-window"]');
    r.noScanner = !document.querySelector('[data-testid="scanner"]');
    document.querySelectorAll('.overlay.open').forEach(o => closeModal(o.id));
    await T.until(() => !document.querySelector('.overlay.open'), 3000);
    w.phone = phone;
    r.back = !has();
    return r;
  });
  ok(!d4.fresh && !d4.firm && d4.changed && d4.window && d4.noScanner && d4.back,
    'new signature (D4): a changed phone marks Documents changed — needs a new signature, its Sign opens the sign window on top of the card (no scanner); a change to the firm\'s details does not ' + JSON.stringify(d4));
  await p.keyboard.press('Escape');
  await waitFor(p, () => !document.querySelector('[data-testid="sign-window"]') && document.body.style.pointerEvents !== 'none', 5000);
  // D5 / documents plan S2: Download data on the worker card — the picker window (Form 101 and the ID sheet ticked by
  // default, the contract and the other documents not), then one PDF from worker_docs: the summary first, the parts picked.
  // the PDF is saved as a file under the worker's name (an <a download> click), never opened in a tab (owner, 2026-12-08:
  // the tab's viewer saved it under the blob's random id)
  await p.evaluate(() => { window.__opened = []; window.__saved = []; window.__origOpen2 = window.open; window.open = u => { window.__opened.push(String(u)); return {}; };
    window.__origClick = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () { if (this.download) window.__saved.push({href: this.href, name: this.download}); else window.__origClick.call(this); };
    try { localStorage.removeItem('downloadDataPicks'); } catch (e) {}
    document.querySelectorAll('.overlay.open').forEach(o => closeModal(o.id)); openWorkerCard(workers.findIndex(w => w.id === 'w1')); });
  await p.click('#workerCardModal [data-testid="card-more"]');
  await p.waitForSelector('[role="menuitem"]:has-text("Download documents")', {timeout: 5000});
  await p.click('[role="menuitem"]:has-text("Download documents")');
  await p.waitForSelector('[data-testid="download-window"]', {timeout: 10000});
  // the window slides in: measured once it stands still over the card
  await waitFor(p, () => T.onTop('[data-testid="download-window"]'), 5000);
  const d5w = await p.evaluate(() => {
    const st = k => { const el = document.querySelector('[data-testid="download-' + k + '"]'); return el ? (el.disabled ? 'off' : el.dataset.state) : 'none'; };
    // the tick is an L, not a diamond: only its right and bottom borders (the manager page has no Tailwind preflight)
    const tick = getComputedStyle(document.querySelector('[data-testid="download-form101"]'), '::after');
    return {form101: st('form101'), contract: st('contract'), scans: st('scans'), docs: st('docs'), top: T.onTop('[data-testid="download-window"]'),
      tickL: tick.borderTopWidth === '0px' && tick.borderLeftWidth === '0px' && tick.borderRightWidth === '3px' && tick.borderBottomWidth === '3px'};
  });
  ok(d5w.form101 === 'checked' && d5w.contract === 'unchecked' && ['checked', 'off'].includes(d5w.scans) && ['unchecked', 'off'].includes(d5w.docs) && d5w.top && d5w.tickL,
    'download data: the picker opens over the card — Form 101 and the ID sheet ticked, the contract and the other documents not ' + JSON.stringify(d5w));
  await p.click('[data-testid="download-contract"]');
  const d5resp = p.waitForResponse(r => /cloudfunctions\.net\/worker_docs$/.test(r.url()) && r.request().method() === 'POST' && /"bundle"/.test(r.request().postData() || ''), {timeout: 30000});
  await p.click('[data-testid="download-go"]');
  const d5r = await d5resp;
  const d5h = {pages: Number(d5r.headers()['x-pages']), parts: d5r.headers()['x-parts'], type: d5r.headers()['content-type'],
    body: JSON.parse(d5r.request().postData())};
  ok(d5h.body.lang === 'en', "download data: the call sends the language picked in the app, for the attached sheet's words " + d5h.body.lang);
  ok(await waitFor(p, () => window.__saved.length === 1, 30000), 'download data: the PDF is saved');
  const d5n = await p.evaluate(() => ({name: window.__saved[0].name, tabs: window.__opened.length}));
  ok(/^Avi Cohen( - [A-Z0-9]+)? - Firm One\.pdf$/.test(d5n.name) && d5n.tabs === 0, "download data: saved as Form 101 is named — <given> <surname> - <number> - <company>.pdf (no number: left out), no tab opened " + JSON.stringify(d5n));
  const d5 = await p.evaluate(async () => {
    const buf = await (await fetch(window.__saved[0].href)).arrayBuffer();
    HTMLAnchorElement.prototype.click = window.__origClick;
    await _loadPdfJs();
    const pdf = await pdfjsLib.getDocument({data: new Uint8Array(buf)}).promise;
    const first = (await (await pdf.getPage(1)).getTextContent()).items.map(i => i.str).join(' ');
    window.open = window.__origOpen2;
    const closed = !document.querySelector('[data-testid="download-window"]');
    let kept = null; try { kept = JSON.parse(localStorage.getItem('downloadDataPicks')); } catch (e) {}
    document.querySelectorAll('.overlay.open').forEach(o => closeModal(o.id));
    return {pages: pdf.numPages, name: /Avi/.test(first), sign: /\d{2}\/\d{2}\/\d{4}/.test(first), pay: /(?<![\d:./])50(?![\d:./])/.test(first), closed, kept};   // the rate 50 alone — not part of a phone number (050…), a date or a time
  });
  ok(d5.pages === d5h.pages && d5h.type === 'application/pdf' && /^summary,form101-(signed|stored|preview)/.test(d5h.parts) && /contract/.test(d5h.parts)
    && d5h.body.include.form101 === true && d5h.body.include.contract === true && d5h.body.include.docs === false && d5h.body.form101 && 'employer' in d5h.body.form101
    && d5.name && d5.sign && !d5.pay && d5.closed && d5.kept && d5.kept.contract === true,
    'download data: one raw PDF — the summary (names, the signing date, never pay) then Form 101 and the contract, its page count in X-Pages; Form 101\'s values sent; the choice kept ' + JSON.stringify({d5, d5h: {pages: d5h.pages, parts: d5h.parts, type: d5h.type}}));
  // The firm's signature and stamp (docs/contracts.md → The firm's signature and stamp): the owner opens Firm details,
  // uploads a photo of the stamp (its paper made transparent on the server) and draws the firm's signature — a preview each;
  // a template with the every-page tick (on for a new one) shows both at the bottom right of its sample, the stamp drawn
  // over the signature; ⋮ turns the tick off and the sample has neither.
  await p.evaluate(() => { document.querySelectorAll('.overlay.open').forEach(o => closeModal(o.id)); ManagerBridge.openFirmWindow('mine'); });
  await p.waitForSelector('#firmModal [data-testid="firm-seal"][data-can="1"]', {timeout: 30000});
  const stampPhoto = Buffer.from(await (await fetch(FN_URL + '/stampPhoto', {method: 'POST'})).arrayBuffer());
  await p.setInputFiles('#firmModal [data-testid="firm-seal-file-stamp"]', {name: 'stamp.jpg', mimeType: 'image/jpeg', buffer: stampPhoto});
  await p.waitForSelector('#firmModal [data-testid="firm-seal-preview-stamp"]', {timeout: 30000});
  await p.click('#firmModal [data-testid="firm-seal-draw"]');
  await p.waitForSelector('[data-testid="firm-seal-draw-window"] [data-testid="signature-pad"]', {timeout: 10000});
  // the window slides in: drawn on once the pad stands on top of everything
  await waitFor(p, () => T.onTop('[data-testid="firm-seal-draw-window"] [data-testid="signature-pad"]'), 5000);
  const fsPad =await (await p.$('[data-testid="firm-seal-draw-window"] [data-testid="signature-pad"]')).boundingBox();
  await p.mouse.move(fsPad.x + 30, fsPad.y + 40); await p.mouse.down();
  for (let i = 1; i <= 12; i++) await p.mouse.move(fsPad.x + 30 + i * 18, fsPad.y + 40 + (i % 2 ? 30 : -5));
  await p.mouse.up();
  await p.click('[data-testid="firm-seal-draw-save"]');
  await p.waitForSelector('#firmModal [data-testid="firm-seal-preview-signature"]', {timeout: 30000});
  const fsUi = await p.evaluate(() => ({sig: document.querySelector('#firmModal [data-testid="firm-seal-signature"]').dataset.set,
    stamp: document.querySelector('#firmModal [data-testid="firm-seal-stamp"]').dataset.set,
    section: !!document.querySelector('#firmModal [data-testid="firm-seal-section"]')}));
  const fsRec = await (await fetch(FN_URL + '/firmSeal', {method: 'POST'})).json();
  ok(fsUi.section && fsUi.sig === '1' && fsUi.stamp === '1' && fsRec.stamp && fsRec.stamp.exists && /^tenants\/tenant-one\/firmSeal\/stamp-/.test(fsRec.stamp.path)
    && fsRec.signature && fsRec.signature.exists && fsRec.signature.way === 'drawn' && fsRec.stamp.w <= 800,
    'firm\'s signature and stamp: Firm details has the section; a stamp photo uploaded and the signature drawn, each shown, stored under the firm (firmSeal) ' + JSON.stringify({fsUi, fsRec}));
  await p.evaluate(() => { document.querySelectorAll('.overlay.open').forEach(o => closeModal(o.id)); window.__sealOpened = []; window.__sealOrigOpen = window.open;
    window.open = u => { window.__sealOpened.push(String(u)); return {}; }; switchTab('admin'); switchAdminPane('contracts'); });
  await p.waitForSelector('[data-testid="contract-row"]', {timeout: 30000});
  const sealSample = async () => {
    const b64 = await p.evaluate(async () => {
      const n = window.__sealOpened.length;
      T.tap('[data-testid="contract-row"]');
      await T.until(() => window.__sealOpened.length > n, 20000);
      const buf = new Uint8Array(await (await fetch(window.__sealOpened[window.__sealOpened.length - 1])).arrayBuffer());
      let s = ''; for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
      return btoa(s);
    });
    return (await fetch(FN_URL + '/pdfInfo', {method: 'POST', body: Buffer.from(b64, 'base64')})).json();
  };
  const fsChip = await p.evaluate(() => !!document.querySelector('[data-testid="contract-row"] [data-testid="contract-seal"]') && !!document.querySelector('[data-testid="contract-seal-open"]'));
  const fsOn = await sealSample();
  const fsPage = fsOn[0], fsBottom = fsPage.images.filter(i => i.bbox[0] > fsPage.w / 2 && i.bbox[1] > fsPage.h / 2);
  ok(fsChip && fsOn.length === 1 && fsBottom.length === 2 && fsBottom[1].width === fsRec.stamp.w && fsBottom[0].width === fsRec.signature.w
    && fsBottom[1].bbox[0] < fsBottom[0].bbox[2] && fsBottom[1].bbox[2] > fsBottom[0].bbox[2],
    'firm\'s signature and stamp: a new template has the tick (its Stamp chip); its sample shows the firm\'s own signature and then its stamp over it, bottom right ' + JSON.stringify({fsChip, fsOn}));
  await p.click('[data-testid="contract-row"] button[aria-label="Actions"]'); await p.waitForSelector('[role="menuitem"]');
  await p.click('[role="menuitem"]:has-text("Stamp on every page: turn off")');
  ok(await waitFor(p, () => !document.querySelector('[data-testid="contract-row"] [data-testid="contract-seal"]'), 15000), 'firm\'s signature and stamp: ⋮ turns the every-page tick off');
  const fsOff = await sealSample();
  ok(fsOff[0].images.filter(i => i.bbox[0] > fsOff[0].w / 2 && i.bbox[1] > fsOff[0].h / 2).length === 0,
    'firm\'s signature and stamp: without the tick the sample has no seal at the bottom ' + JSON.stringify(fsOff));
  // a template saved before the tick (no field) reads as on: its chip, ⋮ offers to turn it off, its sample has the seal
  await fetch(FN_URL + '/contractSealFieldDrop', {method: 'POST'});
  await p.evaluate(() => { switchAdminPane(null); switchAdminPane('contracts'); });
  await p.waitForSelector('[data-testid="contract-row"] [data-testid="contract-seal"]', {timeout: 30000});
  const fsOld = await sealSample();
  await p.click('[data-testid="contract-row"] button[aria-label="Actions"]'); await p.waitForSelector('[role="menuitem"]');
  const fsOldMenu = await p.evaluate(() => [...document.querySelectorAll('[role="menuitem"]')].map(b => b.innerText.trim()).join());
  await p.click('[role="menuitem"]:has-text("Stamp on every page: turn off")');
  ok(/Stamp on every page: turn off/.test(fsOldMenu) && fsOld[0].images.filter(i => i.bbox[0] > fsOld[0].w / 2 && i.bbox[1] > fsOld[0].h / 2).length === 2
    && await waitFor(p, () => !document.querySelector('[data-testid="contract-row"] [data-testid="contract-seal"]'), 15000),
    'firm\'s signature and stamp: a template without the field reads as on (chip, ⋮ turn off, the seal in its sample); turned off again ' + JSON.stringify({fsOldMenu, fsOld}));
  await p.evaluate(() => { window.open = window.__sealOrigOpen; });
  await fetch(FN_URL + '/firmSealClear', {method: 'POST'});
  // D6: a worker of firm two moves to this firm — the request, the worker's consent and signing in their own page, the copy.
  await fetch(FN_URL + '/transferSetup', {method: 'POST'});
  await p.evaluate(() => { document.querySelectorAll('.overlay.open').forEach(o => closeModal(o.id)); switchTab('workers'); });
  await p.click('[data-testid="workers-new-more"]');
  await p.click('[data-testid="workers-transfer"]');
  await p.waitForSelector('#transferNo');
  ok(await p.evaluate(() => !document.querySelector('[data-testid="transfer-pick"]')), 'transfer: a firm\'s own admin gets no list of the other firms\' workers — only the number field');
  await p.fill('#transferNo', '039337423');
  await p.click('[data-testid="transfer-send"]');
  await p.waitForSelector('[data-testid="transfer-sent"]', {timeout: 20000});
  await p.keyboard.press('Escape');
  await waitFor(p, () => !document.querySelector('[data-testid="transfer-sent"]') && document.body.style.pointerEvents !== 'none', 5000);
  const tPage = await page(ctx);
  await tPage.goto(BASE + 'worker-punch.html?t=tok-9');
  await tPage.waitForSelector('[data-testid="tile-transfer"]', {timeout: 30000});
  const tTile = await tPage.evaluate(() => document.querySelector('[data-testid="tile-transfer"]').innerText);
  await tPage.click('[data-testid="tile-transfer"]');
  ok(await waitFor(tPage, () => [...document.querySelectorAll('#screenTransfer [data-testid="pdf-doc"]')].filter(d => Number(d.dataset.pages) > 0).length === 2, 40000),
    'transfer: the worker\'s page shows the new firm\'s Form 101 and contract, filled');
  await tPage.evaluate(() => document.querySelector('#screenTransfer [data-testid="pdf-end"]').scrollIntoView());
  await tPage.waitForSelector('#screenTransfer [data-testid="sign-button"]', {timeout: 10000});
  const tPad = await tPage.$('#screenTransfer [data-testid="sign-documents"] canvas:not([data-page])');
  const tBb = await tPad.boundingBox();
  await tPage.mouse.move(tBb.x + 20, tBb.y + 30); await tPage.mouse.down();
  for (let i = 1; i <= 10; i++) await tPage.mouse.move(tBb.x + 20 + i * 15, tBb.y + 30 + (i % 2 ? 15 : -10));
  await tPage.mouse.up();
  await tPage.click('#screenTransfer [data-testid="sign-button"]');
  await tPage.waitForSelector('[data-testid="transfer-done"]', {timeout: 60000});
  await tPage.close();
  const tState = await (await fetch(FN_URL + '/transferState', {method: 'POST'})).json();
  const tNew = tState.moved[0] || {};
  ok(/Firm One/.test(tTile) && tState.moved.length === 1 && tNew.docId === '039337423' && !(tNew.clientIds || []).length && !tNew.notes && tNew.token !== 'tok-9' && tNew.signedAt && (tNew.docs || [])[0]?.signed
    && tState.old.status === 'fired' && tState.old.movedToOtherFirm && tState.old.clientIds[0] === 'c9' && tState.reqs.includes('done') && tState.log === 1,
    'transfer: the request, the worker approves by signing; only the personal data and the signed documents are copied, the old firm keeps the worker as Inactive, the copy is logged ' + JSON.stringify({tTile, n: tState.moved.length, tNew: {docId: tNew.docId, clients: tNew.clientIds, notes: tNew.notes, tok: tNew.token}, old: tState.old, reqs: tState.reqs, log: tState.log}));
  await fetch(FN_URL + '/transferCleanup', {method: 'POST'});
  // In person, on the manager's phone: Dana signs in the window.
  await p.evaluate(() => { switchTab('workers'); openWorkerCard(workers.findIndex(w => w.id === 'w2')); });
  await p.waitForSelector('[data-testid="card-sign"]');
  await p.click('[data-testid="card-sign"]');
  await p.waitForSelector('[data-testid="sign-window"][data-state="ready"]', {timeout: 30000});
  const personCalls = [];
  const personSeen = r => { if (/sign_documents$/.test(r.url()) && r.method() === 'POST') { try { personCalls.push(JSON.parse(r.postData() || '{}').action); } catch { /* not JSON */ } } };
  p.on('request', personSeen);
  await p.click('[data-testid="sign-person"]');
  ok(await waitFor(p, () => [...document.querySelectorAll('[data-testid="sign-window"] [data-testid="pdf-doc"]')].filter(d => Number(d.dataset.pages) > 0).length === 2, 40000), 'signing in person: both documents in the window');
  p.off('request', personSeen);
  // the send answers both documents (perf review signing-contracts-6): no `view` call after it
  ok(personCalls.includes('send') && !personCalls.includes('view'), 'signing in person: the documents come with the send, no view calls ' + JSON.stringify(personCalls));
  await p.evaluate(() => document.querySelector('[data-testid="sign-window"] [data-testid="pdf-end"]').scrollIntoView());
  await p.waitForSelector('[data-testid="sign-window"] [data-testid="sign-button"]', {timeout: 10000});
  const sgPad2 = await p.$('[data-testid="sign-window"] [data-testid="sign-documents"] canvas:not([data-page])');
  const sgBb2 = await sgPad2.boundingBox();
  await p.mouse.move(sgBb2.x + 20, sgBb2.y + 30); await p.mouse.down();
  for (let i = 1; i <= 10; i++) await p.mouse.move(sgBb2.x + 20 + i * 15, sgBb2.y + 30 + (i % 2 ? 15 : -10));
  await p.mouse.up();
  await p.click('[data-testid="sign-window"] [data-testid="sign-button"]');
  // the card says Being saved, then Signed with this signing's date once the documents exist — never Signed before them
  ok(await waitFor(p, () => { const c = document.querySelector('#workerCardModal [data-testid="card-sign-state"]');
    return !document.querySelector('[data-testid="sign-window"]') && !!c && c.dataset.state === 'signed' && /\d{2}\/\d{2}\/\d{4}/.test(c.innerText); }, 40000),
    'signing in person: the card shows Signed with the new date once its documents are built ' + JSON.stringify(await p.evaluate(() => {
      const c = document.querySelector('#workerCardModal [data-testid="card-sign-state"]'), sw = document.querySelector('[data-testid="sign-window"]');
      return {win: !!sw, winState: sw?.getAttribute('data-state') || null, winText: sw ? sw.innerText.slice(-200) : null, state: c?.dataset.state || null, text: c?.innerText || null, card: !!document.querySelector('#workerCardModal.open')};
    })));
  ok(await waitFor(p, () => { const w = workers.find(x => x.id === 'w2'); return !!(w && w.signedAt && (w.docs || []).some(d => d.signed)); }, 40000),
    'signing in person: the window closes at once, the two PDFs are built in the background and the worker gets them');
  ok(await p.evaluate(() => { const w = workers.find(x => x.id === 'w2'), c = document.querySelector('#workerCardModal [data-testid="card-sign-state"]');
    return !!w.signDate && !!c && c.innerText.includes(w.signDate); }), "signing in person: the card's date is the worker's new signing date");
  await p.evaluate(() => document.querySelectorAll('.overlay.open').forEach(o => closeModal(o.id)));
  // Delete through ⋮ and the Undo snack: the template and its file go.
  // The client's address in three fields with the official list's suggestions, saved joined in address (owner, 2026-12-08).
  const cad = await p.evaluate(async () => {
    document.querySelectorAll('.overlay.open').forEach(o => closeModal(o.id));
    await T.until(() => !document.querySelector('.overlay.open'), 3000);
    const c = clients.find(x => x.id === 'c1'), keep = {address: c.address, street: c.street, house: c.house, city: c.city};
    openEditClient('c1');
    await T.until(() => document.querySelector('#clientModal [data-sec="place"] button'), 5000);
    document.querySelector('#clientModal [data-sec="place"] button').click();
    await T.until(() => ['cCity', 'cStreet', 'cHouse'].every(id => !!document.getElementById(id)), 3000);
    const opts = k => [...document.querySelectorAll(`[data-testid="suggest-${k}-list"] [role="option"]`)];
    const r = {fields: ['cCity', 'cStreet', 'cHouse'].every(id => !!document.getElementById(id)) && !document.getElementById('cAddr')};
    document.getElementById('cCity').focus(); T.fill('cCity', 'תל אב');
    r.cityList = await T.until(() => opts('cCity').some(o => o.dataset.value === 'תל אביב - יפו'), 8000);
    opts('cCity').find(o => o.dataset.value === 'תל אביב - יפו').dispatchEvent(new PointerEvent('pointerdown', {bubbles: true}));
    await T.until(() => document.getElementById('cCity').value === 'תל אביב - יפו' && !opts('cCity').length, 3000);
    document.getElementById('cStreet').focus(); T.fill('cStreet', 'הרצ');
    r.streetList = await T.until(() => opts('cStreet').some(o => o.dataset.value === 'הרצל'), 8000);
    opts('cStreet').find(o => o.dataset.value === 'הרצל').dispatchEvent(new PointerEvent('pointerdown', {bubbles: true}));
    await T.until(() => document.getElementById('cStreet').value === 'הרצל' && !opts('cStreet').length, 3000);
    T.fill('cHouse', '12');
    await T.until(() => document.getElementById('cHouse').value === '12', 3000);
    await T.tick(100);   // React commits the typed value to its state (no sign of it in the page to wait for)
    saveClient({auto: true});   // as a tap outside the window
    await T.until(() => { const s = clients.find(x => x.id === 'c1'); return !!s && s.address !== keep.address && s.house === '12'; }, 5000);
    const saved = clients.find(x => x.id === 'c1');
    r.saved = {address: saved.address, street: saved.street, house: saved.house, city: saved.city};
    Object.assign(saved, keep); render(); autoSave();
    return r;
  });
  ok(cad.fields && cad.cityList && cad.streetList && cad.saved.address === 'הרצל 12, תל אביב - יפו' && cad.saved.city === 'תל אביב - יפו' && cad.saved.street === 'הרצל' && cad.saved.house === '12',
    "client window: the address in City / Street / House number with the official list's suggestions, saved joined in address " + JSON.stringify(cad));
  await p.evaluate(() => { switchTab('admin'); switchAdminPane('contracts'); });
  await p.waitForSelector('[data-testid="contract-row"]');
  await p.click('[data-testid="contract-row"] button[aria-label="Actions"]'); await p.waitForSelector('[role="menuitem"]');
  const ctMenu = await p.evaluate(() => [...document.querySelectorAll('[role="menuitem"]')].map(b => b.innerText.trim()).join());
  await p.click('[role="menuitem"]:has-text("Delete")');
  // the Undo window: its snack shown, then gone when its 5 s run out and the delete is sent
  await p.waitForSelector('[data-testid="undo-snack"]', {timeout: 5000}).catch(() => {});
  await p.waitForSelector('[data-testid="undo-snack"]', {state: 'detached', timeout: 15000});
  // then the contract_templates call: wait for the template to be kept hidden (up to 15 s more)
  let ctAfter;
  for (let i = 0; i < 75; i++) { ctAfter = await (await fetch(FN_URL + '/contractTemplates', {method: 'POST'})).json(); if (ctAfter.length && ctAfter.every(t => t.deletedAt && t.isDefault === false)) break; await sleep(200); }
  ok(ctMenu === 'Edit,Category,Replace file,Stamp on every page: turn on,Delete' && ctAfter.every(t => t.deletedAt && t.isDefault === false), 'contract templates: ⋮ holds Edit (the name), Category, Replace file, the every-page stamp (turned off above), Delete; Delete goes through the Undo snack — this one was signed on above, so it is kept hidden (deletedAt); one no one signed on goes for real (tests/auth/test_contracts.py) ' + JSON.stringify({ctMenu, after: ctAfter.map(t => ({d: !!t.deletedAt, def: t.isDefault, n: t.signedCount}))}));
  // D7: several files at once — a PDF and a Word file — each prepared and saved in the background.
  const docxBuf = Buffer.from(await (await fetch(FN_URL + '/contractDocx', {method: 'POST'})).arrayBuffer());
  await p.setInputFiles('[data-testid="contract-file"]', [
    {name: 'Monthly.pdf', mimeType: 'application/pdf', buffer: cpdf2},
    {name: 'Word contract.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', buffer: docxBuf}]);
  const d7busy = await p.evaluate(() => document.querySelectorAll('[data-testid="contract-pending"][data-state="busy"]').length);
  ok(await waitFor(p, () => document.querySelectorAll('[data-testid="contract-row"]').length === 2 && !document.querySelector('[data-testid="contract-pending"]'), 90000),
    'word templates: two files at once — each line says Preparing… and becomes a template ' + JSON.stringify({d7busy}));
  const d7 = await (await fetch(FN_URL + '/contractTemplates', {method: 'POST'})).json();
  const word = d7.find(t => t.name === 'Word contract') || {};
  ok(d7busy === 2 && (word.marks || []).includes('full_name') && (word.marks || []).includes('signature') && /\.pdf$/.test(word.fileId || ''),
    'word templates: a .docx is turned into a PDF (LibreOffice), made light and its marks found — the Hebrew line too ' + JSON.stringify(d7.map(t => ({n: t.name, m: t.marks}))));
  // the .docx is kept beside the PDF (its marks are filled in Word at signing): v<n>.docx with its hash, the template a Word one
  ok(/\/v1\.docx$/.test(word.docxFileId || '') && /^[0-9a-f]{64}$/.test(word.docxSha256 || '') && word.source === 'word',
    'word templates: the .docx is kept with its version ' + JSON.stringify({d: word.docxFileId, s: word.source}));
  // its line carries the Word chip (the PDF's none), and no "upload the .docx once" note on either
  ok(await waitFor(p, () => document.querySelectorAll('[data-testid="contract-word"]').length === 1 && !document.querySelector('[data-testid="contract-word-note"]'), 15000),
    'word templates: the Word chip on the Word template only, no note');
  // Client contracts (docs/contracts.md → Client contracts): a template For a client; the client window's contact fields
  // saved; Send to sign → a wa.me/972… link with the text and the link, Copy; the client's own page (/client-sign, no
  // login) — its details prefilled, one changed, the end of the contract, one signature → the signed PDF on the client and
  // its empty contact fields filled (never what the firm typed); Sign here in the window; a login without the right: no Send.
  const ccPdf = Buffer.from(await (await fetch(FN_URL + '/clientContractPdf', {method: 'POST'})).arrayBuffer());
  // Every mark is listed once, with what fills it: the list of the upload window's marks and this window are one set
  await p.click('[data-testid="contract-marks-open"]');
  await p.waitForSelector('[data-testid="contract-marks"]');
  const ctMarks = await p.evaluate(() => [...document.querySelectorAll('[data-testid="contract-mark"]')].map(b => b.dataset.mark));
  ok(ctMarks.length === 57 && new Set(ctMarks).size === 57 && ['company_no', 'company_email', 'email', 'job'].every(m => ctMarks.includes(m)) && ctMarks.includes('client_name') && ctMarks.includes('terms_5'), 'contract templates: the { } button lists every mark once ' + ctMarks.length);
  await p.type('[data-testid="contract-marks-search"]', 'client_rate');
  await waitFor(p, () => document.querySelectorAll('[data-testid="contract-mark"]').length === 1, 3000);
  ok(await p.evaluate(() => document.querySelector('[data-testid="contract-mark"]').dataset.mark === 'client_rate'), 'contract templates: the search finds a mark');
  await p.keyboard.press('Escape');
  await waitFor(p, () => !document.querySelector('[data-testid="contract-marks"]'), 3000);
  await p.click('[data-testid="contracts-view"] [data-kind="client"]');
  const [ccChooser] = await Promise.all([p.waitForEvent('filechooser'), p.click('[data-testid="contract-new-client"]')]);
  await ccChooser.setFiles({name: 'Service agreement.pdf', mimeType: 'application/pdf', buffer: ccPdf});
  await p.waitForSelector('[data-testid="contract-upload"][data-state="ready"]', {timeout: 60000});
  const ccUp = await p.evaluate(() => ({kind: (document.querySelector('[data-testid="contract-kind-pick"] [data-state="on"]') || {}).dataset?.kind,
    notFilled: (document.querySelector('[data-testid="contract-not-filled"]') || {}).innerText || ''}));
  await p.click('[data-testid="contract-save"]');
  ok(await waitFor(p, () => !!document.querySelector('[data-testid="contracts-clients"] [data-testid="contract-row"] [data-testid="contract-kind"][data-kind="client"]'), 30000),
    'client contracts: a template uploaded For a client is listed under For clients');
  const ccTpl = (await (await fetch(FN_URL + '/contractTemplates', {method: 'POST'})).json()).find(t => t.kind === 'client') || {};
  ok(ccUp.kind === 'client' && /\{\{given\}\}/.test(ccUp.notFilled) && ccTpl.isDefault && (ccTpl.marks || []).includes('client_signature') && (ccTpl.marks || []).includes('client_name'),
    'client contracts: the upload window has the kind picked (For a client), names the worker marks it leaves empty; the first client template is their default ' + JSON.stringify({ccUp, kind: ccTpl.kind, d: ccTpl.isDefault, m: ccTpl.marks}));
  // the client window: contact phone and email typed, the signer left empty; Send to sign
  await p.evaluate(() => { document.querySelectorAll('.overlay.open').forEach(o => closeModal(o.id)); switchAdminPane(null); switchTab('clients'); openEditClient('c1'); });
  await p.waitForSelector('#clientModal [data-testid="client-editor"]');
  await p.evaluate(() => { T.fill('cContactPhone', '050-1234567'); T.fill('cEmail', 'office@site-a.co.il'); document.querySelector('#clientModal [data-sec="contract"] button').click(); });
  await p.waitForSelector('#clientModal [data-testid="client-contract-send"]:not([disabled])', {timeout: 30000});
  const ccTrigger = await p.evaluate(() => document.querySelector('[data-testid="client-contract-template"]').innerText);
  await p.click('#clientModal [data-testid="client-contract-send"]');
  await p.waitForSelector('#clientModal [data-testid="client-contract-sent"]', {timeout: 30000});
  const ccSent = await p.evaluate(() => ({link: document.querySelector('[data-testid="client-contract-link"]').innerText.trim(),
    wa: (document.querySelector('[data-testid="client-contract-whatsapp"]') || {}).href || '', copy: !!document.querySelector('[data-testid="client-contract-copy"]')}));
  const ccWa = decodeURIComponent(ccSent.wa);
  ok(/The default: Service agreement/.test(ccTrigger) && new RegExp('^' + BASE.replace(/[.]/g, '\\.') + 'client-sign\\?t=[\\w-]{30,}$').test(ccSent.link) && /^https:\/\/wa\.me\/972501234567\?text=/.test(ccSent.wa)
    && ccWa.includes('Site A') && ccWa.includes('You have a contract to sign') && ccWa.includes(ccSent.link) && ccSent.copy,
    'client contracts: Send to sign — the firm\'s default client template, the link to /client-sign, Send on WhatsApp to the contact phone (972…) with the name, what to do and the link, Copy ' + JSON.stringify({ccTrigger, ccSent}));
  await p.click('#clientModal [data-testid="client-save"]');
  ok(await waitFor(p, () => { const c = clients.find(x => x.id === 'c1'); return !!c && c.contactPhone === '050-1234567' && c.email === 'office@site-a.co.il' && !c.signerRole; }, 10000),
    'client contracts: the client window saves the contact phone and email');
  const ccReqs1 = await (await fetch(FN_URL + '/clientSignRequests', {method: 'POST'})).json();
  const ccTok = ccSent.link.split('?t=')[1];
  ok(ccReqs1.length === 1 && ccReqs1[0].status === 'sent' && ccReqs1[0].tokenHash && !JSON.stringify(ccReqs1).includes(ccTok) && /\/contracts\/[^/]+\/v\d+\.pdf$/.test(ccReqs1[0].templatePath) && !!ccReqs1[0].templateSha256
    && ccReqs1[0].details.contactPhone === '050-1234567' && ccReqs1[0].values.company === 'Firm One' && ccReqs1[0].values.client_rate !== undefined,
    'client contracts: the send keeps only the token\'s hash, the own file of the template version (N3), the prefill and the firm\'s values (billing for the owner) ' + JSON.stringify(ccReqs1.map(r => ({s: r.status, t: r.templatePath, d: r.details}))));
  // the client's own page: no login, only its request
  const cctx = await newCtx();
  const cpg = await page(cctx);
  await cpg.goto(BASE + 'client-sign.html?t=' + ccTok);
  await cpg.waitForSelector('[data-testid="client-sign"][data-state="sent"]', {timeout: 30000});
  const ccPre = await cpg.evaluate(() => ({name: T.val('csName'), phone: T.val('csPhone'), email: T.val('csEmail'), no: T.val('csCompanyNo'),
    firm: document.querySelector('[data-testid="client-sign-brand"]').innerText, lang: !!document.querySelector('[data-testid="lang-btn"]')}));
  await cpg.evaluate(() => { T.fill('csSigner', 'Moshe Levi'); T.fill('csSignerRole', 'CEO'); T.fill('csPhone', '050-9999999'); });
  await cpg.click('[data-testid="client-sign-show"]');
  ok(await waitFor(cpg, () => { const d = document.querySelectorAll('[data-testid="pdf-doc"]'); return d.length === 1 && Number(d[0].dataset.pages) === 2; }, 40000),
    'client contracts: the client\'s page shows the contract filled, both pages');
  const ccLocked = await cpg.evaluate(() => (document.querySelector('[data-testid="sign-locked"]') || {}).innerText || 'open');
  await cpg.evaluate(() => document.querySelector('[data-testid="pdf-end"]').scrollIntoView());
  await cpg.waitForSelector('[data-testid="sign-button"]', {timeout: 10000});
  const ccPad = await (await cpg.$('[data-testid="sign-documents"] canvas:not([data-page])')).boundingBox();
  await cpg.mouse.move(ccPad.x + 20, ccPad.y + 30); await cpg.mouse.down();
  for (let i = 1; i <= 10; i++) await cpg.mouse.move(ccPad.x + 20 + i * 15, ccPad.y + 30 + (i % 2 ? 15 : -10));
  await cpg.mouse.up();
  await cpg.click('[data-testid="sign-button"]');
  await cpg.waitForSelector('[data-testid="client-sign-done"]', {timeout: 60000});
  const ccErrs = cpg.errs.slice();
  const ccBad = await page(cctx);
  await ccBad.goto(BASE + 'client-sign.html?t=not-a-token');
  ok(await waitFor(ccBad, () => !!document.querySelector('[data-testid="client-sign-invalid"]') && !document.querySelector('[data-testid="client-sign-flow"]'), 20000),
    'client contracts: a wrong link shows that it is no longer valid, nothing of the firm');
  await cctx.close();
  const ccReqs2 = await (await fetch(FN_URL + '/clientSignRequests', {method: 'POST'})).json();
  const ccR = ccReqs2[0] || {};
  const ccPdfOut = ccR.part ? await (await fetch(FN_URL + '/clientSignedPdf/' + ccR.id, {method: 'POST'})).json() : {};
  ok(ccPre.name === 'Site A' && ccPre.phone === '050-1234567' && ccPre.email === 'office@site-a.co.il' && /Firm One/.test(ccPre.firm) && ccPre.lang && /end of the document/.test(ccLocked)
    && ccR.status === 'signed' && /^tenants\/tenant-one\/clients\/c1\/documents\/\d+-contract-/.test((ccR.part || {}).path || '') && ccR.clientDetails.signerName === 'Moshe Levi'
    && ccPdfOut.pages === 2 && /Moshe Levi/.test(ccPdfOut.text) && /050-9999999/.test(ccPdfOut.text) && ccPdfOut.images >= 2 && !/\{\{/.test(ccPdfOut.text) && !ccErrs.length,
    'client contracts: the client\'s page — its details prefilled, changed and signed once; the signed PDF built and kept on the client with them ' + JSON.stringify({ccPre, ccLocked, s: ccR.status, part: ccR.part, cd: ccR.clientDetails, ccPdfOut: {p: ccPdfOut.pages, i: ccPdfOut.images}, ccErrs}));
  // back in the manager: the signed contract listed on the client, its empty contact fields filled, the typed phone kept
  await p.evaluate(() => { document.querySelectorAll('.overlay.open').forEach(o => closeModal(o.id)); openEditClient('c1'); });
  await p.waitForSelector('#clientModal [data-testid="client-editor"]');
  await p.evaluate(() => document.querySelector('#clientModal [data-sec="contract"] button').click());
  await p.waitForSelector('#clientModal [data-testid="client-contract-signed"]', {timeout: 30000});
  ok(await waitFor(p, () => T.val('cSignerName') === 'Moshe Levi' && T.val('cSignerRole') === 'CEO', 10000)
    && await p.evaluate(() => T.val('cContactPhone') === '050-1234567' && document.querySelector('[data-testid="client-contract-status"]').dataset.state === 'signed'),
    'client contracts: the signed contract is listed on the client; the signing fills its empty signer fields and keeps the phone the firm typed');
  // the signed contract is one of the client's documents (written once by the server), and the window lists it from there
  const ccDocs1 = await (await fetch(FN_URL + '/clientDocs', {method: 'POST'})).json();
  await waitFor(p, () => [...document.querySelectorAll('#clientModal [data-testid="client-contract-signed"]')].every(e => e.dataset.from === 'doc'), 15000);
  const ccListed1 = await p.evaluate(() => [...document.querySelectorAll('#clientModal [data-testid="client-contract-signed"]')].map(e => ({id: e.dataset.id, from: e.dataset.from})));
  ok(ccDocs1.length === 1 && ccDocs1[0].id === ccR.id && ccDocs1[0].type === 'contract' && ccDocs1[0].signed === true && ccDocs1[0].signRequestId === ccR.id
    && ccDocs1[0].path === ccR.part.path && ccListed1.length === 1 && ccListed1[0].id === ccR.id && ccListed1[0].from === 'doc',
    'client contracts: the signed contract is in the client\'s documents, once, and listed from them ' + JSON.stringify({ccDocs1, ccListed1}));
  ok(await waitFor(p, () => document.querySelector('#clientModal [data-sec="contract"]').dataset.has === '1' && !!document.querySelector('#clientModal [data-testid="client-contract-download"]'), 15000),
    'client contracts: with a signed contract the Contract section turns green and has Download contract');
  // Sign here: the client signs in the window
  await p.click('#clientModal [data-testid="client-contract-here"]');
  await p.waitForSelector('[data-testid="client-contract-here-window"] [data-testid="client-sign-show"]', {timeout: 30000});
  await p.click('[data-testid="client-contract-here-window"] [data-testid="client-sign-show"]');
  ok(await waitFor(p, () => Number((document.querySelector('[data-testid="client-contract-here-window"] [data-testid="pdf-doc"]') || {dataset: {}}).dataset.pages) === 2, 40000),
    'client contracts: Sign here shows the contract in the window');
  await p.evaluate(() => document.querySelector('[data-testid="client-contract-here-window"] [data-testid="pdf-end"]').scrollIntoView());
  await p.waitForSelector('[data-testid="client-contract-here-window"] [data-testid="sign-button"]', {timeout: 10000});
  const ccPad2 = await (await p.$('[data-testid="client-contract-here-window"] [data-testid="sign-documents"] canvas:not([data-page])')).boundingBox();
  await p.mouse.move(ccPad2.x + 20, ccPad2.y + 30); await p.mouse.down();
  for (let i = 1; i <= 10; i++) await p.mouse.move(ccPad2.x + 20 + i * 15, ccPad2.y + 30 + (i % 2 ? 15 : -10));
  await p.mouse.up();
  await p.click('[data-testid="client-contract-here-window"] [data-testid="sign-button"]');
  ok(await waitFor(p, () => !document.querySelector('[data-testid="client-contract-here-window"]') && document.querySelectorAll('#clientModal [data-testid="client-contract-signed"]').length === 2, 40000),
    'client contracts: Sign here — signed in the window, the second signed contract listed');
  const ccDocs2 = await (await fetch(FN_URL + '/clientDocs', {method: 'POST'})).json();
  await waitFor(p, () => [...document.querySelectorAll('#clientModal [data-testid="client-contract-signed"]')].every(e => e.dataset.from === 'doc'), 15000);
  const ccListed2 = await p.evaluate(() => [...document.querySelectorAll('#clientModal [data-testid="client-contract-signed"]')].map(e => e.dataset.from));
  ok(ccDocs2.length === 2 && new Set(ccDocs2.map(d => d.id)).size === 2 && ccDocs2.every(d => d.type === 'contract' && d.signed === true && d.id === d.signRequestId)
    && ccListed2.length === 2 && ccListed2.every(f => f === 'doc'),
    'client contracts: Sign here adds its own entry to the client\'s documents (one per signed contract) ' + JSON.stringify({ccDocs2, ccListed2}));
  // A link sent to the client still waiting after its expiresAt no longer opens (client_signing._by_token):
  // the window says so, not Sent to sign. A Sign here send (way person) has no term and stays Sent to sign.
  const ccExpired = {};
  for (const way of ['remote', 'person']) {
    const expRoute = async r => {
      const b = JSON.parse(r.request().postData() || '{}');
      if (b.action !== 'clientList') return r.fallback();
      return r.fulfill({status: 200, contentType: 'application/json', headers: {'Access-Control-Allow-Origin': '*'},
        body: JSON.stringify({ok: true, canFirmSign: true, requests: [{id: 'r-exp', clientId: 'c1', status: 'sent', way, sentAt: '2026-01-01T10:00:00.000Z', expiresAt: '2026-01-31T10:00:00.000Z'}]})});
    };
    await p.route(/cloudfunctions\.net\/sign_documents$/, expRoute);
    ccExpired[way] = await p.evaluate(async () => {
      document.querySelectorAll('.overlay.open').forEach(o => closeModal(o.id));
      await T.until(() => !document.querySelector('.overlay.open'), 3000);
      openEditClient('c1');
      await T.until(() => document.querySelector('#clientModal [data-sec="contract"] button'), 5000);
      document.querySelector('#clientModal [data-sec="contract"] button').click();
      const st = () => document.querySelector('#clientModal [data-testid="client-contract-status"]');
      await T.until(() => st() && ['expired', 'sent'].includes(st().dataset.state), 20000);
      const r = {state: (st() || {dataset: {}}).dataset.state, text: (st() || {}).innerText || ''};
      closeModal('clientOverlay');
      await T.until(() => !document.getElementById('clientOverlay').classList.contains('open'), 3000);
      return r;
    });
    await p.unroute(/cloudfunctions\.net\/sign_documents$/, expRoute);
  }
  ok(ccExpired.remote.state === 'expired' && /Link expired/.test(ccExpired.remote.text) && ccExpired.person.state === 'sent' && /Sent to sign/.test(ccExpired.person.text),
    'client contracts: a remote send past its expiresAt says Link expired — send again; a Sign here send stays Sent to sign ' + JSON.stringify(ccExpired));
  // a staff login without the right "Firm's signature and stamp; client contracts" sees the status, not Send
  const ccStaff = await p.evaluate(async () => {
    document.querySelectorAll('.overlay.open').forEach(o => closeModal(o.id));
    await T.until(() => !document.querySelector('.overlay.open'), 3000);
    const key = 'schedMgr_session', raw = localStorage.getItem(key), s = JSON.parse(raw);
    localStorage.setItem(key, JSON.stringify(Object.assign({}, s, {role: 'staff', rights: ['clients', 'workers']})));
    openEditClient('c1');
    await T.until(() => document.querySelector('#clientModal [data-sec="contract"] button'), 5000);
    document.querySelector('#clientModal [data-sec="contract"] button').click();
    await T.until(() => document.querySelector('#clientModal [data-testid="client-contract-status"]'), 20000);
    const r = {status: !!document.querySelector('#clientModal [data-testid="client-contract-status"]'), send: !!document.querySelector('#clientModal [data-testid="client-contract-send"]'),
      here: !!document.querySelector('#clientModal [data-testid="client-contract-here"]'), seal: !!document.querySelector('#clientModal [data-testid="client-contract-seal"]')};
    localStorage.setItem(key, raw);
    closeModal('clientOverlay');
    await T.until(() => !document.getElementById('clientOverlay').classList.contains('open'), 3000);
    return r;
  });
  ok(ccStaff.status && !ccStaff.send && !ccStaff.here && !ccStaff.seal, 'client contracts: a login without the right sees the status, no Send to sign, Sign here or seal ' + JSON.stringify(ccStaff));
  // One open of the client window sends each contract call once (ClientContract.tsx clientContractData): the window's Contract
  // colour, the section opened and the colour checked again on the signed contracts found share one read of the three
  const ccCalls = {};
  const ccCount = req => {
    if (req.method() !== 'POST' || !/cloudfunctions\.net\/(sign_documents|contract_templates)$/.test(req.url())) return;
    let a = ''; try { a = JSON.parse(req.postData() || '{}').action || ''; } catch (e) {}
    if (['clientDocs', 'clientList', 'list'].includes(a)) ccCalls[a] = (ccCalls[a] || 0) + 1;
  };
  p.on('request', ccCount);
  const ccOpen = await p.evaluate(async () => {
    document.querySelectorAll('.overlay.open').forEach(o => closeModal(o.id));
    await T.until(() => !document.querySelector('.overlay.open'), 3000);
    openEditClient('c1');
    await T.until(() => document.querySelector('#clientModal [data-sec="contract"]') && document.querySelector('#clientModal [data-sec="contract"]').dataset.has === '1', 20000);
    document.querySelector('#clientModal [data-sec="contract"] button').click();
    await T.until(() => document.querySelectorAll('#clientModal [data-testid="client-contract-signed"]').length === 2 && document.querySelector('#clientModal [data-testid="client-contract-send"]'), 20000);
    await T.tick(1500);  // kept: the colour's second check (a signed contract found) would send its calls in this time
    const r = {signed: document.querySelectorAll('#clientModal [data-testid="client-contract-signed"]').length, has: document.querySelector('#clientModal [data-sec="contract"]').dataset.has};
    closeModal('clientOverlay');
    await T.until(() => !document.getElementById('clientOverlay').classList.contains('open'), 3000);
    return r;
  });
  p.off('request', ccCount);
  ok(ccOpen.signed === 2 && ccOpen.has === '1' && ccCalls.clientDocs === 1 && ccCalls.clientList === 1 && ccCalls.list === 1,
    'client contracts: one open of the client window (its Contract section opened, signed contracts in it) sends clientDocs, clientList and the templates list once each ' + JSON.stringify({ccOpen, ccCalls}));
  await p.evaluate(() => { switchTab('admin'); switchAdminPane('contracts'); });
  await p.evaluate(() => { window.open = window.__origOpen; window.__opened = undefined; switchAdminPane(null); switchTab('schedule'); });
  // Admin pane: users through the dispatcher
  ok(await p.evaluate(async () => { const j = await (await fetch(API_URL, {method:'POST', body: JSON.stringify({action:'listUsers'})})).json(); return (j.users||[]).some(u=>u.username==='sup1'); }), 'owner: listUsers via the dispatcher');
  ok(await p.evaluate(async () => (await (await fetch(API_URL, {method:'POST', body: JSON.stringify({action:'nope'})})).json()).error === 'Unknown action: nope'), 'unknown action answers an error');
  // A supplier login's card in Users: its supplier's workers, add and unassign
  const sw = await p.evaluate(async () => {
    switchTab('admin'); switchAdminPane('users');
    // the users list loaded (its cache filled by the pane's load)
    await T.until(() => (loadAdminCache('users_' + activeTenantIdForAdmin()) || []).some(u => u.username === 'sup1'), 15000);
    const sup = loadAdminCache('users_' + activeTenantIdForAdmin()).find(u => u.username === 'sup1');
    await openEditUserForm(sup.id);
    await T.until(() => document.querySelector('#userFormModal [data-testid="user-team"]') && document.querySelector('#userFormModal [data-testid="user-add-workers"]'), 5000);
    // the user window and "Add workers" are React (stage 6f-2), drawn into #userFormModal / #hrAssignModal
    const team = () => document.querySelector('#userFormModal [data-testid="user-team"]').textContent;
    const r = {shown: !!document.querySelector('#userFormModal [data-sec="workers"]'), before: team()};
    document.querySelector('#userFormModal [data-testid="user-add-workers"]').click();
    await T.until(() => document.getElementById('hrAssignOverlay').classList.contains('open') && document.querySelector('#hrAssignModal [data-testid="assign-worker"][data-wid="w2"]'), 5000);
    r.offered = document.querySelector('#hrAssignModal [data-testid="assign-list"]').textContent;
    r.over = document.getElementById('userFormOverlay').classList.contains('open') && document.getElementById('hrAssignOverlay').classList.contains('open');
    document.querySelector('#hrAssignModal [data-testid="assign-worker"][data-wid="w2"]').click();
    await T.until(() => document.querySelector('#hrAssignModal [data-testid="assign-worker"][data-wid="w2"]').dataset.state === 'checked', 3000);
    document.querySelector('#hrAssignModal [data-testid="assign-save"]').click();
    await T.until(() => !document.getElementById('hrAssignOverlay').classList.contains('open') && workers.find(w => w.id === 'w2').supplierId && /Dana Levi/.test(team()), 8000);
    r.after = team(); r.assignClosed = !document.getElementById('hrAssignOverlay').classList.contains('open');
    r.w2 = workers.find(w => w.id === 'w2').supplierId;
    document.querySelector('#userFormModal [data-testid="team-worker"][data-wid="w2"] [data-testid="team-unassign"]').click();
    await T.until(() => !workers.find(w => w.id === 'w2').supplierId && !/Dana Levi/.test(team()), 8000);
    r.back = workers.find(w => w.id === 'w2').supplierId; r.end = team();
    closeModal('userFormOverlay');
    return r;
  });
  ok(sw.shown && /Avi Cohen/.test(sw.before) && !/Dana Levi/.test(sw.before) && /Dana Levi/.test(sw.offered) && !/Avi Cohen/.test(sw.offered)
     && sw.over && sw.assignClosed && /Dana Levi/.test(sw.after) && sw.w2 === 's-1' && !sw.back && !/Dana Levi/.test(sw.end), 'users: a supplier login lists its supplier\'s workers; add and unassign ' + JSON.stringify(sw));
  // load whole history, then the punch log
  await p.evaluate(() => ensureAllPunches());
  ok(await waitFor(p, () => getPunchLog().length === 4), 'owner: all punches after ensureAllPunches');
  // Punch log (stage 6f-1, src/manager/Admin.tsx): 10 plates at first even with many punches
  const PL = '#adminRoot [data-testid="punchlog"]';
  for (const [w, h] of [[1280, 800], [390, 800]]) {
    await p.setViewportSize({width:w, height:h});
    const pl = await p.evaluate(async () => {
      const base = getPunchLog().slice();
      const now = Date.now(), extra = [];
      for (let i = 0; i < 60; i++) extra.push({id: 'x' + i, workerId: 'w1', workerName: 'Avi Cohen', type: i % 2 ? 'out' : 'in', time: '08:00', ts: now - i * 3600e3, date: '', site: '', clientId: 'c1'});
      __punchLogMem = null;
      try { savePunchLog(base.concat(extra)); } catch (e) {}
      switchTab('admin'); switchAdminPane('punchlog');
      await T.until(() => document.querySelectorAll('#adminRoot [data-testid="punch-row"]').length >= 10 && document.querySelector('#adminRoot [data-testid="punchlog"] [data-slot="paged-more"]'), 8000);
      const rows = document.querySelectorAll('#adminRoot [data-testid="punch-row"]').length;
      const more = !!document.querySelector('#adminRoot [data-testid="punchlog"] [data-slot="paged-more"]');
      try { savePunchLog(base); } catch (e) {}
      render();
      return [rows, more, getPunchLog().length];
    });
    ok(pl[0] === 10 && pl[1], 'punch log: 10 plates and Show more with 64 punches (' + w + 'px) ' + JSON.stringify(pl));
  }
  // A worker card left open by an earlier check would cover the tab.
  await p.evaluate(() => [...document.querySelectorAll('.overlay.open')].forEach(o => closeModal(o.id)));
  await waitFor(p, () => !document.querySelector('.overlay.open'), 3000);
  for (const [w, h] of [[390, 760], [1280, 720]]) {
    await p.setViewportSize({width:w, height:h});
    await p.evaluate(() => { switchTab('admin'); switchAdminPane(null); window.scrollTo(0,0); });
    await waitFor(p, () => !!document.querySelector('#adminRoot [data-testid="admin-tile"]'), 5000);
    await p.screenshot({path: SP + '/shot_admin_idle_' + w + '.png'});
    await p.evaluate(() => switchAdminPane('punchlog'));
    await waitFor(p, () => !!document.querySelector('#adminRoot [data-testid="punch-row"]'), 5000);
    await p.screenshot({path: SP + '/shot_admin_log_' + w + '.png'});
  }
  await p.setViewportSize({width:1280, height:720});
  // The tiles while no section is chosen; a tile opens its section; Admin lit in the menu, no breadcrumb.
  const at = await p.evaluate(async () => {
    switchTab('admin'); switchAdminPane(null);
    await T.until(() => document.querySelector('#adminRoot [data-testid="admin-tile"]') && !document.querySelector('#adminRoot [data-testid="punch-row"]'), 5000);
    return {tiles: [...document.querySelectorAll('#adminRoot [data-testid="admin-tile"]')].map(t => t.dataset.k).join(), crumb0: document.querySelector('[data-testid=shell-crumb]') ? 'crumb' : (document.querySelector('[data-testid=shell-menu] button[aria-current=page] > span:last-child') || {}).innerText?.trim(),
      noRows: !document.querySelector('#adminRoot [data-testid="punch-row"]'), oldBar: !!document.getElementById('adminPaneBar'),
      superadmin: !!document.querySelector('#adminTabs [data-k="timings"]')};
  });
  await p.click('#adminRoot [data-testid="admin-tile"][data-k="punchlog"] [role="button"]');
  await waitFor(p, () => __adminPane === 'punchlog' && !!document.querySelector('#adminRoot [data-testid="punchlog"]') && !document.querySelector('#adminRoot [data-testid="admin-tiles"]'), 5000);
  Object.assign(at, await p.evaluate(() => ({
    opened: __adminPane === 'punchlog' && !!document.querySelector('#adminRoot [data-testid="punchlog"]') && !document.querySelector('#adminRoot [data-testid="admin-tiles"]'),
    crumb: !document.querySelector('[data-testid=shell-crumb]'),
    figs: [...document.querySelectorAll('#adminRoot [data-slot="figures"] button span:first-of-type')].map(x => x.textContent).join()})));
  // Entering the tab again (Admin in the menu) brings the tiles back: no section is kept from before.
  at.back = await p.evaluate(async () => { switchTab('dashboard'); switchTab('admin');
    await T.until(() => __adminPane === null && document.querySelector('#adminRoot [data-testid="admin-tiles"]'), 5000);
    const back = __adminPane === null && !!document.querySelector('#adminRoot [data-testid="admin-tiles"]');
    switchAdminPane('punchlog'); // the checks below go on in the Punch Log
    await T.until(() => document.querySelector('#adminRoot [data-testid="punchlog"] [data-testid="punch-row"]') && !document.querySelector('#adminRoot [data-testid="admin-tiles"]'), 5000);
    return back; });
  // A super-admin also gets the Scanner, the Archive and the Scanner lab tile (it opens /scan-lab/ in a new tab).
  ok(at.tiles === 'punchlog,firms,users,contracts' + (at.superadmin ? ',scanner,archive,scanlab' : '') && at.crumb0 === 'Admin' && at.noRows && !at.oldBar && at.opened && at.crumb && at.figs === 'Total IN,Total OUT,Today,Total' && at.back,
    'admin: four tiles while no section is chosen — Contract templates the fourth (and the Scanner and the Scanner lab for a super-admin), a tile opens its section (no breadcrumb), the figures, back to the tiles on entering the tab again ' + JSON.stringify(at));
  // The filters: Radix selects for the worker, client and type; the client filter uses the punch's own clientId.
  const pickFilter = async (k, label) => {
    await p.click(PL + ' [data-testid="punch-filter-' + k + '"]'); await p.waitForSelector('[role="option"]');
    if (label != null) await p.getByRole('option', {name: label, exact: true}).click(); else await p.keyboard.press('Escape');
    // the list closes with the pick, the log drawn again under the new filter in the same render
    await p.waitForSelector('[role="option"]', {state: 'detached', timeout: 5000});
  };
  const count = () => p.evaluate(sel => document.querySelector(sel + ' [data-testid="punch-count"]').textContent, PL);
  // The date filter is the one Date Picker: its calendar opens at the newest day with punches, only the days
  // that have punches can be picked, a picked day keeps that day's punches, "All dates" empties it.
  const df = {all0: await count()};
  await p.click(PL + ' [data-testid="punch-filter-date"]'); await p.waitForSelector('[data-slot="date-calendar"]');
  Object.assign(df, await p.evaluate(() => {
    const cells = [...document.querySelectorAll('[data-slot="date-calendar"] [data-day]')];
    const on = cells.filter(c => { const b = c.querySelector('button'); return b && !b.disabled; }).map(c => c.dataset.day);
    const days = new Set(getPunchLog().map(e => localYMD(new Date(e.ts))));
    return {on, punchDays: on.every(d => days.has(d)), clear: !!document.querySelector('[data-testid="date-clear"]'), native: !!document.querySelector('input[type=date]')};
  }));
  df.newest = [...df.on].sort().pop();
  if (df.newest) { await p.click('[data-slot="date-calendar"] [data-day="' + df.newest + '"] button');
    // the picked day shown on the filter (d/m/y), the log filtered in the same render
    await p.waitForFunction(([sel, d]) => document.querySelector(sel + ' [data-testid="punch-filter-date"]').innerText.trim() === d.slice(8, 10) + '/' + d.slice(5, 7) + '/' + d.slice(0, 4),
      [PL, df.newest], {timeout: 5000}).catch(() => {}); }
  df.shown = await p.evaluate(sel => document.querySelector(sel + ' [data-testid="punch-filter-date"]').innerText.trim(), PL);
  df.one = await count();
  df.rows = await p.evaluate(sel => document.querySelectorAll(sel + ' [data-testid="punch-row"]').length, PL);
  await p.click(PL + ' [data-testid="punch-filter-date"]'); await p.waitForSelector('[data-testid="date-clear"]');
  await p.click('[data-testid="date-clear"]');
  await p.waitForFunction(([sel, n]) => document.querySelector(sel + ' [data-testid="punch-count"]').textContent === n, [PL, df.all0], {timeout: 5000}).catch(() => {});
  df.all1 = await count();
  const ymdToDmy = d => d ? d.slice(8, 10) + '/' + d.slice(5, 7) + '/' + d.slice(0, 4) : '';
  ok(df.on.length >= 1 && df.punchDays && df.clear && !df.native && df.shown === ymdToDmy(df.newest) && df.rows > 0 && df.all1 === df.all0,
    'date filter: the Date Picker — only the days with punches can be picked, a picked day filters the log, All dates brings every punch back ' + JSON.stringify(df));
  const siteName = id => p.evaluate(cid => clients.find(c => c.id === cid).name, id);
  await pickFilter('client', await siteName('c2'));
  const c2rows = await count();
  ok(c2rows === '4 records', 'client filter uses the punch clientId (Site B → ' + c2rows + ')');
  await pickFilter('client', 'All clients');
  // A plate: ⋮ (Edit, Delete); Select — no boxes until the Select button, then tick two, Delete → Undo keeps them.
  const pls = {};
  pls.box0 = await p.evaluate(sel => !document.querySelector(sel + ' .og-box'), PL);
  await p.click(PL + ' [data-testid="punch-row"] button[aria-label="Actions"] >> nth=0'); await p.waitForSelector('[role="menuitem"]');
  pls.menu = await p.evaluate(() => [...document.querySelectorAll('[role="menuitem"]')].map(b => b.innerText.trim()).join());
  await p.keyboard.press('Escape');
  await p.waitForSelector('[role="menuitem"]', {state: 'detached', timeout: 5000});
  pls.n0 = await p.evaluate(() => getPunchLog().length);
  pls.c0 = await count();
  await p.click(PL + ' [data-testid="punch-select"] button:has-text("Select")');
  await p.waitForSelector(PL + ' .og-box', {timeout: 5000}).catch(() => {});
  pls.shown = await p.evaluate(sel => document.querySelectorAll(sel + ' .og-box').length > 0, PL);
  const selected = n => p.waitForFunction(n => new RegExp('^' + n + ' ').test((document.querySelector('[data-testid="select-bar"] b') || {}).textContent || ''), n, {timeout: 3000}).catch(() => {});
  await p.click(PL + ' [data-testid="punch-row"] >> nth=0', {position: {x: 30, y: 14}}); await selected(1);
  await p.click(PL + ' [data-testid="punch-row"] >> nth=1', {position: {x: 30, y: 14}}); await selected(2);
  pls.count = await p.evaluate(() => (document.querySelector('[data-testid="select-bar"] b') || {}).textContent);
  pls.noWindow = await p.evaluate(() => !document.querySelector('[data-testid="punch-window"]'));
  await p.click('[data-testid="select-bar"] button:has-text("Delete")');
  // the snack up and the two plates hidden from the log
  await p.waitForFunction(([sel, c0]) => !!document.querySelector('[data-testid="undo-snack"]') && document.querySelector(sel + ' [data-testid="punch-count"]').textContent !== c0,
    [PL, pls.c0], {timeout: 5000}).catch(() => {});
  pls.snack = await p.evaluate(() => /2 punches/.test(document.querySelector('[data-testid="undo-snack"]').textContent));
  pls.hidden = await count();
  await p.click('[data-testid="undo-snack"] button');
  await p.waitForFunction(([sel, c0, n0]) => !document.querySelector('[data-testid="undo-snack"]') && getPunchLog().length === n0 && document.querySelector(sel + ' [data-testid="punch-count"]').textContent === c0,
    [PL, pls.c0, pls.n0], {timeout: 5000}).catch(() => {});
  pls.kept = await p.evaluate(n0 => getPunchLog().length === n0, pls.n0);
  pls.back = await count();
  ok(pls.box0 && pls.menu === 'Edit,Delete' && pls.shown && pls.count === '2 selected' && pls.noWindow && pls.snack && pls.hidden === '2 records' && pls.kept && pls.back === '4 records',
    'punch log: ⋮ (Edit, Delete); no boxes until Select, then a tap ticks a plate, Delete two through Undo ' + JSON.stringify(pls));
  // A delete is awaited on the server (batch writes): a failure puts back the punches not deleted and says so
  // (perf review admin-tab-6). The server's delete is stood in for (nothing is really deleted), the cache restored after.
  const pdf = await p.evaluate(async () => {
    const b = await window.__fsBackendLoad, real = b.deletePunches, keep = getPunchLog().map(e => ({...e}));
    const two = keep.slice(0, 2).map(e => String(e.id)), calls = [];
    b.deletePunches = async (t, ids) => { calls.push(ids.map(String)); const e = new Error('stand-in failure'); e.done = [ids[0]]; throw e; };
    window.ManagerBridge.deletePunches(two);
    const hidden = getPunchLog().filter(e => two.includes(String(e.id))).length;
    await T.until(() => /not deleted/.test(document.body.innerText), 3000);
    const r = {hidden, calls, toast: /The punches were not deleted — stand-in failure/.test(document.body.innerText),
      first: getPunchLog().some(e => String(e.id) === two[0]), second: getPunchLog().some(e => String(e.id) === two[1])};
    b.deletePunches = real; savePunchLog(keep); render();
    return r;
  });
  ok(pdf.hidden === 0 && pdf.calls.length === 1 && pdf.calls[0].length === 2 && pdf.toast && !pdf.first && pdf.second,
    'punch log: a delete is one awaited batch call; a failure brings back the punches not deleted and says so ' + JSON.stringify(pdf));
  // The punch window: a tap opens it; the notes and the type are saved, marked edited by admin.
  const pid = await p.evaluate(sel => document.querySelector(sel + ' [data-testid="punch-row"]').dataset.pid, PL);
  const pw = {};
  const pBefore = await p.evaluate(id => ({...getPunchLog().find(e => String(e.id) === id)}), pid);
  await p.click(PL + ' [data-testid="punch-row"] >> nth=0', {position: {x: 30, y: 14}}); await p.waitForSelector('[data-testid="punch-window"]');
  pw.title = await p.evaluate(() => /Edit Punch Record/.test(document.querySelector('[data-testid="window"]').innerText));
  await p.fill('[data-testid="punch-notes"]', 'checked by e2e');
  await p.click('[data-testid="punch-save"]');
  await p.waitForFunction(id => { const e = getPunchLog().find(x => String(x.id) === id); return !!e && e.notes === 'checked by e2e' && !!e.editedAt && !document.querySelector('[data-testid="punch-window"]'); },
    pid, {timeout: 8000}).catch(() => {});
  const pAfter = await p.evaluate(id => ({...getPunchLog().find(e => String(e.id) === id)}), pid);
  // editedBy stays local (updatePunch writes type, time, site, notes, clientId and editedAt); the live listener may bring the row back without it.
  pw.saved = pAfter.notes === 'checked by e2e' && !!pAfter.editedAt && pAfter.type === pBefore.type && pAfter.clientId === pBefore.clientId;
  if (!pw.saved) pw.rows = [pBefore, pAfter];
  pw.closed = await p.evaluate(() => !document.querySelector('[data-testid="punch-window"]'));
  await p.evaluate(id => { const log = getPunchLog(); const e = log.find(x => String(x.id) === id); e.notes = ''; savePunchLog(log); render(); }, pid);
  ok(pw.title && pw.saved && pw.closed, 'punch log: a tap opens the punch window; Save writes the notes and editedAt ' + JSON.stringify(pw));
  // The punch window's time edit keeps the shift whole: an OUT punched the next morning (IN Mon 08:00, OUT Tue
  // 07:55) corrected to 17:00 lands on Monday (a 9h shift, its date moved too), an OUT after a 22:00 IN corrected
  // to 23:30 stays that evening, and a lone punch keeps its own day.
  const pe = await p.evaluate(() => {
    const base = getPunchLog().slice(), at = (d, h, m) => new Date(2026, 9, d, h, m);
    const mk = (id, type, d, h, m) => { const t = at(d, h, m); return {id, workerId: 'pe-w', workerName: 'Edit Test', type, ts: t.toISOString(), time: String(h).padStart(2, '0') + ':' + String(m).padStart(2, '0'), date: String(d).padStart(2, '0') + '/10/2026', site: '', clientId: 'c1'}; };
    const r = {};
    const edit = (id, time) => { ManagerBridge.savePunch(id, {type: getPunchLog().find(e => e.id === id).type, time, site: 'c1', notes: ''}); return getPunchLog().find(e => e.id === id); };
    const lenH = (a, b) => (new Date(b.ts) - new Date(a.ts)) / 36e5;
    try {
      savePunchLog(base.concat([mk('pe-i1', 'in', 5, 8, 0), mk('pe-o1', 'out', 6, 7, 55)]));
      const o1 = edit('pe-o1', '17:00'); r.mon = lenH(getPunchLog().find(e => e.id === 'pe-i1'), o1); r.monDate = o1.date;
      savePunchLog(base.concat([mk('pe-i2', 'in', 12, 22, 0), mk('pe-o2', 'out', 13, 5, 0)]));
      const o2 = edit('pe-o2', '23:30'); r.eve = lenH(getPunchLog().find(e => e.id === 'pe-i2'), o2);
      savePunchLog(base.concat([mk('pe-x', 'out', 20, 7, 0)]));
      const x = edit('pe-x', '23:00'); r.lone = new Date(x.ts).getDate() + ' ' + x.date;
    } finally { savePunchLog(base); render(); }
    return r;
  });
  ok(pe.mon === 9 && pe.monDate === '05/10/2026' && pe.eve === 1.5 && pe.lone === '20 20/10/2026',
    'punch window: an edited time lands on the day that keeps the shift whole (9h, not 33h; 1.5h, not 25.5h), a lone punch keeps its day ' + JSON.stringify(pe));
  // By Client: a section per client with its workers.
  await p.click(PL + ' [data-testid="punchlog-view"] [data-v="clients"]');
  await p.waitForSelector(PL + ' [data-testid="punch-client"][data-cid="c2"] [data-testid="punch-sub"]', {timeout: 5000}).catch(() => {});
  const bc = await p.evaluate(sel => ({secs: document.querySelectorAll(sel + ' [data-testid="punch-client"]').length, n: clients.length,
    dana: /Dana Levi/.test((document.querySelector(sel + ' [data-testid="punch-client"][data-cid="c2"]') || {}).innerText || ''), subs: document.querySelectorAll(sel + ' [data-testid="punch-client"][data-cid="c2"] [data-testid="punch-sub"]').length,
    noFilters: !document.querySelector(sel + ' [data-testid="punch-filters"]')}), PL);
  await p.click(PL + ' [data-testid="punchlog-view"] [data-v="log"]');
  await p.waitForSelector(PL + ' [data-testid="punch-filters"]', {timeout: 5000}).catch(() => {});
  ok(bc.secs === bc.n && bc.dana && bc.subs >= 1 && bc.noFilters, 'punch log: By Client — a section per client, its workers and their last punches ' + JSON.stringify(bc));
  // Clear Log behind the Alert Dialog: the months with their counts; Delete only with a month and DELETE typed; Cancel deletes nothing.
  await p.click(PL + ' [data-testid="punch-clear"]'); await p.waitForSelector('[data-testid="clear-log"]');
  const clr = {};
  clr.months = await p.evaluate(() => document.querySelectorAll('[data-testid="clear-month"]').length);
  clr.off0 = await p.evaluate(() => document.querySelector('[data-testid="clear-submit"]').disabled);
  await p.click('[data-testid="clear-month"] >> nth=0');
  // the month ticked (its box checked); Delete still off without DELETE typed
  await p.waitForSelector('[data-testid="clear-month"] [data-state="checked"]', {timeout: 3000}).catch(() => {});
  clr.off1 = await p.evaluate(() => document.querySelector('[data-testid="clear-submit"]').disabled);
  await p.fill('[data-testid="clear-confirm"]', 'DELETE');
  await p.waitForFunction(() => !document.querySelector('[data-testid="clear-submit"]').disabled, null, {timeout: 3000}).catch(() => {});
  clr.on = await p.evaluate(() => !document.querySelector('[data-testid="clear-submit"]').disabled && /record/.test(document.querySelector('[data-testid="clear-submit"]').textContent));
  await p.click('[data-testid="clear-log"] button:has-text("Cancel")');
  await p.waitForSelector('[data-testid="clear-log"]', {state: 'detached', timeout: 5000}).catch(() => {});
  clr.closed = await p.evaluate(() => !document.querySelector('[data-testid="clear-log"]'));
  clr.kept = await p.evaluate(n0 => getPunchLog().length === n0, pls.n0);
  ok(clr.months >= 1 && clr.off0 && clr.off1 && clr.on && clr.closed && clr.kept, 'punch log: Clear Log asks in the Alert Dialog — months, DELETE typed, Cancel keeps every punch ' + JSON.stringify(clr));
  await pickFilter('client', await siteName('c1'));
  const c1rows = await count();
  ok(c1rows === '0 records', 'client filter: Avi\'s current client has no punches (' + c1rows + ')');
  await pickFilter('client', 'All clients');
  // CSV columns
  const [csv, csvBom] = await p.evaluate(async () => { let txt='', bom=''; const orig=URL.createObjectURL; URL.createObjectURL = b => { b.text().then(t=>txt=t); b.arrayBuffer().then(a=>bom=[...new Uint8Array(a).slice(0,3)].join()); return 'blob:x'; }; HTMLAnchorElement.prototype.click = function(){}; await exportPunchCSV(); await T.until(() => txt && bom, 5000); URL.createObjectURL=orig; return [txt, bom]; });
  ok(csvBom === '239,187,191', 'CSV: starts with a UTF-8 BOM, so Excel shows Hebrew names ' + csvBom);
  const lines = csv.split('\n').map(l => l.split('","').length);
  ok(lines.length === 5 && lines.every(n => n === lines[0]) && lines[0] === 10, 'CSV: every row has the 10 header columns');
  ok(/"8","n-p\d"/.test(csv), 'CSV: GPS Accuracy is filled (8) and Notes follow it');
  // payable by supplier
  await p.evaluate(async () => { switchTab('accounting'); await ManagerBridge.setPeriod('all'); });
  const billing = await p.evaluate(async () => { setAccTab('billing');
    // the payable table drawn with its supplier rows (the Agency row below)
    await T.until(() => document.querySelector('#accountingRoot [data-testid=acc-payable]') && document.querySelector('#accountingRoot [data-testid=payable-row] .og-plate'), 8000);
    const el = document.querySelector('#accountingRoot [data-testid=acc-payable]');
    const r = {pay: el ? el.innerText : '', shown: !!document.querySelector('#accountingRoot [data-testid=acc-billable]'), rows: document.querySelectorAll('#accountingRoot [data-testid=billable-row]').length};
    // A tap on the supplier's line: its workers behind the sum.
    const row = document.querySelector('#accountingRoot [data-testid=payable-row] .og-plate');
    if (row) { row.dispatchEvent(new PointerEvent('pointerdown', {bubbles: true, pointerType: 'touch', isPrimary: true})); row.dispatchEvent(new PointerEvent('pointerup', {bubbles: true, pointerType: 'touch', isPrimary: true}));
      await T.until(() => /Total/.test((document.querySelector('[data-testid=acc-detail]') || {}).innerText || ''), 3000); }
    r.detail = ((document.querySelector('[data-testid=acc-detail]') || {}).innerText || '').replace(/\s+/g, ' ');
    document.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true}));
    await T.until(() => !document.querySelector('[data-testid=acc-detail]'), 3000);
    setAccTab('salary'); return r; });
  const pay = billing.pay, bill = {shown: billing.shown, rows: billing.rows};
  ok(!/No supplier assigned/.test(pay), 'Payable by supplier: no row for workers without a supplier');
  ok(!bill.shown && bill.rows === 0, 'Billable by client: hidden when no client has a billing rate ' + JSON.stringify(bill));
  ok(/Agency\s+8\.0h\s+₪40/.test(pay), 'Agency row: 8h × default commission 5 = ₪40 ' + JSON.stringify(pay));
  ok(/Avi Cohen 8\.0h ₪40 Total 8\.0h ₪40/.test(billing.detail), 'Payable by supplier: a tap shows the workers behind the sum ' + JSON.stringify(billing.detail));
  // Daily pay: Dana (1 day, 4h, own rate 40) paid by the day; then 5 days set by hand.
  // The days are set by hand in the pay window (period 'all' picked in Salary).
  const dp = await p.evaluate(async () => {
    const dana = () => ManagerAcc.salaryEntriesFor(accData(), 'all').byWorker.w2, w2 = workers.find(w => w.id === 'w2');
    const sum = () => ManagerAcc.buildSalaryExportRows(accData(), 'all').filter(r => r.worker === 'Dana Levi').reduce((s, r) => s + r.pay, 0);
    const out = {hourly: dana().total, hourlyExport: sum()};
    w2.payMode = 'daily'; render(); out.daily = dana().total; out.dailyExport = sum(); out.days = dana().countedDays;
    openPayModal('w2');
    await T.until(() => document.getElementById('payDays') && document.querySelector('#payModal [data-testid=pay-save]'), 3000);
    out.daysField = !!document.getElementById('payDays') && document.getElementById('payDays').placeholder === '1';
    T.fill('payDays', '5'); await T.tick(20);   // React commits the typed value to its state (no sign of it in the page to wait for)
    document.querySelector('#payModal [data-testid=pay-save]').click();
    await T.until(() => dana().total !== out.daily, 3000);
    out.over = dana().total; out.overExport = sum();
    setAccTab('salary');
    const danaRow = () => [...document.querySelectorAll('#accountingRoot [data-testid=sal-table] tbody tr')].find(r => r.textContent.includes('Dana Levi'));
    await T.until(danaRow, 3000);
    const row = danaRow();
    if (row) { row.querySelector('td:nth-child(2)').click(); await T.until(() => document.querySelector('[data-testid=window] [data-testid=sal-det]'), 3000); }
    const det = document.querySelector('[data-testid=window] [data-testid=sal-det]');
    out.cellInput = out.daysField && !!row && !row.querySelector('input') && !!det && /punches: 1/.test(det.textContent);
    document.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true}));
    await T.until(() => !document.querySelector('[data-testid=window] [data-testid=sal-det]'), 3000);
    out.aviDays = ManagerAcc.salaryEntriesFor(accData(), 'all').byWorker.w1.countedDays;
    delete w2.dayOverrides; delete w2.payMode; render(); out.back = dana().total;
    return out;
  });
  // Upload hours → Enter by hand, through the buttons: consecutive dates; a daily worker sends dates only,
  // an hourly worker's date-only row is explained, not dropped.
  const mu = await p.evaluate(async () => {
    const r = {};
    const click = sel => document.querySelector(sel).click();
    const pend = async () => ((await (await fetch(API_URL,{method:'POST',body:JSON.stringify({action:'loadPendingHours'})})).json()).batches||[]).length;
    workers.find(w => w.id === 'w2').payMode = 'daily';
    openHoursImportModal('w2');
    const addBtn = () => document.querySelector('#hoursImportModal [data-testid="hours-add-row"]');
    // a row added: drawn before the next tap, which takes the day after the last row's
    const nRows = () => document.querySelectorAll('#hoursManualRows [data-row]').length;
    const addRow = async () => { const n = nRows(); addBtn().click(); await T.until(() => nRows() > n, 3000); };
    await T.until(addBtn, 3000);
    await addRow(); await addRow(); await addRow();
    r.dates = [...document.querySelectorAll('#hoursManualRows [data-row]')].map(i => i.dataset.date);
    r.btnOn = !document.getElementById('hoursImportSubmitBtn').disabled;
    const before = await pend();
    click('#hoursImportSubmitBtn');
    for(let i = 0; i < 40 && await pend() === before; i++) await new Promise(res => setTimeout(res, 150));
    r.sentDaily = (await pend()) - before;
    // The first send is done only when its reply cleared the rows; reopening sooner lets that reply clear the next row.
    for(let i = 0; i < 40 && document.querySelector('#hoursManualRows [data-row]'); i++) await new Promise(res => setTimeout(res, 100));
    closeModal('hoursImportOverlay');
    delete workers.find(w => w.id === 'w2').payMode;
    openHoursImportModal('w2');
    await T.until(() => addBtn() && !nRows(), 3000);
    await addRow();
    const before2 = await pend();
    // The toasts shown (src/manager/toast.ts draws each into #toast).
    const toasts = [], toastEl = document.getElementById('toast');
    const seen = new MutationObserver(() => { const t = toastEl.textContent; if(t && toasts[toasts.length - 1] !== t) toasts.push(t); });
    seen.observe(toastEl, {childList: true, subtree: true, characterData: true});
    click('#hoursImportSubmitBtn');
    for(let i = 0; i < 40 && !toasts.length; i++) await new Promise(res => setTimeout(res, 100));
    // kept as a pause: the window in which nothing more may come (no second toast, no batch sent — sentHourly 0)
    await new Promise(res => setTimeout(res, 300));
    seen.disconnect();
    r.sentHourly = (await pend()) - before2; r.toast = toasts.join(' | ');
    closeModal('hoursImportOverlay');
    return r;
  });
  const dd = d => { const x = new Date(d + 'T12:00'); x.setDate(x.getDate() + 1); return x.toISOString().slice(0, 10); };
  ok(mu.dates.length === 3 && mu.dates[1] === dd(mu.dates[0]) && mu.dates[2] === dd(mu.dates[1]) && mu.btnOn, 'upload hours: each new shift takes the next day ' + JSON.stringify(mu));
  ok(mu.sentDaily === 1, "upload hours: a daily worker's dates alone are sent " + JSON.stringify(mu));
  ok(mu.sentHourly === 0 && /paid by the hour/.test(mu.toast), "upload hours: an hourly worker's date-only shift is explained, not sent " + JSON.stringify(mu));
  ok(dp.hourly > 0 && dp.hourlyExport === dp.hourly, 'daily pay: hourly first, Salary = export ' + JSON.stringify(dp));
  ok(dp.daily === 40 && dp.dailyExport === 40 && dp.days === 1 && dp.cellInput && dp.aviDays === 1, 'daily pay: 1 day × 40 in Salary and in the export', JSON.stringify(dp));
  ok(dp.over === 200 && dp.overExport === 200 && dp.back === dp.hourly, 'daily pay: 5 days set by hand → 200, back to hourly → same as before', JSON.stringify(dp));
  await payrollCheck(p, 'manager', ['groupPunchesIntoShifts', 'analyzeDayPunches', 'effectiveRates', 'shiftPay', 'shiftPayFor', 'salaryPeriodKey', 'dayOverride', 'wOwnRate', 'localYMD'].concat(['travelPay']));
  // Accountant report: the Summary sheet carries the Salary figures (salaryEntriesFor), a total row and the Shifts sheet.
  const acc = await p.evaluate(async () => {
    await loadXlsx();
    let wb = null, name = ''; const orig = XLSX.writeFile; XLSX.writeFile = (w, n) => { wb = w; name = n; };
    switchTab('accounting'); setAccTab('salary'); await ManagerBridge.setPeriod('all');
    await T.until(() => document.querySelector('#accountingRoot [data-testid=sal-export]'), 3000);
    document.querySelector('#accountingRoot [data-testid=sal-export]').click(); await T.until(() => document.querySelector('[data-testid=sal-export-accountant]'), 3000);
    document.querySelector('[data-testid=sal-export-accountant]').click(); await T.until(() => wb, 5000); XLSX.writeFile = orig;
    await ManagerBridge.setPeriod('week');
    if(!wb) return {none: true};
    const sum = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], {header: 1});
    const avi = sum.find(r => r[0] === 'Avi Cohen') || [], tot = sum.find(r => r[0] === 'Total') || [];
    const e = salaryEntriesFor('all').byWorker.w1;
    return {name, sheets: wb.SheetNames, pay: avi[10], want: Math.round(e.total * 100) / 100, hours: avi[9], days: avi[5], total: tot[12],
      shifts: XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[1]], {header: 1}).length};
  });
  ok(!acc.none && /^accountant-all-/.test(acc.name) && acc.sheets.length === 2 && acc.pay === acc.want && acc.pay > 0 && acc.hours > 0 && acc.days >= 1 && acc.total >= acc.pay && acc.shifts > 1,
    'accountant report: Summary = Salary figures, total row, Shifts sheet ' + JSON.stringify(acc));
  // Stage 6e: the numbers of the React Accounting tab = the old tab's code (tests/accounting/legacy.mjs, run here
  // on the page's own data) — every Salary row and total, the figures, the alerts, the billing rows and their
  // details, the pay window, and the tables the exports write (salary Excel / CSV, the accountant workbook).
  await p.addScriptTag({content: require('fs').readFileSync(require('path').join(__dirname, '..', 'accounting', 'legacy.mjs'), 'utf8').replace(/^export function /gm, 'function ') + '\nwindow.legacyAccounting = legacyAccounting;'});
  const nums = await p.evaluate(async () => {
    const out = {diffs: [], checked: 0};
    const eq = (a, b, what) => { out.checked++; if (JSON.stringify(a) !== JSON.stringify(b)) out.diffs.push(what + ': ' + JSON.stringify(a) + ' vs old ' + JSON.stringify(b)); };
    const root = document.getElementById('accountingRoot');
    const keepClients = JSON.parse(JSON.stringify(clients));
    clients.forEach((c, i) => { c.billRate = 70; c.rateMode = i ? 'fixed' : 'tiered'; c.fixedBillRate = 55; });  // billing rates, so Billable by client has rows
    const w1 = workers.find(w => w.id === 'w1'), keepW1 = JSON.parse(JSON.stringify(w1)); w1.travelAllowance = 12.5;
    render();
    await loadXlsx();
    const money2 = n => '₪' + (Math.round((Number(n) || 0) * 100) / 100).toLocaleString('en-US'), money0 = n => '₪' + n.toFixed(0), hrs1 = h => tr('{h}h', {h: h.toFixed(1)});
    for (const period of ['week', 'month', 'all']) {
      switchTab('accounting'); setAccTab('salary'); await ManagerBridge.setPeriod(period);
      const O = legacyAccounting({workers, clients, suppliers, log: getPunchLog(), tr, uiLocale: uiLocale(), session: null, hrUsers: hrUsers(), isFirmAdmin: isFirmAdminSession(), Payroll});
      const F = O.salaryFigures(period, '');
      // the period's table drawn: its rows are the old code's (compared in full below)
      await T.until(() => JSON.stringify([...root.querySelectorAll('[data-testid=sal-table] tbody tr')].map(t => t.dataset.rowId)) === JSON.stringify(F.rows.map(r => r.workerId))
        && root.querySelector('[data-testid=acc-figs] [data-slot=figures] b'), 3000);
      // Salary: the rows (Data Table) and the totals.
      const rows = [...root.querySelectorAll('[data-testid=sal-table] tbody tr')].map(tr0 => { const c = [...tr0.cells].map(x => x.innerText.trim()); return {id: tr0.dataset.rowId, worker: c[0], hours: c[1], days: c[3], pay: c[5], travel: c[6], total: c[7]}; });
      eq(rows.map(r => r.id), F.rows.map(r => r.workerId), period + ' salary rows');
      F.rows.forEach((r, i) => { const d = rows[i] || {};
        eq([d.worker, d.hours, d.days, d.pay, d.travel, d.total], [r.worker, hrs1(r.hours), String(r.days), r.pay > 0 ? money2(r.pay) : '—', r.travel > 0 ? money2(r.travel) : '—', r.total > 0 ? money2(r.total) : '—'], period + ' row ' + r.workerId); });
      const sum = [...root.querySelectorAll('[data-testid=acc-figs] [data-slot=figures] b')].slice(0, 3).map(b => b.innerText.trim());
      eq(sum, [money2(F.totals.pay), F.totals.travel > 0 ? money2(F.totals.travel) : '—', money2(F.totals.total)], period + ' salary figures');
      const foot = [...root.querySelectorAll('[data-testid=sal-table] tfoot td')].map(x => x.innerText.trim());
      if (F.rows.length) eq([foot[1], foot[5], foot[7]], [hrs1(F.totals.hours), money2(F.totals.pay), money2(F.totals.total)], period + ' table totals');
      // The figures on top (shown on the other tabs) and the alerts.
      setAccTab('alerts');
      await T.until(() => root.querySelectorAll('[data-testid=alert-row]').length === F.alerts.length && root.querySelector('[data-testid=acc-figs] [data-slot=figures] b'), 3000);
      eq([...root.querySelectorAll('[data-testid=acc-figs] [data-slot=figures] b')].slice(0, 3).map(b => b.innerText.trim()), sum, period + ' figures (the same on every section)');
      eq([...root.querySelectorAll('[data-testid=alert-row]')].map(a => a.innerText.replace(/\s+/g, ' ').trim()), F.alerts.map(a => (a.title + ' ' + a.sub).replace(/\s+/g, ' ').trim()), period + ' alerts');
      // Billing: Payable by supplier (and its detail windows), by HR, Billable by client (and its details).
      setAccTab('billing');
      const SP = O.supplierPayableFigures(F.entries);
      await T.until(() => root.querySelectorAll('[data-testid=payable-row]').length === SP.rows.length && !root.querySelector('[data-testid=alert-row]'), 3000);
      eq([...root.querySelectorAll('[data-testid=payable-row]')].map(r => [r.dataset.sid, r.innerText.replace(/\s+/g, ' ').trim()]), SP.rows.map(r => [r.id, (suppliers.find(x => x.id === r.id).name + ' ' + hrs1(r.hours) + ' ' + r.shown)]), period + ' payable by supplier');
      for (const d of SP.details) {
        T.tap(root.querySelector('[data-testid=payable-row][data-sid="' + d.id + '"]'));
        await T.until(() => document.querySelectorAll('[data-testid=acc-detail] .grid-cols-\\[1fr_auto_auto\\]').length === d.rows.length + 1, 3000);
        const lines = [...document.querySelectorAll('[data-testid=acc-detail] .grid-cols-\\[1fr_auto_auto\\]')].map(x => [...x.children].map(c => c.innerText.trim()));
        eq(lines, [...d.rows.map(r => [r.n, r.h, r.m]), [tr('Total'), d.total.h, d.total.m]], period + ' supplier detail ' + d.id);
        T.esc(); await T.until(() => !document.querySelector('[data-testid=acc-detail]'), 3000);
      }
      eq([...root.querySelectorAll('[data-testid=hr-payable-row]')].length, O.hrPayableFigures(F.entries).length, period + ' payable by HR');
      const CB = O.clientBillableFigures(F.clientBillEntries, F.entries);
      eq([...root.querySelectorAll('[data-testid=billable-row]')].map(r => [r.dataset.cid, r.innerText.replace(/\s+/g, ' ').trim()]), CB.map(r => [r.id, clients.find(x => x.id === r.id).name + ' ' + hrs1(r.hours) + ' · ' + r.mode + ' ' + r.shown]), period + ' billable by client');
      for (const c of CB) {
        T.tap(root.querySelector('[data-testid=billable-row][data-cid="' + c.id + '"]'));
        await T.until(() => document.querySelectorAll('[data-testid=acc-detail] .grid-cols-\\[1fr_auto_auto\\]').length === c.detail.rows.length + 1, 3000);
        const lines = [...document.querySelectorAll('[data-testid=acc-detail] .grid-cols-\\[1fr_auto_auto\\]')].map(x => [...x.children].map(e => e.innerText.trim()));
        eq(lines, [...c.detail.rows.map(r => [r.n, r.h, '']), [tr('Total'), c.detail.total.h, c.detail.total.m]], period + ' client detail ' + c.id);
        T.esc(); await T.until(() => !document.querySelector('[data-testid=acc-detail]'), 3000);
      }
      // The pay window: the days counted (a daily worker) and the client's rate in the placeholder.
      const w2 = workers.find(w => w.id === 'w2'); w2.payMode = 'daily';
      openPayModal('w2');
      const pw = O.payWindowFigures('w2', period, F.entries);
      await T.until(() => document.getElementById('payDays') && document.getElementById('payDays').placeholder === String(pw.counted), 3000);
      eq(document.getElementById('payDays').placeholder, String(pw.counted), period + ' pay window: days counted');
      closeModal('payOverlay'); await T.until(() => !document.getElementById('payOverlay').classList.contains('open'), 3000); delete w2.payMode;
      // The exports: the tables written (the aoa SheetJS gets), every format, and the accountant workbook.
      const sheets = []; const origA = XLSX.utils.aoa_to_sheet, origW = XLSX.writeFile;
      XLSX.utils.aoa_to_sheet = aoa => { sheets.push(JSON.parse(JSON.stringify(aoa))); return origA(aoa); }; XLSX.writeFile = () => {};
      setAccTab('salary'); await T.until(() => root.querySelector('[data-testid=sal-export]'), 3000);
      root.querySelector('[data-testid=sal-export]').click(); await T.until(() => document.querySelector('[data-testid=sal-export-excel]'), 3000);
      document.querySelector('[data-testid=sal-export-excel]').click(); await T.until(() => sheets.length === 1, 3000);
      eq(sheets[0], JSON.parse(JSON.stringify(O.salaryExportAoa(period))), period + ' salary export');
      const month = O.salaryMonthOf(period), docs = month ? await hourApprovalsOf(month, true) : null;
      const AS = O.accountantSheets(period, docs, (activeTenantProfile() || {}).companyName || '');
      root.querySelector('[data-testid=sal-export]').click(); await T.until(() => document.querySelector('[data-testid=sal-export-accountant]'), 3000);
      // every sheet of the workbook written: the salary export's one, then the summary, the shifts and (with a month) the approvals
      document.querySelector('[data-testid=sal-export-accountant]').click(); await T.until(() => sheets.length >= 3 + (AS.approvals ? 1 : 0), 5000);
      eq(sheets.slice(1), JSON.parse(JSON.stringify([AS.summary, AS.shifts, ...(AS.approvals ? [AS.approvals] : [])])), period + ' accountant workbook');
      if (SP.rows.length) {
        setAccTab('billing'); await T.until(() => root.querySelector('[data-testid=payable-excel]'), 3000); sheets.length = 0;
        root.querySelector('[data-testid=payable-excel]').click(); await T.until(() => sheets.length, 3000);
        eq(sheets[0], JSON.parse(JSON.stringify(O.payableAoa(SP.exportRows))), period + ' payable summary export');
      }
      XLSX.utils.aoa_to_sheet = origA; XLSX.writeFile = origW;
      out[period] = {rows: F.rows.length, pay: F.totals.total, payable: SP.rows.length, billable: CB.length, alerts: F.alerts.length};
    }
    clients.forEach((c, i) => { Object.keys(c).forEach(k => { if (!(k in keepClients[i])) delete c[k]; }); Object.assign(c, keepClients[i]); });
    Object.keys(w1).forEach(k => { if (!(k in keepW1)) delete w1[k]; }); Object.assign(w1, keepW1);
    await ManagerBridge.setPeriod('week'); setAccTab('salary'); render();
    return out;
  });
  ok(!nums.diffs.length && nums.checked > 30 && nums.all && nums.all.rows >= 2 && nums.all.payable >= 1 && nums.all.billable >= 1,
    'accounting numbers: the React tab and its exports equal the old tab\'s code on the e2e data (' + nums.checked + ' figures) ' + JSON.stringify(nums));
  // The PDF exports that load first (Export salary → PDF: the period; the worker card's Export hours → PDF: the month)
  // open their window on the tap itself, since a pop-up blocker lets nothing open after the load: window.open has run
  // by the time click() returns, the window says "Preparing…" while the period's load is held, then holds the report;
  // a period that did not load closes the window and writes nothing.
  {
    const pdf = {};
    await p.evaluate(async () => {
      window.__opens = 0; const realOpen = window.open; window.__realOpen = realOpen;
      window.open = function (...a) { window.__opens++; return realOpen.apply(window, a); };
      window.__keepEnsure = ManagerBridge.ensurePeriod; window.__held = null;
      ManagerBridge.ensurePeriod = per => new Promise(res => { window.__held = () => window.__keepEnsure(per).then(res); });
      switchTab('accounting'); setAccTab('salary');
      await T.until(() => document.querySelector('#accountingRoot [data-testid=sal-export]'), 5000);
      document.querySelector('#accountingRoot [data-testid=sal-export]').click();
      await T.until(() => document.querySelector('[data-testid=sal-export-pdf]'), 3000);
    });
    let popP = p.waitForEvent('popup', {timeout: 10000}).catch(() => null);
    pdf.sync = await p.evaluate(() => { document.querySelector('[data-testid=sal-export-pdf]').click(); return {opens: window.__opens, held: !!window.__held}; });
    let pop = await popP; pdf.popup = !!pop;
    if (pop) {
      await pop.evaluate(() => { window.print = () => {}; }).catch(() => {});
      pdf.before = await pop.evaluate(() => document.body.innerText).catch(e => 'err ' + e);
      await p.evaluate(() => { window.__held(); });
      await pop.waitForSelector('table tfoot', {timeout: 10000}).catch(() => {});
      pdf.after = await pop.evaluate(() => ({h2: (document.querySelector('h2') || {}).textContent || '', foot: !!document.querySelector('table tfoot')})).catch(e => ({err: String(e)}));
      await pop.close().catch(() => {});
    }
    // a period that did not load: the window opened on the tap closes again
    await p.evaluate(async () => {
      ManagerBridge.ensurePeriod = () => Promise.resolve(false);
      document.querySelector('#accountingRoot [data-testid=sal-export]').click();
      await T.until(() => document.querySelector('[data-testid=sal-export-pdf]'), 3000);
    });
    popP = p.waitForEvent('popup', {timeout: 10000}).catch(() => null);
    await p.evaluate(() => document.querySelector('[data-testid=sal-export-pdf]').click());
    pop = await popP;
    if (pop) { await pop.waitForEvent('close', {timeout: 5000}).catch(() => {}); pdf.failClosed = pop.isClosed(); if (!pdf.failClosed) await pop.close().catch(() => {}); }
    // the worker card's Export hours → PDF: the same, the window opened before the month's punches are read
    await p.evaluate(async () => {
      ManagerBridge.ensurePeriod = window.__keepEnsure; window.__opens = 0;
      ManagerBridge.openHoursExport('w1');
      await T.until(() => document.querySelector('[data-testid=hours-export-pdf]'), 5000);
    });
    popP = p.waitForEvent('popup', {timeout: 10000}).catch(() => null);
    pdf.hoursSync = await p.evaluate(() => { document.querySelector('[data-testid=hours-export-pdf]').click(); return window.__opens; });
    pop = await popP; pdf.hoursPopup = !!pop;
    if (pop) {
      await pop.evaluate(() => { window.print = () => {}; }).catch(() => {});
      await pop.waitForSelector('table tfoot', {timeout: 10000}).catch(() => {});
      pdf.hours = await pop.evaluate(() => ({h2: (document.querySelector('h2') || {}).textContent || '', head: [...document.querySelectorAll('thead th')].length})).catch(e => ({err: String(e)}));
      await pop.close().catch(() => {});
    }
    Object.assign(pdf, await p.evaluate(() => { window.open = window.__realOpen; return {w1: workers.find(w => w.id === 'w1').name, prep: tr('Preparing…'), sal: tr('Salary — {period}', {period: ''}).trim()}; }));
    ok(pdf.sync.opens === 1 && pdf.sync.held && pdf.popup && (pdf.before || '').includes(pdf.prep) && ((pdf.after || {}).h2 || '').startsWith(pdf.sal) && (pdf.after || {}).foot
      && pdf.failClosed === true,
      'accounting: Export salary → PDF opens its window on the tap ("Preparing…" while the period loads), writes the report into it, and closes it when the period did not load ' + JSON.stringify(pdf));
    ok(pdf.hoursSync === 1 && pdf.hoursPopup && (pdf.hours || {}).head === 4 && ((pdf.hours || {}).h2 || '').startsWith(pdf.w1),
      'worker card: Export hours → PDF opens its window on the tap and writes the month\'s hours into it ' + JSON.stringify(pdf));
  }
  // Workers search: by ID / passport number (dashes ignored) and by client.
  const srch = await p.evaluate(async () => {
    const avi = workers.find(w => w.id === 'w1'), keep = avi.docId; avi.docId = '12345678-2';
    switchTab('workers'); render();
    await T.until(() => document.querySelector('#workersRoot [data-testid="workers-search"]'), 5000);
    const box = document.querySelector('#workersRoot [data-testid="workers-search"]');
    const setVal = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    // the list follows the typed text at a lower priority (useDeferredValue): the head's data-q says which text it is filtered by
    const find = async q => { setVal.call(box, q); box.dispatchEvent(new Event('input', {bubbles: true}));
      await T.until(() => document.querySelector('#workersRoot [data-testid="workers-head"]').dataset.q === q, 3000); await T.tick(50);  // kept: the plates' exit settles
      return ' ' + document.querySelectorAll('#workersRoot [data-testid="worker-plate"]').length; };
    const out = {id: await find('123456782')};
    out.count = (document.querySelector('#workersRoot [data-testid="workers-count"]') || {}).textContent;
    Object.assign(out, {client: await find('site a'), none: await find('99999')});
    await find(''); if(keep === undefined) delete avi.docId; else avi.docId = keep; render();
    return out;
  });
  ok(/ 1$/.test(srch.id) && / 1$/.test(srch.client) && / 0$/.test(srch.none) && srch.count === 'Workers: 1', 'workers search: by ID / passport number and by client; the count beside Select says how many are listed ' + JSON.stringify(srch));
  // "NEW" for 3 days after a worker is added: on the worker cards, not on an older worker.
  const nw = await p.evaluate(async () => {
    const a = workers.find(w => w.id === 'w1'), d = workers.find(w => w.id === 'w2');
    const keep = [a.createdAt, d.createdAt];
    a.createdAt = new Date(Date.now() - 2 * 864e5).toISOString(); d.createdAt = new Date(Date.now() - 4 * 864e5).toISOString();
    switchTab('workers');
    await T.until(() => document.querySelector('#workersRoot [data-testid="worker-plate"][data-wid="w1"] [data-testid="new-badge"]'), 3000);
    const cards =[...document.querySelectorAll('#workersRoot [data-testid="worker-plate"]')].map(c => ({name: c.querySelector('[data-testid="worker-name"]').title, isNew: !!c.querySelector('[data-testid="new-badge"]')}));
    a.createdAt = keep[0]; d.createdAt = keep[1];
    return cards;
  });
  ok(nw.some(c => /Avi/.test(c.name) && c.isNew) && nw.some(c => /Dana/.test(c.name) && !c.isNew), 'worker cards: NEW for 3 days after the worker was added ' + JSON.stringify(nw));
  // The worker plate (redesign stage 3): notice chips → the notices sheet → the worker card with Info / Docs / Hours; Delete → Undo → deleted after 5 s; Select → a bulk status.
  const wp = await p.evaluate(async () => {
    const wait = ms => new Promise(r => setTimeout(r, ms));
    const w1 = workers.find(w => w.id === 'w1');
    window.__wpKeep = {failed: w1.contractUploadFailed, status: w1.status};
    w1.contractUploadFailed = true;
    // A clean start: an earlier step's window (the worker form opened from a card) can still be on its way back
    // (__returnTo brings the card back ~60 ms after it closes) and would open the card under this step.
    // Kept as a pause: it waits for something that may or may not come, so there is no sign to wait for.
    await wait(300);
    for (let i = 0; i < 5 && document.querySelector('.overlay.open'); i++) {
      document.querySelectorAll('.overlay').forEach(o => { o.__returnTo = null; o.classList.remove('open'); });
      await wait(300);
    }
    switchTab('workers'); render();
    await T.until(() => document.querySelector('#workersRoot [data-testid="worker-plate"][data-wid="w1"] [data-testid="worker-chip1"] [data-testid="notice-chip"]'), 3000);
    const plate = document.querySelector('#workersRoot [data-testid="worker-plate"][data-wid="w1"]'), r = {};
    const chip = plate.querySelector('[data-testid="worker-chip1"] [data-testid="notice-chip"]');
    r.chip = chip && chip.dataset.lvl; r.more = !plate.querySelector('[data-testid="notice-more"]') && plate.querySelectorAll('[data-testid="notice-chip"]').length === 2; r.bar = plate.querySelector('.og-plate').style.getPropertyValue('--bar');
    chip.click();
    await T.until(() => document.getElementById('noticesOverlay').classList.contains('open') && document.querySelector('#noticesModal [data-testid="notices-open-card"]'), 3000);
    r.sheet =document.getElementById('noticesOverlay').classList.contains('open'); r.notices = [...document.querySelectorAll('#noticesModal [data-testid="notice"] b')].map(b => b.textContent);
    r.head = document.querySelector('#noticesModal [data-testid="worker-head-name"]').textContent; r.card0 = document.getElementById('workerCardOverlay').classList.contains('open');
    document.querySelector('#noticesModal [data-testid="notices-open-card"]').click();
    await T.until(() => document.getElementById('workerCardOverlay').classList.contains('open') && !document.getElementById('noticesOverlay').classList.contains('open')
      && document.querySelector('#workerCardModal [data-testid="worker-card"] [data-testid="card-info"]'), 3000);
    r.card =document.getElementById('workerCardOverlay').classList.contains('open') && !document.getElementById('noticesOverlay').classList.contains('open');
    const card = document.querySelector('#workerCardModal [data-testid="worker-card"]'), shown = el => !!el && el.getClientRects().length > 0;
    r.onePage = !card.querySelector('[data-testid="card-panes"]') && !card.querySelector('[data-p]')
      && ['card-info', 'card-docs'].every(t => shown(card.querySelector('[data-testid="' + t + '"]')));
    r.hoursStatus = shown(card.querySelector('[data-kv="hours-sent"]')) && shown(card.querySelector('[data-kv="docs-status"]'));
    r.edit = !!document.getElementById('workerCardEdit');
    // closing the card brings the notices sheet back; on a slow runner that takes longer than a fixed 200 ms, so up to 3 s
    closeModal('workerCardOverlay');
    for (let i = 0; i < 20 && !document.getElementById('noticesOverlay').classList.contains('open'); i++) await wait(150);
    r.backToNotices = document.getElementById('noticesOverlay').classList.contains('open'); closeModal('noticesOverlay'); if (window.__wpKeep.failed === undefined) delete w1.contractUploadFailed; else w1.contractUploadFailed = window.__wpKeep.failed;
    workers.push({id:'wtmp', name:'Temp Worker Del', colorIdx:1, clientIds:[], schedule:[]}); render();
    await T.until(() => document.querySelector('#workersRoot [data-testid="worker-plate"][data-wid="wtmp"]'), 3000);
    return r;
  });
  // Delete: Undo keeps the worker; a second Delete removes it only after 5 s.
  const tmpSel = '#workersRoot [data-testid="worker-plate"][data-wid="wtmp"]';
  const delTmp = async () => { await p.click(tmpSel + ' button[aria-label="Actions"]');
    await p.waitForSelector('[role="menuitem"]:has-text("Delete")', {timeout: 5000});
    const menu = await p.evaluate(() => [...document.querySelectorAll('[role="menuitem"]')].map(b => b.innerText.trim()).join());
    await p.click('[role="menuitem"]:has-text("Delete")');
    // the snack up and the plate left out of the list (the worker itself kept until the 5 s run out)
    await p.waitForFunction(sel => !!document.querySelector('[data-testid="undo-snack"]') && !document.querySelector(sel), tmpSel, {timeout: 3000}).catch(() => {});
    return menu; };
  wp.menu = await delTmp();
  Object.assign(wp, await p.evaluate(sel => ({pendingHidden: !document.querySelector(sel), stillThere: workers.some(w => w.id === 'wtmp')}), tmpSel));
  await p.click('[data-testid="undo-snack"] button');
  await p.waitForFunction(sel => !document.querySelector('[data-testid="undo-snack"]') && !!document.querySelector(sel), tmpSel, {timeout: 3000}).catch(() => {});
  wp.undone = await p.evaluate(sel => !!document.querySelector(sel) && workers.some(w => w.id === 'wtmp'), tmpSel);
  await delTmp();
  Object.assign(wp, await p.evaluate(sel => { render(); return {leftOut: !document.querySelector(sel), notYet: workers.some(w => w.id === 'wtmp')}; }, tmpSel));
  wp.deleted = await waitFor(p, () => !workers.some(w => w.id === 'wtmp'), 10000);  // undoDelete's 5 s, then the commit
  // Select: a Select button above the plates and no boxes; after it the same button reads "Select all" and the bar "0 selected", a tick → Vacation.
  const wsel = '#workersRoot [data-testid="workers-select"]';
  wp.selHead = await p.evaluate(sel => { const h = document.querySelector(sel); return !!h && /^Select$/.test(h.innerText.trim()) && !document.querySelector('#workersRoot .og-box') && !document.querySelector('[data-testid="select-bar"]'); }, wsel);
  const wSelected = n => p.waitForFunction(n => new RegExp('^' + n + ' selected').test((document.querySelector('[data-testid="select-bar"] b') || {}).textContent || ''), n, {timeout: 3000}).catch(() => {});
  await p.click(wsel + ' button:has-text("Select")'); await wSelected(0);
  wp.selOn = await p.evaluate(sel => document.querySelector(sel).innerText.trim() === 'Select all' && /0 selected/.test((document.querySelector('[data-testid="select-bar"] b') || {}).textContent), wsel);
  await p.click('#workersRoot [data-testid="worker-plate"][data-wid="w1"] [role="button"]', {position: {x: 30, y: 14}}); await wSelected(1);
  wp.sel = await p.evaluate(() => (document.querySelector('[data-testid="select-bar"] b') || {}).textContent);
  await p.click('[data-testid="sel-vacation"]');
  await p.waitForFunction(() => workers.find(w => w.id === 'w1').status === 'vacation' && !document.querySelector('[data-testid="select-bar"]'), null, {timeout: 3000}).catch(() => {});
  wp.vac = await p.evaluate(sel => workers.find(w => w.id === 'w1').status === 'vacation' && !document.querySelector('[data-testid="select-bar"]') && /^Select$/.test(document.querySelector(sel).innerText.trim()), wsel);
  await p.evaluate(() => { workers.find(w => w.id === 'w1').status = window.__wpKeep.status; render(); autoSave(); });
  ok(wp.chip === 'red' && wp.more && wp.bar === 'var(--red)' && wp.sheet && wp.notices.includes('Contract not saved') && wp.head === 'Avi Cohen' && wp.card && wp.backToNotices, 'worker plate: a red notice chip opens the notices sheet; "Open worker card" opens the card, closing it goes back to the sheet ' + JSON.stringify(wp));
  ok(wp.onePage && wp.hoursStatus && wp.edit, 'worker card: one page — no Info / Docs / Hours switch; the facts, the Documents and Hours sent boxes and the documents box all on it; one Edit button ' + JSON.stringify({onePage: wp.onePage, hoursStatus: wp.hoursStatus, edit: wp.edit}));
  ok(wp.menu === 'Edit,Open card,Pay,Download documents,Punch link,Delete' && wp.pendingHidden && wp.stillThere && wp.undone && wp.leftOut && wp.notYet && wp.deleted, 'workers: Delete never asks — Undo keeps the worker, otherwise it is removed after 5 s ' + JSON.stringify(wp));
  ok(wp.selHead && wp.selOn && wp.sel === '1 selected' && wp.vac, 'workers: a Select button, boxes only after it; a tick, the bulk bar sets Vacation and Select ends ' + JSON.stringify({selHead: wp.selHead, selOn: wp.selOn, sel: wp.sel, vac: wp.vac}));
  // Select → Download → Form 101: each picked worker's Form 101 saved as its own file under the worker's name (owner, 2026-12-08),
  // after the worker's summary sheet (owner, 2026-12-09).
  await p.evaluate(() => { window.__saved = []; window.__origClick3 = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () { if (this.download) window.__saved.push({href: this.href, name: this.download}); else window.__origClick3.call(this); }; });
  await p.click(wsel + ' button:has-text("Select")'); await wSelected(0);
  await p.click('#workersRoot [data-testid="worker-plate"][data-wid="w1"] [role="button"]', {position: {x: 30, y: 14}}); await wSelected(1);
  await p.click('[data-testid="sel-download"]');
  await p.waitForSelector('[data-testid="sel-download-form101"]', {timeout: 5000});
  await p.click('[data-testid="sel-download-form101"]');
  const bulkOk = await waitFor(p, () => window.__saved.length === 1, 60000);
  const bulk = await p.evaluate(async () => {
    const r = {names: window.__saved.map(x => x.name)};
    const buf = await (await fetch(window.__saved[0].href)).arrayBuffer();
    r.pdf = new TextDecoder().decode(new Uint8Array(buf).slice(0, 5)) === '%PDF-';
    // the worker's summary sheet first, then the Form 101 (owner, 2026-12-09): at least two pages
    r.pages = (new TextDecoder('latin1').decode(new Uint8Array(buf)).match(/\/Type\s*\/Page(?!s)/g) || []).length;
    HTMLAnchorElement.prototype.click = window.__origClick3;
    r.ended = !document.querySelector('[data-testid="select-bar"]');
    return r;
  });
  ok(bulkOk && bulk.pdf && bulk.names.length === 1 && bulk.pages >= 2 && / - Form 101\.pdf$/.test(bulk.names[0]) && /Avi/.test(bulk.names[0]) && bulk.ended,
    "workers: Select → Download → Form 101 saves each picked worker's Form 101 as its own file under the worker's name, its summary sheet first " + JSON.stringify(bulk));
  // One look for every name on the list (owner, 2026-10-27): a name all in Latin capitals is drawn a little smaller, a
  // Hebrew one a little larger, so the letters stand the same height (Plate nameScale).
  const nm = await p.evaluate(async () => {
    switchTab('workers'); await T.until(() => document.querySelector('#workersRoot [data-testid="worker-plate"] b'), 3000);
    const keep = workers.map(w => w.name);
    const named = n => [...document.querySelectorAll('#workersRoot [data-testid="worker-name"]')].some(e => e.textContent === n);
    workers[0].name = 'SURESH MARTIN'; workers[1].name = 'אלכס ליברמן'; render();
    await T.until(() => named('SURESH MARTIN') && named('אלכס ליברמן'), 3000);
    const size = n => { const el = [...document.querySelectorAll('#workersRoot [data-testid="worker-name"]')].find(e => e.textContent === n);
      return el ? parseFloat(getComputedStyle(el).fontSize) : 0; };
    const base = () => parseFloat(getComputedStyle(document.querySelector('#workersRoot [data-testid="worker-plate"] b')).fontSize);
    // the names' own sizes come with the list's draw of the new names: read once both stand apart from the base
    await T.until(() => size('SURESH MARTIN') !== base() && size('אלכס ליברמן') !== base(), 3000);
    const r = {base: base(), caps: size('SURESH MARTIN'), he: size('אלכס ליברמן')};
    if (!(r.caps < r.base && r.he > r.base)) r.html = [...document.querySelectorAll('#workersRoot [data-testid="worker-name"]')].filter(e => /SURESH|אלכס/.test(e.textContent)).map(e => e.parentElement.parentElement.outerHTML.slice(0, 300));
    workers.forEach((w, i) => { w.name = keep[i]; }); render();
    await T.until(() => !named('SURESH MARTIN') && !named('אלכס ליברמן'), 3000);
    return r;
  });
  ok(nm.base > 0 && nm.caps > 0 && nm.he > 0 && nm.caps < nm.base && nm.he > nm.base,
    'workers: a name in Latin capitals drawn a little smaller and a Hebrew name a little larger, so both look the same size ' + JSON.stringify(nm));
  // every worker plate the same height, with or without a notice chip or a site (owner, 2026-10-27)
  const plateH = await p.evaluate(async () => {
    switchTab('workers'); await T.until(() => document.querySelectorAll('#workersRoot [data-testid="worker-plate"]').length > 1, 3000);
    const hs = [...document.querySelectorAll('#workersRoot [data-testid="worker-plate"]')].map(e => Math.round(e.getBoundingClientRect().height));
    return {hs, chip: !!document.querySelector('#workersRoot [data-testid="worker-chip1"]'), chips: document.querySelectorAll('#workersRoot [data-testid="worker-chip1"]').length, space: !!document.querySelector('#workersRoot [data-testid="worker-chip-space"]')};
  });
  ok(plateH.hs.length > 1 && Math.max(...plateH.hs) - Math.min(...plateH.hs) <= 1 && (plateH.chip && plateH.chips < plateH.hs.length ? plateH.space : true),
    'workers: every plate the same height, a notice chip or not ' + JSON.stringify(plateH));
  // Worker documents (stage 13): plates with Select in the card's documents box; bulk Delete through Undo; closing the card ends Select and the workers list keeps its own.
  const wd = await p.evaluate(async () => {
    const wait = ms => new Promise(r => setTimeout(r, ms)), r = {};
    const w = workers[0]; window.__wdKeep = w.docs;
    w.docs = [{id:'d1', type:'contract', name:'contract.pdf', url:'#', uploadedAt:'2026-01-02'}, {id:'d2', type:'other', name:'visa.jpg', url:'#', uploadedAt:'2026-01-01'}];
    switchTab('workers'); await T.until(() => document.querySelector('#workersRoot [data-testid="worker-plate"]'), 3000);
    openWorkerCard(0);
    await T.until(() => document.querySelectorAll('#workerCardModal [data-testid="worker-doc"]').length === 2 && document.querySelector('#workerCardModal [data-testid="card-docs"]'), 3000);
    const docs = () => [...document.querySelectorAll('#workerCardModal [data-testid="worker-doc"]')];
    r.plates = docs().length; r.boxes0 = !document.querySelector('#workerCardModal .og-box');
    const head = () => document.querySelector('#workerCardModal [data-testid="card-docs"]');
    [...head().querySelectorAll('button')].find(b => b.textContent.trim() === 'Select').click();
    await T.until(() => document.querySelectorAll('#workerCardModal .og-box').length === 2 && document.querySelector('[data-testid="select-bar"]'), 3000);
    const docSel = () => head().querySelector('[data-testid="docs-select"] button');
    r.head = docSel().textContent.trim() === 'Select all' && /0 selected/.test(document.querySelector('[data-testid="select-bar"]').textContent) && document.querySelectorAll('#workerCardModal .og-box').length === 2;
    docSel().click(); await wait(100);
    r.bar = (document.querySelector('[data-testid="select-bar"] b') || {}).textContent;
    [...document.querySelectorAll('[data-testid="select-bar"] button')].find(b => /Delete/.test(b.textContent)).click(); await wait(400);
    r.pending = w.docs.length === 2 && !docs().length && /2 documents/.test(document.querySelector('[data-testid="undo-snack"]').textContent);
    document.querySelector('[data-testid="undo-snack"] button').click(); await wait(400);
    r.undone = docs().length === 2 && w.docs.length === 2;
    return r;
  });
  await p.click('#workerCardModal [data-testid="worker-doc"][data-doc="d2"] button[aria-label="Actions"]'); await sleep(200);
  wd.menu = await p.evaluate(() => [...document.querySelectorAll('[role="menuitem"]')].map(b => (/red-soft/.test(b.className) ? '!' : '') + b.innerText.trim()).join());
  await p.click('[role="menuitem"]:has-text("Delete")'); await p.waitForSelector('[data-testid="undo-snack"]');
  // the snack's 5 s on the page's clock (undo.tsx's setTimeout), then its commit: the snack gone
  await p.clock.fastForward(5100); await waitFor(p, () => !document.querySelector('[data-testid="undo-snack"]'), 5000);
  Object.assign(wd, await p.evaluate(async () => {
    const wait = ms => new Promise(r => setTimeout(r, ms)), r = {}, w = workers[0];
    r.deleted = w.docs.map(d => d.id).join();
    const head = document.querySelector('#workerCardModal [data-testid="card-docs"]');
    [...head.querySelectorAll('button')].find(b => b.textContent.trim() === 'Select').click(); await wait(100);
    r.barOn = !!document.querySelector('[data-testid="select-bar"]');
    closeModal('workerCardOverlay'); await wait(200);
    r.back = !document.querySelector('[data-testid="select-bar"]') && !!document.querySelector('#workersRoot [data-testid="workers-select"] button');
    w.docs = window.__wdKeep; render();
    return r;
  }));
  ok(wd.plates === 2 && wd.boxes0 && wd.head && wd.bar === '2 selected' && wd.pending && wd.undone && wd.menu === 'Open,!Delete' && wd.deleted === 'd1' && wd.barOn && wd.back, 'worker documents: plates with Select, bulk Delete through Undo, ⋮ Delete after 5 s, Select ends when the card closes and the workers list keeps its Select ' + JSON.stringify(wd));
  // The worker card is one page (owner's mock, 2026-10-26): one Active ↔ Inactive switch at the top right (a stored
  // vacation shows on and stays stored until the switch is flipped), no month's hours at the top, HR and Supplier always
  // shown ("—" when none), the address as city over street, the boxes in pairs of one width, the documents box across
  // both columns with + Add, "Saved:" at the bottom left with Edit and ⋮ at the bottom right; the hours actions under ⋮.
  const wcd = await p.evaluate(async () => {
    const wait = ms => new Promise(r => setTimeout(r, ms)), r = {};
    document.querySelectorAll('.overlay.open').forEach(o => { o.__returnTo = null; closeModal(o.id); });
    await T.until(() => !document.querySelector('.overlay.open'), 3000);
    const w = workers[0], keep = JSON.parse(JSON.stringify(w));
    w.status = 'vacation'; w.supplierId = ''; w.hrId = ''; w.city = 'Haifa'; w.address = 'Herzl'; w.houseNumber = '5';
    switchTab('workers'); openWorkerCard(0);
    // the card drawn with this worker's stored vacation (not a card left from before)
    await T.until(() => document.getElementById('workerCardOverlay').classList.contains('open') && !!document.querySelector('#workerCardModal [data-testid="card-actions"]')
      && /On vacation/.test((document.querySelector('#workerCardModal [data-testid="card-status-word"]') || {}).textContent || ''), 5000);
    const m = document.getElementById('workerCardModal'), q = s => m.querySelector(s), kv = k => q('[data-kv="' + k + '"]');
    const sw = q('[data-testid="card-status-switch"]'), head = q('[data-testid="worker-head"]'), mr = m.getBoundingClientRect(), sr = sw.getBoundingClientRect();
    r.topRight = head.contains(sw) && sr.right > mr.right - 90 && sr.top < mr.top + 110;
    r.vacationOn = sw.getAttribute('aria-checked') === 'true' && /On vacation/.test(q('[data-testid="card-status-word"]').textContent) && w.status === 'vacation';
    r.pills = !q('[data-testid="status-pills"]'); r.noMonth = !/this month/.test(head.innerText);
    r.supplier = kv('supplier').innerText.replace(/\s+/g, ' ').trim(); r.hr = kv('hr').innerText.replace(/\s+/g, ' ').trim();
    r.address = kv('address').innerText.split('\n').map(x => x.trim()).filter(Boolean);
    const boxes = [...m.querySelectorAll('[data-testid="card-info"] > [data-kv]')];
    r.order = boxes.slice(0, 10).map(x => x.dataset.kv).join();
    const ws = boxes.map(x => Math.round(x.getBoundingClientRect().width)); r.equal = ws.every(x => x === ws[0]);
    r.pairs = Math.abs(boxes[0].getBoundingClientRect().top - boxes[1].getBoundingClientRect().top) < 2;
    const docs = q('[data-testid="card-docs"]'), info = q('[data-testid="card-info"]');
    r.docsWide = Math.abs(docs.getBoundingClientRect().width - info.getBoundingClientRect().width) < 2 && !!docs.querySelector('[data-testid="card-docs-add"]');
    const saved = q('[data-testid="card-saved"]'), bar = q('[data-testid="card-actions"]'), edit = document.getElementById('workerCardEdit'), more = q('[data-testid="card-more"]');
    const br = bar.getBoundingClientRect(), svr = saved.getBoundingClientRect();
    r.saved = /^Saved: /.test(saved.textContent.trim()) && svr.left < br.left + 8 && edit.getBoundingClientRect().left > svr.right
      && more.getBoundingClientRect().right > br.right - 8 && br.bottom > mr.bottom - 40;
    // a tap on the name or on a fact's box (the ID) copies it as plain text (the clipboard's text, nothing else), never opens Edit
    const got = [], real = navigator.clipboard && navigator.clipboard.writeText;
    try { Object.defineProperty(navigator, 'clipboard', {configurable: true, value: {writeText: t => { got.push(t); return Promise.resolve(); }}}); } catch (e) { got.push('no stub'); }
    const cn = q('[data-testid="card-copy-name"]'), ci = q('[data-testid="card-copy-id"]');
    cn && cn.click(); ci && ci.click(); await T.until(() => got.length >= (cn ? 1 : 0) + (ci ? 1 : 0), 3000);
    r.copy = !!cn && got[0] === String(w.name).trim() && (!ci || got[1] === ci.textContent.trim());
    r.copied = got;
    const swState = () => (document.querySelector('#workerCardModal [data-testid="card-status-switch"]') || {getAttribute: () => null}).getAttribute('aria-checked');
    sw.click(); await T.until(() => w.status === 'fired' && swState() === 'false', 4000);
    r.flipOff = w.status === 'fired';
    const sw2 = document.querySelector('#workerCardModal [data-testid="card-status-switch"]');
    r.offShown = sw2.getAttribute('aria-checked') === 'false' && /Inactive/.test(document.querySelector('#workerCardModal [data-testid="card-status-word"]').textContent);
    sw2.click(); await T.until(() => w.status === 'active' && swState() === 'true', 4000);
    r.flipOn = w.status === 'active';
    // an HR whose name this login does not know reads "Assigned", never "—"; without a city the street takes the first line
    w.hrId = 'e2e-unknown-hr'; w.city = ''; closeModal('workerCardOverlay'); openWorkerCard(0);
    await T.until(() => /Assigned/.test((document.querySelector('#workerCardModal [data-kv="hr"]') || {}).innerText || '')
      && !/Haifa/.test((document.querySelector('#workerCardModal [data-kv="address"]') || {}).innerText || 'Haifa'), 5000);
    const kv2 = k => document.querySelector('#workerCardModal [data-kv="' + k + '"]').innerText.split('\n').map(x => x.trim()).filter(Boolean).join('|');
    r.hrUnknown = kv2('hr'); r.noCity = kv2('address');
    Object.keys(w).forEach(k => { if(!(k in keep)) delete w[k]; }); Object.assign(w, keep); render(); autoSave();
    openWorkerCard(0);
    await T.until(() => document.getElementById('workerCardOverlay').classList.contains('open') && !!document.querySelector('#workerCardModal [data-testid="card-more"]'), 5000);
    return r;
  });
  await p.click('#workerCardModal [data-testid="card-more"]'); await p.waitForSelector('[role="menuitem"]', {timeout: 5000}).catch(() => {});
  wcd.menu = await p.evaluate(() => [...document.querySelectorAll('[role="menuitem"]')].map(b => b.innerText.trim()).join());
  await p.keyboard.press('Escape'); await p.waitForSelector('[role="menuitem"]', {state: 'detached', timeout: 5000}).catch(() => {});
  await p.click('#workerCardModal [data-testid="card-docs-add"]');
  wcd.add = await waitFor(p, () => document.getElementById('workerDocOverlay').classList.contains('open') && !!document.querySelector('#workerDocModal [data-testid="doc-upload"]'), 5000);
  await p.evaluate(() => { document.querySelectorAll('.overlay.open').forEach(o => { o.__returnTo = null; closeModal(o.id); }); });
  await waitFor(p, () => !document.querySelector('.overlay.open'), 5000);
  ok(wcd.copy, 'worker card: a tap on the name or the ID / passport number copies it as plain text ' + JSON.stringify(wcd.copied));
  ok(wcd.topRight && wcd.vacationOn && wcd.pills && wcd.flipOff && wcd.offShown && wcd.flipOn,
    'worker card: one Active ↔ Inactive switch at the top right — a stored vacation shows on and stays, a flip sets Inactive, again Active ' + JSON.stringify(wcd));
  ok(wcd.noMonth && wcd.supplier === 'Supplier —' && wcd.hr === 'HR —' && wcd.address.join('|') === 'Address|Haifa|Herzl 5'
    && wcd.order === 'id,clients,hr,supplier,start,shift,address,income,docs-status,hours-sent' && wcd.equal && wcd.pairs && wcd.docsWide && wcd.saved
    && wcd.hrUnknown === 'HR|Assigned' && wcd.noCity === 'Address|Herzl 5',
    'worker card: no month\'s hours at the top; the boxes in equal pairs (ID | Clients, HR | Supplier — "—" when none, an HR not known to the login "Assigned", Start date | Shift today, Address city over street, the street alone on the first line without a city | Income, Documents | Hours sent); the documents box across both with + Add; Saved at the bottom left, Edit and ⋮ at the right ' + JSON.stringify(wcd));
  ok(/Upload hours/.test(wcd.menu) && /Export hours/.test(wcd.menu) && /Download documents/.test(wcd.menu) && !/Download document(?!s)/.test(wcd.menu) && !/Add document/.test(wcd.menu) && wcd.add,
    'worker card: the hours actions under ⋮; + Add in the documents box opens Add document ' + JSON.stringify({menu: wcd.menu, add: wcd.add}));
  // The tap that opens a worker's card is not also a tap on the card: the browser's click after the lift lands on what
  // the card put under the finger (a tap-to-copy value: "Copied" on every open, owner 2026-12-18) — the plate drops it.
  await p.evaluate(async () => { switchTab('workers');
    await T.until(() => [...document.querySelectorAll('#workersRoot [data-testid="worker-plate"]')].some(c => c.getBoundingClientRect().height > 0), 5000);
    window.__ghost = {copied: [], clicks: 0};
    Object.defineProperty(navigator, 'clipboard', {configurable: true, value: {writeText: t => { window.__ghost.copied.push(t); return Promise.resolve(); }}});
    window.__ghostCount = () => { window.__ghost.clicks++; }; document.addEventListener('click', window.__ghostCount); });
  const gpt = await p.evaluate(() => { const c = [...document.querySelectorAll('#workersRoot [data-testid="worker-plate"] .og-plate')].find(x => x.getBoundingClientRect().height > 0);
    const r = c.getBoundingClientRect(); return {x: r.left + r.width / 2, y: r.top + r.height / 2}; });
  await p.mouse.click(gpt.x, gpt.y);
  const ghost = await p.evaluate(async () => {
    const opened = await T.until(() => document.getElementById('workerCardOverlay').classList.contains('open') && !!document.querySelector('#workerCardModal [data-testid="card-copy-name"]'), 5000);
    await T.tick(700); const r = {opened, copied: window.__ghost.copied.slice(), clicks: window.__ghost.clicks};
    document.querySelector('#workerCardModal [data-testid="card-copy-name"]').click(); await T.until(() => window.__ghost.copied.length > 0, 2000);
    r.later = window.__ghost.copied.slice(); document.removeEventListener('click', window.__ghostCount);
    document.querySelectorAll('.overlay.open').forEach(o => { o.__returnTo = null; closeModal(o.id); }); return r; });
  await waitFor(p, () => !document.querySelector('.overlay.open'), 5000);
  ok(ghost.opened && ghost.copied.length === 0 && ghost.clicks === 0 && ghost.later.length === 1,
    'worker card: the tap that opens it copies nothing (the click after the lift is dropped), a later tap on the name still copies ' + JSON.stringify(ghost));
  // Editors as section plates (redesign stage 4): worker, client, supplier, user.
  const ed = await p.evaluate(async () => {
    const wait = ms => new Promise(r => setTimeout(r, ms)), r = {};
    const secs = id => [...document.querySelectorAll('#' + id + ' .og-sec')].filter(x => x.style.display !== 'none').map(x => x.dataset.sec + (x.classList.contains('open') ? '*' : ''));
    // The worker editor is React (stage 6c-2): its section plates are Accordion items.
    openEditWorker(workers.findIndex(w => w.id === 'w2'));
    await T.until(() => document.getElementById('workerOverlay').classList.contains('open') && !!document.getElementById('wSex')
      && /Dana/.test((document.querySelector('#workerModal [data-sec="person"] [data-slot="accordion-trigger"] small') || {}).textContent || ''), 5000);
    const wsec = k => document.querySelector('#workerModal [data-sec="' + k + '"]');
    r.worker = [...document.querySelectorAll('#workerModal [data-sec]')].map(x => x.dataset.sec);
    r.personSum = wsec('person').querySelector('[data-slot="accordion-trigger"] small').textContent;
    r.sexSeg = document.getElementById('wSex').getAttribute('role') === 'radiogroup' && document.getElementById('wMaritalStatus').getAttribute('role') === 'combobox' && document.getElementById('wSpouseIncome').getAttribute('role') === 'radiogroup';
    document.querySelector('#wSex [data-v="F"]').click(); await T.until(() => T.val('wSex') === 'F', 3000); r.sexVal = T.val('wSex');
    const acc = wsec('access'), wasOpen = acc.dataset.state === 'open';
    acc.querySelector('[data-slot="accordion-trigger"]').click(); await T.until(() => (acc.dataset.state === 'open') !== wasOpen, 3000); r.toggles = (acc.dataset.state === 'open') !== wasOpen;
    r.closedHidden = [...document.querySelectorAll('#workerModal [data-sec][data-state="closed"] [data-slot="accordion-content"]')].every(c => c.hidden) && !!document.getElementById('wCity');
    r.noSave = ![...document.querySelectorAll('#workerModal button')].some(b => /^\s*Save/.test(b.textContent));
    workers.find(w => w.id === 'w2').docSex = workers.find(w => w.id === 'w2').docSex; closeModal('workerOverlay');
    // The client and supplier windows are React (stage 6d): their section plates are Accordion items too.
    const rsecs = id => [...document.querySelectorAll('#' + id + ' [data-sec]')].map(x => x.dataset.sec + (x.dataset.state === 'open' ? '*' : ''));
    const shown = (ov, sel) => T.until(() => document.getElementById(ov).classList.contains('open') && !!document.querySelector(sel), 5000);
    openEditClient(clients[0].id); await shown('clientOverlay', '#clientModal [data-sec="rates"]'); r.client = rsecs('clientModal'); closeModal('clientOverlay');
    openAddSupplier(); await shown('supplierOverlay', '#supplierModal [data-testid="supplier-save"]'); r.supplier = rsecs('supplierModal'); r.supSave = !!document.querySelector('#supplierModal [data-testid="supplier-save"]');
    r.supNameAmber = document.querySelector('#supplierModal [data-sec="supplier"]').style.getPropertyValue('--c').trim(); closeModal('supplierOverlay');
    openEditSupplier(suppliers[0].id); await shown('supplierOverlay', '#supplierModal [data-sec="commission"]'); r.supplierEdit = rsecs('supplierModal').map(x => x.replace('*', '')).join(); closeModal('supplierOverlay');
    await T.until(() => !document.getElementById('supplierOverlay').classList.contains('open'), 3000);
    // the user window is React (stage 6f-2): the section plates Accordion items; no role switch (the template says the role)
    openCreateUserForm(); await shown('userFormOverlay', '#userFormModal [data-sec]'); r.user = rsecs('userFormModal'); r.noRole = !document.querySelector('#userFormModal [data-testid="user-role"]'); closeModal('userFormOverlay');
    // closing one window brings back the one it was opened over: close them all
    for(let i = 0; i < 3; i++){ await wait(150); document.querySelectorAll('.overlay.open').forEach(o => o.classList.remove('open')); } // pauses kept: a window brought back by __returnTo comes a beat after the one closed, three rounds catch it
    return r;
  });
  ok(ed.worker.join() === 'person,address,work,documents,contract,form101,access' && /Dana/.test(ed.personSum) && ed.sexSeg && ed.sexVal === 'F' && ed.toggles && ed.closedHidden && ed.noSave,
    'editors: the worker editor is section plates (Person · Address · General · Documents · Contract · Form 101 · Access; signing is Documents to sign), summaries, segmented choices, closed sections keep their fields, no Save ' + JSON.stringify(ed));
  ok(ed.client.join() === 'client,place,rates,contract' && ed.supplier.join() === 'supplier*' && ed.supSave && /f5a623|--warn/.test(ed.supNameAmber) && ed.user[0] === 'person*' && ed.user.map(x => x.replace('*', '')).join() === 'person,sections' && ed.supplierEdit === 'supplier,commission,workers' && ed.noRole,
    'editors: client, supplier (one Save, an empty name amber) and user form as section plates ' + JSON.stringify(ed));
  // Redesign gaps: client billing by the day; the supplier editor's payable commission and editable portal ticks (saved at once).
  const gp = await p.evaluate(async () => {
    const wait = ms => new Promise(r => setTimeout(r, ms)), r = {};
    r.daily = [ManagerAcc.clientBillPay(5, {rateMode:'daily', dailyBillRate:300}), ManagerAcc.clientBillPay(0, {rateMode:'daily', dailyBillRate:300}), ManagerAcc.clientBillPay(11, {rateMode:'daily', dailyBillRate:300}, true)].join();
    openEditClient(clients[0].id); await T.until(() => document.getElementById('clientOverlay').classList.contains('open') && !!document.querySelector('#cPayUnit [data-unit="day"]'), 5000);
    document.querySelector('#cPayUnit [data-unit="day"]').click(); await T.until(() => !!document.getElementById('cBillDaily'), 3000);
    r.dayRow = !!document.getElementById('cBillDaily') && !document.getElementById('cHourlyBill') && !document.getElementById('cBillMain');
    document.querySelector('#cPayUnit [data-unit="hour"]').click(); await T.until(() => !!document.getElementById('cHourlyBill'), 3000);
    r.hourBack = !document.getElementById('cBillDaily') && !!document.getElementById('cHourlyBill'); closeModal('clientOverlay');
    await T.until(() => !document.getElementById('clientOverlay').classList.contains('open'), 3000);
    openEditSupplier('s-1'); await T.until(() => document.getElementById('supplierOverlay').classList.contains('open') && !!document.querySelector('#supplierModal [data-sec="commission"]'), 5000);
    const m = document.getElementById('supplierModal');
    r.payable = /commission/.test(m.querySelector('[data-sec="commission"]').textContent);
    // its logins are made in Admin → Users only: no login section, no New login button here
    r.noLogins = !m.querySelector('[data-sec="portal"]') && !m.querySelector('[data-testid="new-login"]');
    for(let i = 0; i < 3; i++){ await wait(150); document.querySelectorAll('.overlay.open').forEach(o => o.classList.remove('open')); } // pauses kept: a window brought back by __returnTo comes a beat after the one closed, three rounds catch it
    return r;
  });
  ok(gp.daily === '300,0,300' && gp.dayRow && gp.hourBack, 'clients: billing by the day — one day rate per worked shift, the By day / By hour switch ' + JSON.stringify(gp));
  ok(gp.payable && gp.noLogins, 'supplier editor: commission payable this month; no login section (logins are made in Admin → Users) ' + JSON.stringify(gp));
  // Stage 13: the supplier's own commission rate, set in the supplier window by the owner (per hour / per day, applies from).
  const scom = await p.evaluate(async () => {
    const wait = ms => new Promise(r => setTimeout(r, ms)), r = {};
    const SP = () => suppliers.find(x => x.id === 's-1'), keep = SP().commission;
    const mine = Object.values(salaryEntriesFor('month').byWorker).filter(e => (workers.find(w => w.id === e.workerId) || {}).supplierId === 's-1');
    const hours = mine.reduce((t, e) => t + e.hours, 0), days = mine.reduce((t, e) => t + e.dayKeys.size, 0);
    r.def = Math.round(supplierMonthPayable(SP())) === Math.round(hours * 5);
    // "Applies from" is a Date Picker: the 1st of this month is picked in its calendar.
    const first = localYMD(new Date(new Date().getFullYear(), new Date().getMonth(), 1));
    const pickFirst = async () => { document.getElementById('sComFrom').click(); await T.until(() => document.querySelector('[data-day="' + first + '"] button'), 3000);
      // the calendar closes on the pick (date-picker.tsx)
      document.querySelector('[data-day="' + first + '"] button').click(); await T.until(() => !document.querySelector('[data-day="' + first + '"] button'), 3000); };
    const save = () => document.querySelector('#supplierModal [data-testid="supplier-save"]').click();
    // the window open with its commission fields; a save closes it (commitSupplier)
    const opened = () => T.until(() => document.getElementById('supplierOverlay').classList.contains('open') && !!document.getElementById('sComRate') && !!document.getElementById('sComMode'), 5000);
    const saved = () => T.until(() => !document.getElementById('supplierOverlay').classList.contains('open'), 3000);
    openEditSupplier('s-1'); await opened();
    r.fields = !!document.getElementById('sComRate') && !!document.getElementById('sComFrom') && !!document.getElementById('sComMode');
    T.fill('sComRate', '10'); await pickFirst(); r.from = document.getElementById('sComFrom').innerText.trim();
    save(); await saved();
    r.saved = JSON.stringify(SP().commission);
    r.hour = Math.round(supplierMonthPayable(SP())) === Math.round(hours * 10);
    openEditSupplier('s-1'); await opened();
    document.querySelector('#sComMode [data-m="day"]').click(); await T.until(() => document.querySelector('#sComMode [data-m="day"]').getAttribute('data-state') === 'on', 3000);
    T.fill('sComRate', '50'); await pickFirst();
    save(); await saved();
    r.day = Math.round(supplierMonthPayable(SP())) === days * 50;
    // A rate from tomorrow on does not change this month's shifts so far.
    SP().commission = [{from: localYMD(new Date(Date.now() + 864e5)), mode: 'hour', rate: 99}];
    r.future = Math.round(supplierMonthPayable(SP())) === Math.round(hours * 5);
    const sp0 = SP(); if(keep === undefined) delete sp0.commission; else sp0.commission = keep; render(); autoSave();
    { const want = JSON.stringify(sp0.commission || null);
      for(let i = 0; i < 60; i++){ const d = await (await loadFirestoreBackend()).loadSchedule(fsTenantId(), false);
        if(JSON.stringify(((d.suppliers || []).find(x => x.id === sp0.id) || {}).commission || null) === want){ r.restored = true; break; } await wait(200); } }
    for(let i = 0; i < 3; i++){ await wait(150); document.querySelectorAll('.overlay.open').forEach(o => o.classList.remove('open')); } // pauses kept: a window brought back by __returnTo comes a beat after the one closed, three rounds catch it
    r.hours = hours; r.days = days;
    return r;
  });
  ok(scom.def && scom.fields && scom.hour && scom.day && scom.future && scom.restored && scom.hours > 0, 'supplier commission: the supplier window sets per hour / per day from a date; Payable follows it shift by shift ' + JSON.stringify(scom));
  // Stage 11a: a "no punch" notice has WhatsApp next to Call — wa.me with the phone in international form and the firm's template.
  const wa = await p.evaluate(async () => {
    const wait = ms => new Promise(r => setTimeout(r, ms)), r = {};
    r.phones = [waPhone('050-123 4567'), waPhone('+972 50 1234567'), waPhone('00972501234567'), waPhone('12')].join();
    const w = workers.find(x => x.id === 'w2'), keep = {phone: w.phone, ds: w.dateShifts, status: w.status};
    w.phone = '052-765 4321'; w.status = 'active'; w.dateShifts = Object.assign({}, w.dateShifts, {[localYMD(new Date())]: {type:'work', start:'00:01', end:'23:59'}});
    await loadFirmMessages(true);
    r.defLink = decodeURIComponent(waLink(w, {start:'00:01'}));
    openMyFirmForm();
    await T.until(() => !!document.querySelector('#firmModal [data-testid="firm-wa"]') && /full name/.test((document.getElementById('fWa') || {}).value || ''), 8000);
    r.field = !!document.querySelector('#firmModal [data-testid="firm-wa"]') && /full name/.test(document.getElementById('fWa').value);
    // the reminder is saved on its own when it changes (on leaving the field)
    const ta = document.getElementById('fWa'); ta.focus(); T.fill(ta, 'Hello {first name}, shift at {start} · {site}');
    await T.until(() => document.getElementById('fWa').value === 'Hello {first name}, shift at {start} · {site}', 3000); ta.blur();
    await T.until(() => __firmMsgs && __firmMsgs.waTemplate === 'Hello {first name}, shift at {start} · {site}', 4000);
    closeModal('editFirmOverlay'); await T.until(() => !document.getElementById('editFirmOverlay').classList.contains('open'), 3000);
    __firmMsgs = null; await loadFirmMessages(true);
    r.saved = __firmMsgs.waTemplate;
    const n = notifList().find(x => x.id.includes('nopunch:w2:'));
    r.bellActs = n ? n.acts.map(a => a.label).join() : 'none';
    openNotices('w2'); await T.until(() => document.getElementById('noticesOverlay').classList.contains('open') && !!document.querySelector('#noticesModal [data-testid="notice-act"][data-wa]'), 5000);
    const btn = document.querySelector('#noticesModal [data-testid="notice-act"][data-wa]');
    r.sheetBtn = !!btn && /Call/.test(document.getElementById('noticesModal').innerText);
    let opened = null; const wo = window.open; window.open = u => { opened = u; return null; };
    if(btn) btn.click(); window.open = wo;
    r.link = opened ? decodeURIComponent(opened) : '';
    closeModal('noticesOverlay');
    await (await fetch(API_URL, {method:'POST', body: JSON.stringify({action:'saveFirmMessages', waTemplate:''})})).json();
    __firmMsgs = null;
    Object.assign(w, {phone: keep.phone, status: keep.status}); w.dateShifts = keep.ds;
    for(let i = 0; i < 3; i++){ await wait(150); document.querySelectorAll('.overlay.open').forEach(o => o.classList.remove('open')); } // pauses kept: a window brought back by __returnTo comes a beat after the one closed, three rounds catch it
    return r;
  });
  ok(wa.phones === '972501234567,972501234567,972501234567,' && /^https:\/\/wa\.me\/972527654321\?text=Hi .+, you have not punched in today \(shift 00:01 · /.test(wa.defLink), 'WhatsApp: the phone in international form, the default message ' + JSON.stringify(wa));
  ok(wa.field && wa.saved === 'Hello {first name}, shift at {start} · {site}' && wa.bellActs === 'Call,WhatsApp' && wa.sheetBtn && /^https:\/\/wa\.me\/972527654321\?text=Hello \S+, shift at 00:01 · /.test(wa.link),
    'WhatsApp: the firm template saved in the firm form; Call + WhatsApp on a no-punch notice (bell and notices sheet) open wa.me with it ' + JSON.stringify(wa));
  // Worker list header (owner, 2026-10-26): Workers lit in the menu (no breadcrumb), no Active / Vacation / Pending tabs (the filters do that),
  // one create button — its main part scans a new worker, its menu also adds one by hand.
  const wh = await p.evaluate(async () => {
    const wait = ms => new Promise(res => setTimeout(res, ms));
    switchTab('workers'); await T.until(() => !!document.querySelector('#workersRoot [data-testid="workers-head"] [data-testid="workers-new"]'), 5000);
    const crumb = () => document.querySelector('[data-testid=shell-crumb]') ? 'crumb' : (document.querySelector('[data-testid=shell-menu] button[aria-current=page] > span:last-child') || {}).innerText?.trim();
    const r = {count: crumb(), noTabs: !document.querySelector('#workersRoot #workersTabs') && !document.querySelector('#workersRoot .og-tabs')};
    const main = document.querySelector('#workersRoot [data-testid="workers-create"] [data-testid="workers-new"]');
    r.create = !!main && main.classList.contains('og-new') && main.innerText.trim() === 'New worker'
      && !!document.querySelector('#workersRoot [data-testid="workers-create"] [data-testid="workers-new-more"]')
      && !document.querySelector('#workersRoot [data-testid="workers-scan"]')
      && document.querySelectorAll('#workersRoot [data-testid="workers-head"] .og-new').length === 2; // the button and its menu arrow, one button
    // The main part runs the scan (startNewScan, stubbed here so no camera opens).
    const keep = Object.getOwnPropertyDescriptor(window, 'startNewScan'); let scans = 0;
    Object.defineProperty(window, 'startNewScan', {value: () => { scans++; }, configurable: true, writable: true});
    main.click(); await T.until(() => scans > 0, 3000);
    Object.defineProperty(window, 'startNewScan', keep);
    r.scan = scans === 1 && !document.getElementById('workerOverlay').classList.contains('open');
    // Filters: hidden until the button, its count, the open state kept on this device
    const fb = document.querySelector('#workersRoot [data-testid="workers-filters-btn"]');
    r.filtersHidden = !document.querySelector('#workersRoot [data-testid="workers-filters"]');
    r.sameLine = !!fb.closest('[data-testid="workers-head"]');
    fb.click(); await T.until(() => !!document.querySelector('#workersRoot [data-testid="workers-filters"]') && localStorage.getItem('workersFiltersOpen') === '1', 3000);
    // the HR filter only for the owner / super-admin of a firm with HR logins (owner, 2026-12-08)
    const hrs = isFirmAdminSession() ? hrUsers() : [];
    r.filtersOpen = document.querySelectorAll('#workersRoot [data-testid="workers-filters"] [data-testid^="wf-"]').length === (hrs.length ? 6 : 5) && localStorage.getItem('workersFiltersOpen') === '1';
    r.hrFilter = hrs.length ? !!document.querySelector('#workersRoot [data-testid="wf-hr"]') : !document.querySelector('#workersRoot [data-testid="wf-hr"]');
    fb.click(); await T.until(() => !document.querySelector('#workersRoot [data-testid="workers-filters"]'), 3000);
    return r;
  });
  // The data coming in after the tab's first draw (an HR or a supplier login: the tab opens before the data): the tab
  // draws the list, not a blank (owner, 2026-12-08 — a hook after the early return crashed it).
  const late = await p.evaluate(async () => {
    // a pause kept: the check is that the head is NOT drawn while the data is out — nothing to wait for
    switchTab('today'); window.__dataReady = false; switchTab('workers'); await T.tick(150);
    const loading = !document.querySelector('#workersRoot [data-testid="workers-head"]');
    window.__dataReady = true; render();
    await T.until(() => !!document.querySelector('#workersRoot [data-testid="workers-head"]') && !!document.querySelector('#workersRoot [data-testid="worker-plate"]'), 3000);
    return {loading, drawn: !!document.querySelector('#workersRoot [data-testid="workers-head"]') && !!document.querySelector('#workersRoot [data-testid="worker-plate"]')};
  });
  ok(late.loading && late.drawn, 'workers: the data coming in after the first draw draws the tab (no blank) ' + JSON.stringify(late));
  // The menu: Enter by hand (the worker window, empty), and From another firm for a firm's admin. Filters stand in the create button's line.
  await p.click('#workersRoot [data-testid="workers-new-more"]'); await p.waitForSelector('[role="menuitem"]');
  wh.menu = await p.evaluate(() => [...document.querySelectorAll('[role="menuitem"]')].map(b => b.innerText.trim()).join());
  await p.click('[role="menuitem"]:has-text("Enter by hand")');
  wh.byHand = await waitFor(p, () => document.getElementById('workerOverlay').classList.contains('open'), 3000);
  await p.evaluate(() => { document.querySelectorAll('.overlay.open').forEach(o => closeModal(o.id)); });
  await waitFor(p, () => !document.querySelector('.overlay.open'), 3000);
  ok(wh.count === 'Workers' && wh.noTabs && wh.create && wh.scan && /^Enter by hand(,From another firm)?$/.test(wh.menu) && wh.byHand && wh.sameLine && wh.filtersHidden && wh.filtersOpen && wh.hrFilter,
    'workers: Workers lit in the menu (no breadcrumb), no status tabs, one create button (New worker scans; its menu: Enter by hand — the worker window — and From another firm), the Filters at the right of its line open on their button ' + JSON.stringify(wh));
  // Workers filters (stage 6c-1): a filter picked in its select shows as a chip; Group by client draws a section per
  // site; the list view is a table on a computer — a tap on a row opens the worker card.
  await p.evaluate(() => { switchTab('workers'); document.querySelector('#workersRoot [data-testid="workers-filters-btn"]').click(); });
  await p.waitForSelector('#workersRoot [data-testid="wf-group"]', {timeout: 5000}).catch(() => {});
  await p.click('#workersRoot [data-testid="wf-group"]'); await p.click('[role="option"]:has-text("Group by client")');
  await waitFor(p, () => !!document.querySelector('#workersRoot [data-testid="workers-chips"] button[data-key="group"]') && !!document.querySelector('#workersRoot [data-testid="workers-group"]'), 5000);
  const wf = await p.evaluate(() => ({
    chips: [...document.querySelectorAll('#workersRoot [data-testid="workers-chips"] button')].map(b => b.dataset.key).join(),
    groups: [...document.querySelectorAll('#workersRoot [data-testid="workers-group"] > div > button')].map(b => b.innerText.replace(/\s+/g, ' ').trim()),
  }));
  await p.click('#workersRoot [data-testid="workers-chips"] button[data-key="group"]');
  // the chip's group gone (its tap) and the table drawn
  await p.click('#workersRoot [data-testid="workers-view"] [aria-label="List"]');
  await waitFor(p, () => !document.querySelector('#workersRoot [data-testid="workers-chips"] button[data-key="group"]') && !!document.querySelector('#workersRoot [data-testid="workers-table"] tbody tr'), 5000);
  wf.table = await p.evaluate(() => document.querySelectorAll('#workersRoot [data-testid="workers-table"] tbody tr').length);
  await p.click('#workersRoot [data-testid="workers-table"] tbody tr[data-row-id="w2"] td >> nth=2');
  await waitFor(p, () => document.getElementById('workerCardOverlay').classList.contains('open') && /Dana Levi/.test(document.getElementById('workerCardModal').innerText), 5000);
  wf.card = await p.evaluate(() => document.getElementById('workerCardOverlay').classList.contains('open') && /Dana Levi/.test(document.getElementById('workerCardModal').innerText));
  await p.evaluate(() => { closeModal('workerCardOverlay'); document.querySelector('#workersRoot [data-testid="workers-view"] [aria-label="Cards"]').click(); document.querySelector('#workersRoot [data-testid="workers-filters-btn"]').click(); });
  await waitFor(p, () => !document.getElementById('workerCardOverlay').classList.contains('open') && !document.querySelector('#workersRoot [data-testid="workers-table"]')
    && !document.querySelector('#workersRoot [data-testid="workers-filters"]'), 5000);
  ok(wf.chips === 'group' && wf.groups.length >= 1 && wf.groups.every(g => /\d$/.test(g)) && wf.table === 2 && wf.card,
    'workers: a filter picked in its select shows as a chip, Group by client draws a section per site, the list view is a table whose row opens the card ' + JSON.stringify(wf));
  // Accounting (stage 6e, React): the period ‹ select ›, figures, Salary / Billing / Approvals / Alerts tabs.
  const ac = await p.evaluate(async () => {
    const wait = ms => new Promise(r => setTimeout(r, ms)), root = document.getElementById('accountingRoot'), vis = sel => !!root.querySelector(sel);
    switchTab('accounting'); await ManagerBridge.setPeriod('week');
    await T.until(() => accPeriod === 'week' && vis('[data-testid=acc-period]') && vis('#accTabs button'), 5000);
    setAccTab('billing'); await T.until(() => !vis('#accSecSalary') && (vis('[data-testid=acc-billing]') || vis('[data-testid=acc-billing-empty]')), 3000);
    const r = {inNav: !!root.querySelector('[data-testid=acc-period-nav] [data-testid=acc-period]'), figs: [...root.querySelectorAll('[data-testid=acc-figs] [data-slot=figures] span.truncate')].map(x => x.textContent).join()};
    r.tabs = [...root.querySelectorAll('#accTabs button')].map(b => b.dataset.k).join();
    r.billingTab = !vis('#accSecSalary') && (vis('[data-testid=acc-billing]') || vis('[data-testid=acc-billing-empty]'));
    setAccTab('salary'); await T.until(() => vis('#accSecSalary'), 3000); r.salaryTab = vis('#accSecSalary') && !vis('[data-testid=acc-billing]') && !vis('#accSecPending');
    setAccTab('approvals'); await T.until(() => vis('#accSecPending'), 3000); r.approvalsTab = !vis('#accSecSalary') && vis('#accSecPending') && !vis('#accSecAlerts');
    // Alerts (stage 13): the accounting-only warnings in three sections, a count on the tab, a tap opens the fix place.
    const w1 = workers.find(w => w.id === 'w1'), keepBank = [w1.bank, w1.bankBranch, w1.bankAccountNumber];
    w1.bank = w1.bankBranch = w1.bankAccountNumber = ''; render();
    setAccTab('alerts'); await T.until(() => vis('#accSecAlerts') && vis('[data-testid=alert-row]'), 3000);
    r.alertsTab = !vis('#accSecSalary') && vis('#accSecAlerts');
    r.secs = [...root.querySelectorAll('[data-testid=alerts-sec]')].map(x => x.dataset.sec).join();
    const n = root.querySelectorAll('[data-testid=alert-row]').length;
    r.tabN = (root.querySelector('#accTabs button[data-k="alerts"] .tab-n') || {}).textContent === String(n) && n > 0;
    const bankLine = [...root.querySelectorAll('[data-testid=alert-row]')].find(l => /No bank details/.test(l.textContent) && /Avi/.test(l.textContent));
    const payOpen = () => document.getElementById('payOverlay').classList.contains('open');
    if(bankLine){ T.tap(bankLine); await T.until(() => payOpen() && !!document.querySelector('#payModal [data-testid=pay-window]'), 3000);
      r.opensPay = payOpen() && !!document.querySelector('#payModal [data-testid=pay-window]'); closeModal('payOverlay'); await T.until(() => !payOpen(), 3000); }
    // Select on the Salary rows (after the Select button): a tick exports only that worker.
    setAccTab('salary'); await T.until(() => vis('[data-testid=sal-select] button'), 3000);
    const selBtn = [...root.querySelectorAll('[data-testid=sal-select] button')].find(b => /Select/.test(b.textContent));
    r.salSelect = !!selBtn;
    if(selBtn){ selBtn.click(); await T.until(() => vis('[data-testid=sal-tick]'), 3000);
      const tick = root.querySelector('[data-testid=sal-tick]'); const wid = tick && tick.closest('tr').dataset.rowId;
      if(tick){ tick.click(); await T.until(() => /1 selected/.test((document.querySelector('[data-testid=select-bar] b') || {}).textContent || ''), 3000); }
      r.salBar = /1 selected/.test((document.querySelector('[data-testid=select-bar] b') || {}).textContent || '') && !document.getElementById('payOverlay').classList.contains('open');
      await loadXlsx(); let wb = null; const orig = XLSX.writeFile; XLSX.writeFile = w => { wb = w; };
      document.querySelector('[data-testid=sal-sel-excel]').click(); await T.until(() => wb, 3000); XLSX.writeFile = orig;
      const rows = wb ? XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], {header: 1}).slice(1, -1) : [];
      r.salRows = rows.length > 0 && rows.every(x => x[0] === (workers.find(w => w.id === wid) || {}).name);
      r.selOff = !document.querySelector('[data-testid=select-bar]'); }
    [w1.bank, w1.bankBranch, w1.bankAccountNumber] = keepBank; render();
    const period = () => root.querySelector('[data-testid=acc-period]').innerText.trim(), p0 = period();
    root.querySelector('[data-testid=acc-earlier]').click(); await T.until(() => period() === 'This Month' && accPeriod === 'month', 4000); r.stepped = period() === 'This Month' && accPeriod === 'month';
    root.querySelector('[data-testid=acc-later]').click(); await T.until(() => period() === p0 && accPeriod === 'week', 4000); r.back = period() === p0 && accPeriod === 'week';
    return r;
  });
  ok(ac.inNav && ac.figs === 'Pay,Travel ₪,Total Pay,To approve' && ac.tabs === 'salary,billing,approvals,alerts' && ac.salaryTab && ac.billingTab && ac.approvalsTab && ac.alertsTab && /pay/.test(ac.secs) && ac.tabN && ac.opensPay && ac.salSelect && ac.salBar && ac.salRows && ac.selOff && ac.stepped && ac.back, 'accounting: period ‹ select ›, figures, Salary / Billing / Approvals / Alerts tabs show their sections; Alerts in sections with a count, a tap opens the pay window; Select exports the ticked worker ' + JSON.stringify(ac));
  // The period is the one month picker (docs/components.md → date-picker.tsx): This Week / This Month / All Time above
  // the months, the 12 before this one; a month picked sets m:YYYY-MM.
  const apk = {};
  await p.evaluate(async () => { [...document.querySelectorAll('.overlay.open')].forEach(o => closeModal(o.id)); switchTab('accounting'); await ManagerBridge.setPeriod('week'); });
  await waitFor(p, () => accPeriod === 'week' && !document.querySelector('.overlay.open') && !!document.querySelector('#accountingRoot [data-testid=acc-period]'), 5000);
  await p.click('#accountingRoot [data-testid=acc-period]'); await p.waitForSelector('[data-slot=month-grid]');
  apk.presets = await p.evaluate(() => [...document.querySelectorAll('[data-slot=month-presets] button')].map(b => b.dataset.preset).join());
  apk.prev = await p.evaluate(() => { const d = new Date(); d.setDate(1); d.setMonth(d.getMonth() - 1); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0'); });
  apk.future = await p.evaluate(() => { const d = new Date(); d.setDate(1); d.setMonth(d.getMonth() + 1); const b = document.querySelector('[data-slot=month-grid] [data-month="' + d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '"]'); return b ? b.disabled : true; });
  if (!(await p.locator(`[data-slot=month-grid] [data-month="${apk.prev}"]`).count())) await p.click('[data-slot=month-grid] button[aria-label="Previous year"]');
  await p.click(`[data-slot=month-grid] [data-month="${apk.prev}"]`); await waitFor(p, () => /^m:/.test(accPeriod) && !document.querySelector('[data-slot=month-grid]')
    && /\d{4}/.test(document.querySelector('#accountingRoot [data-testid=acc-period]').innerText), 5000);
  apk.after = await p.evaluate(() => accPeriod);
  apk.label = (await p.locator('#accountingRoot [data-testid=acc-period]').innerText()).trim();
  await p.click('#accountingRoot [data-testid=acc-period]'); await p.click('[data-slot=month-presets] [data-preset=all]'); await waitFor(p, () => accPeriod === 'all', 5000);
  apk.all = await p.evaluate(() => accPeriod);
  await p.evaluate(async () => { await ManagerBridge.setPeriod('week'); });
  ok(apk.presets === 'week,month,all' && apk.future && apk.after === 'm:' + apk.prev && /\d{4}/.test(apk.label) && apk.all === 'all',
    'accounting: the period is the one month picker — named periods above the months, no future month, a month and All Time picked ' + JSON.stringify(apk));
  // One calendar everywhere: no native date / month input in the manager app's tabs and windows; the worker's
  // Form 101 dates are typed fields with the same calendar behind their icon.
  const nd = await p.evaluate(async () => {
    const wait = ms => new Promise(r => setTimeout(r, ms));
    const NATIVE = 'input[type=date],input[type=month],input[type=week],input[type=datetime-local]';
    const seen = [];
    const look = where => { document.querySelectorAll(NATIVE).forEach(i => { if (i.offsetParent !== null) seen.push(where + ':' + (i.id || i.name || i.type)); }); };
    // each tab looked at once its section is shown and drawn
    const drawn = t => { const s = document.getElementById('section' + t.charAt(0).toUpperCase() + t.slice(1)); return !!s && s.classList.contains('visible') && s.innerText.trim().length > 0; };
    for (const t of ['dashboard', 'schedule', 'workers', 'clients', 'suppliers', 'accounting', 'admin']) { switchTab(t); await T.until(() => drawn(t), 3000); look(t); }
    openEditWorker(0); await T.until(() => document.getElementById('workerOverlay').classList.contains('open') && !!document.getElementById('wDob') && !!document.getElementById('wStartDate'), 5000); look('worker');
    const r = {seen, dob: !!(document.getElementById('wDob') || {closest: () => null}).closest('[data-slot=date-input]'),
      expiry: !!(document.getElementById('wDocExpiry') || {closest: () => null}).closest('[data-slot=date-input]'), start: (document.getElementById('wStartDate') || {}).dataset?.slot === 'date-picker'};
    const noneOpen = () => T.until(() => !document.querySelector('.overlay.open'), 3000);
    [...document.querySelectorAll('.overlay.open')].forEach(o => closeModal(o.id)); await noneOpen();
    openEditSupplier('s-1'); await T.until(() => document.getElementById('supplierOverlay').classList.contains('open') && !!document.getElementById('sComFrom'), 5000); look('supplier');
    closeModal('supplierOverlay'); await T.until(() => !document.getElementById('supplierOverlay').classList.contains('open'), 3000);
    openManualPunch('c1'); await T.until(() => !!document.querySelector('#manualPunchModal [data-testid="manual-punch"]'), 5000); look('manual-punch');
    [...document.querySelectorAll('.overlay.open')].forEach(o => closeModal(o.id)); await noneOpen();
    switchTab('dashboard');
    return r;
  });
  ok(!nd.seen.length && nd.dob && nd.expiry && nd.start, 'dates: no native date input in the manager app — every date through the one Date Picker ' + JSON.stringify(nd));
  // Worker photos are gone (owner 2026-10-13): an old avatarB64 is dropped after a load and never saved again.
  const ph = await p.evaluate(() => { const w = workers[0]; w.avatarB64 = 'AAAA'; const r = {dropped: dropWorkerPhotos(), gone: !('avatarB64' in w), again: dropWorkerPhotos()}; return r; });
  ok(ph.dropped && ph.gone && !ph.again, 'workers: an old photo is dropped from the record (dropWorkerPhotos) ' + JSON.stringify(ph));
  // Greeting and notifications (redesign stage 5): the greeting by time of day; the bell, its panel, "Mark all read" kept on the account.
  const nt = await p.evaluate(async () => {
    const wait = ms => new Promise(r => setTimeout(r, ms)), r = {};
    switchTab('dashboard'); await T.until(() => !!document.querySelector('[data-testid=shell-greeting] [data-testid=shell-greet-text]'), 3000);
    const g = document.querySelector('[data-testid=shell-greeting]'); r.greet = g ? g.querySelector('[data-testid=shell-greet-text]').textContent : ''; r.icon = !!(g && g.querySelector('svg.gic'));
    const w2 = workers.find(w => w.id === 'w2'), keep = w2.docExpiry; w2.docExpiry = '01/01/2020'; render();
    const bell = () => document.querySelector('[data-testid=shell-bell]');
    const count = () => { const c = bell() && bell().querySelector('.og-bell-n'); return c ? Number(c.textContent) : 0; };
    await T.until(() => !!bell() && count() >= 1, 3000);
    r.bell = !!bell(); r.before = count();
    bell().click(); await T.until(() => [...document.querySelectorAll('#bellPanel .og-ni')].some(b => /Dana/.test(b.textContent)), 3000);
    const items = [...document.querySelectorAll('#bellPanel .og-ni')];
    r.item = items.some(b => /ID \/ passport expired/.test(b.textContent) && /Dana/.test(b.textContent) && b.classList.contains('new'));
    { const bp = document.getElementById('bellPanel'), cs = getComputedStyle(bp), tl = getComputedStyle(bp, '::before'), root = getComputedStyle(document.documentElement);
      const rgb = v => { const d = document.createElement('i'); d.style.color = v; document.body.appendChild(d); const c = getComputedStyle(d).color; d.remove(); return c; };
      r.glass = /gradient/.test(cs.backgroundImage) && cs.borderTopColor === rgb(root.getPropertyValue('--glass-edge').trim())
        && tl.backgroundColor === rgb(root.getPropertyValue('--plate-top').trim()) && tl.borderTopColor === cs.borderTopColor; }
    // Mark all read, then its save (saveNotifReads' request through the page's fetch) answered — not a fixed pause
    { const f0 = window.fetch; let sent = null;
      window.fetch = (u, o) => { const res = f0(u, o); if (!sent && String(u) === String(API_URL) && o && typeof o.body === 'string' && o.body.includes('"saveNotifReads"')) sent = res; return res; };
      try { document.querySelector('#bellPanel .og-npop-all').click(); await T.until(() => sent, 5000); if (sent) await sent.catch(() => {}); } finally { window.fetch = f0; } }
    await T.until(() => count() === 0 && !document.querySelector('#bellPanel .og-ni.new'), 3000);
    r.after = count(); r.noNew = !document.querySelector('#bellPanel .og-ni.new');
    __notifRead = new Set(); __notifReadLoaded = false; await loadNotifReads(); r.kept = count();
    const it = [...document.querySelectorAll('#bellPanel .og-ni')].find(b => /Dana/.test(b.textContent)); if(it) it.click();
    await T.until(() => document.getElementById('noticesOverlay').classList.contains('open') && !document.getElementById('bellPanel'), 3000);
    r.opens = document.getElementById('noticesOverlay').classList.contains('open') && !document.getElementById('bellPanel');
    closeModal('noticesOverlay'); w2.docExpiry = keep; render();
    return r;
  });
  ok(/^Good (morning|afternoon|evening|night)/.test(nt.greet) && nt.icon, 'today: the greeting by time of day with its icon ' + JSON.stringify(nt));
  ok(await waitFor(p, () => { const g = document.querySelector('[data-testid=shell-greeting]'); return !!g && /14°/.test(g.textContent) && !!g.querySelector('svg.gic .drop'); }), 'today: the greeting shows the weather at the firm\'s main site — the rain icon and 14°');
  ok(nt.glass, 'notifications: the bell\'s list in the windows\' glass and edge, its tail in the same fill and edge ' + JSON.stringify(nt));
  ok(nt.bell && nt.before >= 1 && nt.item && nt.after === 0 && nt.noNew && nt.kept === 0 && nt.opens, 'notifications: the bell counts, the panel lists the expired ID as new, Mark all read is kept on the account, a tap opens the worker\'s notices ' + JSON.stringify(nt));
  // The read list: the server merges (another device's reads stay), a mark made before the stored
  // list came in waits for it, and a read notice still in the list survives the cut to 500.
  const nr = await p.evaluate(async () => {
    const wait = ms => new Promise(r => setTimeout(r, ms)), r = {};
    const call = async body => (await fetch(API_URL, {method: 'POST', body: JSON.stringify(body)})).json();
    const stored = async () => (await call({action: 'loadNotifReads'})).ids || [];
    const w2 = workers.find(w => w.id === 'w2'), keep = w2.docExpiry; w2.docExpiry = '01/01/2020'; render();
    await T.until(() => notifList().some(x => x.id.includes('doc:w2:id:')), 3000);
    const live = (notifList().find(x => x.id.includes('doc:w2:id:')) || {}).id;
    r.live = !!live;
    await call({action: 'saveNotifReads', ids: ['zz:other-device']});
    const s1 = await stored(); r.merged = s1.includes('zz:other-device') && s1.includes(live);
    // A fresh device: nothing loaded yet, Mark all read at once.
    __notifRead = new Set(); __notifReadLoaded = false;
    const bell = document.querySelector('[data-testid=shell-bell]');
    // Mark all read is drawn only while something is unread: the panel opened (or kept open) and redrawn, then waited for
    const markAll = async () => {
      // closed and opened again: the panel reads its list (and what is unread) when it opens
      if (document.querySelector('#bellPanel.open')) { closeBell(); await T.until(() => !document.querySelector('#bellPanel.open'), 3000); }
      bell.click();
      let btn = null; for (let i = 0; i < 50 && !(btn = document.querySelector('#bellPanel .og-npop-all')); i++) await wait(100);
      r.btn = (r.btn || '') + (btn ? '1' : '0');
      // its save (saveNotifReads' request through the page's fetch — after the stored list's load on a fresh device) answered
      const f0 = window.fetch; let sent = null;
      window.fetch = (u, o) => { const res = f0(u, o); if (!sent && String(u) === String(API_URL) && o && typeof o.body === 'string' && o.body.includes('"saveNotifReads"')) sent = res; return res; };
      try { if (btn) { btn.click(); await T.until(() => sent, 8000); if (sent) await sent.catch(() => {}); } } finally { window.fetch = f0; }
    };
    await markAll();
    const s2 = await stored(); r.notLost = s2.includes('zz:other-device') && s2.includes(live);
    // 600 newer reads of notices gone from the list: the live one is still read after the cut.
    __notifRead = new Set([live, ...Array.from({length: 600}, (_, i) => 'zz:old:' + i)]); __notifReadLoaded = true;
    await markAll();
    const s3 = await stored(); r.size = s3.length; r.cut = s3.length <= 500 && s3.includes(live) && __notifRead.has(live);
    __notifRead = new Set(); __notifReadLoaded = false; await loadNotifReads();
    r.stillRead = __notifRead.has(live);
    closeBell(); w2.docExpiry = keep; render();
    return r;
  });
  ok(nr.live && nr.merged && nr.notLost && nr.cut && nr.stillRead, 'notifications: the read list is merged on the server, a mark before its load never wipes it, a read notice still shown survives the cut to 500 ' + JSON.stringify(nr));
  // Worker card: a click only reads; a double click, a long touch or its ✎ opens the edit form;
  // closing it (a tap outside saves it) brings the card back.
  const cardSpot = '#workerCardModal [data-testid="card-kv"] >> nth=0';
  // the card open (its first fact drawn); the edit form open, or closed and back on the card (a tap outside saves it)
  const cardOpen = () => waitFor(p, () => document.getElementById('workerCardOverlay').classList.contains('open') && !!document.querySelector('#workerCardModal [data-testid="card-kv"]'), 5000);
  const editOpen = () => waitFor(p, () => document.getElementById('workerOverlay').classList.contains('open'), 5000);
  const backOnCard = () => waitFor(p, () => !document.getElementById('workerOverlay').classList.contains('open') && document.getElementById('workerCardOverlay').classList.contains('open'), 8000);
  await p.evaluate(() => openWorkerCard(1)); await cardOpen();
  // a pause kept: the check is that a single click opens nothing (no edit form) — nothing to wait for
  await p.click(cardSpot, {position:{x:5, y:5}}); await sleep(500);
  const bk0 = await p.evaluate(() => !document.getElementById('workerOverlay').classList.contains('open') && document.getElementById('workerCardOverlay').classList.contains('open'));
  const lp = await p.evaluate(async () => {
    const el = document.querySelector('#workerCardModal [data-testid="card-kv"]');
    const r = el.getBoundingClientRect(), o = {bubbles:true, pointerType:'touch', clientX:r.left + 5, clientY:r.top + 5};
    // pauses kept: they are the touches' own lengths (short, long), and after the short one the check is that nothing opened
    el.dispatchEvent(new PointerEvent('pointerdown', o)); await new Promise(res => setTimeout(res, 250));
    el.dispatchEvent(new PointerEvent('pointerup', o)); await new Promise(res => setTimeout(res, 400));
    const shortTouch = document.getElementById('workerOverlay').classList.contains('open');
    el.dispatchEvent(new PointerEvent('pointerdown', o)); await new Promise(res => setTimeout(res, 700));
    const longTouch = document.getElementById('workerOverlay').classList.contains('open');
    el.dispatchEvent(new PointerEvent('pointerup', o));
    return {shortTouch, longTouch};
  });
  ok(!lp.shortTouch && lp.longTouch, 'worker card: a short touch only reads, a long touch opens the edit form ' + JSON.stringify(lp));
  await p.mouse.click(5, 450); await backOnCard();
  await p.evaluate(() => { closeModal('workerCardOverlay'); openWorkerCard(1); }); await cardOpen();
  await p.dblclick(cardSpot, {position:{x:5, y:5}}); await editOpen();
  const dbl = await p.evaluate(() => document.getElementById('workerOverlay').classList.contains('open'));
  ok(dbl, 'worker card: a double click opens the edit form');
  await p.mouse.click(5, 450); await backOnCard();
  await p.evaluate(() => { closeModal('workerCardOverlay'); openWorkerCard(1); }); await cardOpen();
  await p.click('#workerCardEdit'); await waitFor(p, () => document.getElementById('workerOverlay').classList.contains('open') && !!document.getElementById('wNotes'), 5000);
  const bk1 = await p.evaluate(() => document.getElementById('workerOverlay').classList.contains('open'));
  await p.evaluate(() => { T.fill('wNotes', 'back-to-card'); });
  await p.mouse.click(5, 450);
  await waitFor(p, () => !document.getElementById('workerOverlay').classList.contains('open') && document.getElementById('workerCardOverlay').classList.contains('open') && workers[1].notes === 'back-to-card', 8000);
  const bk = await p.evaluate(() => ({edit: document.getElementById('workerOverlay').classList.contains('open'), card: document.getElementById('workerCardOverlay').classList.contains('open'), notes: workers[1].notes}));
  await p.mouse.click(5, 450); await waitFor(p, () => !document.getElementById('workerCardOverlay').classList.contains('open'), 5000);
  ok(bk0 && bk1 && !bk.edit && bk.card && bk.notes === 'back-to-card', 'worker card: a click only reads, ✎ edits; the form saves on close and goes back to the card ' + JSON.stringify({bk0, bk1, bk}));
  // Phone: a swipe down on a window closes it the same way as a tap outside; a short one does not.
  // The swipe's motion on (the window following the finger, its slide back or away), as a person sees it.
  await p.emulateMedia({reducedMotion: 'no-preference'});
  await p.setViewportSize({width: 390, height: 844});
  // the card open, then a pause kept: the motion is on here, and the touches below are placed by the window's box once its slide in is over
  await p.evaluate(() => openWorkerCard(1)); await cardOpen(); await sleep(400);
  // the element under the finger is drawn again in the middle of the swipe: its end still ends it, the window is not left half way
  const swipeLost = await p.evaluate(async () => {
    const m = document.getElementById('workerCardModal'), r = m.getBoundingClientRect(), x = r.left + 40, y = r.top + 20, c = document.createElement('div');
    m.prepend(c);
    const t = (type, dy) => { const tp = new Touch({identifier: 1, target: c, clientX: x, clientY: y + dy}); c.dispatchEvent(new TouchEvent(type, {bubbles: true, cancelable: true, touches: type === 'touchend' ? [] : [tp], changedTouches: [tp]})); };
    t('touchstart', 0); for (let d = 10; d <= 50; d += 20) t('touchmove', d);
    const down = m.style.transform; c.remove(); t('touchend', 50);
    await T.until(() => m.style.transform === '', 3000);
    return {down, after: m.style.transform};
  });
  ok(/translateY/.test(swipeLost.down) && swipeLost.after === '', 'phone: a swipe whose element is drawn again leaves no window half way down ' + JSON.stringify(swipeLost));
  const swipe = await p.evaluate(async () => {
    // the swipe above may have closed it (a quick one counts as a flick): the card open again
    if (!document.getElementById('workerCardOverlay').classList.contains('open')) { openWorkerCard(1); await new Promise(r => setTimeout(r, 400)); }
    const m = document.getElementById('workerCardModal'), r = m.getBoundingClientRect(), x = r.left + 40, y = r.top + 20;
    const t = (type, dy) => { const tp = new Touch({identifier: 1, target: m, clientX: x, clientY: y + dy}); m.dispatchEvent(new TouchEvent(type, {bubbles: true, cancelable: true, touches: type === 'touchend' ? [] : [tp], changedTouches: [tp]})); };
    const wait = ms => new Promise(r => setTimeout(r, ms));
    // pauses kept in this check: the motion is on (a window's slide in / back / away), the moves' pace is the swipe itself,
    // and a short slow swipe's check is that nothing closed
    // slow: a pause between the moves (the end's speed is what a flick is measured by)
    const drag = async (dy, slow) => { t('touchstart', 0); for (let d = 10; d <= dy; d += 20) { if (slow) await wait(80); t('touchmove', d); } if (slow) await wait(80); t('touchend', dy); await wait(400); };
    await drag(40, true); const short = document.getElementById('workerCardOverlay').classList.contains('open');
    await drag(200); const long = document.getElementById('workerCardOverlay').classList.contains('open');
    // a quick short flick closes too (owner, 2026-12-09)
    openWorkerCard(1); await wait(400);
    await drag(40); const flick = document.getElementById('workerCardOverlay').classList.contains('open');
    return {short, long, flick, locked: getComputedStyle(document.body).overflow};
  });
  ok(swipe.short && !swipe.long && !swipe.flick, 'phone: a swipe down closes a window, a short slow one does not, a quick flick does ' + JSON.stringify(swipe));
  await p.emulateMedia({reducedMotion: 'reduce'});
  // Salary on a phone: a worker's ⋮ deletes the period's punches through the Undo snack
  const salPeriod = await p.evaluate(async () => { const was = ManagerBridge.accounting().period; switchTab('accounting'); setAccTab('salary'); await ManagerBridge.setPeriod('all'); return was; });
  await p.waitForSelector('[data-testid="sal-row"]');
  const salWid = await p.evaluate(() => { const rows = [...document.querySelectorAll('[data-testid="sal-row"]')]; return rows.length ? rows[0].dataset.wid : ''; });
  await p.click('[data-testid="sal-row"][data-wid="' + salWid + '"] button[aria-label="Actions"]'); await p.waitForSelector('[role="menuitem"]');
  await p.click('[role="menuitem"]:has-text("Delete")');
  const salDel = {hidden: await p.waitForSelector('[data-testid="sal-row"][data-wid="' + salWid + '"]', {state: 'detached', timeout: 3000}).then(() => true, () => false), snack: await p.waitForSelector('[data-testid="undo-snack"]', {timeout: 3000}).then(() => true, () => false)};
  await p.click('[data-testid="undo-snack"] button');
  salDel.back = await p.waitForSelector('[data-testid="sal-row"][data-wid="' + salWid + '"]', {timeout: 3000}).then(() => true, () => false);
  await p.evaluate(was => ManagerBridge.setPeriod(was), salPeriod);
  ok(salDel.hidden && salDel.snack && salDel.back, "accounting: a worker's ⋮ deletes the period's punches, with Undo " + JSON.stringify(salDel));
  const phc = await p.evaluate(async () => {
    const wait = ms => new Promise(r => setTimeout(r, ms)), w = workers[1], keep = w.notes;
    w.notes = Array(40).fill('a long note line').join('\n');
    openWorkerCard(1);
    await T.until(() => document.getElementById('workerCardOverlay').classList.contains('open') && !!document.querySelector('#workerCardModal [data-testid="card-sign"]')
      && !!document.querySelector('#workerCardModal [data-testid="card-actions"]') && /a long note line/.test(document.getElementById('workerCardModal').innerText), 5000);
    const m = document.getElementById('workerCardModal'), body = m.querySelector('[data-testid="card-body"]'), bar = m.querySelector('[data-testid="card-actions"]');
    const k = [...m.querySelectorAll('[data-testid="card-info"] > [data-kv]')].map(x => x.getBoundingClientRect());
    const mr = m.getBoundingClientRect(), b0 = bar.getBoundingClientRect();
    const r = {pairs: k.length >= 2 && Math.abs(k[0].top - k[1].top) < 2 && k[1].left >= k[0].right, sheet: Math.abs(mr.bottom - innerHeight) < 2 && mr.width > innerWidth - 2,
      scrolls: body.scrollHeight > body.clientHeight, barAtBottom: b0.bottom <= mr.bottom + 1 && b0.bottom > mr.bottom - 30,
      sign: m.querySelector('[data-testid="card-sign"]').innerText.trim(), saved: /^Saved: /.test(m.querySelector('[data-testid="card-saved"]').textContent.trim())};
    body.scrollTop = 100000; await T.until(() => body.scrollTop > 0, 3000);
    r.barStays = Math.abs(bar.getBoundingClientRect().top - b0.top) < 1 && body.scrollTop > 0;
    closeModal('workerCardOverlay'); w.notes = keep; render(); await T.until(() => !document.getElementById('workerCardOverlay').classList.contains('open'), 3000);
    return r;
  });
  ok(phc.pairs && phc.sheet && phc.scrolls && phc.barAtBottom && phc.barStays && phc.sign === 'To sign' && phc.saved,
    'phone: the worker card is the bottom sheet, its fields still in pairs, "To sign"; the bottom bar (Saved, Edit, ⋮) stays at the bottom while the middle scrolls ' + JSON.stringify(phc));
  await p.setViewportSize({width: 1280, height: 900}); await waitFor(p, () => innerWidth === 1280, 3000);
  // Any window opened from the worker card goes back to it: Pay → tap outside → the card again.
  const payState = () => p.evaluate(() => ({pay: document.getElementById('payOverlay')?.classList.contains('open'), card: document.getElementById('workerCardOverlay').classList.contains('open')}));
  await p.evaluate(() => openWorkerCard(1));
  await waitFor(p, () => document.getElementById('workerCardOverlay').classList.contains('open') && !!document.querySelector('#workerCardModal [data-testid="card-more"]'), 5000);
  await p.click('#workerCardModal [data-testid="card-more"]'); await p.waitForSelector('[role="menuitem"]:has-text("Pay")', {timeout: 5000}).catch(() => {});
  await p.click('[role="menuitem"]:has-text("Pay")');
  await waitFor(p, () => !!document.getElementById('payOverlay')?.classList.contains('open') && !document.getElementById('workerCardOverlay').classList.contains('open'), 5000);
  const pay1 = await payState();
  await p.mouse.click(5, 450);
  await waitFor(p, () => !document.getElementById('payOverlay')?.classList.contains('open') && document.getElementById('workerCardOverlay').classList.contains('open'), 5000);
  const pay2 = await payState();
  ok(pay1.pay && !pay1.card && !pay2.pay && pay2.card, 'back: closing Pay opened from the worker card shows the card again ' + JSON.stringify({pay1, pay2}));
  await p.mouse.click(5, 450); await waitFor(p, () => !document.getElementById('workerCardOverlay').classList.contains('open'), 5000);
  // The Clients and Suppliers tabs are React (stage 6d, src/manager/Clients.tsx): a client plate's single click
  // or double click opens its window (no card to read first); no breadcrumb; no side panel.
  const clientOpen = () => waitFor(p, () => document.getElementById('clientOverlay').classList.contains('open') && !!document.querySelector('#clientModal [data-testid="client-editor"]'), 5000);
  const clientClosed = () => waitFor(p, () => !document.getElementById('clientOverlay').classList.contains('open'), 5000);
  await p.evaluate(() => switchTab('clients')); await p.waitForSelector('#clientsRoot [data-testid="client-plate"] [data-testid="client-name"]', {timeout: 5000}).catch(() => {});
  await p.click('#clientsRoot [data-testid="client-plate"] [data-testid="client-name"] >> nth=0'); await clientOpen();
  const cl1 = await p.evaluate(() => document.getElementById('clientOverlay').classList.contains('open') && !!document.querySelector('#clientModal [data-testid="client-editor"]'));
  await p.evaluate(() => closeModal('clientOverlay')); await clientClosed();
  await p.dblclick('#clientsRoot [data-testid="client-plate"] [data-testid="client-name"] >> nth=0'); await clientOpen();
  const cl2 = await p.evaluate(() => document.getElementById('clientOverlay').classList.contains('open'));
  ok(cl1 && cl2, 'clients: a single click or a double click opens the editor ' + JSON.stringify({cl1, cl2}));
  await p.evaluate(() => closeModal('clientOverlay')); await clientClosed();
  // Plates: notices, ⋮ (Edit, Manual punch, Delete), Delete → Undo, Select → Delete after 5 s; supplier plates.
  const crumbNow = () => p.evaluate(() => document.querySelector('[data-testid=shell-crumb]') ? 'crumb' : (document.querySelector('[data-testid=shell-menu] button[aria-current=page] > span:last-child') || {}).innerText?.trim());
  await p.evaluate(() => { clients.push({id:'ctmp', name:'Temp Client', color:'#60a5fa'}); switchTab('clients'); renderClientsPage(); });
  const ctmp = '#clientsRoot [data-testid="client-plate"][data-cid="ctmp"]';
  await p.waitForSelector(ctmp);
  const cpl = await p.evaluate(sel => ({noRate: !!document.querySelector(sel + ' [data-testid="client-norate"]'), sidebar: !document.querySelector('.sidebar'),
    old: !document.getElementById('clientsGrid') && !document.querySelector('#sectionClients .page-title')}), ctmp);
  cpl.crumb = await crumbNow();
  await p.click(ctmp + ' button[aria-label="Actions"]'); await p.waitForSelector('[role="menuitem"]');
  cpl.menu = await p.evaluate(() => [...document.querySelectorAll('[role="menuitem"]')].map(b => b.innerText.trim()).join());
  await p.click('[role="menuitem"]:has-text("Delete")');
  await waitFor(p, () => !document.querySelector('#clientsRoot [data-testid="client-plate"][data-cid="ctmp"]') && /Temp Client/.test((document.querySelector('[data-testid="undo-snack"]') || {}).textContent || ''), 5000);
  cpl.pending = await p.evaluate(sel => !document.querySelector(sel) && clients.some(c => c.id === 'ctmp') && /Temp Client/.test(document.querySelector('[data-testid="undo-snack"]').textContent), ctmp);
  await p.click('[data-testid="undo-snack"] button'); await p.waitForSelector(ctmp, {timeout: 5000}).catch(() => {});
  cpl.undone = await p.evaluate(sel => !!document.querySelector(sel) && clients.some(c => c.id === 'ctmp'), ctmp);
  await p.click('#clientsRoot [data-testid="clients-select"] button:has-text("Select")'); await p.waitForSelector('[data-testid="select-bar"]', {timeout: 5000}).catch(() => {});
  await p.click(ctmp + ' [role="button"]', {position: {x: 30, y: 14}});
  await waitFor(p, () => (document.querySelector('[data-testid="select-bar"] b') || {}).textContent === '1 selected', 5000);
  cpl.sel = await p.evaluate(() => (document.querySelector('[data-testid="select-bar"] b') || {}).textContent);
  cpl.noWindow = await p.evaluate(() => !document.getElementById('clientOverlay').classList.contains('open'));
  await p.click('[data-testid="select-bar"] button:has-text("Delete")'); await p.waitForSelector('[data-testid="undo-snack"]', {timeout: 5000}).catch(() => {});
  cpl.notYet = await p.evaluate(() => clients.some(c => c.id === 'ctmp'));
  await p.clock.fastForward(5100); await waitFor(p, () => !document.querySelector('[data-testid="undo-snack"]'), 5000);
  cpl.deleted = await p.evaluate(() => !clients.some(c => c.id === 'ctmp'));
  await p.evaluate(() => switchTab('suppliers')); await p.waitForSelector('#suppliersRoot [data-testid="supplier-plate"] [data-testid="supplier-hours"]', {timeout: 5000}).catch(() => {});
  cpl.supplier = await p.evaluate(() => { const sp = document.querySelector('#suppliersRoot [data-testid="supplier-plate"]'); return !!sp && !!sp.querySelector('[data-testid="supplier-hours"]') && !!sp.querySelector('button[aria-label="Actions"]') && !document.querySelector('.sidebar'); });
  cpl.crumbS = await crumbNow();
  await p.click('#suppliersRoot [data-testid="supplier-plate"] button[aria-label="Actions"] >> nth=0'); await p.waitForSelector('[role="menuitem"]');
  cpl.supMenu = await p.evaluate(() => [...document.querySelectorAll('[role="menuitem"]')].map(b => b.innerText.trim()).join());
  await p.keyboard.press('Escape'); await p.waitForSelector('[role="menuitem"]', {state: 'detached', timeout: 5000}).catch(() => {});
  await p.click('#suppliersRoot [data-testid="supplier-plate"] [data-testid="supplier-name"] >> nth=0');
  await waitFor(p, () => document.getElementById('supplierOverlay').classList.contains('open') && !!document.querySelector('#supplierModal [data-testid="supplier-editor"]'), 5000);
  cpl.supWindow = await p.evaluate(() => document.getElementById('supplierOverlay').classList.contains('open') && !!document.querySelector('#supplierModal [data-testid="supplier-editor"]'));
  await p.evaluate(() => { closeModal('supplierOverlay'); switchTab('clients'); });
  await waitFor(p, () => !document.getElementById('supplierOverlay').classList.contains('open') && !!document.querySelector('#clientsRoot [data-testid="client-plate"]'), 5000);
  ok(cpl.noRate && cpl.crumb === 'Clients' && cpl.crumbS === 'Suppliers' && cpl.sidebar && cpl.old && cpl.menu === 'Edit,Manual punch,Download contract,Delete' && cpl.pending && cpl.undone && cpl.sel === '1 selected' && cpl.noWindow && cpl.notYet && cpl.deleted
    && cpl.supplier && cpl.supMenu === 'Edit,Delete' && cpl.supWindow,
    'clients / suppliers (React): plates with notices, the section lit in the menu (no breadcrumb), no side panel, ⋮, Delete → Undo, Select → Delete after 5 s; supplier plates open the supplier window ' + JSON.stringify(cpl));
  // The Select template (owner, 2026-10-27) on two lists — Clients (its head row, after New) and Workers (its own row):
  // one Select button, the same glass pill, the last thing at the right of its row; a tap turns selecting on and the
  // same button reads "Select all"; a tap ticks every item of the list and it reads "Select none"; ✕ ends.
  const stpl = await p.evaluate(async () => {
    const wait = ms => new Promise(r => setTimeout(r, ms)), out = {};
    for (const [tab, root, tid, plate] of [['clients', '#clientsRoot', 'clients-select', 'client-plate'], ['workers', '#workersRoot', 'workers-select', 'worker-plate']]) {
      switchTab(tab); await T.until(() => !!document.querySelector(root + ' [data-testid="' + tid + '"] button') && !!document.querySelector(root + ' [data-testid="' + plate + '"]'), 5000);
      const head = () => document.querySelector(root + ' [data-testid="' + tid + '"]'), btn = () => head().querySelector('button');
      const right = () => { const b = btn().getBoundingClientRect(), row = head().parentElement, r = row.getBoundingClientRect();
        return Math.abs(b.right - r.right) <= 1.5 && [...row.children].every(c => c === head() || c.getBoundingClientRect().right <= b.left + 1); };
      const r = {right: right(), label: btn().textContent.trim(), pill: /og-btn/.test(btn().className)};
      btn().click(); await T.until(() => btn().textContent.trim() === 'Select all', 3000);
      r.on = btn().textContent.trim(); r.rightOn = right();
      btn().click(); await T.until(() => btn().textContent.trim() === 'Select none', 3000);
      const plates = document.querySelectorAll(root + ' [data-testid="' + plate + '"]').length;
      r.allTicked = plates > 0 && document.querySelectorAll(root + ' [data-testid="' + plate + '"] .og-plate.on').length === plates;
      r.count = parseInt((document.querySelector('[data-testid="select-bar"] b') || {}).textContent, 10) >= plates;
      r.none = btn().textContent.trim();
      [...document.querySelectorAll('[data-testid="select-bar"] button')].pop().click(); await T.until(() => !document.querySelector('[data-testid="select-bar"]'), 3000);
      r.ended = !document.querySelector('[data-testid="select-bar"]') && btn().textContent.trim() === 'Select';
      out[tab] = r;
    }
    return out;
  });
  ok(['clients', 'workers'].every(k => { const r = stpl[k]; return r.right && r.rightOn && r.pill && r.label === 'Select' && r.on === 'Select all' && r.allTicked && r.count && r.none === 'Select none' && r.ended; }),
    'Select template: on Clients and Workers the Select button sits at the right of its row; a tap → "Select all" ticks every item → "Select none"; ✕ ends ' + JSON.stringify(stpl));
  await p.evaluate(() => switchTab('clients')); await waitFor(p, () => !!document.querySelector('#clientsRoot [data-testid="client-plate"]'), 5000);
  // The client window: a tap outside saves it; an empty new client is not created; the rates block; manual punch from the window and back.
  const cs = await p.evaluate(async () => {
    const wait = ms => new Promise(r => setTimeout(r, ms));
    const tap = () => { const ov = document.getElementById('clientOverlay'); ov.dispatchEvent(new PointerEvent('pointerdown', {bubbles: true})); ov.click(); };
    const keep = JSON.parse(JSON.stringify(clients.find(c => c.id === 'c1')));
    const isOpen = id => document.getElementById(id).classList.contains('open');
    openEditClient('c1'); await T.until(() => isOpen('clientOverlay') && !!document.getElementById('cBillMain') && !!document.getElementById('cDefRate'), 5000);
    const m = document.getElementById('clientModal');
    const noClose = ![...m.querySelectorAll('button')].some(b => /^\s*(Cancel|Close)\s*$/.test(b.textContent));
    // Stage 5a: the window is laid out left to right (no dir="rtl" inside) and its note goes through tr().
    const ltr = {noRtl: !m.querySelector('[dir="rtl"]'), note: /Changes are saved when the window closes/.test(m.innerText)};
    T.fill('cBillMain', '130'); T.fill('cDefRate', '52');
    await T.until(() => /₪78/.test(document.getElementById('cBillMargin').innerText) && /₪52 worker · ₪130 client/.test(m.querySelector('[data-sec="rates"] [data-slot="accordion-trigger"] small').textContent), 3000);
    // The rates block: the margin per hour, the mode buttons (by law shows OT / Shabbat inline).
    const rates = {margin: document.getElementById('cBillMargin').innerText.replace(/\s+/g, ' '), extra: !!document.getElementById('cBillExtra'), sum: m.querySelector('[data-sec="rates"] [data-slot="accordion-trigger"] small').textContent};
    document.querySelector('#cRateMode [data-mode="fixed"]').click(); await T.until(() => !document.getElementById('cBillExtra'), 3000); rates.fixedHidesExtra = !document.getElementById('cBillExtra');
    document.querySelector('#cRateMode [data-mode="tiered"]').click(); await T.until(() => document.querySelector('#cRateMode [data-mode="tiered"]').getAttribute('data-state') === 'on', 3000);
    tap();
    await T.until(() => !isOpen('clientOverlay') && clients.find(x => x.id === 'c1').defaultHourlyRate === 52, 3000);
    const c = clients.find(x => x.id === 'c1'), out = {rates, ltr, noClose, closed: !document.getElementById('clientOverlay').classList.contains('open'), d: c.defaultHourlyRate, b: c.billRate};
    // the pause after the tap kept: the check is that no client was made — nothing to wait for
    const n = clients.length; openAddClient(); await T.until(() => isOpen('clientOverlay'), 5000); tap(); await wait(300); out.noNew = clients.length === n;
    // "Manual punch" from the client window: saves it, opens the punch; closing the punch brings the client back.
    out.noPunchOnCard = ![...document.querySelectorAll('#clientsRoot [data-testid="client-plate"] button')].some(b => /Manual punch/.test(b.textContent));
    openEditClient('c1'); await T.until(() => isOpen('clientOverlay') && !!document.querySelector('#clientModal [data-testid="client-editor"]'), 5000);
    punchFromClientModal(); await T.until(() => isOpen('manualPunchOverlay') && !isOpen('clientOverlay') && !!document.querySelector('#manualPunchModal [data-testid="manual-punch"]'), 5000);
    out.punch = document.getElementById('manualPunchOverlay').classList.contains('open') && !document.getElementById('clientOverlay').classList.contains('open') && !!document.querySelector('#manualPunchModal [data-testid="manual-punch"]');
    closeModal('manualPunchOverlay');
    out.back = await T.until(() => document.getElementById('clientOverlay').classList.contains('open') && !!document.querySelector('#clientModal [data-testid="client-editor"]'), 3000);
    // The small map opens the map picker; the place picked there comes back into the window.
    document.getElementById('cMapMini').click(); await T.until(() => isOpen('mapPickOverlay') && !!document.querySelector('#mapPickModal [data-testid="map-picker"]'), 5000);
    out.mapOpen = document.getElementById('mapPickOverlay').classList.contains('open');
    out.mapReact = !!document.querySelector('#mapPickModal [data-testid="map-picker"]'); ManagerIsland.mapPickAt(32.0712345, 34.7798765); document.getElementById('mapPickRadius').value = '150'; document.getElementById('mapPickSave').click();
    await T.until(() => !isOpen('mapPickOverlay') && document.getElementById('cRadius').value === '150' && /32\.0712/.test(document.getElementById('cLocStatus').innerText), 3000);
    out.picked = {loc: document.getElementById('cLocStatus').innerText, radius: document.getElementById('cRadius').value, url: document.getElementById('cMapsUrl').value, mapClosed: !document.getElementById('mapPickOverlay').classList.contains('open')};
    // A pasted link is read too; a link that is not recognised says so.
    const status = () => document.getElementById('cLocStatus').innerText;
    T.fill('cMapsUrl', 'https://www.google.com/maps/@31.5,35.1,15z'); await T.until(() => /31\.5/.test(status()), 3000); out.link = status();
    T.fill('cMapsUrl', 'https://example.com/nothing-here'); await T.until(() => !/31\.5/.test(status()), 3000); out.badLink = status();
    // A place link: its own point (!3d…!4d…, the last pair), not the view's centre after @.
    T.fill('cMapsUrl', 'https://www.google.com/maps/place/Site+A/@32.0853,34.7818,17z/data=!3m1!4b1!4m6!3m5!1s0x0:0x1!7e2!8m2!3d32.0861!4d34.7825!16s%2Fg%2F11');
    await T.until(() => /\d/.test(status()) && !/not recognised/.test(status()), 3000);
    out.placeLink = status();
    closeModal('clientOverlay'); await T.until(() => !isOpen('clientOverlay'), 3000);
    // A client saved before the address fields, the radius and the map link: opening and closing it changes nothing.
    const oldC = {id: 'cOld', name: 'Old Site', color: '#888888', object: '', companyNumber: '', address: 'Herzl 5, Haifa', lat: 32.8, lng: 35.0,
      defaultHourlyRate: 50, defaultOtRate: null, defaultShabbatRate: null, rateMode: 'tiered', billRate: 100, billOtRate: null, billShabbatRate: null, fixedBillRate: null, dailyBillRate: null};
    // the pause after the tap kept: the check is that nothing was rewritten or toasted — nothing to wait for
    clients.push(oldC); openEditClient('cOld'); await T.until(() => isOpen('clientOverlay') && !!document.querySelector('#clientModal [data-testid="client-editor"]'), 5000); tap(); await wait(300);
    out.oldKept = clients.find(x => x.id === 'cOld') === oldC && !('street' in oldC) && !('radius' in oldC) && !('mapsUrl' in oldC) && !/Old Site updated/.test(document.body.innerText);
    clients.splice(clients.indexOf(clients.find(x => x.id === 'cOld')), 1);
    Object.assign(c, keep); delete c.defaultOtRate; delete c.defaultShabbatRate; await gsSave(getDataObj());
    return out;
  });
  ok(cs.ltr.noRtl && cs.ltr.note, 'clients: the client window is left to right and its note is English through tr() ' + JSON.stringify(cs.ltr));
  ok(/₪78.*60%/.test(cs.rates.margin) && cs.rates.extra && cs.rates.fixedHidesExtra && /₪52 worker · ₪130 client · hourly/.test(cs.rates.sum), 'clients: the rates block shows the margin per hour; fixed mode hides OT / Shabbat ' + JSON.stringify(cs.rates));
  ok(cs.mapOpen && cs.mapReact && /32\.0712\d, 34\.7798\d/.test(cs.picked.loc) && cs.picked.radius === '150' && cs.picked.url === 'https://www.google.com/maps?q=32.071235,34.779877' && cs.picked.mapClosed && /31\.50000, 35\.10000/.test(cs.link) && /not recognised/.test(cs.badLink) && /32\.08610, 34\.78250/.test(cs.placeLink),
    'clients: the small map opens the map picker and the place comes back; a pasted Google Maps link is read ' + JSON.stringify({mapOpen: cs.mapOpen, picked: cs.picked, link: cs.link, badLink: cs.badLink, placeLink: cs.placeLink}));
  ok(cs.oldKept, 'clients: a client saved before the address fields, the radius and the map link is not rewritten (nor toasted) when its window is only opened and closed');
  // Editors per mockup 04: the client head's ⋮ (Manual punch, Delete) and the small map; the user editor's head; glass fields.
  await p.evaluate(() => openEditClient('c1'));
  await waitFor(p, () => document.getElementById('clientOverlay').classList.contains('open') && !!document.querySelector('#clientModal [data-testid="editor-menu"]'), 5000);
  await p.click('#clientModal [data-testid="editor-menu"]'); await p.waitForSelector('[role="menuitem"]');
  const ed4items = await p.evaluate(() => [...document.querySelectorAll('[role="menuitem"]')].map(b => b.innerText.trim()));
  await p.keyboard.press('Escape'); await p.waitForSelector('[role="menuitem"]', {state: 'detached', timeout: 5000}).catch(() => {});
  const ed4 = await p.evaluate(async items => {
    const map = !!document.getElementById('cMapMini');
    const fieldRadius = getComputedStyle(document.getElementById('cName')).borderTopLeftRadius;
    closeModal('clientOverlay'); await T.until(() => !document.getElementById('clientOverlay').classList.contains('open'), 3000);
    openCreateUserForm(); T.fill('uFullName', 'Rina Mizrahi');
    await T.until(() => ((document.querySelector('#userFormModal [data-testid="editor-head"] [data-testid="editor-title"]') || {}).textContent || '') === 'Rina Mizrahi', 3000);
    const head = document.querySelector('#userFormModal [data-testid="editor-head"]');
    const user = {title: head.querySelector('[data-testid="editor-title"]').textContent, av: head.firstElementChild.textContent};
    closeModal('userFormOverlay');
    return {items, map, fieldRadius, user};
  }, ed4items);
  ok(ed4.items.join() === 'Manual punch,Delete' && ed4.map && ed4.fieldRadius === '12px' && ed4.user.title === 'Rina Mizrahi' && ed4.user.av === 'RM', 'editors: the client head ⋮ (Manual punch, Delete), the small map, glass fields, the user editor head ' + JSON.stringify(ed4));
  ok(cs.noClose && cs.closed && cs.d === 52 && cs.b === 130 && cs.noNew && cs.noPunchOnCard && cs.punch && cs.back, 'clients: no Cancel / Close, a tap outside saves; an empty new client is not created; manual punch from the window and back ' + JSON.stringify(cs));
  // The manual punch (React): a worker, OUT, saved as a manual punch of this client, not GPS-verified (sent through gsSavePunch).
  await waitFor(p, () => !document.querySelector('.overlay.open'), 5000);
  await p.evaluate(() => { window.__mpSent = []; window.__mpKeep = gsSavePunch; gsSavePunch = e => { window.__mpSent.push(e); }; openManualPunch('c1'); });
  await p.waitForSelector('#manualPunchModal [data-testid="manual-punch"]');
  // a pause kept: the check is that a save without a worker sends nothing — nothing to wait for
  await p.click('[data-testid="mp-save"]'); await sleep(150);
  const mpNoWorker = await p.evaluate(() => !window.__mpSent.length && document.getElementById('manualPunchOverlay').classList.contains('open'));
  await p.click('#mpWorker'); await p.click('[role="option"] >> nth=0'); await p.waitForSelector('[role="option"]', {state: 'detached', timeout: 5000}).catch(() => {});
  await p.click('#manualPunchModal [data-type="out"]'); await p.fill('#mpNote', 'Approved by phone');
  await p.click('[data-testid="mp-save"]'); await waitFor(p, () => window.__mpSent.length > 0 && !document.getElementById('manualPunchOverlay').classList.contains('open'), 5000);
  const mpu = await p.evaluate(() => {
    const e = window.__mpSent[0] || {}, inLog = getPunchLog().some(x => x.id === e.id);
    const r = {n: window.__mpSent.length, manual: e.manual === true && e.gpsVerified === false && e.dist === null, type: e.type, client: e.clientId, site: e.site, notes: e.notes, warn: (e.gpsWarnings || []).join(),
      date: /^\d{2}\/\d{2}\/\d{4}$/.test(e.date) && !isNaN(Date.parse(e.ts)), inLog, closed: !document.getElementById('manualPunchOverlay').classList.contains('open')};
    savePunchLog(getPunchLog().filter(x => x.id !== e.id)); gsSavePunch = window.__mpKeep; render();
    return r;
  });
  ok(mpNoWorker && mpu.n === 1 && mpu.manual && mpu.type === 'out' && mpu.client === 'c1' && mpu.notes === 'Approved by phone' && mpu.warn === 'Manual entry by manager' && mpu.date && mpu.inLog && mpu.closed,
    'manual punch: a worker must be picked; the punch is manual, not GPS-verified, of this client, in the log and sent ' + JSON.stringify({mpNoWorker, ...mpu}));
  // a pause kept: the page's errors are read next — an error the tap brings a beat later still counts
  await p.mouse.click(5, 450); await sleep(400);
  ok(external.filter(u=>/script\.google\.com/.test(u)).length === 0, 'no request to script.google.com');
  ok(p.errs.length === 0, 'owner: no page errors ' + p.errs.join(' | '));
  await ctx.close();

  // ── Super-admin: cross-firm summary uses each firm's own clients ──
  ctx = await newCtx(); p = await page(ctx);
  // The scanner's training counts (scan_feedback stats, read for the bell at most every 6 hours): 18 new
  // scan attempts of the 15 needed — the super-admin's bell says it is time to train (src/scan/server.ts trainingStats).
  await p.route(/cloudfunctions\.net\/scan_feedback$/, async r => {
    const h = {'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'*','Access-Control-Allow-Methods':'POST'};
    if (r.request().method() === 'OPTIONS') return r.fulfill({status:204, headers:h});
    if (JSON.parse(r.request().postData() || '{}').action !== 'stats') return r.fallback();
    return r.fulfill({status:200, contentType:'application/json', headers:h, body: JSON.stringify({ok: true, due: false, edgesSince: 3, doctypesDue: false, doctypes: {},
      stats: {attemptsSince: 18}, attemptsSince: 18, attemptsAt: 15, attemptsDue: true,
      passportsSince: 31, idCardsSince: 4, realNeeded: 30, passportsDue: true, idCardsDue: false,
      loop: {latest: {id: 'cyc-1', startedAt: new Date(Date.now() - 6 * 3600e3).toISOString(), finishedAt: new Date(Date.now() - 3600e3).toISOString(), state: 'published',
        due: {edgesSince: 22}, models: {edges: {trained: true, verdict: 'yes', failed: [], examReport: null}}, version: 'v9', branch: 'scan-train/v9',
        prUrl: 'https://github.com/Outstaff85/schedule-app/pull/400', notes: [], needsOwner: [], log: 'C:/w/loop/cyc-1.log'}, history: []}})});
  });
  await login(p, BASE + 'schedule-manager.html', 'boss', 'boss-pass-1');
  ok(await waitFor(p, () => document.getElementById('firmsScreen').style.display === 'block' && __firmsCache.length === 2 && document.querySelectorAll('#firmsScreenRoot [data-testid="firm-row"]').length === 2), 'boss: firms list (listTenants)');
  const attemptsBell = await waitFor(p, () => notifList().some(n => /^scan-attempts:/.test(n.id) && /18 new scan attempts/.test(n.detail)), 10000);
  ok(attemptsBell, 'boss: the bell says "New scan attempts — time to train" with the count from scan_feedback (attemptsSince / attemptsDue reach the header)');
  const readersBell = await p.evaluate(() => ({passports: notifList().some(n => /^scan-passports:/.test(n.id) && /31 real passports/.test(n.detail)),
    cards: notifList().some(n => /^scan-idcards:/.test(n.id))}));
  ok(readersBell.passports && !readersBell.cards, 'boss: the bell says "Enough real passports to train the passport zone reader" at 30 (passportsDue), and nothing for the ID cards under 30 ' + JSON.stringify(readersBell));
  const loopBell = await p.evaluate(() => notifList().filter(n => /^scan-loop:/.test(n.id)).map(n => ({id: n.id, title: n.title, lvl: n.lvl})));
  ok(loopBell.length === 1 && loopBell[0].id === 'scan-loop:cyc-1:published' && /New lab version v9 from the training loop — PR to merge/.test(loopBell[0].title) && loopBell[0].lvl === 'green',
    'boss: the bell shows the training loop\'s latest report (scan_feedback stats "loop"): a new lab version with its PR to merge ' + JSON.stringify(loopBell));
  // The firms list (React, stage 6f-2): ✎ and a bare ⋮ (Edit, Disable, Delete last via Undo); Select; a tap opens the firm (below).
  const fl = await p.evaluate(async () => {
    const wait = ms => new Promise(r => setTimeout(r, ms));
    const row = () => document.querySelector('#firmsScreenRoot [data-testid="firm-row"][data-tid="tenant-two"]');
    const out = {pencil: !row().querySelector('[data-testid="firm-edit"]'), select: !!document.querySelector('#firmsScreenRoot [data-testid="firms-select"] button'),
      incomplete: /profile incomplete/.test(row().innerText) === (firmProfileMissing(__firmsCache.find(t => t.tenantId === 'tenant-two')).length > 0)};
    window.ManagerBridge.openFirmWindow('edit', 'tenant-two');
    await T.until(() => document.getElementById('editFirmOverlay').classList.contains('open') && (document.querySelector('#firmModal [data-testid="firm-window"]') || {dataset: {}}).dataset.mode === 'edit'
      && (document.getElementById('fCompanyName') || {}).value === 'Firm Two', 8000);
    const win =document.querySelector('#firmModal [data-testid="firm-window"]');
    out.edit = document.getElementById('editFirmOverlay').classList.contains('open') && !!win && win.dataset.mode === 'edit' && document.getElementById('fCompanyName').value === 'Firm Two' && !document.querySelector('#firmModal [data-testid="firm-wa"]');
    out.hebrew = /שם המעסיק/.test(win.innerText) && /מספר תיק ניכויים/.test(win.innerText);
    for (let i = 0; i < 30 && !document.querySelector('#firmModal [data-testid="firm-collect-switch"]'); i++) await wait(100);
    const sw = document.querySelector('#firmModal [data-testid="firm-collect-switch"]');
    out.collect = !!sw && sw.getAttribute('data-state') === 'checked';   // the scanner training switch, on by default
    closeModal('editFirmOverlay'); await T.until(() => !document.getElementById('editFirmOverlay').classList.contains('open'), 3000);
    let calls = 0; const f = window.fetch; window.fetch = (u, o) => { if(o && /deleteTenant/.test(o.body)) calls++; return f(u, o); };
    window.__fl = {calls: () => calls, restore: () => { window.fetch = f; }};
    return out;
  });
  await p.click('#firmsScreenRoot [data-testid="firm-row"][data-tid="tenant-two"] .og-kb');
  await p.waitForSelector('[role="menuitem"]');
  const flMenu = await p.evaluate(() => [...document.querySelectorAll('[role="menuitem"]')].map(b => b.innerText.trim()).join());
  await p.click('[role="menuitem"]:has-text("Delete")');
  await waitFor(p, () => !!document.querySelector('[data-testid="undo-snack"]') && !document.querySelector('#firmsScreenRoot [data-testid="firm-row"][data-tid="tenant-two"]'), 5000);
  const fl2 = await p.evaluate(async () => {
    const out = {snack: !!document.querySelector('[data-testid="undo-snack"]') && !document.querySelector('#firmsScreenRoot [data-testid="firm-row"][data-tid="tenant-two"]')};
    document.querySelector('[data-testid="undo-snack"] .og-snack-u').click();
    await T.until(() => !!document.querySelector('#firmsScreenRoot [data-testid="firm-row"][data-tid="tenant-two"]') && __firmsCache.length === 2, 5000);
    out.kept = window.__fl.calls() === 0 && __firmsCache.length === 2 && !!document.querySelector('#firmsScreenRoot [data-testid="firm-row"][data-tid="tenant-two"]');
    window.__fl.restore();
    return out;
  });
  ok(fl.pencil && fl.select && fl.incomplete && fl.edit && fl.hebrew && fl.collect && flMenu === 'Edit,Disable,Delete' && fl2.snack && fl2.kept,
    'firms: ✎ edits (the Form 101 labels Hebrew, the scanner training switch on by default), ⋮ holds Edit, Disable and Delete (Undo, no confirm), Select ' + JSON.stringify({fl, flMenu, fl2}));
  // A new firm through the firm window: owner name, login and the employer block; the list then shows it.
  const nf = await p.evaluate(async () => {
    openCreateFirmForm();
    await T.until(() => document.getElementById('editFirmOverlay').classList.contains('open') && (document.querySelector('#firmModal [data-testid="firm-window"]') || {dataset: {}}).dataset.mode === 'create' && !!document.getElementById('fUsername'), 5000);
    const r = {mode: document.querySelector('#firmModal [data-testid="firm-window"]').dataset.mode, login: !!document.getElementById('fUsername')};
    document.querySelector('#firmModal [data-testid="firm-save"]').click();
    await T.until(() => /Username and password/.test((document.querySelector('#firmModal [data-testid="firm-error"]') || {}).textContent || ''), 3000);
    r.needLogin = /Username and password/.test(document.querySelector('#firmModal [data-testid="firm-error"]').textContent);
    T.fill('fOwnerName', 'Nir Third'); T.fill('fUsername', 'owner3'); T.fill('fPassword', 'owner-pass-3'); T.fill('fCompanyName', 'Firm Three');
    // a pause kept: the typed values have no mark of their own to wait for before the save reads them
    await T.tick(50);
    document.querySelector('#firmModal [data-testid="firm-save"]').click();
    r.closed = await T.until(() => !document.getElementById('editFirmOverlay').classList.contains('open'), 15000);
    r.listed = await T.until(() => [...document.querySelectorAll('#firmsScreenRoot [data-testid="firm-row"]')].some(x => /Firm Three/.test(x.innerText)), 10000);
    return r;
  });
  ok(nf.mode === 'create' && nf.login && nf.needLogin && nf.closed && nf.listed, 'firms: a new firm with its owner login through the firm window ' + JSON.stringify(nf));
  // Disable / Enable from Select, then the new firm deleted (its Undo time runs out).
  const fd = await p.evaluate(async () => {
    const row = id => document.querySelector('#firmsScreenRoot [data-testid="firm-row"][data-tid="' + id + '"]');
    const t3 = __firmsCache.find(t => t.companyName === 'Firm Three').tenantId;
    document.querySelector('#firmsScreenRoot [data-testid="firms-select"] button').click(); await T.until(() => !!document.querySelector('[data-testid="select-bar"]'), 3000);
    T.tap(row(t3)); await T.until(() => /1 selected/.test((document.querySelector('[data-testid="select-bar"] b') || {}).textContent || ''), 3000);
    document.querySelector('[data-testid="select-bar"] [data-testid="sel-disable"]').click();
    const off = await T.until(() => (__firmsCache.find(t => t.tenantId === t3) || {}).active === false && /disabled/.test(row(t3).innerText), 10000);
    await setTenantsActive([t3], true);
    const on = (__firmsCache.find(t => t.tenantId === t3) || {}).active !== false;
    // a delete out of time answers {ok, left} (its files still there, its records kept) and is sent again while `left`
    // goes down; one that stops going down is left (a toast), the firm still listed. Only the page's calls (API_URL) are
    // counted: the data layer's own request to users_admin goes through window.fetch too
    const f = window.fetch, sent = [];
    const answer = left => new Response(JSON.stringify({ok: true, left, removed: {files: 1}}), {headers: {'Content-Type': 'application/json'}});
    window.fetch = (u, o) => { if (String(u).startsWith('api://') && o && /deleteTenant/.test(o.body)) { sent.push(1); if (sent.length <= 2) return Promise.resolve(answer(5)); } return f(u, o); };
    try { await deleteTenantsNow([t3]); } finally { window.fetch = f; }
    const stuck = sent.length === 2 && __firmsCache.some(t => t.tenantId === t3) && !!row(t3);
    sent.length = 0;
    window.fetch = (u, o) => { if (String(u).startsWith('api://') && o && /deleteTenant/.test(o.body)) { sent.push(1); if (sent.length <= 2) return Promise.resolve(answer(sent.length === 1 ? 7 : 3)); } return f(u, o); };
    try { await deleteTenantsNow([t3]); } finally { window.fetch = f; }
    return {off, on, stuck, rounds: sent.length, gone: !__firmsCache.some(t => t.tenantId === t3) && !row(t3)};
  });
  ok(fd.off && fd.on && fd.stuck && fd.rounds === 3 && fd.gone,
    'firms: Select → Disable, Enable, and delete (deleteTenant, called again while files are left) ' + JSON.stringify(fd));
  // the firms list in one column on a computer (owner, 2026-10-27: one firm stood in a narrow third of the screen), a
  // name in its own direction so a Hebrew one is cut at its end, never its start
  const fw = await p.evaluate(() => {
    const row = document.querySelector('#firmsScreenRoot [data-testid="firm-row"]'), list = row && row.parentElement.closest('div');
    const root = document.querySelector('#firmsScreenRoot');
    return row ? {ratio: Math.round(row.getBoundingClientRect().width / root.getBoundingClientRect().width * 100) / 100,
      dir: row.querySelector('b').getAttribute('dir'), vw: innerWidth} : {};
  });
  ok(fw.dir === 'auto' && (fw.vw < 700 || fw.ratio > 0.6), 'firms: one column on a computer, the name in its own direction ' + JSON.stringify(fw));
  // the list settled after the firm's delete: Select ended, Firm One's plate drawn (a tap is then a tap that opens)
  await waitFor(p, () => !document.querySelector('[data-testid="select-bar"]') && !!document.querySelector('#firmsScreenRoot [data-testid="firm-row"][data-tid="tenant-one"] .og-plate:not([aria-pressed])'), 5000);
  const f1Reload = await reloadOf(p, () => p.evaluate(() => { T.tap(document.querySelector('#firmsScreenRoot [data-testid="firm-row"][data-tid="tenant-one"]')); }));
  const f1 = await waitFor(p, () => workers.length === 2, 30000);
  ok(f1, 'boss: viewing Firm One (a tap on its plate) ' + (f1 ? '' : JSON.stringify({reloaded: f1Reload, at: await p.evaluate(() => ({path: location.pathname,
    viewing: (getSession() || {}).viewingTenantId, firmsScreen: (document.getElementById('firmsScreen') || {style: {}}).style.display,
    workers: typeof workers === 'undefined' ? null : workers.map(w => w.id), ready: window.__dataReady, select: !!document.querySelector('[data-testid="select-bar"]'),
    rows: document.querySelectorAll('#firmsScreenRoot [data-testid="firm-row"]').length})).catch(e => String(e))})));
  await p.evaluate(() => { switchTab('admin'); switchAdminPane('firms'); });
  await p.waitForSelector('#adminRoot [data-testid="firms-payable"]');
  await p.click('#adminRoot [data-testid="firms-payable"]');
  ok(await waitFor(p, () => document.querySelectorAll('#adminRoot [data-testid="payable-row"]').length === 2, 20000), 'boss: summary rendered');
  const sum = await p.evaluate(() => [...document.querySelectorAll('#adminRoot [data-testid="payable-row"]')].map(r => r.innerText.replace(/\s+/g, ' ')).join(' | '));
  ok(/Firm Two Hours \(this week\): 2\.0h ₪200/.test(sum), 'summary: Firm Two pays 2h × its own client rate 100 = ₪200 ' + sum);
  const cBack = await p.evaluate(() => clients.map(c => c.id));
  ok(cBack.length === 2 && cBack[0] === 'c1', 'summary: the loaded firm\'s clients are back ' + JSON.stringify(cBack));
  // From another firm, as a super-admin (owner, 2026-10-26): the worker is picked from a list — the other firms' workers
  // with an ID / passport, a search on top (name or ID), five in view at a time — and fills the number sent.
  await fetch(FN_URL + '/transferSetup', {method: 'POST'});
  await p.evaluate(() => { switchTab('workers'); });
  await p.click('#workersRoot [data-testid="workers-new-more"]');
  await p.click('[data-testid="workers-transfer"]');
  await p.waitForSelector('[data-testid="transfer-pick"] #transferPick:not([disabled])', {timeout: 20000});
  await p.click('#transferPick'); await p.waitForSelector('[cmdk-item]');
  const tp = await p.evaluate(() => {
    const list = document.querySelector('[cmdk-list]');
    return {items: [...document.querySelectorAll('[cmdk-item]')].map(i => i.innerText.replace(/\s+/g, ' ').trim()).join('|'),
      rows: list.style.maxHeight, search: !!document.querySelector('[cmdk-input]')};
  });
  await p.fill('[cmdk-input]', '0393');
  await waitFor(p, () => { const it = [...document.querySelectorAll('[cmdk-item]')]; return it.length > 0 && it.every(i => /0393/.test(i.innerText)); }, 5000);
  tp.found = await p.evaluate(() => [...document.querySelectorAll('[cmdk-item]')].map(i => i.innerText.replace(/\s+/g, ' ').trim()).join('|'));
  await p.fill('[cmdk-input]', 'nobody-here');
  tp.none = await waitFor(p, () => document.querySelectorAll('[cmdk-item]').length === 0, 5000);
  await p.fill('[cmdk-input]', 'Other');
  await p.click('[cmdk-item]:has-text("Other")');
  await waitFor(p, () => !!document.getElementById('transferNo').value, 5000);
  tp.number = await p.evaluate(() => document.getElementById('transferNo').value);
  // the picker's list closes on the first Escape, the transfer window (a React Dialog) on the next ones
  for (let i = 0; i < 4 && await p.evaluate(() => !!document.querySelector('[data-slot="dialog-overlay"], [cmdk-list]')); i++) {
    // each Escape waited out by its layer gone (the list, then the window), not a fixed pause
    await p.evaluate(() => { window.__escN = document.querySelectorAll('[data-slot="dialog-overlay"], [cmdk-list]').length; });
    await p.keyboard.press('Escape');
    await waitFor(p, () => document.querySelectorAll('[data-slot="dialog-overlay"], [cmdk-list]').length < window.__escN, 3000);
  }
  await p.evaluate(() => document.querySelectorAll('.overlay.open').forEach(o => closeModal(o.id)));
  tp.closed = await p.evaluate(() => !document.querySelector('[data-slot="dialog-overlay"]'));
  await fetch(FN_URL + '/transferCleanup', {method: 'POST'});
  ok(/^Other Firm Two · 039337423$/.test(tp.items) && tp.rows === '190px' && tp.search && tp.found === tp.items && tp.none && tp.number === '039337423' && tp.closed,
    'transfer (super-admin): the other firms\' workers in a list with a search (name / ID), five rows in view, a pick fills the number ' + JSON.stringify(tp));
  // Permission templates: the super-admin's Users section lists the one set of every firm; it creates and edits them.
  await p.evaluate(() => { switchTab('admin'); switchAdminPane('users'); });
  await p.waitForSelector('#adminRoot [data-testid="template-row"][data-tid="client"]');
  const tpA = await p.evaluate(() => ({rows: [...document.querySelectorAll('#adminRoot [data-testid="template-row"]')].map(x => x.dataset.tid).join(),
    newBtn: !!document.querySelector('#adminRoot [data-testid="template-new"]'), link: !!document.querySelector('#adminRoot [data-testid="templates-link"]')}));
  await p.click('#adminRoot [data-testid="template-row"][data-tid="client"]');
  await p.waitForSelector('[data-testid="template-window"]');
  await (await p.$('#adminRoot [data-testid="templates"]')).screenshot({path: SP + '/templates.png'}).catch(()=>{});
  await (await p.$('[data-testid="window"]')).screenshot({path: SP + '/template-window.png'}).catch(()=>{});
  const capd = await p.evaluate(() => { const t = k => document.querySelector('[data-testid="template-window"] [data-k="' + k + '"]');
    return {clients: t('clients').disabled && t('clients').dataset.cap === 'no', pay: t('seePay').disabled, hours: !t('hours').disabled,
      // the firm's signature and stamp: a tile among the actions, greyed on a client's template
      firm: !!document.querySelector('[data-testid="template-window"] [data-testid="rights-actions"] [data-k="firmSign"]')
        && t('firmSign').disabled && t('firmSign').dataset.cap === 'no'}; });
  await p.click('[data-testid="template-window"] [data-testid="rights-tabs"] [data-k="schedule"]');
  await p.click('[data-testid="template-save"]');
  const tpB = await p.evaluate(async () => {
    const r = {closed: await T.until(() => !document.querySelector('[data-testid="template-window"]'), 8000)};
    const j = await (await fetch(API_URL, {method: 'POST', body: JSON.stringify({action: 'listTemplates'})})).json();
    const t = j.templates.find(t => t.id === 'client');
    r.old = Object.keys(t).filter(k => ['permissions', 'hourPerms', 'editPerms', 'supplierSections', 'showPay'].includes(k)).join();
    r.rights = t.rights.join();
    await fetch(API_URL, {method: 'POST', body: JSON.stringify({action: 'saveTemplate', id: t.id, name: t.name, role: t.role, rights: t.rights.filter(k => k !== 'schedule')})});
    return r;
  });
  // "Who gets what": every tick down the side, the templates side by side.
  await p.click('#adminRoot [data-testid="rights-table-open"] [role="button"]');
  const rmx = await p.evaluate(async () => {
    await T.until(() => document.querySelectorAll('#adminRoot [data-testid="rights-row"]').length > 0, 3000);
    const rows = [...document.querySelectorAll('#adminRoot [data-testid="rights-row"]')];
    const head = [...document.querySelectorAll('#adminRoot [data-testid="rights-table"] thead th')].map(x => x.textContent.trim());
    const row = l => rows.find(x => x.dataset.label === l), col = n => head.findIndex(h => h.includes(n));
    // a super-admin's cells are tick boxes (checked: ✓, unchecked: —); an owner's are the marks themselves
    const cell = (l, n) => { const c = row(l).children[col(n)], b = c.querySelector('[data-testid="rights-cell"]'); return b ? (b.getAttribute('data-state') === 'checked' ? '✓' : '—') : c.textContent.trim(); };
    return {n: rows.length, shifts: cell('Edit shifts', 'Dispatcher'), sup: cell('Edit shifts', 'Supplier'), ownHr: cell('Only own workers', 'HR with pay'), today: cell('Today', 'Supplier'),
      hrToday: cell('Today', 'HR with pay'), com: cell('Commission', 'HR with pay'), pay: cell('Edit pay', 'Accountant'), payD: cell('Edit pay', 'Dispatcher'),
      // the firm's signature and stamp: off by default on a staff / HR template, never on a supplier's
      firm: ['Dispatcher', 'Accountant', 'HR with pay', 'Supplier'].map(n => cell("Firm's signature and stamp; client contracts", n)).join('|'),
      // the super-admin ticks in it: a tick box in each cell the role may have
      boxes: document.querySelectorAll('#adminRoot [data-testid="rights-cell"]').length > 0};
  });
  ok(rmx.n === 21 && rmx.boxes && rmx.firm === '—|—|—|' &&rmx.shifts === "✓" && rmx.sup === "" && rmx.ownHr === "✓" && rmx.today === "✓" && rmx.hrToday === "" && rmx.com === "✓" && rmx.pay === "✓" && rmx.payD === "—",
    "boss: Who gets what — the flat ticks by template (blank: never for that role) " + JSON.stringify(rmx));
  // Ticks in two templates, the second's save failing: the first stays saved — it leaves the changes, the list is
  // read again (Undo changes does not show it stale), the toast says how many were saved; the failed one waits.
  const rsv = await p.evaluate(async () => {
    const q = s => document.querySelector('#adminRoot ' + s), cb = (tid, k) => q('[data-testid="rights-cell"][data-tid="' + tid + '"][data-k="' + k + '"]');
    const head = [...document.querySelectorAll('#adminRoot [data-testid="rights-table"] thead th')].map(x => x.textContent.trim());
    const tidOf = n => q('[data-testid="rights-row"][data-label="Edit pay"]').children[head.findIndex(h => h.includes(n))].querySelector('[data-testid="rights-cell"]').dataset.tid;
    const disp = tidOf('Dispatcher'), acc = tidOf('Accountant');
    const toasts = [], toastEl = document.getElementById('toast');
    const seen = new MutationObserver(() => { const t = toastEl.textContent; if (t && toasts[toasts.length - 1] !== t) toasts.push(t); });
    seen.observe(toastEl, {childList: true, subtree: true, characterData: true});
    const realFetch = window.fetch; let saves = 0;
    window.fetch = async (u, o) => {
      // only the page's own calls (the API dispatcher may pass the request on through fetch again): the second template's fails
      if (String(u) === String(API_URL) && o && typeof o.body === 'string' && o.body.includes('"saveTemplate"') && ++saves === 2)
        return new Response(JSON.stringify({error: 'Boom'}), {headers: {'Content-Type': 'application/json'}});
      return realFetch(u, o);
    };
    const r = {};
    try {
      const before = [cb(disp, 'editPay').dataset.state, cb(acc, 'editPay').dataset.state];
      cb(disp, 'editPay').click(); await T.until(() => cb(disp, 'editPay').dataset.state !== before[0], 3000);
      cb(acc, 'editPay').click(); await T.until(() => cb(acc, 'editPay').dataset.state !== before[1] && !!q('[data-testid="rights-save-bar"]'), 3000);
      r.bar = q('[data-testid="rights-save-bar"]')?.textContent || '';
      q('[data-testid="rights-save"]').click();
      r.ended = await T.until(() => saves >= 2 && /templates saved/.test(toasts.join('|')) && /^1 templates changed/.test(q('[data-testid="rights-save-bar"]')?.textContent || '')
        && !q('[data-testid="rights-save"]').disabled && cb(disp, 'editPay')?.dataset.state === 'checked', 8000);
      r.toast = toasts.join('|');
      r.disp = cb(disp, 'editPay').dataset.state; r.acc = cb(acc, 'editPay').dataset.state;
      q('[data-testid="rights-discard"]').click(); await T.until(() => !q('[data-testid="rights-save-bar"]'), 3000);
      r.undoDisp = cb(disp, 'editPay').dataset.state; r.undoAcc = cb(acc, 'editPay').dataset.state;
      r.noBar = !q('[data-testid="rights-save-bar"]');
    } finally {
      window.fetch = realFetch; seen.disconnect();
      // back as it was: the Dispatcher without Edit pay
      const j = await (await fetch(API_URL, {method: 'POST', body: JSON.stringify({action: 'listTemplates'})})).json();
      const t = j.templates.find(t => t.id === disp);
      await fetch(API_URL, {method: 'POST', body: JSON.stringify({action: 'saveTemplate', id: t.id, name: t.name, role: t.role, rights: t.rights.filter(k => k !== 'editPay')})});
    }
    return r;
  });
  ok(rsv.ended && /^2 templates changed/.test(rsv.bar) && /Boom · 1 of 2 templates saved/.test(rsv.toast)
    && rsv.disp === 'checked' && rsv.acc === 'unchecked' && rsv.undoDisp === 'checked' && rsv.undoAcc === 'checked' && rsv.noBar,
    'super-admin: Who gets what — a save failing on the second template keeps the first saved and read again (Undo changes does not show it stale) ' + JSON.stringify(rsv));
  // A staff login on a template without its edit ticks: the Schedule, Workers, card and punch log only read.
  const vo = await p.evaluate(() => {
    const keep = JSON.stringify(getSession()), s = JSON.parse(keep), B = ManagerBridge;
    const tabs = ['today', 'schedule', 'workers', 'clients', 'suppliers', 'punchlog'];
    saveSession(Object.assign({}, s, {role: 'staff', rights: tabs}));
    const r = {sched: B.schedule().canEdit, workers: B.workers().canEdit, add: B.today().canAddWorker, punches: B.admin().canEditPunches, punch: B.clients().canPunch};
    saveSession(Object.assign({}, s, {role: 'staff', rights: [...tabs, 'editSchedule']}));
    r.schedOnly = B.schedule().canEdit && !B.workers().canEdit;
    saveSession(Object.assign({}, s, {role: 'staff', rights: [...tabs, 'editSchedule', 'editWorkers', 'editPunches']}));
    r.all = B.schedule().canEdit && B.workers().canEdit && B.admin().canEditPunches;
    saveSession(JSON.parse(keep));
    return r;
  });
  ok(!vo.sched && !vo.workers && !vo.add && !vo.punches && !vo.punch && vo.schedOnly && vo.all, 'edit ticks: without them Schedule, Workers and punches only read; with all three it changes all ' + JSON.stringify(vo));
  ok(tpA.newBtn && tpA.link && /dispatcher/.test(tpA.rows) && /client/.test(tpA.rows) && tpB.closed && tpB.old === '' && /schedule,hours/.test(tpB.rights) && capd.clients && capd.pay && capd.hours && capd.firm,
    'boss: Users lists the permission templates with New template and Put them on templates; a client template greys Clients, pay and the firm\'s signature and stamp; a tick changed in a template is saved for every firm ' + JSON.stringify({tpA, tpB, capd}));
  // Admin → Scanner (docs/hf-plan.md): the training figures, the versions, the document type model's mode
  // (Off / Shadow / Mixed) and the per-firm switch of the full-document collection — all through scan_feedback.
  const sfCalls = [];
  const SFCORS = {'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'*','Access-Control-Allow-Methods':'POST'};
  let sfSet = {doctypeMode: 'shadow', collect: {'tenant-one': true}};
  await p.route(/cloudfunctions\.net\/scan_feedback$/, async r => {
    if (r.request().method() === 'OPTIONS') return r.fulfill({status:204, headers:SFCORS});
    const b = JSON.parse(r.request().postData() || '{}'); sfCalls.push(b);
    if (b.action === 'stats') return r.fulfill({status:200, contentType:'application/json', headers:SFCORS, body: JSON.stringify({ok: true, due: false, edgesSince: 42, doctypesDue: false,
      doctypes: {id_front: 30, id_back: 12, sefach: 20, passport: 8, contract: 5},
      realDocs: {visa: {all: 6, since: 2}, passport_foreign: {all: 9, since: 4}, passport_isr: {all: 3, since: 1}, id_front: {all: 11, since: 5}, id_back: {all: 0, since: 0}, sefach: {all: 7, since: 7}},
      stats: {documents: 7, fieldsCorrected: 3, shadowPages: 10, shadowModelRight: 9, shadowHaikuRight: 8, mrzShadowPassports: 4, mrzShadowRight: 3, mrzAiRight: 2, heShadowCards: 5, heShadowRight: 4, heAiRight: 3},
      loop: {latest: null, history: [
        {id: 'cyc-2', startedAt: '2026-10-28T02:00:00Z', finishedAt: '2026-10-28T05:00:00Z', state: 'rejected', due: {}, version: null, branch: null, prUrl: null, notes: [], needsOwner: [], log: null,
          models: {doctype: {trained: true, verdict: 'no', failed: ['turn exam under 98%'], examReport: null}}},
        {id: 'cyc-1', startedAt: '2026-10-25T02:00:00Z', finishedAt: '2026-10-25T06:00:00Z', state: 'published', due: {}, version: 'v9', branch: 'scan-train/v9',
          prUrl: 'https://github.com/Outstaff85/schedule-app/pull/400', notes: [], needsOwner: [], log: null,
          models: {edges: {trained: true, verdict: 'yes', failed: [], examReport: null}}}]}})});
    if (b.action === 'setSettings') { if (b.doctypeMode) sfSet.doctypeMode = b.doctypeMode; Object.assign(sfSet.collect, b.collect || {}); }
    return r.fulfill({status:200, contentType:'application/json', headers:SFCORS, body: JSON.stringify({ok: true, ...sfSet})});
  });
  await p.evaluate(() => { switchTab('admin'); switchAdminPane('scanner'); });
  const sa = {shown: await waitFor(p, () => !!document.querySelector('#adminRoot [data-testid="scan-collect"] [data-firm="tenant-one"]'), 10000)};
  Object.assign(sa, await p.evaluate(() => {
    const root = document.querySelector('#adminRoot [data-testid="scan-admin"]');
    return {figs: [...root.querySelectorAll('[data-slot="figures"] b')].map(b => b.textContent).join(','),
      mode: (root.querySelector('[data-testid="scan-doctype-mode"] [data-state="on"]') || {dataset: {}}).dataset.v,
      shadow: root.querySelector('[data-testid="scan-shadow"]').textContent,
      mrz: root.querySelector('[data-testid="scan-mrz"]').textContent,
      he: root.querySelector('[data-testid="scan-he"]').textContent,
      real: [...root.querySelectorAll('[data-testid="scan-real"] [data-kind]')].map(r => r.dataset.kind + ':' + r.dataset.all + '/' + r.dataset.since).join(','),
      realText: (root.querySelector('[data-testid="scan-real"] [data-kind="passport_isr"]') || {}).textContent,
      // owner, 2026-12-18 (design B): each kind a bar of its new documents out of the 30 a training needs
      bars: [...root.querySelectorAll('[data-testid="scan-real-bar"]')].map(b => b.style.width.replace(/\.\d+/, '')).join(),
      on: root.querySelector('[data-testid="scan-collect"] [data-firm="tenant-one"]').getAttribute('data-state'),
      loop: [...root.querySelectorAll('[data-testid="scan-loop-row"]')].map(r => r.dataset.state + '|' + r.textContent + '|' + ((r.querySelector('[data-testid="scan-loop-pr"]') || {}).href || '')).join(' / ')};
  }));
  await p.screenshot({path: SP + '/scan-admin.png'});
  await p.click('#adminRoot [data-testid="scan-doctype-mode"] [data-v="mixed"]');
  await p.click('#adminRoot [data-testid="scan-collect"] [data-firm="tenant-one"]');
  sa.after = await waitFor(p, () => { const r = document.querySelector('#adminRoot [data-testid="scan-admin"]');
    return (r.querySelector('[data-testid="scan-doctype-mode"] [data-state="on"]') || {dataset: {}}).dataset.v === 'mixed'
      && r.querySelector('[data-testid="scan-collect"] [data-firm="tenant-one"]').getAttribute('data-state') === 'unchecked'; }, 8000);
  sa.sent = sfCalls.filter(c => c.action === 'setSettings').map(c => JSON.stringify(c.doctypeMode || c.collect)).join(' ');
  await p.unroute(/cloudfunctions\.net\/scan_feedback$/);
  ok(sa.shown && sa.figs.endsWith(',42/20,5/20,7,3') && sa.mode === 'shadow' && /10 pages/.test(sa.shadow) && /90%/.test(sa.shadow) && /80%/.test(sa.shadow) && /4 passports/.test(sa.mrz) && /75%/.test(sa.mrz) && /50%/.test(sa.mrz) && /5 ID cards/.test(sa.he) && /80%/.test(sa.he) && /60%/.test(sa.he) && sa.on === 'checked'
    && sa.after && /"mixed"/.test(sa.sent) && /"tenant-one":false/.test(sa.sent),
    'Admin → Scanner: the figures, the shadow, the passport zone reader\'s and the Hebrew field reader\'s shadow, the document type model set to Mixed and a firm\'s full documents turned off (scan_feedback) ' + JSON.stringify(sa));
  ok(sa.real === 'visa:6/2,passport_foreign:9/4,passport_isr:3/1,id_front:11/5,id_back:0/0,sefach:7/7' && sa.realText === 'Israeli passports1/30' && sa.bars === '6%,13%,3%,16%,0%,23%',
    'Admin → Scanner: the real documents collected by kind — visas, foreign and Israeli passports apart, ID card front and back, ספח — a bar each of the new ones out of the 30 a training needs ' + JSON.stringify({real: sa.real, text: sa.realText, bars: sa.bars}));
  ok(/^rejected\|.*Not better — nothing published.*Document type: not better.*Document type: turn exam under 98%\| \/ published\|.*Published to the lab · v9.*Document edges: better.*Merge the pull request.*\|https:\/\/github\.com\/Outstaff85\/schedule-app\/pull\/400$/.test(sa.loop || ''),
    'Admin → Scanner → Automatic training: the last cycles newest first — the state, the version, each model\'s verdict, the reason and the PR link ' + JSON.stringify(sa.loop));
  // Admin lists draw 10 rows at first (Errors, Timings), at phone and desktop sizes
  await p.evaluate(async () => {
    const items = [];
    for (let i = 0; i < 40; i++) items.push({type:'error', page:'x', role:'superadmin', message:'test error ' + i, source:'e2e'});
    for (let i = 0; i < 40; i++) items.push({type:'timing', kind:'appOpen', totalMs:1000 + i, tenantId:'tenant-one', user:'boss', role:'superadmin', details:{}});
    await fetch(API_URL, {method:'POST', body: JSON.stringify({action:'logBatch', items})});
  });
  // Telemetry kept on the device at a close and sent again at the next open (docs/app-core.md → Telemetry;
  // writeTelemetry in src/lib/firestore-backend.ts): an item's id is its document id, its own time is kept as `at`
  // and `when` is the time of the writing; the same ids sent twice (the second batch with a new item beside them)
  // are written once; a resend that would change what a row says is refused by the rules — the batch then goes one
  // item at a time, so the others still land, and the reply is an error (the app keeps the items to send again)
  const tre = await p.evaluate(async () => {
    const at = new Date(Date.now() - 1000).toISOString(), tag = 'e2e-resend-' + Date.now().toString(36);
    const it = k => ({id: tag + '-' + k, at, type:'error', page:'x', role:'manager', message: tag + ' ' + k, source:'e2e'});
    const send = async items => await (await fetch(API_URL, {method:'POST', body: JSON.stringify({action:'logBatch', items})})).json();
    const first = (await send([it('a')])).ok, second = (await send([it('a'), it('b')])).ok;
    // straight to the backend (the dispatcher would log its refusal as a console warning, and so an error row)
    const b = await window.__fsBackendLoad;
    const changed = await b.handleAction('logBatch', {action:'logBatch', items: [Object.assign(it('a'), {message: tag + ' changed'}), it('c')]}, {})
      .then(r => r || {}, e => ({error: String((e && (e.code || e.message)) || e)}));
    const rows = ((await (await fetch(API_URL + '?action=loadErrors' + gsAuthQuery())).json()).rows || []).filter(r => String(r.message).startsWith(tag));
    return {first, second, changedOk: !!changed.ok, changedErr: String(changed.error || ''),
      msgs: rows.map(r => r.message).sort().join(','), ids: rows.map(r => r.id).sort().join(','),
      at: rows.every(r => r.at === at), when: rows.every(r => r.when && r.when !== at && r.when > at), tag};
  });
  ok(tre.first === true && tre.second === true && tre.msgs === [tre.tag + ' a', tre.tag + ' b', tre.tag + ' c'].join(',')
    && tre.ids === [tre.tag + '-a', tre.tag + '-b', tre.tag + '-c'].join(',') && tre.at && tre.when,
    'telemetry: the item\'s id is the row\'s id, its own time `at`, `when` the writing\'s time; a resent batch writes each id once ' + JSON.stringify(tre));
  ok(!tre.changedOk && /permission|insufficient/i.test(tre.changedErr),
    'telemetry: a resend that changes a row is refused and answered as an error, the batch\'s other items written one by one ' + JSON.stringify(tre));
  for (const [w, h] of [[1280, 800], [390, 800]]) {
    await p.setViewportSize({width:w, height:h});
    await p.evaluate(() => { switchTab('admin'); switchAdminPane('errors'); });
    await waitFor(p, () => document.querySelectorAll('#adminRoot [data-testid="error-row"]').length >= 10);
    // a pause kept (and below): the check is that the list stays at 10 rows — no more drawn on their own — nothing to wait for
    await sleep(1500);
    const er = await p.evaluate(() => [document.querySelectorAll('#adminRoot [data-testid="error-row"]').length, !!document.querySelector('#adminRoot [data-testid="errors-list"] [data-slot="paged-more"]')]);
    await p.evaluate(() => switchAdminPane('timings'));
    await waitFor(p, () => document.querySelectorAll('#adminRoot [data-testid="timing-row"]').length >= 10);
    await sleep(1500);
    const tm = await p.evaluate(() => [document.querySelectorAll('#adminRoot [data-testid="timing-row"]').length, !!document.querySelector('#adminRoot [data-testid="timing-rows"] [data-slot="paged-more"]')]);
    await p.screenshot({path: SP + '/shot_timings_' + w + '.png'});
    console.log('LISTS', w, 'errors', JSON.stringify(er), 'timings', JSON.stringify(tm));
    ok(er[0] === 10 && er[1] && tm[0] === 10 && tm[1], `admin lists: exactly 10 rows at first at ${w}px (errors ${er[0]}, timings ${tm[0]})`);
  }
  await p.setViewportSize({width:1280, height:800});
  // Period picker: a past month has none of today's rows; Copy all takes only the period
  const per = await p.evaluate(async () => {
    const wait = ms => new Promise(r => setTimeout(r, ms));
    const rowsOf = kind => (ManagerBridge.admin().logs || {}).rows || [];
    // the pane of this kind and period loaded (its rows in, not the loading skeleton: rows null)
    const loaded = (kind, period) => { const l = ManagerBridge.admin().logs; return !!l && l.kind === kind && l.period === period && Array.isArray(l.rows)
      && (document.querySelector('#adminRoot [data-testid="' + kind + '"]') || {dataset: {}}).dataset.period === period; };
    switchAdminPane('timings');
    await T.until(() => loaded('timings', '30d') && rowsOf('timings').length >= 20 && !!document.querySelector('#adminRoot [data-testid="timing-kinds-plate"]') && !!document.querySelector('#adminRoot [data-testid="log-copy"]'), 8000);
    const opts = logPeriodOptions().map(o => o[0]);
    const cur = rowsOf('timings').length, kinds = document.querySelectorAll('#adminRoot [data-testid="timing-kind"]').length;
    const kindsPlate = document.querySelector('#adminRoot [data-testid="timing-kinds-plate"]'), plateShadow = kindsPlate ? getComputedStyle(kindsPlate).boxShadow : 'missing';
    let copied = ''; const keep = copyTextToClipboard; copyTextToClipboard = t => { copied = t; };
    document.querySelector('#adminRoot [data-testid="log-copy"]').click();
    // a past period's rows: its pane loaded — the request answered (its rows cached, rows no longer null)
    ManagerBridge.setLogPeriod('timings', opts[3]); await T.until(() => loaded('timings', opts[3]), 8000);   // last month
    const past = rowsOf('timings').length, text = document.querySelector('#adminRoot [data-testid="timings"]').innerText, shownPeriod = document.querySelector('#adminRoot [data-testid="timings"]').dataset.period;
    ManagerBridge.setLogPeriod('timings', '30d'); await T.until(() => loaded('timings', '30d'), 8000);
    switchAdminPane('errors'); await T.until(() => loaded('errors', '30d'), 8000);
    ManagerBridge.setLogPeriod('errors', opts[3]); await T.until(() => loaded('errors', opts[3]), 8000);
    const epast = rowsOf('errors').length;
    ManagerBridge.setLogPeriod('errors', '30d'); await T.until(() => loaded('errors', '30d') && rowsOf('errors').length >= 40, 8000);
    copyTextToClipboard = keep;
    return {opts: opts.length, first: opts.slice(0, 3), cur, past, shownPeriod, text: text.slice(0, 80), epast, enow: rowsOf('errors').length, kinds, plateShadow, copied: copied.slice(0, 60), copiedRows: (copied.match(/\n\n/g) || []).length};
  });
  console.log('PERIOD', JSON.stringify(per));
  ok(per.opts === 14 && per.cur >= 20 && per.past === 0 && per.shownPeriod !== '30d' && per.epast === 0 && per.enow >= 40 && per.kinds >= 1 && per.plateShadow === 'none' && /median/.test(per.copied), 'errors/timings: period picker loads one period at a time; Copy all; the kinds plate casts no shadow ' + JSON.stringify(per));
  // The kept rows (src/manager/logic/logcache.ts): one stored period per kind, without stack / role; reopening a held
  // period reads only the rows since its newest (`since`), Refresh the whole period; the snapshot keeps the same array.
  const kept = await p.evaluate(async () => {
    const urls = [], keep = window.fetch;
    window.fetch = (u, ...a) => { if (typeof u === 'string' && /action=load(Errors|Timings)/.test(u)) urls.push(u); return keep(u, ...a); };
    try {
      const loaded = kind => { const l = ManagerBridge.admin().logs; return !!l && l.kind === kind && l.period === '30d' && Array.isArray(l.rows); };
      switchAdminPane('timings'); await T.until(() => loaded('timings') && urls.length >= 1, 8000);
      const a = ManagerBridge.admin().logs.rows, b = ManagerBridge.admin().logs.rows;
      const n = urls.length; await ManagerBridge.reloadLog('timings');
      const stored = JSON.parse(localStorage.getItem('adminCache_log_errors') || 'null');
      return {incremental: /[?&]since=/.test(urls[0]), refreshFull: urls.length > n && !/[?&]since=/.test(urls[urls.length - 1]), sameRows: a === b,
        keys: Object.keys(localStorage).filter(k => /^adminCache_(errors|timings|log_)/.test(k)).sort(),
        storedPeriod: stored && stored.period, slim: !!stored && stored.rows.length >= 40 && stored.rows.every(r => r.id && !('stack' in r) && !('role' in r))};
    } finally { window.fetch = keep; }
  });
  ok(kept.incremental && kept.refreshFull && kept.sameRows && kept.keys.join() === 'adminCache_log_errors,adminCache_log_timings' && kept.storedPeriod === '30d' && kept.slim,
    'errors/timings: one stored period per kind, without stack and role; a held period is read since its newest row, Refresh reads it all ' + JSON.stringify(kept));
  // Reset (Timings / Errors): behind the Alert Dialog; every error and measurement is deleted, the panes show none.
  await p.evaluate(() => switchAdminPane('timings'));
  await waitFor(p, () => { const l = ManagerBridge.admin().logs; return !!l && l.kind === 'timings' && Array.isArray(l.rows) && !!document.querySelector('#adminRoot [data-testid="timings"] [data-testid="log-reset"]'); }, 8000);
  await p.click('#adminRoot [data-testid="log-reset"]');
  await p.waitForSelector('[data-testid="reset-logs"]');
  await p.click('[data-testid="reset-submit"]');
  const rst = await p.evaluate(async () => {
    let r;
    for (let i = 0; i < 75; i++) {
      const t = await (await fetch(API_URL + '?action=loadTimings' + gsAuthQuery())).json();
      const e = await (await fetch(API_URL + '?action=loadErrors' + gsAuthQuery())).json();
      r = {dialogGone: !document.querySelector('[data-testid="reset-logs"]'), timings: (t.rows || []).length, errors: (e.rows || []).length, shown: ((ManagerBridge.admin().logs || {}).rows || []).length, empty: !!document.querySelector('#adminRoot [data-testid="timings-empty"]')};
      if (r.dialogGone && !r.timings && !r.errors && !r.shown && r.empty) break;
      await T.tick(200);
    }
    return r;
  });
  ok(rst.dialogGone && rst.timings === 0 && rst.errors === 0 && rst.shown === 0 && rst.empty, 'timings: Reset deletes every error and measurement ' + JSON.stringify(rst));
  // Admin → Archive (documents plan N5): the super-admin's alone — the firms and their archived workers, a worker's
  // files (each opened through the `archive` function), the folder as one zip, Delete behind the Alert Dialog, the log.
  await p.evaluate(() => { switchTab('admin'); switchAdminPane(null); });
  await waitFor(p, () => !!document.querySelector('#adminRoot [data-testid="admin-tile"]') && !!document.querySelector('#adminTabs [data-k]'), 5000);
  const ar = await p.evaluate(() => ({tab: !!document.querySelector('#adminTabs [data-k="archive"]'), tile: !!document.querySelector('#adminRoot [data-testid="admin-tile"][data-k="archive"]')}));
  await p.evaluate(() => switchAdminPane('archive'));
  const AW = '#adminRoot [data-testid="archive-firm"][data-firm="Firm Gone"] [data-testid="archive-worker"][data-folder="Avi Cohen 123456782"]';
  ar.listed = await p.waitForSelector(AW, {timeout: 15000}).then(() => true).catch(() => false);
  ar.plate = await p.evaluate(sel => (document.querySelector(sel) || {}).innerText || '', AW);
  await p.evaluate(() => { window.__opened = []; window.__origOpen2 = window.open; window.open = u => { const w = {location: {}, close() {}}; window.__opened.push(w); return w; }; });
  await p.click(AW + ' [role="button"]');
  ar.files = await p.waitForSelector('[data-testid="archive-window"] [data-testid="archive-file"]', {timeout: 15000}).then(() => p.evaluate(() =>
    [...document.querySelectorAll('[data-testid="archive-window"] [data-testid="archive-file"]')].map(x => x.dataset.path.split('/').slice(3).join('/')).sort().join(','))).catch(() => '');
  await p.click('[data-testid="archive-window"] [data-testid="archive-file"][data-path$="abc123.pdf"][data-path*="/Form 101/"] [role="button"]');
  ar.openedTab = await waitFor(p, () => window.__opened.length === 1 && /^blob:/.test(String(window.__opened[0].location.href || '')), 10000);
  // a signing record (.json, answered 200 application/json) opens too — the status alone tells an error from a file
  await p.click('[data-testid="archive-window"] [data-testid="archive-file"][data-path$="abc123.json"] [role="button"]');
  ar.openedNote = await waitFor(p, () => window.__opened.length === 2 && /^blob:/.test(String(window.__opened[1].location.href || '')), 10000);
  Object.assign(ar, await p.evaluate(async () => {
    const tok = await (await loadFirestoreBackend()).idToken();
    const call = body => fetch('https://europe-west3-schedule-odinson.cloudfunctions.net/archive', {method: 'POST', headers: {'Content-Type': 'application/json', Authorization: 'Bearer ' + tok}, body: JSON.stringify(body)});
    const f = await call({action: 'file', path: 'archive/Firm Gone/Avi Cohen 123456782/Form 101/2026-11-03 f101 Avi abc123.pdf'});
    const z = await call({action: 'zip', firm: 'Firm Gone', worker: 'Avi Cohen 123456782'});
    const zb = new Uint8Array(await z.arrayBuffer());
    const out = await call({action: 'file', path: 'tenants/tenant-one/workers/w1/x.pdf'});
    return {file: f.status + ' ' + f.headers.get('Content-Type') + ' ' + (await f.text()).slice(0, 8), zip: z.status + ' ' + z.headers.get('Content-Type') + ' ' + z.headers.get('X-Files') + ' ' + String.fromCharCode(zb[0], zb[1]),
      outside: (await out.json()).error};
  }));
  await p.evaluate(() => { window.open = window.__origOpen2; });
  await p.click('[data-testid="archive-delete"]');
  ar.confirm = await p.waitForSelector('[data-testid="archive-confirm"]', {timeout: 8000}).then(() => p.evaluate(() => document.querySelector('[data-testid="archive-confirm"]').innerText)).catch(() => '');
  await p.click('[data-testid="archive-confirm-delete"]');
  ar.gone = await waitFor(p, () => !document.querySelector('#adminRoot [data-testid="archive-worker"]') && !!document.querySelector('#adminRoot [data-testid="archive-empty"]'), 15000);
  await p.click('#adminRoot [data-testid="archive-view"] [data-v="deletes"]');
  ar.log = await p.waitForSelector('#adminRoot [data-testid="archive-log-row"]', {timeout: 10000}).then(() => p.evaluate(() =>
    [...document.querySelectorAll('#adminRoot [data-testid="archive-log-row"]')].map(r => r.dataset.firm + '|' + r.dataset.worker + '|' + r.querySelector('[data-testid="archive-log-by"]').textContent + '|' + r.querySelector('[data-testid="archive-log-bytes"]').textContent).join(' / '))).catch(() => '');
  ok(ar.tab && ar.tile && ar.listed && /Avi Cohen/.test(ar.plate) && /123456782/.test(ar.plate) && /3 files/.test(ar.plate)
    && ar.files === 'Contracts/2026-11-03 Hourly - Avi abc123.json,Contracts/2026-11-03 Hourly - Avi abc123.pdf,Form 101/2026-11-03 f101 Avi abc123.pdf'
    && ar.openedTab && ar.openedNote && /^200 application\/pdf %PDF-1\.4/.test(ar.file) && /^200 application\/zip 3 PK$/.test(ar.zip) && ar.outside === 'Not an archived file'
    && /cannot be undone/.test(ar.confirm) && ar.gone && /^Firm Gone\|Avi Cohen 123456782\|by boss\|\d+ KB$/.test(ar.log),
    'Admin → Archive (super-admin): the firm\'s archived worker with its number and files, its window, a file and a signing record opened through the server, the zip, Delete behind the Alert Dialog, the log by boss ' + JSON.stringify(ar));
  // The punch cache is per firm: opening Firm Two after Firm One shows none of Firm One's punches.
  ok(await waitFor(p, () => getPunchLog().some(e => e.workerId === 'w1' || e.workerId === 'w2')), 'boss: Firm One\'s punches are in its cache');
  await reloadOf(p, () => p.evaluate(() => { ManagerBridge.openFirm('tenant-two'); }));
  ok(await waitFor(p, () => typeof workers !== 'undefined' && workers.some(w => w.id === 'w9') && getPunchLog().length >= 2, 15000), 'boss: viewing Firm Two');
  const pf = await p.evaluate(() => ({ids: getPunchLog().map(e => e.workerId), own: !!localStorage.getItem('punchLog:tenant-two'), shared: localStorage.getItem('punchLog')}));
  ok(pf.ids.every(id => id !== 'w1' && id !== 'w2') && pf.ids.includes('w9') && pf.own && !pf.shared, 'punch cache: per firm (punchLog:<firm>), no punch of the firm opened before ' + JSON.stringify(pf));
  // Deleting every client and then every worker of a firm is saved (allowEmpty), not skipped as an empty glitch.
  const le = await p.evaluate(async () => {
    const server = async () => (await loadFirestoreBackend()).loadSchedule(fsTenantId(), false);
    const until = async fn => { for (let i = 0; i < 40; i++) { await T.tick(250); if (fn(await server())) return true; } return false; };
    ManagerBridge.deleteClients(clients.map(c => c.id));
    const c = await until(d => !d.clients.length);
    ManagerBridge.deleteWorkers(workers.map(w => w.id));
    const w = await until(d => !d.workers.length);
    return {c, w, local: workers.length};
  });
  ok(le.c && le.w && le.local === 0, 'delete: the last client and the last worker of a firm are deleted on the server ' + JSON.stringify(le));
  ok(p.errs.length === 0, 'boss: no page errors ' + p.errs.join(' | '));
  await ctx.close();

  // ── A supplier stays in the manager app (permissions plan, stage 3): its portal's screens in the frame ──
  // The screens are the portal's React code (src/supplier/, drawn by src/manager/Portal.tsx): the checks read their DOM and the supplier function's replies.
  const supReady = () => !!document.querySelector('[data-testid="supplier-portal"][data-ready="1"]');
  // the control: the pattern below does catch the Firestore emulator's requests — the firm's pages before reached it
  ok(fsSeen > 0, 'supplier (control): the Firestore emulator request pattern (:' + FS + ') caught the firm pages\' requests ' + fsSeen);
  ctx = await newCtx(); p = await page(ctx);
  // Nothing reads Firestore for a supplier: every request to the Firestore emulator is counted.
  const fsReqs = []; p.on('request', r => { if (FS_RE.test(r.url())) fsReqs.push(r.url()); });
  await login(p, BASE + 'schedule-manager.html', 'sup1', 'sup-pass-11');
  ok(await waitFor(p, () => /schedule-manager/.test(location.pathname) && !!document.querySelector('[data-testid="supplier-portal"][data-ready="1"]'), 15000), 'supplier: a login on the main site stays in the manager app, its portal screens drawn');
  // negative: 1.5 s more with the portal drawn — not one Firestore request is sent meanwhile (no condition can stand for "none")
  await sleep(1500);
  const sm =await p.evaluate(() => ({role: (getSession() || {}).role, workers: typeof workers === 'undefined' ? -1 : workers.length,
    tabs: [...document.querySelectorAll('[data-testid="shell-menu"] button')].map(b => b.innerText.trim()).join()}));
  ok(sm.role === 'supplier' && sm.workers === 0 && sm.tabs === 'Today,Workers,Commission,Hours' && fsReqs.length === 0,
    'supplier: the same frame with its own tabs (Today, Workers, Commission, Hours), no firm data loaded, not one Firestore request ' + JSON.stringify({sm, fs: fsReqs.slice(0, 3)}));
  await ctx.close();

  // ── Supplier portal ──
  ctx = await newCtx(); p = await page(ctx);
  const supReplies = [];
  // The supplier function's replies; `supTweak` (when set) rewrites a loadSchedule reply on its way to the page.
  let supTweak = null, supAuth = '', supPlFail = false;
  await p.route(/cloudfunctions\.net\/supplier$/, async r => {
    if (r.request().method() === 'OPTIONS') return r.fallback();
    const h = r.request().headers(), body = r.request().postData() || '{}';
    if (h.authorization) supAuth = h.authorization;
    const res = await fetch(FN_URL + '/supplier', {method:'POST', body, headers: h.authorization ? {Authorization: h.authorization} : {}});
    let text = await res.text();
    supReplies.push({action: JSON.parse(body).action, text});
    if (supTweak && JSON.parse(body).action === 'loadSchedule') { const j = JSON.parse(text); supTweak(j); text = JSON.stringify(j); }
    if (supPlFail && JSON.parse(body).action === 'loadPunchLog') text = JSON.stringify({error: 'stand-in punch log failure'});
    return r.fulfill({status: res.status, contentType: 'application/json', headers: {'Access-Control-Allow-Origin': '*'}, body: text});
  });
  await login(p, BASE + 'supplier-portal.html', 'sup1', 'sup-pass-11');
  ok(await waitFor(p, supReady, 15000), 'supplier: the portal loads');
  // the frame's side menu: Today (the dashboard), Workers, Commission (its hours and pay), Hours (the review)
  // the tab is on (its menu button the current page) and the portal drawn again — not a fixed pause
  const tabTo = async label => { await p.click(`[data-testid="shell-menu"] button:has-text("${label}")`);
    await p.waitForFunction(l => [...document.querySelectorAll('[data-testid="shell-menu"] button[aria-current="page"]')].some(b => b.innerText.includes(l))
      && !!document.querySelector('[data-testid="supplier-portal"][data-ready="1"]'), label, {timeout: 5000}).catch(() => {}); };
  const sched = () => JSON.parse((supReplies.filter(x => x.action === 'loadSchedule').pop() || {text: '{}'}).text);
  const s0 = sched();
  ok((s0.workers || []).length === 1 && s0.workers[0].name === 'Avi Cohen' && !('token' in s0.workers[0]) && !['docUrl', 'docFileId', 'sigFileId', 'scanPages', 'assetsFileId'].some(k => k in s0.workers[0])
    && (s0.workers[0].docs || []).every(d => Object.keys(d).every(k => ['type', 'expiry', 'uploadedAt', 'contractDate', 'signed'].includes(k))) && s0.workers[0].hourlyRate === 50 && s0.showPay === true
    && !JSON.stringify(s0.clients).includes('billRate') && !supReplies.some(x => /tok-|billRate|gpsAccuracy|"lat"|\/form101\/|\/signature\//.test(x.text)), 'supplier: own worker only; no token or file link; sees pay by default (own rate), never client billing or GPS');
  // The supplier's bell (docs/portals.md → The supplier's bell): its own workers' documents as dates only — a visa
  // expired, an insurance expiring, the contract ending — the same notices a manager gets, opened on its Workers tab;
  // Mark all read kept on its account through the supplier function (the reply rewritten; "today" is E2E_NOW).
  {
    const day = n => { const t = new Date(process.env.E2E_NOW || Date.now()); t.setDate(t.getDate() + n); return t.getFullYear() + '-' + String(t.getMonth() + 1).padStart(2, '0') + '-' + String(t.getDate()).padStart(2, '0'); };
    supTweak = j => { Object.assign(j.workers[0], {status: 'active', expiryEnabled: true, expiryMonths: 1, expiryWarnMonths: 0, startDate: day(-40),
      docs: [{type: 'visa', expiry: day(-3), uploadedAt: day(-200)}, {type: 'insurance', expiry: day(10), uploadedAt: day(-100)}]}); };
    await p.reload(); await waitFor(p, supReady, 15000);
    const bellOf = () => p.evaluate(() => { const b = document.querySelector('[data-testid=shell-bell]'), c = b && b.querySelector('.og-bell-n');
      return {shown: !!b && b.offsetParent !== null, n: c ? Number(c.textContent) : 0}; });
    await waitFor(p, () => { const c = document.querySelector('[data-testid=shell-bell] .og-bell-n'); return !!c && Number(c.textContent) >= 3; }, 8000);
    const b0 = await bellOf();
    await p.click('[data-testid=shell-bell]');
    await waitFor(p, () => document.querySelectorAll('#bellPanel .og-ni').length >= 3, 5000);
    const titles = await p.evaluate(() => [...document.querySelectorAll('#bellPanel .og-ni')].map(x => x.textContent.replace(/\s+/g, ' ')));
    const has = re => titles.some(t => re.test(t) && /Avi Cohen/.test(t));
    ok(b0.shown && b0.n === 3 && titles.length === 3 && has(/Visa expired/i) && has(/Insurance expiring/i) && has(/Contract ended/i),
      'supplier bell: its worker: a visa expired, insurance expiring and contract ended — counted and listed ' + JSON.stringify({b0, titles}));
    const saves0 = supReplies.filter(x => x.action === 'saveNotifReads').length;
    await p.click('#bellPanel .og-npop-all');
    await waitFor(p, () => { const c = document.querySelector('[data-testid=shell-bell] .og-bell-n'); return !c || c.textContent === '' || c.textContent === '0' || c.offsetParent === null; }, 5000);
    const t0 = Date.now(); while (supReplies.filter(x => x.action === 'saveNotifReads').length === saves0 && Date.now() - t0 < 5000) await new Promise(r => setTimeout(r, 50));
    const saved = supReplies.filter(x => x.action === 'saveNotifReads').length > saves0;
    await p.reload(); await waitFor(p, supReady, 15000);
    const loads = () => supReplies.filter(x => x.action === 'loadNotifReads').length;
    const l0 = loads(), t1 = Date.now(); while (loads() === l0 && Date.now() - t1 < 5000) await new Promise(r => setTimeout(r, 50));
    await p.waitForFunction(() => !!document.querySelector('[data-testid=shell-bell]'), null, {timeout: 5000}).catch(() => {});
    const b1 = await bellOf();
    await p.click('[data-testid=shell-bell]');
    await waitFor(p, () => document.querySelectorAll('#bellPanel .og-ni').length >= 3, 5000);
    const unread = await p.evaluate(() => document.querySelectorAll('#bellPanel .og-ni.new').length);
    await p.click('#bellPanel .og-ni');
    const opened = await waitFor(p, () => [...document.querySelectorAll('[data-testid="shell-menu"] button[aria-current="page"]')].some(b => b.innerText.includes('Workers')), 5000);
    ok(saved && b1.shown && b1.n === 0 && unread === 0 && opened, 'supplier bell: Mark all read kept on its account (the supplier function), still read after a reload; a tap opens its Workers tab ' + JSON.stringify({saved, b1, unread, opened}));
    supTweak = null; await p.reload(); await waitFor(p, supReady, 15000);
  }
  const s_sp0 = await p.evaluate(() => ({tabs: [...document.querySelectorAll('[data-testid="shell-menu"] button')].map(b => b.innerText.trim()).join()}));
  ok(s_sp0.tabs === 'Today,Workers,Commission,Hours', 'supplier: its tabs in the manager frame (Hours with an hours tick) ' + JSON.stringify(s_sp0));
  // Dashboard: figures (on site, my workers, punches today) and today's punches.
  const db = await p.evaluate(() => ({figs: document.querySelectorAll('[data-testid="dashboard"] [data-slot="figures"] > button').length, text: document.querySelector('[data-testid="dashboard"]').innerText}));
  ok(db.figs === 3 && /My workers/i.test(db.text) && /Today's log/i.test(db.text), 'supplier dashboard: three figures and today\'s log ' + JSON.stringify(db));
  // My Hours → Pay (a Data Table on a computer): Avi 8h × own rate 50 = ₪400, commission 8 × 5 = ₪40.
  await tabTo('Commission');
  const payRow = () => p.evaluate(() => { const t = document.querySelector('[data-testid="pay-table"]'); return t ? t.innerText.replace(/\s+/g, ' ') : ''; });
  const pt = await payRow();
  ok(/Avi Cohen 8\.0 1 ₪50\/h ₪400 ₪40/.test(pt) && /Total 8\.0 1 ₪400 ₪40/.test(pt) && await p.evaluate(() => !!document.querySelector('[data-testid="pay-table"] [data-slot="data-table"][data-kind="table"]')),
    'supplier pay: a Data Table — 8h × own rate 50 = ₪400, commission 8 × 5 = ₪40, with totals ' + JSON.stringify(pt));
  await p.click('[data-testid="pay-table"] th button:has-text("Pay")');
  ok(await p.evaluate(() => !!document.querySelector('[data-testid="pay-table"] th[aria-sort]')), 'supplier pay: a tap on a column head sorts by it');
  // A daily-paid worker with a ₪/day commission (the reply rewritten): the commission is ₪/day × days.
  supTweak = j => { Object.assign(j.workers[0], {payMode: 'daily', supplierDayRate: 90}); };
  await p.reload(); await waitFor(p, supReady, 15000); await tabTo('Commission');
  const ptd = await payRow();
  supTweak = null;
  ok(/Avi Cohen 8\.0 1 ₪50\/day ₪50 ₪90/.test(ptd), 'supplier pay: a daily worker — pay by the day, commission ₪/day × days ' + JSON.stringify(ptd));
  await p.reload(); await waitFor(p, supReady, 15000); await tabTo('Commission');
  // A timesheet file fills the picked worker's shifts; other workers' rows are left out.
  const XLSXn = require('xlsx');
  const s_wb = XLSXn.utils.book_new();
  XLSXn.utils.book_append_sheet(s_wb, XLSXn.utils.aoa_to_sheet([['Worker', 'Date', 'In', 'Out'], ['Avi Cohen', '01/10/2026', '08:00', '16:30'], ['Someone Else', '01/10/2026', '09:00', '17:00'], ['avi cohen', '2026-10-02', '7:30', '15:00']]), 'T');
  const lazy = await p.evaluate(() => typeof XLSX === 'undefined');
  await p.setInputFiles('[data-testid="timesheet-file"]', {name: 'sheet.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: XLSXn.write(s_wb, {type: 'buffer', bookType: 'xlsx'})});
  await waitFor(p, () => document.querySelectorAll('[data-send-row]').length >= 2, 10000);
  const sendRows = () => p.evaluate(() => [...document.querySelectorAll('[data-send-row]')].map(r => [r.querySelector('[data-slot="date-picker"]').innerText.trim(), ...[...r.querySelectorAll('input[type=time]')].map(i => i.value)].join(' ')));
  const ts = await sendRows();
  ok(lazy && ts.length === 2 && ts[0] === '01/10/2026 08:00 16:30' && ts[1] === '02/10/2026 07:30 15:00', 'supplier: an Excel timesheet (SheetJS loaded on demand) fills the picked worker\'s shifts, other workers\' rows are left out ' + JSON.stringify(ts));
  while (await p.$('[data-send-row] button[aria-label="Remove"]')) await p.click('[data-send-row] button[aria-label="Remove"]');
  // A row without times is outlined and explained, nothing is sent; with times it is sent and listed as pending.
  await p.click('[data-testid="send-hours"] button:has-text("Add shift")');
  const nSubmit = () => supReplies.filter(x => x.action === 'supplierSubmitHours').length;
  await p.click('[data-testid="send-hours-btn"]');
  await p.waitForSelector('[data-send-row][data-bad="1"]', {timeout: 5000}).catch(() => {});
  const bad ={outlined: await p.evaluate(() => !!document.querySelector('[data-send-row][data-bad="1"]')), sent: nSubmit()};
  await p.fill('[data-send-row] input[aria-label="In"]', '09:00'); await p.fill('[data-send-row] input[aria-label="Out"]', '13:00');
  await p.click('[data-testid="send-hours-btn"]');
  const today = await p.evaluate(() => new Date().toLocaleDateString('en-GB'));
  await waitFor(p, () => /Sent for review/i.test(document.querySelector('[data-testid="sent-hours"]').innerText), 10000);
  const s_sh = await p.evaluate(() => document.querySelector('[data-testid="sent-hours"]').innerText);
  ok(bad.outlined && bad.sent === 0 && s_sh.includes('Avi Cohen · 1 shift(s): ' + today) && /Sent for review/i.test(s_sh) && !(await p.$('[data-send-row]')), 'supplier: a row without times is outlined, nothing sent; hours sent for approval are listed as pending ' + JSON.stringify({bad, s_sh}));
  // The list holds summaries without rows; a tap on a batch reads its rows (supplierGetHours) into a window.
  {
    const listNoRows = supReplies.filter(x => x.action === 'supplierListHours').every(x => !/"entries"|"rows"|"inTime"/.test(x.text));
    await p.click('[data-testid="sent-hours"] .og-plate b');
    const shown = await waitFor(p, () => /09:00 – 13:00/.test((document.querySelector('[data-testid="sent-batch"]') || {}).innerText || ''), 10000);
    const got = supReplies.some(x => x.action === 'supplierGetHours' && /"09:00"/.test(x.text));
    ok(listNoRows && shown && got, 'supplier: the sent list has no rows; a tap opens the batch and only then reads its shifts ' + JSON.stringify({listNoRows, shown, got}));
    await p.keyboard.press('Escape');
    await waitFor(p, () => !document.querySelector('[data-testid="sent-batch"]'), 5000);
  }
  // The date of a row is picked with the Date Picker (a calendar in a popover).
  await p.click('[data-testid="send-hours"] button:has-text("Add shift")');
  await p.click('[data-send-row] [data-slot="date-picker"]');
  ok(await p.waitForSelector('[data-slot="calendar"], .rdp-root', {timeout: 5000}).then(() => true).catch(() => false), 'supplier: a shift\'s date is picked in the Date Picker');
  await p.keyboard.press('Escape'); await p.click('[data-send-row] button[aria-label="Remove"]');
  // My Workers: the edit form (React Hook Form + Zod) — the given name is required; a save goes through the supplier function.
  await tabTo('Workers');
  const plateOf = id => `[data-worker-id="${id}"]`;
  await p.click(plateOf('w1') + ' .og-plate b');
  await p.waitForSelector('[data-testid="worker-form"]');
  const s_ed = await p.evaluate(() => ({secs: [...document.querySelectorAll('[data-testid="worker-form"] [data-slot="accordion-trigger"]')].map(t => t.innerText.split('\n')[0].trim()).join(), kind: document.querySelector('[data-testid="window"]').dataset.kind}));
  await p.fill('[data-field="docGiven"]', ''); await p.click('[data-testid="worker-save"]');
  await p.waitForFunction(() => !!((document.querySelector('[data-testid="worker-form"] [data-slot="form-message"]') || {}).innerText || ''), null, {timeout: 5000}).catch(() => {});
  const req =await p.evaluate(() => (document.querySelector('[data-testid="worker-form"] [data-slot="form-message"]') || {}).innerText || '');
  await p.fill('[data-field="docGiven"]', 'Avi'); await p.fill('[data-field="phone"]', '0509');
  await p.click('[data-testid="worker-save"]');
  ok(await waitFor(p, () => !document.querySelector('[data-testid="worker-form"]') && /0509/.test((document.querySelector('[data-worker-id="w1"]') || {}).innerText || ''), 10000)
    && s_ed.secs === 'Person,Address' && s_ed.kind === 'dialog' && req === 'Name required' && supReplies.some(x => x.action === 'supplierUpdateWorker' && /"ok": ?true/.test(x.text)),
    'supplier: the worker form — section plates, the given name required, saved through the supplier function ' + JSON.stringify({s_ed, req}));
  // Lists: ⋮ (Edit, Delete); Delete → the Undo snack → the real delete only after 5 s; Select two → Delete.
  // the manager's one create button (owner, 2026-12-06): its main part scans, ▾ → Enter by hand opens the form
  const s_create = await p.evaluate(() => {
    const main = document.querySelector('[data-testid="supplier-portal"] [data-testid="workers-new"]');
    return {scan: !!main && main.classList.contains('og-new') && main.innerText.trim() === 'New worker',
      more: !!document.querySelector('[data-testid="supplier-portal"] [data-testid="workers-new-more"]')};
  });
  ok(s_create.scan && s_create.more, 'supplier: New worker scans, its ▾ menu enters a worker by hand ' + JSON.stringify(s_create));
  // A supplier scans its workers' visas as their passports (owner, 2026-12-17): New worker → a passport and its visa
  // (the AI mocked, every value made up) → the form from the passport (Maccabi for a foreign worker) → Save: the worker,
  // its scan pages, and the visa as its visa document (supplierScanVisa, no file link back) — its expiry in the bell.
  {
    const dayDmy = n => { const t = new Date(process.env.E2E_NOW || Date.now()); t.setDate(t.getDate() + n); return String(t.getDate()).padStart(2, '0') + '/' + String(t.getMonth() + 1).padStart(2, '0') + '/' + t.getFullYear(); };
    const until = dayDmy(20), sAi = [];
    await p.route(/cloudfunctions\.net\/ai_read$/, async r => {
      if (r.request().method() === 'OPTIONS') return r.fulfill({status:204, headers:CORS});
      const body = JSON.parse(r.request().postData() || '{}'), json = o => r.fulfill({status:200, contentType:'application/json', headers:CORS, body: JSON.stringify(o)});
      sAi.push(body.action);
      if (body.action === 'aiReadDoc') return json({ok: true, parsed: {type: 'passport', given: 'SUPVISA', surname: 'PERSON', passportNo: '55512345', dob: '03/04/1990', sex: 'M', expiry: '01/02/2031', mrzName: 'PERSON<<SUPVISA<<<<<<<<<<<<<<<<<<<<<<<<', mrzLine2: '55512345<0ERI9004031M3102013<<<<<<<<<<<<<<04'}});
      if (body.action === 'aiReadVisa') return json({ok: true, parsed: {type: 'visa', given: 'SUPVISA', surname: 'PERSON', passportNo: '555/12345', validUntil: until, workAllowed: true}});
      if (body.action === 'aiDetectAlign') return json({ok: true, align: {kind: 'passport', rotate: 0}});
      if (body.action === 'aiVerifyFields') return json({ok: true, values: {}});
      return json({ok: true, found: {}});
    });
    await p.route(/cloudfunctions\.net\/scan_feedback$/, async r => {
      if (r.request().method() === 'OPTIONS') return r.fulfill({status:204, headers:CORS});
      return r.fulfill({status:200, contentType:'application/json', headers:CORS, body: JSON.stringify({ok: true, doctypeMode: 'off', dirs: {}})});
    });
    await p.click('[data-testid="supplier-portal"] [data-testid="workers-new"]');
    const sv = await p.evaluate(async ([a, b2]) => {
      const r = {};
      await T.until(() => window.ManagerScan && document.querySelector('[data-testid="scanner"] [data-testid="scan-status"]'), 15000);
      const H = await ManagerScan.hooks();
      const thumbs = () => [...document.querySelectorAll('[data-testid="scan-thumb"]')];
      await T.tick(500);
      for (const t of thumbs()) { await T.openThumb(t); await T.until(() => document.querySelector('[data-testid="page-view"]'), 3000);
        const del = document.querySelector('[data-testid="page-view"] [data-testid="page-delete"]'); if (del) del.click();
        await T.until(() => !document.querySelector('[data-testid="page-view"]'), 3000); }
      await H.inject({pics: [a, b2].map(b64 => ({b64}))});
      await T.until(() => document.querySelectorAll('[data-testid="scan-thumb"][data-kind]').length === 2, 15000);
      await T.openThumb(thumbs()[1]); await T.until(() => document.querySelector('[data-testid="page-view"]'), 3000);
      const chip = () => document.querySelector('[data-testid="kind-chip"][data-kind="visa"]') || {dataset: {}};
      r.chip = !!document.querySelector('[data-testid="kind-chip"][data-kind="visa"]');
      if (chip().dataset.state !== 'on') chip().click();
      await T.until(() => chip().dataset.state === 'on', 3000);
      document.querySelector('[data-testid="page-view"]').click(); await T.until(() => !document.querySelector('[data-testid="page-view"]'), 3000);
      r.kinds = thumbs().map(e => e.dataset.kind).join();
      document.querySelector('[data-testid="scan-done"]').click();
      await T.until(() => !!document.querySelector('[data-testid="worker-form"]'), 20000);
      const val = f => (document.querySelector('[data-testid="worker-form"] [data-field="' + f + '"]') || {}).value;
      r.form = [val('docGiven'), val('docSurname'), val('docId'), (document.querySelector('[data-testid="worker-form"] [data-field="healthFund"]') || {dataset: {}}).dataset.value].join('|');
      return r;
    }, [JPG, JPG2]);
    const nVisa = () => supReplies.filter(x => x.action === 'supplierScanVisa').length;
    await p.click('[data-testid="worker-save"]');
    for (let i = 0; i < 100 && !nVisa(); i++) await sleep(150);
    sv.saved = supReplies.filter(x => x.action === 'supplierScanVisa').map(x => x.text).join();
    sv.pages = supReplies.filter(x => x.action === 'supplierScanPage').length;
    sv.add = JSON.parse((supReplies.filter(x => x.action === 'supplierAddWorker').pop() || {text: '{}'}).text);
    const sid = (sv.add.worker || {}).id || '';
    await p.reload(); await waitFor(p, supReady, 15000);
    const sw = (sched().workers || []).find(w => w.id === sid) || {};
    sv.docs = JSON.stringify(sw.docs || []); sv.fund = sw.healthFund; sv.type = sw.docType;
    // the bell: the visa expiring (its expiry the valid-until date), as dates only
    await waitFor(p, () => !!document.querySelector('[data-testid=shell-bell]'), 5000);
    await p.click('[data-testid=shell-bell]');
    await waitFor(p, () => [...document.querySelectorAll('#bellPanel .og-ni')].some(x => /SUPVISA/.test(x.textContent)), 5000);
    sv.bell = await p.evaluate(() => [...document.querySelectorAll('#bellPanel .og-ni')].map(x => x.textContent.replace(/\s+/g, ' ')).filter(t => /SUPVISA/.test(t)));
    await p.keyboard.press('Escape');
    const isoUntil = until.split('/').reverse().join('-');
    ok(sv.chip && sv.kinds === 'passport,visa' && sv.form === 'SUPVISA|PERSON|55512345|Maccabi' && /^\{"ok": ?true\}$/.test(sv.saved) && sv.pages === 1
      && sw.docs && sw.docs.length === 1 && sw.docs[0].type === 'visa' && sw.docs[0].expiry === isoUntil && Object.keys(sw.docs[0]).sort().join() === 'expiry,type,uploadedAt'
      && sv.fund === 'Maccabi' && sv.type === 'passport' && sAi.includes('aiReadVisa') && sv.bell.some(t => /Visa/.test(t)),
      'supplier scans a visa: the Visa kind shown, the visa read, the passport its form (Maccabi), the visa its worker\'s visa document (dates only to the supplier), in its bell ' + JSON.stringify(sv));
    // the worker made here goes (straight to the function, outside the page's counts)
    if (sid) await fetch(FN_URL + '/supplier', {method: 'POST', body: JSON.stringify({action: 'supplierDeleteWorker', workerId: sid}), headers: {Authorization: supAuth}});
    await p.unroute(/cloudfunctions\.net\/ai_read$/); await p.unroute(/cloudfunctions\.net\/scan_feedback$/);
    await p.reload(); await waitFor(p, supReady, 15000); await tabTo('Workers');
  }
  // A supplier rescans its own worker (owner, 2026-12-17): the edit form's Rescan → the same scanner and scan process
  // (the AI mocked, every value made up) → the read fields fill the form, the visa's different passport number replacing
  // the worker's, framed "check it" → Save: the fields through the supplier function, the scan's pages in place of the
  // stored scan (supplierScanPage rescan + supplierScanCommit), the visa replacing the older one; the scan's training
  // data sent under the supplier's own login (scan_feedback, here mocked: its requests are read). Another supplier's
  // worker is refused at every write.
  {
    const S = body => fetch(FN_URL + '/supplier', {method: 'POST', body: JSON.stringify(body), headers: {Authorization: supAuth}}).then(r => r.json());
    const dayDmy = n => { const t = new Date(process.env.E2E_NOW || Date.now()); t.setDate(t.getDate() + n); return String(t.getDate()).padStart(2, '0') + '/' + String(t.getMonth() + 1).padStart(2, '0') + '/' + t.getFullYear(); };
    const until = dayDmy(25), pdf = Buffer.from('%PDF-1.4 made-up older visa').toString('base64');
    const rid = ((await S({action: 'supplierAddWorker', worker: {docGiven: 'Rescan', docSurname: 'Guy', docType: 'passport', docId: '55512345'}})).worker || {}).id || '';
    const rs = {older: await S({action: 'supplierScanVisa', workerId: rid, b64: pdf, expiry: '2027-01-01'})};
    // another supplier's worker (w2) and another firm's (w9): refused, nothing written
    rs.foreign = [];
    for (const wid of ['w2', 'w9']) {
      rs.foreign.push((await S({action: 'supplierScanPage', workerId: wid, batch: Date.now(), index: 0, kind: 'passport', primary: true, rescan: true, b64: JPG})).error,
        (await S({action: 'supplierScanCommit', workerId: wid, batch: Date.now(), count: 1, primary: true})).error,
        (await S({action: 'supplierScanVisa', workerId: wid, b64: pdf})).error,
        (await S({action: 'supplierUpdateWorker', workerId: wid, worker: {docId: '1'}})).error);
    }
    const fbReq = [];
    await p.route(/cloudfunctions\.net\/ai_read$/, async r => {
      if (r.request().method() === 'OPTIONS') return r.fulfill({status:204, headers:CORS});
      const body = JSON.parse(r.request().postData() || '{}'), json = o => r.fulfill({status:200, contentType:'application/json', headers:CORS, body: JSON.stringify(o)});
      if (body.action === 'aiReadDoc') return json({ok: true, parsed: {type: 'passport', given: 'SUPVISA', surname: 'PERSON', passportNo: '55512345', dob: '03/04/1990', sex: 'M', expiry: '01/02/2031', mrzName: 'PERSON<<SUPVISA<<<<<<<<<<<<<<<<<<<<<<<<', mrzLine2: '55512345<0ERI9004031M3102013<<<<<<<<<<<<<<04'}});
      if (body.action === 'aiReadVisa') return json({ok: true, parsed: {type: 'visa', given: 'SUPVISA', surname: 'PERSON', passportNo: '777/65432', validUntil: until, workAllowed: true}});
      if (body.action === 'aiDetectAlign') return json({ok: true, align: {kind: 'passport', rotate: 0}});
      if (body.action === 'aiVerifyFields') return json({ok: true, values: {}});
      return json({ok: true, found: {}});
    });
    await p.route(/cloudfunctions\.net\/scan_feedback$/, async r => {
      if (r.request().method() === 'OPTIONS') return r.fulfill({status:204, headers:CORS});
      fbReq.push({auth: /^Bearer ./.test(r.request().headers().authorization || ''), body: JSON.parse(r.request().postData() || '{}')});
      return r.fulfill({status:200, contentType:'application/json', headers:CORS, body: JSON.stringify({ok: true, doctypeMode: 'off', dirs: {}})});
    });
    await p.reload(); await waitFor(p, supReady, 15000); await tabTo('Workers');
    await p.click(plateOf(rid) + ' .og-plate b');
    await p.waitForSelector('[data-testid="worker-form"] [data-testid="worker-rescan"]');
    await p.click('[data-testid="worker-rescan"]');
    Object.assign(rs, await p.evaluate(async ([a, b2]) => {
      const r = {};
      await T.until(() => window.ManagerScan && document.querySelector('[data-testid="scanner"] [data-testid="scan-status"]'), 15000);
      const H = await ManagerScan.hooks();
      const thumbs = () => [...document.querySelectorAll('[data-testid="scan-thumb"]')];
      await T.tick(500);
      for (const t of thumbs()) { await T.openThumb(t); await T.until(() => document.querySelector('[data-testid="page-view"]'), 3000);
        const del = document.querySelector('[data-testid="page-view"] [data-testid="page-delete"]'); if (del) del.click();
        await T.until(() => !document.querySelector('[data-testid="page-view"]'), 3000); }
      await H.inject({pics: [a, b2].map(b64 => ({b64}))});
      await T.until(() => document.querySelectorAll('[data-testid="scan-thumb"][data-kind]').length === 2, 15000);
      await T.openThumb(thumbs()[1]); await T.until(() => document.querySelector('[data-testid="page-view"]'), 3000);
      const chip = () => document.querySelector('[data-testid="kind-chip"][data-kind="visa"]') || {dataset: {}};
      if (chip().dataset.state !== 'on') chip().click();
      await T.until(() => chip().dataset.state === 'on', 3000);
      document.querySelector('[data-testid="page-view"]').click(); await T.until(() => !document.querySelector('[data-testid="page-view"]'), 3000);
      document.querySelector('[data-testid="scan-done"]').click();
      const val = f => (document.querySelector('[data-testid="worker-form"] [data-field="' + f + '"]') || {}).value;
      await T.until(() => !document.querySelector('[data-testid="scanner"] [data-testid="scan-status"]') && val('docGiven') === 'SUPVISA', 20000);
      r.form = [val('docGiven'), val('docSurname'), val('docId'), val('docDob')].join('|');
      r.check = [...document.querySelectorAll('[data-testid="worker-form"] [data-testid="scan-hint"]')].map(e => e.dataset.for).join();
      return r;
    }, [JPG, JPG2]));
    const replies = a => supReplies.filter(x => x.action === a);
    const n0 = {upd: replies('supplierUpdateWorker').length, visa: replies('supplierScanVisa').length, pages: replies('supplierScanPage').length};
    await p.click('[data-testid="worker-save"]');
    for (let i = 0; i < 120 && (replies('supplierScanVisa').length === n0.visa || !fbReq.some(x => x.body.action === 'document')); i++) await sleep(150);
    rs.update = (replies('supplierUpdateWorker').slice(n0.upd).pop() || {}).text || '';
    rs.pages = replies('supplierScanPage').slice(n0.pages).filter(x => /"ok": ?true/.test(x.text)).length;
    rs.commit = (replies('supplierScanCommit').pop() || {}).text || '';
    rs.visa = (replies('supplierScanVisa').pop() || {}).text || '';
    const docReq = (fbReq.filter(x => x.body.action === 'document').pop() || {body: {}});
    rs.training = {document: docReq.body.workerId === rid && (docReq.body.pages || []).length >= 1 && docReq.body.saved && docReq.body.saved.docId === '777/65432',
      auth: fbReq.length > 0 && fbReq.every(x => x.auth), actions: [...new Set(fbReq.map(x => x.body.action))].sort().join()};
    await p.reload(); await waitFor(p, supReady, 15000);
    const sw = (sched().workers || []).find(w => w.id === rid) || {};
    rs.after = {docId: sw.docId, docType: sw.docType, name: sw.name, docs: sw.docs, files: /\/pages\/|\/docs\/|fileId/.test(JSON.stringify(sw))};
    const isoUntil = until.split('/').reverse().join('-');
    ok(rid && /^\{"ok": ?true\}$/.test(JSON.stringify(rs.older).replace(/\s/g, '')) && rs.foreign.every(e => e === 'Worker not found')
      && rs.form === 'SUPVISA|PERSON|777/65432|03/04/1990' && rs.check.split(',').includes('docId')
      && /"ok": ?true/.test(rs.update) && rs.pages === 1 && /^\{"ok": ?true\}$/.test(rs.commit) && /^\{"ok": ?true\}$/.test(rs.visa)
      && rs.after.docId === '777/65432' && rs.after.docType === 'passport' && rs.after.name === 'SUPVISA PERSON' && !rs.after.files
      && (rs.after.docs || []).length === 1 && rs.after.docs[0].type === 'visa' && rs.after.docs[0].expiry === isoUntil
      && rs.training.document && rs.training.auth && rs.training.actions.includes('document'),
      'supplier rescans its own worker: the scan fills the form (the visa\'s passport number framed "check it"), saved through the supplier function, the pages replace the stored scan, the newer visa replaces the older one, the training data sent under its own login; another supplier\'s or firm\'s worker refused ' + JSON.stringify(rs));
    if (rid) await S({action: 'supplierDeleteWorker', workerId: rid});
    await p.unroute(/cloudfunctions\.net\/ai_read$/); await p.unroute(/cloudfunctions\.net\/scan_feedback$/);
    await p.reload(); await waitFor(p, supReady, 15000); await tabTo('Workers');
  }
  const addWorker = async n => {
    await p.click('[data-testid="workers-new-more"]'); await p.click('[data-testid="workers-new-hand"]'); await p.waitForSelector('[data-testid="worker-form"]');
    await p.fill('[data-field="docGiven"]', n); await p.fill('[data-field="docSurname"]', 'Temp'); await p.click('[data-testid="worker-save"]');
    await p.waitForFunction(n => !document.querySelector('[data-testid="worker-form"]') && [...document.querySelectorAll('[data-worker-id]')].some(e => e.innerText.includes(n + ' Temp')), n, {timeout: 10000}).catch(() => {});
  };
  for (const n of ['Tmpa', 'Tmpb', 'Tmpc']) await addWorker(n);
  const idOf = n => p.evaluate(n => { const e = [...document.querySelectorAll('[data-worker-id]')].find(e => e.innerText.includes(n + ' Temp')); return e ? e.dataset.workerId : ''; }, n);
  const [wt1, wt2, wt3] = [await idOf('Tmpa'), await idOf('Tmpb'), await idOf('Tmpc')];
  const nb = await p.evaluate(id => !!document.querySelector(`[data-worker-id="${id}"] [data-testid="new-badge"]`), wt1);
  // the three saves' "Saved" toasts stand at the bottom centre, over the Undo snack's button: they go first (their
  // own few seconds), so the snack's 5 s are not spent behind them
  // (the pointer off the toasts: a toast under it waits — sonner pauses its time while hovered)
  await p.mouse.move(2, 2);
  const toastsGone = await p.waitForFunction(() => !document.querySelector('[data-sonner-toast]'), null, {timeout: 15000}).then(() => true, () => false);
  await p.click(plateOf(wt1) + ' button[aria-label="Actions"]'); await p.waitForSelector('[role="menuitem"]');
  const spl = {menu: await p.evaluate(() => [...document.querySelectorAll('[role="menuitem"]')].map(m => m.innerText.trim()).join()), nb, toastsGone,
    ...(toastsGone ? {} : {toastsLeft: await p.evaluate(() => [...document.querySelectorAll('[data-sonner-toast]')].map(t => t.innerText.replace(/\s+/g, ' ')))})};
  await p.click('[role="menuitem"]:has-text("Delete")');
  await p.waitForFunction(id => !document.querySelector(`[data-worker-id="${id}"]`) && !!document.querySelector('[data-testid="undo-snack"]'), wt1, {timeout: 5000}).catch(() => {});
  spl.noWindow =!(await p.$('[data-testid="window"]'));
  spl.gone = !(await p.$(plateOf(wt1))); spl.snack = await p.evaluate(() => (document.querySelector('[data-testid="undo-snack"]') || {}).innerText || '');
  await p.click('[data-testid="undo-snack"] .og-snack-u');
  await p.waitForSelector(plateOf(wt1), {timeout: 5000}).catch(() => {});
  spl.back =!!(await p.$(plateOf(wt1)));
  // negative: the snack's 5 s run out on the page's clock, then nothing within 600 ms — Undo took the delete back
  await p.clock.fastForward(5100); await sleep(600);
  spl.noDelete = !supReplies.some(x => x.action === 'supplierDeleteWorker');
  ok(spl.menu === 'Edit,Delete' && spl.nb && spl.toastsGone && spl.noWindow && spl.gone && /Tmpa Temp deleted/.test(spl.snack) && spl.back && spl.noDelete, 'supplier lists: a NEW badge; ⋮ Edit / Delete; Delete (no window opens) → Undo snack; Undo keeps the worker ' + JSON.stringify(spl));
  await p.click('[data-testid="workers"] button:has-text("Select")');
  await p.click(plateOf(wt2) + ' .og-plate b'); await p.click(plateOf(wt3) + ' .og-plate b');
  const s_sel = {count: await p.evaluate(() => document.querySelector('[data-testid="select-bar"] b').innerText.trim()), noEditor: !(await p.$('[data-testid="worker-form"]'))};
  await p.click('[data-testid="select-bar"] button:has-text("Delete")');
  await p.waitForFunction(() => !document.querySelector('[data-testid="select-bar"]') && !!document.querySelector('[data-testid="undo-snack"]'), null, {timeout: 5000}).catch(() => {});
  s_sel.barGone = !(await p.$('[data-testid="select-bar"]')); s_sel.snack = await p.evaluate(() => (document.querySelector('[data-testid="undo-snack"]') || {}).innerText || '');
  s_sel.notYet = supReplies.filter(x => x.action === 'supplierDeleteWorker').length === 0;
  await p.clock.fastForward(5100);
  for (let i = 0; i < 100 && supReplies.filter(x => x.action === 'supplierDeleteWorker').length < 2; i++) await sleep(150);
  await p.reload(); await waitFor(p, supReady, 15000); await tabTo('Workers');
  s_sel.deleted = !(await p.$(plateOf(wt2))) && !(await p.$(plateOf(wt3))) && !!(await p.$(plateOf(wt1)));
  ok(s_sel.count === '2 selected' && s_sel.noEditor && s_sel.barGone && /2 workers deleted/.test(s_sel.snack) && s_sel.notYet && s_sel.deleted, 'supplier lists: Select two, Delete → Undo snack, deleted on the server only after 5 s ' + JSON.stringify(s_sel));
  await p.click(plateOf(wt1) + ' button[aria-label="Actions"]'); await p.click('[role="menuitem"]:has-text("Delete")');
  await p.waitForSelector('[data-testid="undo-snack"]');
  await p.clock.fastForward(5100); for (let i = 0; i < 100 && supReplies.filter(x => x.action === 'supplierDeleteWorker').length < 3; i++) await sleep(150);
  // Hours approval tab (hours ticks hours, approve, export): only its own workers; no dispute / fix; the month approved at once.
  await tabTo('Hours');
  const hrvReadyS = () => !!document.querySelector('[data-testid="hours-review"][data-ready="1"]') && document.querySelectorAll('[data-day-key]').length >= 1;
  ok(await waitFor(p, hrvReadyS, 15000), 'supplier: the hours review loads');
  const sKey = await p.evaluate(() => [...document.querySelectorAll('[data-day-key]')].map(d => d.dataset.dayKey).find(k => k.startsWith('w1|')));
  await p.click(`[data-day-key="${sKey}"] button[aria-label="Actions"]`); await p.waitForSelector('[role="menuitem"]');
  const s_sr = {acts: await p.evaluate(() => [...document.querySelectorAll('[role="menuitem"]')].map(m => m.innerText.trim()).join()),
    names: await p.evaluate(() => [...document.querySelectorAll('[data-testid="hours-review"] [data-slot="section"] .og-label > span:first-child')].map(b => b.textContent).join())};
  await p.keyboard.press('Escape');
  await p.waitForFunction(() => !document.querySelector('[role="menuitem"]'), null, {timeout: 5000}).catch(() => {});
  await p.click('[data-testid="approve-month"]'); await p.click('[data-testid="approve-month-ok"]');
  await waitFor(p, () => /Every day approved/.test((document.querySelector('[data-testid="hours-status"]') || {}).innerText || ''), 10000);
  s_sr.status = await p.evaluate(() => document.querySelector('[data-testid="hours-status"]').innerText);
  ok(s_sr.names === 'Avi Cohen' && s_sr.acts === 'Approve this day' && /Every day approved/.test(s_sr.status), 'supplier: reviews only its own workers, no dispute / fix without those ticks, approves the month ' + JSON.stringify(s_sr));
  // The language: English by default; the header Language button switches the portal to Hebrew; a reload keeps it.
  await tabTo('Commission');
  const nLoadsS = supReplies.filter(x => x.action === 'loadSchedule').length;
  await p.click('header [data-testid="lang-btn"]'); await p.click('[data-testid="lang-list"] .lang-li:has-text("עברית")');
  const sl = {he: await waitFor(p, () => document.documentElement.lang === 'he' && localStorage.getItem('uiLang') === 'he', 10000)};
  // the page is redrawn in the new language: wait for its tabs to be back before reading them
  const heCom = await p.evaluate(() => I18N['Commission']);
  await p.waitForFunction(h => ([...document.querySelectorAll('[data-testid="shell-menu"] button')].map(b => b.innerText.trim())[2] || '') === h, heCom, {timeout: 5000}).catch(() => {});
  sl.tab = await p.evaluate(() => [...document.querySelectorAll('[data-testid="shell-menu"] button')].map(b => b.innerText.trim())[2]); sl.want = heCom;
  sl.stayed = await p.evaluate(() => document.querySelector('[data-testid="supplier-portal"]').dataset.tab); sl.loads = supReplies.filter(x => x.action === 'loadSchedule').length - nLoadsS;
  ok(sl.he && sl.tab === sl.want && sl.stayed === 'hours' && sl.loads === 0, 'supplier: the header Language button switches the portal to Hebrew in place — the tab and the data stay ' + JSON.stringify(sl));
  await p.reload();
  ok(await waitFor(p, () => document.documentElement.lang === 'he' && [...document.querySelectorAll('[data-testid="shell-menu"] button')].map(b => b.innerText.trim())[0] === I18N['Today'], 15000), 'supplier: a reopened app keeps the chosen language');
  await p.click('header [data-testid="lang-btn"]'); await p.click('[data-testid="lang-list"] .lang-li:has-text("English")');
  await waitFor(p, () => document.documentElement.lang === 'en', 10000);
  // The theme: the switch beside the bell, in the portal too (owner, 2026-12-10); Light and back to Dark.
  await p.click('header [data-testid="header-theme"] [data-testid="theme-light"]');
  const stl = await p.evaluate(() => ({look: document.documentElement.dataset.theme, stored: localStorage.getItem('uiTheme')}));
  await p.reload();
  stl.kept = await waitFor(p, () => document.documentElement.dataset.theme === 'light' && !!document.querySelector('[data-testid="supplier-portal"]'), 15000);
  await p.click('header [data-testid="header-theme"] [data-testid="theme-dark"]');
  stl.dark = await p.evaluate(() => document.documentElement.dataset.theme === 'dark' && localStorage.getItem('uiTheme') === 'dark');
  ok(stl.look === 'light' && stl.stored === 'light' && stl.kept && stl.dark, 'supplier: the account menu\'s theme switch turns the light theme on (kept after a reload) and back to Dark ' + JSON.stringify(stl));
  // A phone: the bottom bar; the pay table becomes plates; the worker window opens from the bottom.
  await p.setViewportSize({width: 390, height: 844});
  await p.waitForSelector('nav.og-bar button:has-text("Commission")', {timeout: 5000}).catch(() => {});
  await p.click('nav.og-bar button:has-text("Commission")').catch(() => {});
  await p.waitForFunction(() => !!document.querySelector('[data-testid="pay-table"] [data-slot="data-table"][data-kind="cards"]') && !!document.querySelector('[data-pay-row="w1"]'), null, {timeout: 5000}).catch(() => {});
  const s_ph = {cards: await p.evaluate(() => !!document.querySelector('[data-testid="pay-table"] [data-slot="data-table"][data-kind="cards"]')),
    plate: await p.evaluate(() => ((document.querySelector('[data-pay-row="w1"]') || {}).innerText || '').replace(/\s+/g, ' '))};
  await p.click('nav.og-bar button:has-text("Workers")').catch(() => {});
  await p.waitForSelector(plateOf('w1') + ' .og-plate b', {timeout: 5000}).catch(() => {});
  await p.click(plateOf('w1') + ' .og-plate b'); await p.waitForSelector('[data-testid="worker-form"]');
  s_ph.sheet = await p.evaluate(() => document.querySelector('[data-testid="window"]').dataset.kind);
  await p.screenshot({path: SP + '/supplier-portal-phone.png'}).catch(()=>{});
  await p.keyboard.press('Escape');
  await p.waitForFunction(() => !document.querySelector('[data-testid="worker-form"]'), null, {timeout: 5000}).catch(() => {});
  await p.setViewportSize({width: 1280, height: 720});
  ok(s_ph.cards && /Avi Cohen 8\.0h · 1 day · ₪50\/h · Pay ₪400 ₪40/.test(s_ph.plate) && s_ph.sheet === 'sheet', 'supplier portal: on a phone the pay table is plates and a window opens from the bottom ' + JSON.stringify(s_ph));
  // A punch log that fails to load is the Retry state, never "no punches" (₪0 pay, false No punch alerts — perf review portals-6).
  supPlFail = true;
  await p.reload();
  const spf = {retry: await waitFor(p, () => /Could not load/.test(document.body.innerText) && [...document.querySelectorAll('button')].some(b => b.textContent === 'Retry'), 15000)};
  supPlFail = false;
  await p.click('button:has-text("Retry")');
  spf.back = await waitFor(p, () => !!document.querySelector('[data-testid="supplier-portal"][data-ready="1"]') && !/Could not load/.test(document.body.innerText), 15000);
  ok(spf.retry && spf.back, 'supplier: a failed punch log shows Retry (not an empty portal), and Retry loads it ' + JSON.stringify(spf));
  // The account menu: the name, "Supplier", Sign out.
  await p.click('[data-testid="account-btn"]'); await p.waitForSelector('[data-testid="account-menu"]');
  const am = await p.evaluate(() => document.querySelector('[data-testid="account-menu"]').innerText);
  ok(/sup1/.test(am) && /supplier/i.test(am) && /Sign out/.test(am), 'supplier: the account menu holds the name and Sign out ' + JSON.stringify(am));
  await p.click('[role="menuitem"]:has-text("Sign out")');
  ok(await waitFor(p, () => /schedule-manager/.test(location.pathname) && document.getElementById('loginScreen').style.display !== 'none' && !localStorage.getItem('supplierPortal_session') && !localStorage.getItem('schedMgr_session'), 15000), 'supplier: Sign out opens the one login page');
  ok(p.errs.length === 0, 'supplier: no page errors ' + p.errs.join(' | '));
  await ctx.close();

  // ── Client portal (client1 → client c2: Avi's shift yesterday) — its Hours tab inside the manager app (/client sends there) with the hours review (src/hours-review/) ──
  ctx = await newCtx(); p = await page(ctx);
  const hoursReplies = [];
  p.on('response', async r => { if (/cloudfunctions\.net\/hours$/.test(r.url()) && r.request().method() === 'POST') { try { hoursReplies.push(await r.text()); } catch (e) {} } });
  await login(p, BASE + 'client-portal.html', 'client1', 'client-pass-1');
  const hrvReady = () => !!document.querySelector('[data-testid="hours-review"][data-ready="1"]') && document.querySelectorAll('[data-day-key]').length >= 1;
  ok(await waitFor(p, hrvReady, 15000), 'client: sees its workers\' shifts of the month');
  // The helpers below read the React page through its DOM: a day plate by its worker|day key and state.
  const dayOf = key => `[data-day-key="${key}"]`;
  const stateOf = key => p.evaluate(k => { const d = document.querySelector(`[data-day-key="${k}"]`); return d ? d.dataset.state : 'none'; }, key);
  const waitState = async (key, st) => { for (let i = 0; i < 60 && (await stateOf(key)) !== st; i++) await sleep(150); return stateOf(key); };
  const menuOf = async key => { await p.click(dayOf(key) + ' button[aria-label="Actions"]'); await p.waitForSelector('[role="menuitem"]'); return p.evaluate(() => [...document.querySelectorAll('[role="menuitem"]')].map(m => m.innerText.trim())); };
  // the menu closed / the window gone before the next step, not a fixed pause
  const pick = async label => { await p.click(`[role="menuitem"]:has-text("${label}")`);
    await p.waitForFunction(() => !document.querySelector('[role="menuitem"]'), null, {timeout: 5000}).catch(() => {}); };
  const tapOutside = async () => { await p.mouse.click(8, 400);
    await p.waitForFunction(() => !document.querySelector('[data-testid="window"]'), null, {timeout: 5000}).catch(() => {}); };
  const cp = await p.evaluate(() => ({text: document.querySelector('[data-testid="client-portal"]').innerText, workers: [...document.querySelectorAll('[data-slot="section"] .og-label > span:first-child')].map(b => b.textContent),
    inApp: /schedule-manager/.test(location.pathname), workersLoaded: typeof workers === 'undefined' ? -1 : workers.length,
    tabs: [...document.querySelectorAll('[data-testid="shell-menu"] button')].map(b => b.innerText.trim()).join(), plate: !!document.querySelector('[data-day-key] .og-plate')}));
  const avi = await p.evaluate(() => [...document.querySelectorAll('[data-day-key]')].map(d => d.dataset.dayKey).find(k => k.startsWith('w1|')));
  const acts = await menuOf(avi); await p.keyboard.press('Escape');
  await p.waitForFunction(() => !document.querySelector('[role="menuitem"]'), null, {timeout: 5000}).catch(() => {});
  ok(cp.workers.includes('Avi Cohen') && acts.join() === 'Approve this day,Dispute this day,Propose a fix' && hoursReplies.length >= 1 && !/₪|Agency|hourlyRate|billRate|gpsAccuracy|"dist"|tok-|supplier|docUrl|docFileId|sigFileId|scanPages|\/form101\/|\/signature\/|0501/i.test(cp.text + hoursReplies.join('')),
    'client: only hours of its workers, per-day approve / dispute / fix under ⋮ — no money, supplier, GPS, files or tokens ' + JSON.stringify({workers: cp.workers, acts, replies: hoursReplies.length}));
  ok(cp.inApp && cp.workersLoaded === 0 && cp.tabs === 'Hours' && /Site B/.test(cp.text) && cp.plate, 'client: in the manager app with one tab, Hours (its client named on top), no firm data, days as plates ' + JSON.stringify({inApp: cp.inApp, w: cp.workersLoaded, tabs: cp.tabs, plate: cp.plate}));
  // A quick month switch: an older month's answer that comes while the newer month still loads neither ends its
  // loading (an empty screen) nor shows its data — only the latest load applies (HoursReview.tsx, reload()).
  {
    const cur = await p.evaluate(() => document.querySelector('[data-testid="hours-review"]').dataset.month);
    const back = n => { const [y, m] = cur.split('-').map(Number), d = new Date(y, m - 1 - n, 1); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0'); };
    const m1 = back(1), m2 = back(2), delays = {[m1]: 1200, [m2]: 4000};
    const slowLoad = async r => { let b = {}; try { b = JSON.parse(r.request().postData() || '{}'); } catch (e) {}
      if (b.action === 'load' && delays[b.month]) await sleep(delays[b.month]);
      return r.fallback().catch(() => {}); };
    await p.route(/cloudfunctions\.net\/hours$/, slowLoad);
    const prev = '[data-testid="hours-review"] button[aria-label="Previous month"]';
    const hrvState = () => p.evaluate(() => { const h = document.querySelector('[data-testid="hours-review"]');
      return {month: h.dataset.month, ready: h.dataset.ready, loading: /Loading…/.test(h.innerText), avi: !!document.querySelector('[data-day-key^="w1|"]')}; });
    await p.click(prev); await p.click(prev);
    await sleep(2400); // the first month's answer is in, the second's still delayed
    const mid = await hrvState();
    await p.evaluate(m => { window.__hrvWant = m; }, m2);
    ok(await waitFor(p, () => { const h = document.querySelector('[data-testid="hours-review"]'); return h.dataset.month === window.__hrvWant && h.dataset.ready === '1'; }, 15000), 'hours review: the second month loads after a quick switch');
    const end = await hrvState();
    await p.unroute(/cloudfunctions\.net\/hours$/, slowLoad);
    ok(mid.month === m2 && mid.ready === '0' && mid.loading && !mid.avi && end.month === m2 && end.ready === '1' && !end.avi,
      'hours review: a quick month switch keeps loading the newer month — the older month\'s answer neither empties the screen nor shows ' + JSON.stringify({mid, end, m2}));
    const next = '[data-testid="hours-review"] button[aria-label="Next month"]';
    await p.click(next); await p.click(next);
    await p.evaluate(m => { window.__hrvWant = m; }, cur);
    ok(await waitFor(p, () => { const h = document.querySelector('[data-testid="hours-review"]'); return h.dataset.month === window.__hrvWant && h.dataset.ready === '1' && !!document.querySelector('[data-day-key^="w1|"]'); }, 15000),
      'hours review: back on this month, its days are shown again');
  }
  // Select mode: Select shows the tick boxes, a tap ticks a day, the glass bar approves the ticked days.
  await p.click('[data-testid="hours-review"] button:has-text("Select")');
  await p.click(dayOf(avi) + ' .og-plate b');
  const sb = await p.evaluate(() => ({bar: (document.querySelector('[data-testid="select-bar"]') || {}).innerText || '', box: !!document.querySelector('[data-day-key] .og-box'), kb: !!document.querySelector('[data-day-key] button[aria-label="Actions"]')}));
  await p.click('[data-testid="approve-selected"]');
  const ca = {st: await waitState(avi, 'approved'), status: await p.evaluate(() => document.querySelector('[data-testid="hours-status"]').innerText), sel: sb,
    barGone: await p.evaluate(() => !document.querySelector('[data-testid="select-bar"]'))};
  ok(ca.st === 'approved' && /approved/i.test(ca.status) && /1 selected/.test(sb.bar) && sb.box && !sb.kb && ca.barGone, 'client: Select → tick a day → Approve approves it ' + JSON.stringify(ca));
  // The owner sees it in Accounting → Hours approvals (This Month), not changed (the same lines).
  const octx = await newCtx(); const q = await page(octx);
  await login(q, BASE + 'schedule-manager.html', 'owner1', 'owner-pass-1');
  await waitFor(q, () => typeof workers !== 'undefined' && workers.length === 2);
  // Admin → Archive is the super-admin's alone: no tab, no tile for a firm's owner, and the function refuses its token.
  const noArc = await q.evaluate(async () => {
    // the Admin tab's tiles drawn (the owner has some), so the archive tile's absence below is read on a drawn tab
    switchTab('admin'); switchAdminPane(null); await T.until(() => document.querySelector('#adminRoot [data-testid="admin-tile"]'), 5000);
    const tok =await (await loadFirestoreBackend()).idToken();
    const r = await fetch('https://europe-west3-schedule-odinson.cloudfunctions.net/archive', {method: 'POST', headers: {'Content-Type': 'application/json', Authorization: 'Bearer ' + tok}, body: JSON.stringify({action: 'list'})});
    return {tab: !!document.querySelector('#adminTabs [data-k="archive"]'), tile: !!document.querySelector('#adminRoot [data-testid="admin-tile"][data-k="archive"]'),
      status: r.status, error: (await r.json()).error, opened: (switchAdminPane('archive'), __adminPane)};
  });
  ok(!noArc.tab && !noArc.tile && noArc.status === 403 && noArc.error === 'Not enough rights' && noArc.opened === null,
    'Admin → Archive: a firm\'s owner gets no tab or tile, and the archive function answers "Not enough rights" ' + JSON.stringify(noArc));
  // Accounting → Approvals (React): opening the tab reads the month's documents afresh.
  const appr = async (until) => q.evaluate(async until => { switchTab('dashboard'); switchTab('accounting'); await ManagerBridge.setPeriod('month'); setAccTab('approvals');
    const t = () => (document.querySelector('#accountingRoot [data-testid=hour-approvals]') || {}).innerText || '';
    await T.until(() => t() && (!until || new RegExp(until).test(t())), 8000);
    // the rest of the list drawn: the text read once it stays the same for 100 ms (at most 2 s), not after a fixed pause
    for (let a = t(), i = 0; i < 20; i++) { await T.tick(100); const n = t(); if (n === a) break; a = n; }
    const text = t(); setAccTab('salary'); return text; }, until);
  const oa = await appr('approved');
  ok(/Site B/.test(oa) && /Client/.test(oa) && /1 of \d days approved/.test(oa) && !/Changed after approval/.test(oa), 'owner: the client\'s approval in Accounting, not "changed" ' + JSON.stringify(oa));
  // The client disputes the day (the window sends on a tap outside); the owner sees the comment.
  await menuOf(avi); await pick('Dispute this day');
  await p.waitForSelector('[data-testid="dispute-text"]');
  const dWin = await p.evaluate(() => ({kind: document.querySelector('[data-testid="window"]').dataset.kind, save: [...document.querySelectorAll('[data-testid="window"] button')].map(b => b.innerText.trim()).filter(Boolean)}));
  await p.fill('[data-testid="dispute-text"]', 'Left at 15:00');
  await tapOutside();
  const cd = {st: await waitState(avi, 'disputed'), text: await p.evaluate(() => document.querySelector('[data-testid="hours-review"]').innerText), win: dWin};
  ok(cd.st === 'disputed' && /Left at 15:00/.test(cd.text) && dWin.kind === 'dialog' && !dWin.save.length, 'client: disputes a day with a comment — a window with no buttons, sent on a tap outside ' + JSON.stringify({st: cd.st, win: dWin}));
  const od = await appr('Disputed');
  ok(/Disputed/.test(od) && /Left at 15:00/.test(od) && /Avi Cohen/.test(od), 'owner: sees the disputed day and its comment ' + JSON.stringify(od));
  // The client proposes a fix (a tap on the day opens it); the owner accepts it — the shift's punches move to the new times.
  await p.click(dayOf(avi) + ' .og-plate b');
  await p.waitForSelector('[data-testid="fix-in"]');
  await p.fill('[data-testid="fix-in"]', '05:30'); await p.fill('[data-testid="fix-out"]', '13:30'); await p.fill('[data-testid="fix-text"]', 'Came early');
  await tapOutside();
  const cf = await waitState(avi, 'fix');
  ok(cf === 'fix', 'client: proposes a fix for a day ' + cf);
  const of = await appr('Fix proposed');
  ok(/Fix proposed/.test(of) && /05:30–13:30/.test(of) && /Accept/.test(of), 'owner: sees the proposed fix with Accept / Reject ' + JSON.stringify(of));
  await q.evaluate(async () => { setAccTab('approvals'); await T.until(() => document.querySelector('#accountingRoot [data-testid=fix-accept]'), 8000); });
  await (await q.$('#accSecApprovals')).screenshot({path: SP + '/hours-approvals-owner.png'}).catch(()=>{});
  const fxa = await q.evaluate(async () => {
    const month = localYMD(new Date()).slice(0, 7);
    const docs = await hourApprovalsOf(month, true), doc = docs.find(d => d.kind === 'client');
    const key = Object.keys(doc.days).find(k => doc.days[k].status === 'fix');
    // Accept (it asks first: the test accepts the confirm).
    document.querySelector('#accountingRoot [data-testid=fix-accept]').click();
    await T.until(() => !document.querySelector('#accountingRoot [data-testid=fix-accept]'), 8000);
    // The proposed times are Israel time (as the punch page writes them).
    const il = e => e && new Date(e.ts).toLocaleTimeString('en-GB', {timeZone: 'Asia/Jerusalem', hour: '2-digit', minute: '2-digit'});
    for(let i = 0; i < 60 && il(getPunchLog().find(e => e.id === 'p1')) !== '05:30'; i++) await new Promise(r => setTimeout(r, 150));
    const p1 = getPunchLog().find(e => e.id === 'p1'), p2 = getPunchLog().find(e => e.id === 'p2');
    setAccTab('salary');
    return {in: il(p1), out: il(p2), after: (await hourApprovalsOf(month, true)).find(d => d.kind === 'client').days[key].status};
  });
  ok(fxa.in === '05:30' && fxa.out === '13:30' && fxa.after === 'fixed', 'owner: accepting a fix moves the shift\'s punches ' + JSON.stringify(fxa));
  await p.reload(); await waitFor(p, hrvReady, 15000);
  const cfx = await stateOf(avi);
  ok(cfx === 'fixed', 'client: the accepted fix shows as done ' + cfx);
  // Stage 5c: "Approve the month" (the days still waiting) opens the signature at once — or, with every day already
  // done (the seed's other day in the month before), "Sign the month"; the PDF is stored with the client's documents.
  const viaApprove = await p.evaluate(() => !!document.querySelector('[data-testid="approve-month"]'));
  if (viaApprove) { await p.click('[data-testid="approve-month"]'); await p.click('[data-testid="approve-month-ok"]'); }
  else { await p.waitForSelector('[data-testid="sign-month"]', {timeout: 10000}); await p.click('[data-testid="sign-month"]'); }
  await p.waitForSelector('[data-testid="signature-pad"]', {timeout: 10000});
  const sgOkOff = await p.evaluate(() => document.querySelector('[data-testid="sign-ok"]').disabled);
  const box = await (await p.$('[data-testid="signature-pad"]')).boundingBox();
  await p.mouse.move(box.x + 30, box.y + box.height / 2); await p.mouse.down();
  for (let i = 1; i <= 12; i++) await p.mouse.move(box.x + 30 + i * 20, box.y + box.height / 2 + (i % 2 ? -25 : 25));
  await p.mouse.up();
  const sgInk = await p.evaluate(() => document.querySelector('[data-testid="signature-pad"]').dataset.ink === '1' && !document.querySelector('[data-testid="sign-ok"]').disabled);
  const nReplies = hoursReplies.length;
  await p.click('[data-testid="sign-ok"]');
  const sgNote = await waitFor(p, () => !document.querySelector('[data-testid="signature-pad"]') && /Signed/.test((document.querySelector('[data-testid="signed-note"]') || {}).textContent || ''), 15000);
  const stored = await srv('/signed');
  for (let i = 0; i < 25 && hoursReplies.length === nReplies; i++) await sleep(200);
  const signReply = hoursReplies.slice(nReplies).join('');
  ok(sgOkOff && sgInk && sgNote && stored.signed && /^tenants\/.+\/clients\/c2\/documents\/hours-\d{4}-\d{2}-signed\.pdf$/.test(stored.signed.path) && stored.head.startsWith('%PDF-') && stored.pages >= 1 && stored.jpegs === stored.pages && stored.size > 5000,
    'client: signs the approved month with a finger' + (viaApprove ? ' (opened by Approve the month)' : '') + ' — the PDF (the days and the signature) is stored with its documents ' + JSON.stringify({sgOkOff, sgInk, sgNote, stored}));
  ok(signReply && !/documents\/|path|₪|Agency|hourlyRate|billRate|gpsAccuracy|tok-/.test(signReply), 'client: the sign reply says when and by whom — no file path, money, supplier, GPS or token ' + signReply);
  await p.reload(); await waitFor(p, hrvReady, 15000);
  ok(await waitFor(p, () => /Signed/.test((document.querySelector('[data-testid="signed-note"]') || {}).textContent || '') && /Sign again/.test(document.querySelector('[data-testid="sign-month"]').textContent), 10000), 'client: after a reload the month shows as signed (Sign again)');
  const osg = await q.evaluate(async path => { switchTab('dashboard'); switchTab('accounting'); setAccTab('approvals');
    await T.until(() => document.querySelector('#accountingRoot [data-testid=approval-signed]'), 8000);
    const el = document.querySelector('#accountingRoot [data-testid=approval-signed]'), r = {text: el ? el.innerText : '', btn: !!(el && el.querySelector('button'))};
    try { r.url = await (await loadFirestoreBackend()).storageUrl(path); } catch (e) { r.err = String(e); }
    setAccTab('salary'); return r; }, stored.signed.path);
  ok(/Signed/.test(osg.text) && osg.btn && /signed\.pdf/.test(decodeURIComponent(osg.url || '')), 'owner: the client\'s signed month in Hours approvals, with the PDF to open ' + JSON.stringify(osg));
  // Admin → Users (React, stage 6f-2): the owner is pinned first; the client login shows its client and hours ticks.
  const ul = await q.evaluate(async () => { switchTab('admin'); switchAdminPane('users');
    await T.until(() => document.querySelectorAll('#adminRoot [data-testid="user-row"]').length >= 2, 9000);
    return [...document.querySelectorAll('#adminRoot [data-testid="user-row"]')].map(r => r.innerText.replace(/\s+/g, ' ')); });
  ok(ul.length >= 2 && /\bowner\b/.test(ul[0]) && ul.some(t => /\bclient\b/.test(t) && /Site B/.test(t) && /Approve/.test(t) && /Fix/.test(t)), 'users: the owner pinned first; a client login shows its client and hours ticks ' + JSON.stringify(ul.slice(0, 3)));
  // Lists: a plate per user, the ⋮ menu (Edit, Delete), Delete takes the plate behind the Undo snack and Undo brings it back; Select mode.
  const clientRow = '#adminRoot [data-testid="user-row"][data-role="client"]';
  const lsA = await q.evaluate(sel => ({plate: !!document.querySelector(sel + ' .og-plate'), uid: document.querySelector(sel).dataset.uid}), clientRow);
  await q.click(clientRow + ' .og-kb'); await q.waitForSelector('[role="menuitem"]');
  const lsPop = await q.evaluate(() => [...document.querySelectorAll('[role="menuitem"]')].map(b => b.innerText.trim()).join());
  let delCalls = 0; await q.exposeFunction('__countDel', () => { delCalls++; });
  await q.evaluate(() => { const f = window.fetch; window.__fetchKeep = f; window.fetch = (u, o) => { if(o && /"deleteUser"/.test(o.body)) window.__countDel(); return f(u, o); }; });
  await q.click('[role="menuitem"]:has-text("Delete")');
  await q.waitForFunction(uid => !document.querySelector('#adminRoot [data-testid="user-row"][data-uid="' + uid + '"]') && !!document.querySelector('[data-testid="undo-snack"]'), lsA.uid, {timeout: 5000}).catch(() => {});
  const ls = await q.evaluate(async ({sel, uid}) => {
    const r = {gone: !document.querySelector('#adminRoot [data-testid="user-row"][data-uid="' + uid + '"]'), snack: !!document.querySelector('[data-testid="undo-snack"]')};
    document.querySelector('[data-testid="undo-snack"] .og-snack-u').click();
    await T.until(() => !!document.querySelector(sel) && !document.querySelector('[data-testid="undo-snack"]'), 5000);
    r.back =!!document.querySelector(sel) && !document.querySelector('[data-testid="undo-snack"]');
    window.fetch = window.__fetchKeep;
    document.querySelector('#adminRoot [data-testid="users-select"] button').click();
    await T.until(() => document.querySelector('#adminRoot .og-box'), 3000);
    const rows = [...document.querySelectorAll('#adminRoot [data-testid="user-row"]')];
    r.n = rows.length; r.ownerNoBox = !rows[0].querySelector('.og-box') && rows.slice(1).every(x => !!x.querySelector('.og-box'));
    const selBtn = document.querySelector('#adminRoot [data-testid="users-select"] button');
    r.allLabel = selBtn.textContent.trim();
    selBtn.click();
    await T.until(() => document.querySelector('[data-testid="select-bar"] b') && selBtn.textContent.trim() !== r.allLabel, 3000);
    r.all = document.querySelector('[data-testid="select-bar"] b').innerText.trim();
    r.noneLabel = selBtn.textContent.trim();
    T.tap(document.querySelector(sel));
    await T.until(() => ((document.querySelector('[data-testid="select-bar"] b') || {}).innerText || '').trim() !== r.all, 3000);
    r.unpicked = document.querySelector('[data-testid="select-bar"] b').innerText.trim() === (r.n - 2) + ' selected' && !document.getElementById('userFormOverlay').classList.contains('open');
    [...document.querySelectorAll('[data-testid="select-bar"] button')].pop().click();
    await T.until(() => !document.querySelector('[data-testid="select-bar"]') && !document.querySelector('#adminRoot .og-box'), 3000);
    r.ended = !document.querySelector('[data-testid="select-bar"]') && !document.querySelector('#adminRoot .og-box');
    return r;
  }, {sel: clientRow, uid: lsA.uid});
  ok(lsA.plate && lsPop === 'Edit,Delete' && ls.gone && ls.snack && ls.back && delCalls === 0, 'lists: a plate per user; ⋮ opens Edit / Delete; Delete takes it behind the Undo snack, Undo brings it back ' + JSON.stringify({lsPop, ls, delCalls}));
  ok(ls.ownerNoBox && ls.allLabel === 'Select all' && ls.all === (ls.n - 1) + ' selected' && ls.noneLabel === 'Select none' && ls.unpicked && ls.ended, 'lists: Select — boxes (none for the owner), the same button reads Select all and ticks them all, a tap unticks, ✕ ends ' + JSON.stringify(ls));
  // The user form: the template picked says the role and shows its flat ticks read-only; "Only own workers" locked on for a supplier and a client.
  await q.evaluate(async () => { openCreateUserForm();
    const trig = () => document.querySelector('#userFormModal [data-sec="sections"] [data-slot="accordion-trigger"]');
    await T.until(trig, 5000);
    const was = trig().dataset.state; trig().click(); await T.until(() => trig().dataset.state !== was, 3000); });
  // the template picked: the list closed and the window's role the template's (its rights drawn with it)
  const roleOf = {accountant: 'staff', hr: 'hr', supplier: 'supplier', client: 'client'};
  const templatePicked = tid => q.waitForFunction(role => !document.querySelector('[role="option"]')
    && (document.querySelector('#userFormModal [data-testid="user-window"]') || {dataset: {}}).dataset.role === role
    && !!document.querySelector('#userFormModal [data-testid="rights-tabs"] [data-k][data-state="checked"]'), roleOf[tid], {timeout: 5000}).catch(() => {});
  const uf = {};
  for (const tid of ['accountant', 'hr', 'supplier', 'client']) {
    await q.click('#userFormModal [data-testid="user-template"]'); await q.click('[role="option"][data-tid="' + tid + '"]'); await templatePicked(tid);
    uf[tid] =await q.evaluate(() => {
      const tiles = id => [...document.querySelectorAll('#userFormModal [data-testid="' + id + '"] [data-k]')].filter(x => x.getAttribute('data-state') === 'checked').map(x => x.dataset.k).join(',');
      const own = document.querySelector('#userFormModal button[data-testid="rights-own"]');
      return {role: document.querySelector('#userFormModal [data-testid="user-window"]').dataset.role, tabs: tiles('rights-tabs'), shown: tiles('rights-shown'),
        locked: !!own && own.disabled && own.dataset.state === 'checked', ro: [...document.querySelectorAll('#userFormModal [data-testid="rights-tiles"] [data-k]')].every(x => x.disabled),
        commission: !!document.querySelector('#userFormModal [data-sec="commission"]'), supplier: !!document.getElementById('uSupplier'), client: !!document.getElementById('uClient')};
    });
  }
  ok(uf.accountant.role === 'staff' && uf.accountant.tabs === 'today,workers,accounting,punchlog' && !uf.accountant.locked && uf.accountant.ro
      && uf.hr.role === 'hr' && uf.hr.locked && uf.hr.commission && uf.hr.shown === 'seePay'
      && uf.supplier.role === 'supplier' && uf.supplier.locked && uf.supplier.supplier && uf.supplier.tabs === 'today,workers,commission,hours'
      && uf.client.role === 'client' && uf.client.locked && uf.client.client && uf.client.tabs === 'hours' && uf.client.shown === '',
    'user form: the template picked sets the role and shows its flat ticks read-only ' + JSON.stringify(uf));
  // a settle for the screenshot only (no check reads it)
  await sleep(150);
  await (await q.$('#userFormOverlay .modal')).screenshot({path: SP + '/user-form-supplier.png'}).catch(()=>{});
  // On a phone the window stays inside the screen: a long Rights summary truncates instead of widening it.
  await q.click('#userFormModal [data-testid="user-template"]'); await q.click('[role="option"][data-tid="supplier"]'); await templatePicked('supplier');
  const vp0 = q.viewportSize();
  await q.setViewportSize({width: 360, height: 800});
  // the window laid out for the phone's width before it is measured
  await q.waitForFunction(() => innerWidth === 360 && document.querySelector('#userFormModal [data-testid="user-window"]').getBoundingClientRect().width <= 360, null, {timeout: 5000}).catch(() => {});
  const ufw = await q.evaluate(() => { const w = document.querySelector('#userFormModal [data-testid="user-window"]'); return {sw: w.scrollWidth, cw: w.clientWidth}; });
  await q.setViewportSize(vp0);
  await q.waitForFunction(w => innerWidth === w, vp0.width, {timeout: 5000}).catch(() => {});
  ok(ufw.sw <= ufw.cw, 'user form: on a phone the window is no wider than the screen ' + JSON.stringify(ufw));
  await q.evaluate(() => closeModal('userFormOverlay'));
  // A kept login opens the portal at once: the login screen never shows on a reload.
  await p.reload({waitUntil: 'domcontentloaded'});
  ok(await waitFor(p, () => /schedule-manager/.test(location.pathname) && !!document.querySelector('[data-testid="hours-review"][data-ready="1"]'), 15000), 'client: a reload with a kept login stays in its Hours tab');
  // The language: the Language button switches the portal to Hebrew in place — the month stays loaded (no new load).
  // The reload's own hours reply can still land after data-ready (its body is read asynchronously), so the count is
  // taken once it has stayed the same for 1 s (at most 5 s), not straight away.
  for (let n = -1, still = 0, end = Date.now() + 5000; still < 1000 && Date.now() < end; ) {
    if (hoursReplies.length === n) still += 200; else { n = hoursReplies.length; still = 0; }
    await sleep(200);
  }
  const nLoads = hoursReplies.length;
  await p.click('header [data-testid="lang-btn"]'); await p.click('[data-testid="lang-list"] .lang-li:has-text("עברית")');
  const cl = {he: await waitFor(p, () => document.documentElement.lang === 'he' && localStorage.getItem('uiLang') === 'he' && document.querySelector('[data-testid="shell-menu"] button').innerText.trim() === I18N['Hours'], 10000)};
  cl.days = await p.evaluate(() => document.querySelectorAll('[data-day-key]').length); cl.loads = hoursReplies.length - nLoads;
  cl.ltr = await p.evaluate(() => getComputedStyle(document.body).direction);
  await p.click('header [data-testid="lang-btn"]'); await p.click('[data-testid="lang-list"] .lang-li:has-text("English")');
  cl.en = await waitFor(p, () => document.documentElement.lang === 'en' && document.querySelector('[data-testid="shell-menu"] button').innerText.trim() === 'Hours', 10000);
  ok(cl.he && cl.days >= 1 && cl.loads === 0 && cl.ltr === 'ltr' && cl.en, 'client portal: the Language button switches to Hebrew and back in place, the month stays, left to right ' + JSON.stringify(cl));
  await p.screenshot({path: SP + '/client-portal-hours.png', fullPage: true}).catch(()=>{});
  ok(p.errs.length === 0 && q.errs.length === 0, 'client portal: no page errors ' + p.errs.concat(q.errs).join(' | '));
  await octx.close(); await ctx.close();
  // Sign out (the account menu): ends the portal's sign-in and opens the one login page.
  ctx = await newCtx(); p = await page(ctx);
  await login(p, BASE + 'client-portal.html', 'client1', 'client-pass-1');
  await waitFor(p, () => !!document.querySelector('[data-testid="hours-review"][data-ready="1"]'), 15000);
  await p.click('[data-testid="account-btn"]'); await p.waitForSelector('[data-testid="account-menu"]');
  const menu = await p.evaluate(() => ({text: document.querySelector('[data-testid="account-menu"]').innerText, lang: !document.querySelector('[data-testid="account-menu"] [data-testid="lang-btn"]') && !!document.querySelector('header [data-testid="lang-btn"] + [data-testid="account-btn"]')}));
  ok(menu.lang && /Site B manager/.test(menu.text) && /client/i.test(menu.text) && /Sign out/.test(menu.text), 'client: the account menu holds the person\'s name, the role and Sign out, the Language button beside it ' + JSON.stringify(menu));
  // A phone: the dispute window opens from the bottom (a sheet).
  await p.keyboard.press('Escape'); await p.setViewportSize({width: 390, height: 800});
  await p.waitForFunction(() => innerWidth === 390 && !document.querySelector('[data-testid="account-menu"]'), null, {timeout: 5000}).catch(() => {});
  const k2 = await p.evaluate(() => [...document.querySelectorAll('[data-day-key]')].map(d => d.dataset.dayKey).find(k => k.startsWith('w1|')));
  await menuOf(k2); await pick('Dispute this day'); await p.waitForSelector('[data-testid="dispute-text"]');
  const sheet = await p.evaluate(() => document.querySelector('[data-testid="window"]').dataset.kind);
  await p.screenshot({path: SP + '/client-portal-phone-dispute.png'}).catch(()=>{});
  await p.keyboard.press('Escape');
  await p.waitForFunction(() => !document.querySelector('[data-testid="window"]'), null, {timeout: 5000}).catch(() => {});
  await p.setViewportSize({width: 1280, height: 720});
  ok(sheet === 'sheet', 'client portal: on a phone a window opens from the bottom ' + sheet);
  await p.click('[data-testid="account-btn"]'); await p.waitForSelector('[data-testid="account-menu"]');
  await p.click('[role="menuitem"]:has-text("Sign out")');
  ok(await waitFor(p, () => /schedule-manager/.test(location.pathname) && document.getElementById('loginScreen').style.display !== 'none' && !localStorage.getItem('clientPortal_session'), 15000), 'client: Sign out opens the one login page');
  // The old portal pages only send to the manager app.
  for (const pg of ['supplier-portal.html', 'client-portal.html']) {
    await p.goto(BASE + pg);
    ok(await waitFor(p, () => /schedule-manager/.test(location.pathname), 10000), 'portals: ' + pg + ' sends to the manager app');
  }
  // A session kept by an old portal page is taken over by the manager app (bookmarks, installed apps).
  await login(p, BASE + 'schedule-manager.html', 'client1', 'client-pass-1');
  await waitFor(p, () => !!document.querySelector('[data-testid="hours-review"][data-ready="1"]'), 15000);
  await p.evaluate(() => { localStorage.removeItem('schedMgr_session'); });
  await p.goto(BASE + 'client-portal.html');
  ok(await waitFor(p, () => /schedule-manager/.test(location.pathname) && !!document.querySelector('[data-testid="hours-review"][data-ready="1"]'), 15000), 'client: an old portal session opens the manager app signed in');
  // A session signed in before the flat rights (no rights) goes to the sign-in: its token has no rt claim.
  await p.evaluate(() => { const s = JSON.parse(localStorage.getItem('schedMgr_session')); delete s.rights; localStorage.setItem('schedMgr_session', JSON.stringify(s)); });
  await p.reload();
  ok(await waitFor(p, () => document.getElementById('loginScreen').style.display !== 'none' && !localStorage.getItem('schedMgr_session') && !localStorage.getItem('clientPortal_session'), 15000),
    'a session from before the flat rights is sent to the sign-in');
  await ctx.close();

  // ── Worker punch page without a personal link: a message, no worker picker ──
  // The punch page is a React page (src/punch/, stage 5): the checks read its DOM, localStorage and the punch function's replies.
  ctx = await newCtx(); p = await page(ctx);
  await p.goto(BASE + 'worker-punch.html');
  ok(await waitFor(p, () => /Open your personal link/.test(document.body.innerText), 10000), 'punch: without a personal link the page asks for it');
  await ctx.close();

  // ── Worker punch link ──
  ctx = await newCtx(); p = await page(ctx);
  const punchReplies = [];
  // The punch function's replies; `punchTweak` / `monthTweak` (when set) rewrite a `load` / `myMonth` reply on its way to the page.
  // `saveHang` (when set) holds every savePunch unanswered and unsent (a network that hangs) until it resolves;
  // `loadDelay` holds a `load` reply that many ms.
  let punchTweak = null, monthTweak = null, saveHang = null, loadDelay = 0;
  await p.route(/cloudfunctions\.net\/punch$/, async r => {
    if (r.request().method() === 'OPTIONS') return r.fallback();
    const body = r.request().postData() || '{}', action = JSON.parse(body).action;
    if (saveHang && action === 'savePunch') { await saveHang; return r.abort().catch(() => {}); }
    if (loadDelay && action === 'load') await sleep(loadDelay);
    const res = await fetch(FN_URL + '/punch', {method: 'POST', body});
    let text = await res.text();
    punchReplies.push({action, text});
    if (punchTweak && action === 'load') { const j = JSON.parse(text); punchTweak(j); text = JSON.stringify(j); }
    if (monthTweak && action === 'myMonth') { const j = JSON.parse(text); monthTweak(j); text = JSON.stringify(j); }
    return r.fulfill({status: res.status, contentType: 'application/json', headers: {'Access-Control-Allow-Origin': '*'}, body: text});
  });
  const punchReady = () => { const s = document.getElementById('screenPunch'), b = document.getElementById('bigPunchBtn'); return !!s && !s.classList.contains('hidden') && !!b && (b.dataset.state === 'in' || b.dataset.state === 'out'); };
  // every sheet (My Schedule, My Hours) closed — what a check waits for after Escape, not a fixed pause
  const sheetsClosed = () => ['screenSchedule', 'screenHours'].every(id => { const e = document.getElementById(id); return !e || e.classList.contains('hidden'); });
  const before = (await srv('/punches')).n;
  await p.goto(BASE + 'worker-punch.html?t=tok-avi');
  ok(await waitFor(p, punchReady, 15000), 'punch: link verified, on site');
  ok(await p.evaluate(() => typeof Payroll === 'undefined' && typeof locOk === 'undefined' && typeof getPunchLog === 'undefined' && !!document.querySelector('#screenPunch [data-testid="lang-btn"]')),
    'punch: a React page (no old globals; the shared Language button in its top bar)');
  // The PWA manifest: built by Vite under a hashed name, absolute paths, the app's id; its icons and start page load.
  const mfc = await p.evaluate(async () => { const href = document.querySelector('link[rel="manifest"]').getAttribute('href'), m = await (await fetch(href)).json();
    const st = async u => (await fetch(u)).status;
    return {href, id: m.id, start: m.start_url, startSt: await st(m.start_url), icons: await Promise.all(m.icons.map(i => st(i.src)))}; });
  ok(/^\/assets\/manifest-punch-.+\.json$/.test(mfc.href) && mfc.id === '/worker-punch.html' && mfc.start === '/worker-punch.html' && mfc.startSt === 200 && mfc.icons.length && mfc.icons.every(s => s === 200),
    'punch: the manifest is a built file with absolute paths and an id; its icons and start page load ' + JSON.stringify(mfc));
  // The background verify (the cached link opened online) keeps the GPS reading when the site's geofence is the same:
  // one reading for the visit, and the punch stays unlocked after the load answers (perf review punch-page-3).
  const gvp = await page(ctx);
  await gvp.addInitScript(() => {
    window.__gps = 0; window.__loads = 0;
    const g = navigator.geolocation.getCurrentPosition;
    navigator.geolocation.getCurrentPosition = (...a) => { window.__gps++; return g(...a); };
    const f = window.fetch;
    window.fetch = (u, o) => {
      const isLoad = /\/punch(\?|$)/.test(String(u)) && /"action":"load"/.test(String(o && o.body || ''));
      // the load answers after the first reading (900 ms), so a second reading would relock a punch already unlocked
      return isLoad ? new Promise(r => setTimeout(r, 1500)).then(() => f(u, o)).then(r => { window.__loads++; return r; }) : f(u, o);
    };
  });
  await gvp.goto(BASE + 'worker-punch.html?t=tok-avi');
  const gv = {loaded: await waitFor(gvp, () => window.__loads >= 1, 15000)};
  // negative: nothing more within 1.5 s after the load answered (a second reading would have started at once)
  await sleep(1500);
  Object.assign(gv, await gvp.evaluate(() => ({gps: window.__gps, chip: document.getElementById('locChip').textContent})));
  ok(gv.loaded && gv.gps === 1 && !/Checking/.test(gv.chip), 'punch: the background verify does not read the GPS again when the geofence is unchanged ' + JSON.stringify(gv));
  await gvp.close();
  // Hold to punch: a short press rolls back and sends nothing; about a second punches.
  const pbb = await (await p.$('#bigPunchBtn')).boundingBox(), cx = pbb.x + pbb.width / 2, cy = pbb.y + pbb.height / 2;
  // the presses are held for a set time on purpose (that is what is tested); after the short one, a negative: nothing
  // is punched within 600 ms
  await p.mouse.move(cx, cy); await p.mouse.down(); await sleep(300); await p.mouse.up(); await sleep(600);
  const shortPress = await p.evaluate(() => ({log: JSON.parse(localStorage.getItem('punchLog') || '[]').length, result: document.getElementById('punchResult').textContent}));
  await p.mouse.down(); await sleep(1300); await p.mouse.up();
  ok(await waitFor(p, () => /Punched in at \d\d:\d\d · have a good shift/.test(document.getElementById('punchResult').textContent) && !document.getElementById('screenPunch').classList.contains('hidden')), 'punch: a hold of about a second punches in; the line under the button says so');
  ok(shortPress.result === '' && shortPress.log === 0, 'punch: a short press sends nothing ' + JSON.stringify(shortPress));
  const tiles = await p.evaluate(() => ({next: document.getElementById('tileNextShift').textContent, hours: document.getElementById('tileMonthHours').textContent, greet: document.getElementById('punchGreeting').innerHTML}));
  ok(tiles.next !== '—' && /Avi/.test(tiles.greet) && /gic/.test(tiles.greet), 'punch: greeting with the first name and its icon; My Schedule tile shows the next shift ' + JSON.stringify(tiles));
  ok(await waitFor(p, () => /14°/.test(document.getElementById('punchGreeting').textContent) && !!document.querySelector('#punchGreeting svg.gic .drop')), 'punch: the greeting shows the weather at the worker\'s site — the rain icon and 14°');
  ok(await waitFor(p, () => document.getElementById('bigPunchBtn').dataset.state === 'out', 5000), 'punch: after punching in the button offers Punch out');
  // the punch read back on the server; a moment more, so a second copy of it would be counted too
  await untilSrv('/punches', a => a.n >= before + 1);
  await sleep(300);
  const after = await srv('/punches');
  ok(after.n === before + 1, 'punch: saved through the punch function (' + before + ' → ' + after.n + ')');
  ok(!after.days.includes(null), 'punch: the new punch has a day');
  // A new phone (no local history) with an IN on the server: the button offers Punch out (myMonth's punches count too).
  const keptLog = await p.evaluate(() => { const l = localStorage.getItem('punchLog'); localStorage.removeItem('punchLog'); return l; });
  await p.reload(); await waitFor(p, punchReady, 15000);
  ok(await waitFor(p, () => document.getElementById('bigPunchBtn').dataset.state === 'out' && !localStorage.getItem('punchLog'), 8000),
    'punch: an empty local history and an IN on the server give Punch out');
  // A manager deletes that IN: the next myMonth reply (My Hours opened) no longer has it, so the button goes back to Punch in.
  monthTweak = j => { j.punches = []; };
  await p.click('[data-testid="tile-hours"]');
  const gone = await waitFor(p, () => document.getElementById('bigPunchBtn').dataset.state === 'in', 8000);
  monthTweak = null;
  await p.keyboard.press('Escape'); await waitFor(p, sheetsClosed, 5000);
  ok(gone,'punch: a server punch missing from a newer myMonth reply no longer decides the button (Punch in)');
  await p.evaluate(l => { if (l) localStorage.setItem('punchLog', l); }, keptLog);
  const load0 = JSON.parse((punchReplies.find(x => x.action === 'load') || {text: '{}'}).text);
  await p.click('[data-testid="tile-schedule"]');
  await waitFor(p, () => !document.getElementById('screenSchedule').classList.contains('hidden'));
  // the week drawn (its cells, or the empty line), not a fixed pause
  await waitFor(p, () => document.querySelectorAll('#scheduleContent .sched-cell').length >= 35 || /No shifts planned yet/.test(document.getElementById('scheduleContent').innerText), 8000);
  const ms =await p.evaluate(() => ({shown: !document.getElementById('screenSchedule').classList.contains('hidden'), days: document.querySelectorAll('#scheduleContent .sched-cell').length, empty: /No shifts planned yet/.test(document.getElementById('scheduleContent').innerText)}));
  ms.n = (load0.workers || []).length; ms.sched = (load0.workers || [{}])[0] && 'schedule' in load0.workers[0];
  ok(ms.shown && (ms.days >= 35 || ms.empty) && ms.n === 1 && ms.sched, 'punch: My Schedule shows the worker\'s own week ' + JSON.stringify(ms));
  // The sheet has no ✕ Close: a swipe down from its top closes it (stage 13).
  const shc = await p.evaluate(async () => {
    const s = document.getElementById('screenSchedule'), r = {noClose: !/Close/.test(s.querySelector('.top-bar').innerText), grab: !!s.querySelector('.sheet-grab')};
    const t = (type, dy) => { const tp = new Touch({identifier: 1, target: s, clientX: 100, clientY: 120 + dy}); s.dispatchEvent(new TouchEvent(type, {bubbles: true, cancelable: true, touches: type === 'touchend' ? [] : [tp], changedTouches: [tp]})); };
    t('touchstart', 0); for(let d = 10; d <= 200; d += 20) t('touchmove', d); t('touchend', 200);
    for (let i = 0; i < 40 && !s.classList.contains('hidden'); i++) await new Promise(res => setTimeout(res, 100)); // closed (at most 4 s)
    r.closed = s.classList.contains('hidden') && !document.getElementById('screenPunch').classList.contains('hidden'); return r; });
  ok(shc.noClose && shc.grab && shc.closed, 'punch: My Schedule has no ✕ Close; a swipe down closes the sheet ' + JSON.stringify(shc));
  // My Schedule's plates: a roster of work every day and tonight changed to a night shift (the load reply rewritten; "today" is the page's clock, E2E_NOW).
  punchTweak = j => { const t = new Date(process.env.E2E_NOW || Date.now()), k = t.getFullYear() + '-' + String(t.getMonth() + 1).padStart(2, '0') + '-' + String(t.getDate()).padStart(2, '0');
    j.workers[0].schedule = [0, 1, 2, 3, 4, 5, 6].map(() => ({type: 'work', start: '09:00', end: '17:00'})); j.workers[0].dates = {[k]: {type: 'work', start: '22:00', end: '06:00'}}; };
  await p.reload(); await waitFor(p, punchReady, 15000);
  await p.click('[data-testid="tile-schedule"]');
  // the plates drawn from the rewritten load (tonight's changed night shift first), not a fixed pause
  await waitFor(p, () => { const f = document.querySelector('#scheduleContent .sp-plate'); return !!f && /Night shift/.test(f.innerText) && !!document.querySelector('#scheduleContent .sched-sum.top'); }, 8000);
  const mp =await p.evaluate(() => { const c = document.getElementById('scheduleContent'), first = c.querySelector('.sp-plate');
    return {top: !!c.querySelector('.sched-sum.top + .sched-grid'), plates: c.querySelectorAll('.sp-plate').length, more: !!c.querySelector('.sp-more'),
      first: first ? first.innerText.replace(/\s+/g, ' ') : '', today: !!(first && first.classList.contains('today')), dot: !!c.querySelector('.shift-bar.dated')}; });
  ok(mp.top && mp.plates >= 1 && mp.plates <= 10 && mp.today && /22:00 – 06:00/.test(mp.first) && /Night shift/.test(mp.first) && /changed/.test(mp.first) && mp.dot,
    'punch: My Schedule — figures on top, day plates from today (10 at a time), a changed night day tagged ' + JSON.stringify(mp));
  await p.keyboard.press('Escape'); await waitFor(p, sheetsClosed, 5000);
  punchTweak = null;
  // A schedule change since this device last saw it: a notice that stays on the punch screen until My Schedule is opened.
  await p.evaluate(() => localStorage.setItem('schedSeen_w1', 'old'));
  await p.reload(); await waitFor(p, punchReady, 15000);
  const vis = () => p.evaluate(() => getComputedStyle(document.getElementById('schedNotice')).display !== 'none');
  const sn = {shown: await vis(), tag: await p.evaluate(() => !!document.getElementById('schedBadge'))};
  // negative: 4.5 s on the page's clock (any timer that would hide it fires), then a moment to draw — still shown
  await p.clock.fastForward(4500); await sleep(300); sn.still = await vis();
  await p.click('#schedNotice');
  await waitFor(p, () => !document.getElementById('screenSchedule').classList.contains('hidden') && getComputedStyle(document.getElementById('schedNotice')).display === 'none' && !document.getElementById('schedBadge'), 5000);
  sn.sheet =await p.evaluate(() => !document.getElementById('screenSchedule').classList.contains('hidden'));
  sn.after = await vis(); sn.tagAfter = await p.evaluate(() => !!document.getElementById('schedBadge'));
  ok(sn.shown && sn.tag && sn.still && sn.sheet && !sn.after && !sn.tagAfter, 'punch: a schedule change shows a notice that stays until My Schedule is opened ' + JSON.stringify(sn));
  await p.keyboard.press('Escape'); await waitFor(p, sheetsClosed, 5000);
  // My Hours and Pay: yesterday's seeded 8h shift (hourly 50) from the punch function's myMonth, priced like Salary.
  await p.click('[data-testid="tile-hours"]');
  const back = await p.evaluate(() => { const y = new Date(); y.setDate(y.getDate() - 1); const now = new Date(); return (y.getFullYear() - now.getFullYear()) * 12 + y.getMonth() - now.getMonth(); });
  if (back) await p.click('#hoursContent .sched-nav[aria-label="Previous month"]');
  await waitFor(p, () => !!document.querySelector('#hoursContent .hours-shift'), 10000);
  const mh = await p.evaluate(() => ({text: document.getElementById('hoursContent').innerText.slice(0, 160),
    card: ((document.querySelector('#hoursContent .pay-card .pay-r.tot') || {}).innerText || '').replace(/\s+/g, ' ')}));
  const months = punchReplies.filter(x => x.action === 'myMonth');
  mh.leak = months.some(x => /gpsAccuracy|gpsWarnings|billRate|tok-/.test(x.text)); mh.replies = months.length;
  ok(mh.replies >= 1 && !mh.leak && /8\.0h/.test(mh.text), "punch: My Hours — own shift, from the punch function's month, no GPS or billing " + JSON.stringify(mh));
  ok(/Total ₪(400|600)/.test(mh.card), 'punch: My Hours — the Pay card totals the month, priced like Salary ' + JSON.stringify(mh.card));
  // My History is merged in: a tap on a shift opens its punches (in / out, time, site).
  const mx = await p.evaluate(async () => {
    const sh = [...document.querySelectorAll('#hoursContent .hours-shift')].find(x => x.querySelectorAll('.hp').length === 2); if(!sh) return {}; // a full shift (today's may be open)
    const before = getComputedStyle(sh.querySelector('.hours-punches')).display; sh.click();
    await T.until(() => getComputedStyle(sh.querySelector('.hours-punches')).display !== before, 3000); // opened, not a fixed pause
    return {before, after: getComputedStyle(sh.querySelector('.hours-punches')).display, tags: [...sh.querySelectorAll('.hp .tag')].map(t => t.textContent).join(','), dist: /12 m/.test(sh.innerText),
      noHistory: !document.getElementById('screenHistory') && !/My History/.test(document.getElementById('screenPunch').innerText)};
  });
  ok(mx.before === 'none' && mx.after === 'block' && mx.tags === 'IN,OUT' && mx.dist && mx.noHistory, 'punch: My Hours shows each shift\'s punches on a tap; no separate My History ' + JSON.stringify(mx));
  await p.keyboard.press('Escape'); await waitFor(p, sheetsClosed, 5000);
  ok(await p.evaluate(() => JSON.parse(localStorage.getItem('punchQueue') || '[]').length === 0 && !document.getElementById('offlineBadge')), 'punch: nothing queued');
  // Without a connection: the page opens from this device (the service worker's copy and the cached worker), a punch is
  // kept in the queue with the badge, and it is sent when the connection returns.
  await p.reload(); await waitFor(p, punchReady, 15000);
  // what opens it offline is on this device before the network goes: the service worker controls the page, its copy of
  // the page is cached, and the worker is kept — not a fixed pause
  await waitFor(p, async () => !!navigator.serviceWorker && !!navigator.serviceWorker.controller && !!(await caches.match(location.href, {ignoreSearch: true})) && !!localStorage.getItem('punchWorkers_v1'), 10000);
  const n0 =(await srv('/punches')).n;
  await ctx.setOffline(true);
  await p.reload().catch(() => {});
  const offOpen = await waitFor(p, punchReady, 15000);
  const off = {open: offOpen, onLine: await p.evaluate(() => navigator.onLine)};
  const obb = await (await p.$('#bigPunchBtn')).boundingBox();
  await p.mouse.move(obb.x + obb.width / 2, obb.y + obb.height / 2); await p.mouse.down(); await sleep(1300); await p.mouse.up();
  off.result = await waitFor(p, () => /Punched out at/.test(document.getElementById('punchResult').textContent), 5000);
  off.badge = await waitFor(p, () => /Offline — 1 punch queued/.test((document.getElementById('offlineBadge') || {}).textContent || ''), 5000);
  off.queue = await p.evaluate(() => JSON.parse(localStorage.getItem('punchQueue') || '[]').map(e => e.type + ':' + !!e.workerToken).join());
  off.notSent = (await srv('/punches')).n === n0;
  ok(off.open && !off.onLine && off.result && off.badge && off.queue === 'out:true' && off.notSent, 'punch: without a connection the page opens from this device and a punch goes to the queue with the badge ' + JSON.stringify(off));
  await ctx.setOffline(false);
  const on = {flushed: await waitFor(p, () => JSON.parse(localStorage.getItem('punchQueue') || '[]').length === 0 && !document.getElementById('offlineBadge'), 15000)};
  on.toast = await waitFor(p, () => /Synced 1 offline punch/.test(document.body.innerText), 5000);
  on.sent = (await srv('/punches')).n === n0 + 1;
  ok(on.flushed && on.toast && on.sent, 'punch: when the connection returns the queued punch is sent and the badge goes ' + JSON.stringify(on));
  // A queue held for days (an OUT punched offline 5 days ago, within MAX_KEEP) is stored, not refused or taken off the phone;
  // a refused punch (not this link's worker) is an error toast, leaves the history, and "Synced" counts only the stored one.
  const n1 = (await srv('/punches')).n;
  const lq = await p.evaluate(() => {
    const log = JSON.parse(localStorage.getItem('punchLog') || '[]'), base = log[log.length - 1];
    const t = new Date(Date.now() - 5 * 864e5), hm = String(t.getHours()).padStart(2, '0') + ':' + String(t.getMinutes()).padStart(2, '0');
    const late = {...base, id: 'late-' + Date.now(), type: 'out', ts: t.toISOString(), time: hm};
    const bad = {...base, id: 'bad-' + Date.now(), workerId: 'w-not-this-link', ts: new Date().toISOString()};
    localStorage.setItem('punchLog', JSON.stringify(log.concat([late, bad])));
    localStorage.setItem('punchQueue', JSON.stringify([late, bad]));
    return {late: late.id, bad: bad.id};
  });
  await p.reload(); await waitFor(p, punchReady, 15000);
  const lt = {flushed: await waitFor(p, () => JSON.parse(localStorage.getItem('punchQueue') || '[]').length === 0, 15000)};
  lt.err = await waitFor(p, () => [...document.querySelectorAll('[data-sonner-toast][data-type="error"]')].some(x => /Punch not recorded/.test(x.textContent)), 5000);
  lt.synced1 = await waitFor(p, () => /Synced 1 offline punch\b/.test(document.body.innerText), 5000);
  lt.noSynced2 = !/Synced 2 offline punches/.test(await p.evaluate(() => document.body.innerText));
  const srvAfter = await srv('/punches');
  lt.stored = srvAfter.n === n1 + 1 && srvAfter.ids.includes(lq.late) && !srvAfter.ids.includes(lq.bad);
  lt.log = await p.evaluate(ids => { const l = JSON.parse(localStorage.getItem('punchLog') || '[]').map(e => String(e.id)); return {late: l.includes(ids.late), bad: l.includes(ids.bad)}; }, lq);
  ok(lt.flushed && lt.err && lt.synced1 && lt.noSynced2 && lt.stored && lt.log.late && !lt.log.bad,
    'punch: a punch sent 5 days late is stored and stays on the phone; a refused one is an error toast and leaves the history; Synced counts only the stored ' + JSON.stringify(lt));
  // The punch id is unique in the firm (two workers punching in the same millisecond must not share one document):
  // the ms time × 1000 plus a random part, still a safe integer in time order.
  const pidOk = await p.evaluate(() => { const log = JSON.parse(localStorage.getItem('punchLog') || '[]'), e = log.filter(x => typeof x.id === 'number').pop();
    return {id: e && e.id, ok: !!e && Number.isSafeInteger(e.id) && e.id > 1e15 && Math.abs(Math.floor(e.id / 1000) - Date.now()) < 30 * 60e3}; }); // the id's time is when it was made: the late punch above keeps a time 5 days back
  ok(pidOk.ok, 'punch: a new punch id is the ms time × 1000 plus a random part (unique in the firm) ' + JSON.stringify(pidOk));
  // A manager deletes a punch made on this phone: the next myMonth reply takes it out of the phone's own history too,
  // so it no longer decides the button (here: the last OUT deleted → the IN before it is the last → Punch out).
  const lastOut = await p.evaluate(() => { const log = JSON.parse(localStorage.getItem('punchLog') || '[]').filter(e => e.workerId === 'w1');
    const last = log.reduce((a, b) => (new Date(b.ts) > new Date(a.ts) ? b : a)); return {id: last.id, type: last.type, state: document.getElementById('bigPunchBtn').dataset.state}; });
  await fetch(FN_URL + '/deletePunch', {method: 'POST', body: JSON.stringify({id: lastOut.id})});
  await p.click('[data-testid="tile-hours"]');
  const del = {out: await waitFor(p, () => document.getElementById('bigPunchBtn').dataset.state === 'out', 8000)};
  await p.keyboard.press('Escape'); await waitFor(p, sheetsClosed, 5000);
  del.gone =await p.evaluate(id => !JSON.parse(localStorage.getItem('punchLog') || '[]').some(e => String(e.id) === String(id)), lastOut.id);
  ok(lastOut.type === 'out' && lastOut.state === 'in' && del.out && del.gone,
    "punch: a punch a manager deleted leaves the phone's own history at the next myMonth reply, and the button follows (Punch out) " + JSON.stringify({lastOut, del}));
  // A punch on a network that hangs: it is in the queue before the server answers, so a page closed (reloaded) before
  // the reply loses nothing — the next open sends it; the badge doesn't show while the punch is on its way.
  let releaseHang; saveHang = new Promise(res => { releaseHang = res; });
  await p.clock.fastForward(4200); // the double-tap guard (src/punch/core.ts, by Date.now: the page's clock)
  await waitFor(p, () => document.getElementById('bigPunchBtn').dataset.state === 'out' && !document.getElementById('bigPunchBtn').disabled, 10000);
  const hbb = await (await p.$('#bigPunchBtn')).boundingBox();
  await p.mouse.move(hbb.x + hbb.width / 2, hbb.y + hbb.height / 2); await p.mouse.down(); await sleep(1300); await p.mouse.up();
  const hang = {result: await waitFor(p, () => /Punched out at/.test(document.getElementById('punchResult').textContent), 5000)};
  // the punch in the queue; then a negative: 500 ms more with the request hanging — the offline badge stays away
  await waitFor(p, () => JSON.parse(localStorage.getItem('punchQueue') || '[]').length > 0, 5000);
  await sleep(500);
  hang.inFlight = await p.evaluate(() => ({q: JSON.parse(localStorage.getItem('punchQueue') || '[]').map(e => e.type + ':' + e.id), badge: !!document.getElementById('offlineBadge')}));
  const hangId = (hang.inFlight.q[0] || '').split(':')[1];
  hang.notSent = !(await srv('/punches')).ids.includes(hangId);
  saveHang = null; // the next open's sends go through; the held one is dropped with the page
  await p.reload().catch(() => {});
  releaseHang();
  await waitFor(p, punchReady, 15000);
  hang.flushed = await waitFor(p, () => JSON.parse(localStorage.getItem('punchQueue') || '[]').length === 0, 15000);
  hang.stored = await (async () => { for (let i = 0; i < 20; i++) { if ((await srv('/punches')).ids.includes(hangId)) return true; await sleep(250); } return false; })();
  hang.state = await p.evaluate(() => document.getElementById('bigPunchBtn').dataset.state);
  ok(hang.result && hang.inFlight.q.length === 1 && /^out:/.test(hang.inFlight.q[0]) && !hang.inFlight.badge && hang.notSent && hang.flushed && hang.stored && hang.state === 'in',
    'punch: a punch whose request hangs is queued before the reply; reloaded, the page sends it and it is stored ' + JSON.stringify(hang));
  // A full storage (the punch log and the queue can't be written): the punch is still sent and stored, the page says
  // so, and the log kept in memory turns the button to Punch out (src/punch/core.ts: savePunchLog / saveQueue never throw).
  await p.clock.fastForward(4200); // the double-tap guard
  await waitFor(p, () => document.getElementById('bigPunchBtn').dataset.state === 'in' && !document.getElementById('bigPunchBtn').disabled, 10000);
  const qf = {n0: (await srv('/punches')).n};
  await p.evaluate(() => { const set = Storage.prototype.setItem; window.__qfSet = set;
    Storage.prototype.setItem = function (k, v) { if (k === 'punchLog' || k === 'punchQueue') throw new DOMException('full', 'QuotaExceededError'); return set.call(this, k, v); }; });
  try {
    const fbb = await (await p.$('#bigPunchBtn')).boundingBox();
    await p.mouse.move(fbb.x + fbb.width / 2, fbb.y + fbb.height / 2); await p.mouse.down(); await sleep(1300); await p.mouse.up();
    qf.result = await waitFor(p, () => /Punched in at/.test(document.getElementById('punchResult').textContent), 5000);
    qf.stored = !!(await untilSrv('/punches', a => a.n >= qf.n0 + 1));
    qf.out = await waitFor(p, () => document.getElementById('bigPunchBtn').dataset.state === 'out', 5000);
    qf.noBadge = await waitFor(p, () => !document.getElementById('offlineBadge'), 5000);
  } finally { await p.evaluate(() => { Storage.prototype.setItem = window.__qfSet; }); }
  ok(qf.result && qf.stored && qf.out && qf.noBadge, 'punch: with a full storage a punch is still sent and stored, and the button follows ' + JSON.stringify(qf));
  // A site without a geofence: the punch carries no distance — not a stale one from an earlier GPS reading of the same visit
  // (the cached site with its geofence reads the GPS first, then the fresh load has the site without coordinates).
  punchTweak = j => { (j.clients || []).forEach(c => { c.lat = null; c.lng = null; }); };
  loadDelay = 2500;
  await p.reload(); await waitFor(p, punchReady, 15000);
  const ng = {skipped: await waitFor(p, () => /Location check skipped/.test(document.body.innerText), 15000)};
  loadDelay = 0;
  const nbb = await (await p.$('#bigPunchBtn')).boundingBox(), ngBefore = (await srv('/punches')).n;
  await p.mouse.move(nbb.x + nbb.width / 2, nbb.y + nbb.height / 2); await p.mouse.down(); await sleep(1300); await p.mouse.up();
  ng.result = await waitFor(p, () => /Punched (in|out) at/.test(document.getElementById('punchResult').textContent), 5000);
  ng.entry = await p.evaluate(() => { const e = JSON.parse(localStorage.getItem('punchLog') || '[]').pop(); return e && {dist: e.dist, lat: e.lat, geoSkipped: e.geoSkipped}; });
  punchTweak = null;
  ok(ng.skipped && ng.result && ng.entry && ng.entry.dist === null && ng.entry.lat === null && ng.entry.geoSkipped === true,
    'punch: a punch on a site without a geofence has no distance (dist null), never an earlier reading\'s ' + JSON.stringify(ng));
  // that punch is on the server (through the old link) before the link is regenerated
  ok(!!(await untilSrv('/punches', a => a.n > ngBefore)), 'punch: the punch without a geofence is saved on the server');
  await srv('/revoke');
  await p.goto(BASE + 'worker-punch.html?t=tok-avi');
  ok(await waitFor(p, () => /Invalid Link/.test(document.body.innerText)), 'punch: a regenerated link is revoked even from the cache');
  await p.goto(BASE + 'worker-punch.html?t=nope');
  ok(await waitFor(p, () => /Invalid Link/.test(document.body.innerText)), 'punch: unknown link refused');
  await p.goto(BASE + 'worker-punch.html?t=tok-new');
  await waitFor(p, () => !document.getElementById('screenPunch').classList.contains('hidden'), 15000);
  await p.click('#screenPunch [data-testid="lang-btn"]'); await p.click('[data-testid="lang-list"] .lang-li:has-text("עברית")');
  ok(await waitFor(p, () => document.documentElement.lang === 'he' && localStorage.getItem('uiLang') === 'he' && /שלום|טוב/.test(document.getElementById('punchGreeting').textContent)), 'punch: the Language button and its sheet switch the page');
  await p.goto(BASE + 'worker-punch.html?t=tok-new');
  ok(await waitFor(p, () => document.documentElement.lang === 'he' && !document.getElementById('screenPunch').classList.contains('hidden') && /החתמת/.test(document.getElementById('bigPunchBtn').innerText) && /טוב/.test(document.getElementById('punchGreeting').textContent), 15000), 'punch: the page shows the chosen language (Hebrew)');
  await p.goto(BASE + 'worker-punch.html?t=nope');
  ok(await waitFor(p, () => /קישור לא תקין/.test(document.body.innerText)), 'punch: the chosen language is kept on the device');
  await p.evaluate(() => localStorage.setItem('uiLang', 'en'));
  // The theme on the punch page (no account): the bare button beside the Language button opens the switch.
  await p.goto(BASE + 'worker-punch.html?t=tok-new');
  await waitFor(p, () => !document.getElementById('screenPunch').classList.contains('hidden'), 15000);
  await p.click('#screenPunch [data-testid="theme-btn"]'); await p.click('[data-testid="window"] [data-testid="theme-light"]');
  const ptl = {on: await waitFor(p, () => document.documentElement.dataset.theme === 'light' && localStorage.getItem('uiTheme') === 'light', 5000)};
  await p.keyboard.press('Escape');
  await p.goto(BASE + 'worker-punch.html?t=tok-new');
  ptl.kept = await waitFor(p, () => document.documentElement.dataset.theme === 'light' && !document.getElementById('screenPunch').classList.contains('hidden'), 15000);
  await p.screenshot({path: SP + '/theme-light-punch.png'});
  await p.click('#screenPunch [data-testid="theme-btn"]'); await p.click('[data-testid="window"] [data-testid="theme-dark"]');
  ptl.dark = await waitFor(p, () => document.documentElement.dataset.theme === 'dark' && localStorage.getItem('uiTheme') === 'dark', 5000);
  await p.keyboard.press('Escape');
  ok(ptl.on && ptl.kept && ptl.dark, 'punch: the theme button turns the light theme on (kept on the device) and back to Dark ' + JSON.stringify(ptl));
  // GPS (docs/punch.md → GPS off or blocked): on the first entry a window says GPS is needed and its button asks; a refusal
  // opens the steps for this phone by itself (Android here, an iPhone below), a question only closed is asked again at once,
  // the location off has its own step; a reading that comes brings the punch back.
  const gpsStub = () => {
    const at = {coords:{latitude:32.0, longitude:34.8, accuracy:10, speed:null, altitude:null}};
    if (!localStorage.getItem('gpsPerm')) localStorage.setItem('gpsPerm', 'prompt');
    navigator.geolocation.getCurrentPosition = (ok, err) => setTimeout(() => {
      const m = localStorage.getItem('gpsMode') || 'ok';
      if (m === 'ok') { localStorage.setItem('gpsPerm', 'granted'); ok(Object.assign({}, at, {timestamp: Date.now()})); }
      else { if (m === 'denied') localStorage.setItem('gpsPerm', 'denied'); err({code: m === 'off' ? 2 : 1, message: m}); }
    }, 900);
  };
  // The first load on a phone with nothing kept: the punch screen's shape with the logo in the ring, then the page.
  const gpo = await page(ctx);
  await gpo.setViewportSize({width: 390, height: 844});
  await gpo.addInitScript(() => {
    localStorage.removeItem('punchWorkers_v1');
    const f = window.fetch;
    window.fetch = (u, o) => /\/punch(\?|$)/.test(String(u)) ? new Promise(r => setTimeout(r, 1500)).then(() => f(u, o)) : f(u, o);
  });
  await gpo.goto(BASE + 'worker-punch.html?t=tok-new');
  const gpo1 = {shown: await waitFor(gpo, () => !!document.querySelector('[data-testid="punch-loading"] .pl-ring svg'), 4000)};
  gpo1.text = await gpo.textContent('[data-testid="punch-loading"] .pl-step');
  gpo1.gone = await waitFor(gpo, () => !document.querySelector('[data-testid="punch-loading"]') && !document.getElementById('screenPunch').classList.contains('hidden'), 15000);
  ok(gpo1.shown && /Checking your link/.test(gpo1.text) && gpo1.gone, 'punch: the first load shows the logo in its ring and a line of what is happening, then the page ' + JSON.stringify(gpo1));
  await gpo.close();
  // Back from a sheet: a reading asked for earlier that answers late does not unlock the punch.
  const gpl = await page(ctx);
  await gpl.setViewportSize({width: 390, height: 844});
  await gpl.addInitScript(() => {
    let n = 0;
    navigator.geolocation.getCurrentPosition = ok => {
      n++;
      const at = n === 1 ? {coords: {latitude: 32.0, longitude: 34.8, accuracy: 10, speed: null, altitude: null}} : {coords: {latitude: 33.0, longitude: 34.8, accuracy: 10, speed: null, altitude: null}};
      // the late (first) reading marks when it answered (window.__lateGps), so the check waits for it, not for a fixed time
      const late = n === 1;
      setTimeout(() => { ok(Object.assign({}, at, {timestamp: Date.now()})); if (late) window.__lateGps = true; }, late ? 5000 : 1000);
    };
  });
  await gpl.goto(BASE + 'worker-punch.html?t=tok-new');
  await waitFor(gpl, () => !document.getElementById('screenPunch').classList.contains('hidden'), 15000);
  await gpl.click('[data-testid="tile-schedule"]');
  await waitFor(gpl, () => !document.getElementById('screenSchedule').classList.contains('hidden'));
  await gpl.keyboard.press('Escape');
  await waitFor(gpl, () => /from site/.test(document.getElementById('locChip').textContent), 8000);
  // negative: the late reading has answered (the page's 5 s timer; another page, the punch page p, is live in this
  // context, so its clock is not moved on), then nothing within 500 ms — it unlocks nothing
  await waitFor(gpl, () => window.__lateGps === true, 10000); await sleep(500);
  const gpl1 = await gpl.evaluate(() => ({lateIn: window.__lateGps === true, chip: document.getElementById('locChip').textContent, state: document.getElementById('bigPunchBtn').dataset.state}));
  ok(gpl1.lateIn && /from site/.test(gpl1.chip) && gpl1.state === 'off', 'punch: back from a sheet, the reading asked for before it answers late and does not unlock the punch ' + JSON.stringify(gpl1));
  await gpl.close();
  const gpw = await page(ctx);
  await gpw.setViewportSize({width: 390, height: 844});
  await gpw.addInitScript(gpsStub);
  // a screenshot (no check reads it) after the window is painted: two animation frames (at most 1 s), not a fixed pause
  const painted = pg => pg.evaluate(() => new Promise(r => { requestAnimationFrame(() => requestAnimationFrame(() => r())); setTimeout(r, 1000); }));
  const gpsKind = pg => pg.evaluate(() => { const e = document.querySelector('[data-testid="gps-steps"]'); return e ? e.dataset.kind : ''; });
  const gpsBack = pg => waitFor(pg, () => !document.querySelector('[data-testid="gps-steps"]') && document.getElementById('bigPunchBtn').dataset.state !== 'gps' && !document.querySelector('[data-testid="gps-notice"]'), 8000);
  await gpw.goto(BASE + 'worker-punch.html?t=tok-new');
  await gpw.evaluate(() => { localStorage.removeItem('gpsPerm'); localStorage.removeItem('gpsMode'); localStorage.removeItem('gpsOk'); });
  await gpw.reload();
  await waitFor(gpw, () => !document.getElementById('screenPunch').classList.contains('hidden'), 15000);
  const gq = {intro: await waitFor(gpw, () => document.querySelector('[data-testid="gps-steps"]')?.dataset.kind === 'ask' && document.getElementById('bigPunchBtn').dataset.state === 'gps', 8000)};
  await painted(gpw); await gpw.screenshot({path: SP + '/gps-intro.png'});
  await gpw.click('[data-testid="gps-enable"]');
  gq.allowed = await gpsBack(gpw);
  // refused ("Don't allow" kept): the steps open by themselves, every tap on Turn on GPS opens them again
  await gpw.evaluate(() => { localStorage.setItem('gpsPerm', 'denied'); localStorage.setItem('gpsMode', 'denied'); });
  await gpw.reload();
  gq.denied = await waitFor(gpw, () => document.querySelector('[data-testid="gps-steps"]')?.dataset.kind === 'denied', 15000);
  gq.chip = await gpw.textContent('#locChip'); gq.notice = await gpw.isVisible('[data-testid="gps-notice"]');
  gq.steps = await gpw.evaluate(() => document.querySelectorAll('[data-testid="gps-steps"] li').length);
  gq.retry = await gpw.textContent('[data-testid="gps-enable"]');
  await painted(gpw); await gpw.screenshot({path: SP + '/gps-steps.png'});
  await gpw.keyboard.press('Escape');
  await waitFor(gpw, () => !document.querySelector('[data-testid="gps-steps"]'), 3000);
  await gpw.click('#bigPunchBtn');
  gq.again = await waitFor(gpw, () => document.querySelector('[data-testid="gps-steps"]')?.dataset.kind === 'denied', 5000);
  await gpw.evaluate(() => { localStorage.setItem('gpsPerm', 'granted'); localStorage.setItem('gpsMode', 'ok'); });
  await gpw.click('[data-testid="gps-enable"]');
  gq.back = await gpsBack(gpw);
  // the question only closed (no "Don't allow" kept): "Ask again" asks at once
  await gpw.evaluate(() => { localStorage.setItem('gpsPerm', 'prompt'); localStorage.setItem('gpsMode', 'dismiss'); });
  await gpw.reload();
  await waitFor(gpw, () => document.querySelector('[data-testid="gps-steps"]')?.dataset.kind === 'ask', 15000);
  await gpw.click('[data-testid="gps-enable"]');
  gq.dismissed = await waitFor(gpw, () => document.querySelector('[data-testid="gps-steps"]')?.dataset.kind === 'denied' && /Ask again/.test(document.querySelector('[data-testid="gps-enable"]').textContent), 8000);
  await gpw.evaluate(() => localStorage.setItem('gpsMode', 'ok'));
  await gpw.click('[data-testid="gps-enable"]');
  gq.askedAgain = await gpsBack(gpw);
  // the phone's location off
  await gpw.evaluate(() => localStorage.setItem('gpsMode', 'off'));
  await gpw.reload();
  gq.off = await waitFor(gpw, () => document.querySelector('[data-testid="gps-steps"]')?.dataset.kind === 'off' && /GPS is off on this phone/.test(document.getElementById('locChip').textContent), 15000);
  await painted(gpw); await gpw.screenshot({path: SP + '/gps-off-steps.png'});
  await gpw.evaluate(() => { localStorage.removeItem('gpsMode'); localStorage.removeItem('gpsPerm'); });
  await gpw.close();
  // an iPhone: Safari asks again when the page opens anew — "Ask again" reloads; the steps cover Location Services and Safari's setting
  const ictx = await newCtx({userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1', viewport: {width: 390, height: 844}});
  const ip = await page(ictx);
  await ip.addInitScript(gpsStub);
  await ip.goto(BASE + 'worker-punch.html?t=tok-new');
  await ip.evaluate(() => { localStorage.setItem('gpsPerm', 'denied'); localStorage.setItem('gpsMode', 'denied'); });
  await ip.reload();
  gq.ios = await waitFor(ip, () => document.querySelector('[data-testid="gps-steps"]')?.dataset.kind === 'denied' && !!document.querySelector('[data-testid="gps-reopen"]'), 15000);
  gq.iosSteps = await ip.evaluate(() => [...document.querySelectorAll('[data-testid="gps-steps"] li')].map(x => x.textContent).join(' | '));
  await painted(ip); await ip.screenshot({path: SP + '/gps-steps-iphone.png'});
  await ip.evaluate(() => { localStorage.setItem('gpsPerm', 'prompt'); localStorage.setItem('gpsMode', 'ok'); });
  await ip.click('[data-testid="gps-reopen"]');
  gq.iosReopen = await waitFor(ip, () => document.querySelector('[data-testid="gps-steps"]')?.dataset.kind === 'ask', 15000);
  await ictx.close();
  ok(gq.intro && gq.allowed && gq.denied && /blocked for this app/.test(gq.chip) && gq.notice && gq.steps === 2 && /Try again/.test(gq.retry) && gq.again && gq.back
    && gq.dismissed && gq.askedAgain && gq.off && gq.ios && /Location Services/.test(gq.iosSteps) && /Safari/.test(gq.iosSteps) && gq.iosReopen,
    'punch: GPS — the first entry says it is needed and asks; a refusal opens the steps for this phone (Android / iPhone), a closed question is asked again, location off has its step; a reading brings the punch back ' + JSON.stringify(gq));
  // ── Stage 5b: a day the worker can't work, a shift offered to a colleague and confirmed by the manager, the pay estimate ──
  await srv('/swapSetup');
  await p.goto(BASE + 'worker-punch.html?t=tok-new');
  await waitFor(p, () => !document.getElementById('screenPunch').classList.contains('hidden'), 15000);
  // A day from the server's today on (the browser's clock is E2E_NOW, which can be days behind), in the shown month or the next.
  const sd = new Date(Date.now() + 86400000), rqKey = sd.getFullYear() + '-' + String(sd.getMonth() + 1).padStart(2, '0') + '-' + String(sd.getDate()).padStart(2, '0');
  const openDay = async () => {
    await p.evaluate(k => { window.__rqKey = k; }, rqKey);
    // a sheet still closing goes back to this month as it hides: a plate of the next month found now is gone a moment later
    await waitFor(p, () => document.getElementById('screenSchedule').classList.contains('hidden'), 8000);
    await p.click('[data-testid="tile-schedule"]');
    await waitFor(p, () => !document.getElementById('screenSchedule').classList.contains('hidden'));
    // ...and that may still happen after this check: the plate is found again until the tap lands
    for (let tries = 0; tries < 5; tries++) {
      for (let i = 0; i < 2 && !(await p.$(`.sp-plate[data-date="${rqKey}"]`)); i++) { await p.click('#scheduleContent .sched-nav[aria-label="Next month"]');
        await p.waitForSelector(`.sp-plate[data-date="${rqKey}"]`, {timeout: 2000}).catch(() => {}); } // the next month drawn with the day
      try { await p.click(`.sp-plate[data-date="${rqKey}"]`, {timeout: 4000}); } catch (e) { continue; }
      if (await waitFor(p, () => !!document.getElementById('naToggle'), 4000)) return true;
    }
    return false;
  };
  const plateText = () => p.evaluate(k => (document.querySelector(`.sp-plate[data-date="${k}"]`) || {}).innerText || '', rqKey);
  const rq5 = {open: await openDay()};
  await p.click('#naToggle');
  rq5.na = await waitFor(p, () => /Can't work/.test((document.querySelector('.sp-plate[data-date="' + window.__rqKey + '"]') || {}).innerText || ''), 8000);
  rq5.na = rq5.na || /Can't work/.test(await plateText());
  await p.click('#offerOpen'); await p.click('#offerTo');
  await p.click('[cmdk-item]:has-text("Dana Levi")');
  await p.click('#offerSend');
  await waitFor(p, () => /Sent to your manager/.test(document.body.innerText), 8000);
  rq5.offered = /Offered to Dana Levi · waiting for the manager/.test(await plateText());
  let st5 = await srv('/swapState');
  const reqU = st5.requests['u_w1_' + rqKey] || {}, reqS = st5.requests['s_w1_' + rqKey] || {};
  rq5.stored = reqU.kind === 'unavailable' && reqS.status === 'pending' && reqS.toWorkerId === 'w2' && reqS.start === '08:00' && reqS.end === '16:00';
  rq5.unchanged = !(st5.dateShifts.w1 || {})[rqKey] && !(st5.dateShifts.w2 || {})[rqKey];
  ok(rq5.open && rq5.na && rq5.offered && rq5.stored && rq5.unchanged, 'punch: the worker marks a day they can\'t work and offers its shift to a colleague; the schedule is unchanged until the manager confirms ' + JSON.stringify(rq5));
  // The manager sees both on the Schedule tab and confirms the offer with one tap.
  const mctx5 = await newCtx(), mp5 = await page(mctx5);
  await login(mp5, BASE + 'schedule-manager.html', 'owner1', 'owner-pass-1');
  await waitFor(mp5, () => typeof workers !== 'undefined' && workers.length === 2, 15000);
  await mp5.evaluate(() => switchTab('schedule'));
  const mgr = {list: await waitFor(mp5, () => document.querySelectorAll('#scheduleRoot [data-testid="shift-req"]').length === 2, 15000)};
  mgr.text = await mp5.evaluate(() => document.querySelector('#scheduleRoot [data-testid="sched-requests"]').innerText.replace(/\s+/g, ' '));
  // the day the worker can't work shows on its day line too
  await mp5.click('#scheduleRoot [data-testid="sched-worker"][data-id="w1"] > [data-slot="plate"] > [role="button"]', {position: {x: 30, y: 14}}).catch(() => {});
  mgr.dayLine = await mp5.evaluate(k => (document.querySelector(`#scheduleRoot [data-testid="sched-worker"][data-id="w1"] [data-testid="sched-day"][data-date="${k}"]`) || {}).innerText || 'not this week', rqKey);
  await mp5.click('#scheduleRoot [data-testid="sr-ok"]');
  mgr.toast = await waitFor(mp5, () => /Shift handed over/.test(document.body.innerText), 8000);
  mgr.saved = await waitFor(mp5, () => !document.querySelector('#scheduleRoot [data-testid="sr-ok"]'), 8000);
  // the manager's autosave (its 800 ms debounce and the write) read back on the server
  st5 = (await untilSrv('/swapState', st => ((st.requests['s_w1_' + rqKey] || {}).status === 'confirmed')
    && /"type":"off"/.test(JSON.stringify((st.dateShifts.w1 || {})[rqKey])) && /"type":"work"/.test(JSON.stringify((st.dateShifts.w2 || {})[rqKey])))) || await srv('/swapState');
  mgr.status = (st5.requests['s_w1_' + rqKey] || {}).status;
  mgr.avi = JSON.stringify((st5.dateShifts.w1 || {})[rqKey]); mgr.dana = JSON.stringify((st5.dateShifts.w2 || {})[rqKey]);
  // (mgr.list: exactly the two upcoming requests — the day off seeded in 2020 is not shown: the query reads from today on)
  ok(mgr.list && /Avi Cohen → Dana Levi/.test(mgr.text) && /Can't work/.test(mgr.text) && (/Can't work/.test(mgr.dayLine) || mgr.dayLine === 'not this week') && mgr.toast && mgr.status === 'confirmed'
    && /"type":"off"/.test(mgr.avi) && /"type":"work"/.test(mgr.dana) && /08:00/.test(mgr.dana) && /16:00/.test(mgr.dana),
    'schedule: the manager sees the day off and the offer, one tap hands the shift over (Avi off, Dana works that date) ' + JSON.stringify(mgr));
  ok(mp5.errs.length === 0, 'schedule: no page errors with the workers\' requests ' + mp5.errs.join(' | '));
  await mctx5.close();
  // Back on the punch page: the offer shows as handed over and the day as a day off.
  await p.evaluate(() => document.querySelector('#screenSchedule .sheet-grab').click());
  const after5 = {open: await openDay()};
  after5.text = await waitFor(p, () => /Handed over to Dana Levi/.test((document.querySelector('.sp-plate[data-date="' + window.__rqKey + '"]') || {}).innerText || ''), 10000);
  after5.plate = await plateText();
  ok(/Handed over to Dana Levi/.test(after5.plate) && /Day off/.test(after5.plate), 'punch: the worker sees the shift handed over and the day off ' + JSON.stringify(after5));
  await p.evaluate(() => document.querySelector('#screenSchedule .sheet-grab').click());
  // The pay estimate: the same figures as My Hours, from the one payroll copy.
  await p.click('[data-testid="tile-hours"]');
  ok(await waitFor(p, () => !!document.getElementById('payslipBtn'), 10000), 'punch: My Hours has "Download for the month"');
  const payTot = await p.evaluate(() => document.querySelector('#hoursContent .pay-r.tot b').textContent);
  const [pop] = await Promise.all([p.waitForEvent('popup'), p.click('#payslipBtn')]);
  await pop.evaluate(() => { window.print = () => {}; }).catch(() => {});
  await pop.waitForSelector('#payslipSum', {timeout: 5000}).catch(() => {});
  const slip = await pop.evaluate(() => ({tot: (document.querySelector('#payslipSum .tot td:last-child') || {}).textContent, title: document.title, note: /estimate before deductions/.test(document.body.innerText)})).catch(e => ({err: String(e)}));
  ok(slip.tot && slip.tot === payTot && /Pay estimate/.test(slip.title) && slip.note, 'punch: the month\'s pay estimate has the same total as My Hours and says it is before deductions ' + JSON.stringify({payTot, slip}));
  await pop.close().catch(() => {});
  ok(p.errs.length === 0, 'punch: no page errors ' + p.errs.join(' | '));
  // ── Two devices of one firm (store.ts → merged save): changes kept on A while its save failed are saved
  // against the base they were edited from, so a worker B added meanwhile, and B's edit of another worker, stay ──
  {
    const ca = await newCtx(); let pa = await page(ca);
    await login(pa, BASE + 'schedule-manager.html', 'owner1', 'owner-pass-1');
    ok(await waitFor(pa, () => typeof workers !== 'undefined' && workers.some(w => w.id === 'w1') && !!localStorage.getItem(STORAGE_KEY() + '_base'), 15000), 'two devices: A loads and keeps a save base next to its cache');
    const a1 = await pa.evaluate(async () => {
      const b = await loadFirestoreBackend(), keep = b.saveSchedule;
      let tried = false;
      b.saveSchedule = async () => { tried = true; throw new Error('offline'); };   // A's save fails (offline)
      workers.find(w => w.id === 'w1').e2eNote = 'from A';
      autoSave();
      // the save tried (after its 800 ms debounce) and failed, not a fixed pause
      await T.until(() => tried, 8000);
      b.saveSchedule = keep;
      return {unsaved: hasUnsavedLocal(), cached: /from A/.test(localStorage.getItem(STORAGE_KEY()) || '')};
    });
    await pa.close();
    const cb = await newCtx(); const pb = await page(cb);
    await login(pb, BASE + 'schedule-manager.html', 'owner1', 'owner-pass-1');
    ok(await waitFor(pb, () => typeof workers !== 'undefined' && workers.some(w => w.id === 'w2'), 15000), 'two devices: B loads');
    const b1 = await pb.evaluate(async () => {
      workers.push({id: 'wB', name: 'Added On B', clientIds: [], token: 'tok-wb', status: 'active', schedule: []});
      workers.find(w => w.id === 'w2').e2eNote = 'from B';
      return gsSave(getDataObj());
    });
    await cb.close();
    // A opens again: its kept changes are saved, merged with what B did.
    pa = await page(ca);
    await pa.goto(BASE + 'schedule-manager.html');
    const merged = await waitFor(pa, () => typeof workers !== 'undefined' && workers.some(w => w.id === 'wB') && !hasUnsavedLocal(), 20000);
    const a2 = await pa.evaluate(async () => {
      const d = await (await loadFirestoreBackend()).loadSchedule(fsTenantId(), false);
      const w = id => d.workers.find(x => x.id === id) || {};
      return {wB: !!d.workers.find(x => x.id === 'wB'), w1: w('w1').e2eNote, w2: w('w2').e2eNote, local2: (workers.find(x => x.id === 'w2') || {}).e2eNote};
    });
    ok(a1.unsaved && a1.cached && b1 && merged && a2.wB && a2.w1 === 'from A' && a2.w2 === 'from B' && a2.local2 === 'from B',
      'two devices: A\'s unsaved change is saved without deleting the worker B added or undoing B\'s edit ' + JSON.stringify({a1, b1, merged, a2}));
    // A full localStorage: the cache writes fail, the save still reaches Firestore and the punches stay (in memory).
    const qt = await pa.evaluate(async () => {
      const set = Storage.prototype.setItem;
      Storage.prototype.setItem = function (k, v) { if (/^schedMgr_v1|^punchLog/.test(k)) throw new DOMException('full', 'QuotaExceededError'); return set.call(this, k, v); };
      try {
        clients.find(c => c.id === 'c2').e2eNote = 'quota';
        autoSave();
        let saved = false;
        for (let i = 0; i < 40 && !saved; i++) {
          await T.tick(250);
          const d = await (await loadFirestoreBackend()).loadSchedule(fsTenantId(), false);
          saved = (d.clients.find(c => c.id === 'c2') || {}).e2eNote === 'quota';
        }
        const n = getPunchLog().length;
        savePunchLog(getPunchLog().concat([{id: 'quota-p', workerId: 'w1', workerName: 'Avi Cohen', type: 'in', ts: new Date().toISOString(), time: '08:00'}]));
        return {saved, punches: getPunchLog().length === n + 1 && getPunchLog().some(e => e.id === 'quota-p')};
      } finally {
        Storage.prototype.setItem = set;
        savePunchLog(getPunchLog().filter(e => e.id !== 'quota-p'));
      }
    });
    ok(qt.saved && qt.punches, 'quota: with localStorage full the save still reaches Firestore and a punch is kept in memory ' + JSON.stringify(qt));
    // Approving a long hours sheet: more rows than one Firestore batch (500 writes) takes.
    const big = await pa.evaluate(async () => {
      const entries = [], d0 = new Date(2025, 0, 1);
      for (let i = 0; i < 300; i++) {
        const d = new Date(d0); d.setDate(d.getDate() + i);
        entries.push({workerId: 'w2', date: String(d.getDate()).padStart(2, '0') + '/' + String(d.getMonth() + 1).padStart(2, '0') + '/' + d.getFullYear(), inTime: '08:00', outTime: '12:00'});
      }
      const s = await (await fetch(API_URL, {method: 'POST', body: JSON.stringify({action: 'savePendingHoursBatch', fileName: 'big', entries})})).json();
      const a = await (await fetch(API_URL, {method: 'POST', body: JSON.stringify({action: 'approvePendingHours', batchId: s.batchId})})).json();
      const punches = await (await loadFirestoreBackend()).punchesOfBatch(fsTenantId(), s.batchId);
      const q = await (await fetch(API_URL, {method: 'POST', body: JSON.stringify({action: 'loadPendingHours'})})).json();
      return {saved: s.count, approved: a.ok ? a.created : a.error, punches: punches.length, status: ((q.batches || []).find(b => b.batchId === s.batchId) || {}).status};
    });
    ok(big.saved === 300 && big.approved === 300 && big.punches === 600 && big.status === 'approved', 'hours: a 300-row batch is approved (punches in batch writes of 450) ' + JSON.stringify(big));
    // An approve that failed part way left some punches: rejecting the batch deletes them.
    const rj = await pa.evaluate(async () => {
      const b = await loadFirestoreBackend();
      const entries = [{workerId: 'w2', date: '05/02/2025', inTime: '08:00', outTime: '12:00'}, {workerId: 'w2', date: '06/02/2025', inTime: '08:00', outTime: '12:00'}];
      const s = await (await fetch(API_URL, {method: 'POST', body: JSON.stringify({action: 'savePendingHoursBatch', fileName: 'partial', entries})})).json();
      await b.savePunch(fsTenantId(), {id: 'imp-' + s.batchId + '-0-in', workerId: 'w2', workerName: 'x', type: 'in', time: '08:00', date: '05/02/2025', ts: new Date(2025, 1, 5, 8).toISOString(), clientId: '', notes: '', gpsWarnings: []});
      const before = (await b.punchesOfBatch(fsTenantId(), s.batchId)).length;
      const r = await (await fetch(API_URL, {method: 'POST', body: JSON.stringify({action: 'rejectPendingHours', batchId: s.batchId})})).json();
      const after = (await b.punchesOfBatch(fsTenantId(), s.batchId)).length;
      const q = await (await fetch(API_URL, {method: 'POST', body: JSON.stringify({action: 'loadPendingHours'})})).json();
      return {before, ok: !!r.ok, after, status: ((q.batches || []).find(x => x.batchId === s.batchId) || {}).status};
    });
    ok(rj.before === 1 && rj.ok && rj.after === 0 && rj.status === 'rejected', 'hours: rejecting a batch after a partial approve deletes its imported punches ' + JSON.stringify(rj));
    // Only a position moved (a record deleted or moved above it): the position alone is written (an update of sortIndex),
    // so a field another device changed meanwhile is kept; a moved record another device deleted is not brought back.
    const direct = body => fetch(FN_URL + '/clientDirect', {method: 'POST', body: JSON.stringify(body)});
    await pa.evaluate(async () => {
      const b = await loadFirestoreBackend();
      const d = await b.loadSchedule(fsTenantId(), false);
      d.clients.push({id: 'cMv1', name: 'Move One'}, {id: 'cMv2', name: 'Move Two'});
      await b.saveSchedule(fsTenantId(), d);
      window.__mvD = d;
    });
    await direct({id: 'cMv1', fields: {e2eDirect: 'other device'}});
    const mv = await pa.evaluate(async () => {
      const b = await loadFirestoreBackend(), d = window.__mvD, t = fsTenantId();
      const swap = x => { const i = x.clients.findIndex(c => c.id === 'cMv1'), j = x.clients.findIndex(c => c.id === 'cMv2'); [x.clients[i], x.clients[j]] = [x.clients[j], x.clients[i]]; };
      swap(d);
      const r = await b.saveSchedule(t, d);
      const after = await b.loadSchedule(t, false);
      const ids = after.clients.map(c => c.id);
      window.__mvD = after;
      return {written: r.written, order: ids.indexOf('cMv2') < ids.indexOf('cMv1'), kept: (after.clients.find(c => c.id === 'cMv1') || {}).e2eDirect};
    });
    await direct({id: 'cMv2', delete: true});
    const mvGone = await pa.evaluate(async () => {
      const b = await loadFirestoreBackend(), d = window.__mvD, t = fsTenantId();
      const i = d.clients.findIndex(c => c.id === 'cMv1'), j = d.clients.findIndex(c => c.id === 'cMv2');
      [d.clients[i], d.clients[j]] = [d.clients[j], d.clients[i]];
      const r = await b.saveSchedule(t, d).catch(e => ({error: String(e && (e.code || e.message))}));
      const after = await b.loadSchedule(t, false);
      const ids = after.clients.map(c => c.id);
      after.clients = after.clients.filter(c => c.id !== 'cMv1');
      await b.saveSchedule(t, after);   // the check's own client gone again
      return {ok: r.ok === true, written: r.written, error: r.error, back: ids.includes('cMv2'), one: ids.includes('cMv1')};
    });
    ok(mv.written === 2 && mv.order && mv.kept === 'other device' && mvGone.ok && mvGone.written === 1 && !mvGone.back && mvGone.one,
      'save: a move writes only the positions (a field changed elsewhere kept); a moved record deleted elsewhere stays deleted ' + JSON.stringify({mv, mvGone}));
    // A cache from before the save base (_unsaved, no _base) while another device edited a worker: the server's copy of
    // every worker it has is kept (nothing overwritten or deleted), a worker only on this device is saved.
    await pa.evaluate(async () => {
      const b = await loadFirestoreBackend();
      const d = await b.loadSchedule(fsTenantId(), false);
      d.workers.find(w => w.id === 'w2').e2eNote = 'other device';
      await b.saveSchedule(fsTenantId(), d);
      const c = JSON.parse(localStorage.getItem(STORAGE_KEY()));
      c.workers.find(w => w.id === 'w1').e2eNote = 'legacy cache';
      c.workers.push({id: 'wLegacy', name: 'Added Offline', clientIds: [], token: 'tok-wl', status: 'active', schedule: []});
      localStorage.setItem(STORAGE_KEY(), JSON.stringify(c));
      localStorage.setItem(UNSAVED_KEY(), String(Date.now()));
      localStorage.removeItem(STORAGE_KEY() + '_base');
    });
    await pa.goto(BASE + 'schedule-manager.html');
    const lg = await waitFor(pa, () => typeof workers !== 'undefined' && workers.some(w => w.id === 'w2' && w.e2eNote === 'other device') && !hasUnsavedLocal(), 20000);
    const lc = await pa.evaluate(async () => {
      const d = await (await loadFirestoreBackend()).loadSchedule(fsTenantId(), false);
      const w = id => d.workers.find(x => x.id === id) || {};
      return {w1: w('w1').e2eNote, w2: w('w2').e2eNote, wL: !!d.workers.find(x => x.id === 'wLegacy'), wB: !!d.workers.find(x => x.id === 'wB'), base: !!localStorage.getItem(STORAGE_KEY() + '_base')};
    });
    ok(lg && lc.w1 === 'from A' && lc.w2 === 'other device' && lc.wL && lc.wB && lc.base,
      'legacy cache: a save with no base keeps the server copies and saves the worker added offline ' + JSON.stringify({lg, lc}));
    // Sign-out with a change that could not be saved: the user is asked, and on Cancel nothing is removed.
    const so = await pa.evaluate(async () => {
      const b = await loadFirestoreBackend(), keep = b.saveSchedule;
      b.saveSchedule = async () => { throw new Error('offline'); };
      let asked = '';
      const conf = window.confirm;
      window.confirm = m => { asked = m; return false; };
      try {
        workers.find(w => w.id === 'w1').e2eNote = 'not saved yet';
        autoSave();
        await ManagerBridge.signOut();
        // negative: 3 s after Cancel nothing removes the kept change (no condition can stand for "nothing happens")
        await T.tick(3000);
        return {asked: !!asked, cache: /not saved yet/.test(localStorage.getItem(STORAGE_KEY()) || ''), unsaved: hasUnsavedLocal()};
      } finally { window.confirm = conf; b.saveSchedule = keep; }
    });
    ok(so.asked && so.cache && so.unsaved, 'sign-out: an unsaved change is not removed without asking ' + JSON.stringify(so));
    // Saved once the server is back, then sign-out goes through without asking.
    const so2 = await pa.evaluate(async () => {
      autoSave();
      for (let i = 0; i < 40 && hasUnsavedLocal(); i++) await T.tick(250);
      const d = await (await loadFirestoreBackend()).loadSchedule(fsTenantId(), false);
      return {saved: (d.workers.find(w => w.id === 'w1') || {}).e2eNote === 'not saved yet', unsaved: hasUnsavedLocal()};
    });
    ok(so2.saved && !so2.unsaved, 'sign-out: the kept change is saved when the server answers again ' + JSON.stringify(so2));
    // A server load landing while an edit's 800 ms save has not run yet (the retry after a failed load): the
    // edit is kept and saved, merged with that server copy, not replaced by it.
    const asl = await pa.evaluate(async () => {
      const b = await loadFirestoreBackend();
      const gd = await b.loadSchedule(fsTenantId(), false);
      workers.find(w => w.id === 'w1').e2eNote = 'edited before the reload';
      autoSave();
      const applied = applyServerLoad(gd);
      const local = (workers.find(w => w.id === 'w1') || {}).e2eNote;
      let server = '';
      for (let i = 0; i < 40 && server !== 'edited before the reload'; i++) {
        await T.tick(250);
        server = ((await b.loadSchedule(fsTenantId(), false)).workers.find(w => w.id === 'w1') || {}).e2eNote;
      }
      for (let i = 0; i < 20 && hasUnsavedLocal(); i++) await T.tick(250);
      return {applied, local, server, unsaved: hasUnsavedLocal()};
    });
    ok(!asl.applied && asl.local === 'edited before the reload' && asl.server === 'edited before the reload' && !asl.unsaved,
      'reload: a server load arriving before a pending save keeps the edit and saves it ' + JSON.stringify(asl));
    // The page goes away (a super-admin's firm switch, Update on the new-version bar, F5) while an edit waits for its
    // 800 ms save: pagehide keeps it on the device under the _unsaved flag of the firm it was made in — not of the firm
    // the session already names — and the next save sends it.
    const ph = await pa.evaluate(async () => {
      const key = STORAGE_KEY(), raw = localStorage.getItem('schedMgr_session'), s = JSON.parse(raw);
      const before = hasUnsavedLocal();
      workers.find(w => w.id === 'w1').e2eNote = 'edited before the page went away';
      autoSave();
      localStorage.setItem('schedMgr_session', JSON.stringify(Object.assign({}, s, {viewingTenantId: 'tenant-other'})));
      window.dispatchEvent(new PageTransitionEvent('pagehide', {persisted: false}));
      localStorage.setItem('schedMgr_session', raw);
      const kept = /edited before the page went away/.test(localStorage.getItem(key) || ''), flag = hasUnsavedLocal();
      const other = !!localStorage.getItem('schedMgr_v1_tenant-other') || !!localStorage.getItem('schedMgr_v1_tenant-other_unsaved');
      for (let i = 0; i < 40 && hasUnsavedLocal(); i++) await T.tick(250);
      const d = await (await loadFirestoreBackend()).loadSchedule(fsTenantId(), false);
      return {before, kept, flag, other, saved: (d.workers.find(w => w.id === 'w1') || {}).e2eNote === 'edited before the page went away', after: hasUnsavedLocal()};
    });
    ok(!ph.before && ph.kept && ph.flag && !ph.other && ph.saved && !ph.after,
      'reload: an edit still waiting for its save when the page goes away is kept on the device and then saved ' + JSON.stringify(ph));
    // Another firm opened on this device still has changes kept after a failed save: sign-out removes every
    // firm's data, so it asks first, and on Cancel nothing is removed.
    const of = await pa.evaluate(async () => {
      localStorage.setItem('schedMgr_v1_tenant-zz', JSON.stringify({workers: [{id: 'wz', name: 'Other firm worker', clientIds: []}], clients: [], suppliers: []}));
      localStorage.setItem('schedMgr_v1_tenant-zz_unsaved', String(Date.now()));
      let asked = '';
      const conf = window.confirm;
      window.confirm = m => { asked = m; return false; };
      try {
        await Promise.race([ManagerBridge.signOut(), T.tick(15000)]);
        return {asked: !!asked, kept: !!localStorage.getItem('schedMgr_v1_tenant-zz') && !!localStorage.getItem('schedMgr_v1_tenant-zz_unsaved'), session: !!localStorage.getItem('schedMgr_session')};
      } finally {
        window.confirm = conf;
        localStorage.removeItem('schedMgr_v1_tenant-zz'); localStorage.removeItem('schedMgr_v1_tenant-zz_unsaved');
      }
    });
    ok(of.asked && of.kept && of.session, 'sign-out: another firm\'s unsaved changes on this device are not removed without asking ' + JSON.stringify(of));
    // Really offline (the network off, not a stubbed save): the Firestore commit never settles, yet Sign out
    // asks within seconds; Cancel keeps the change, and it is saved once the network is back.
    await ca.setOffline(true);
    const so3 = await pa.evaluate(async () => {
      let asked = '';
      const conf = window.confirm;
      window.confirm = m => { asked = m; return false; };
      try {
        workers.find(w => w.id === 'w1').e2eNote = 'offline edit';
        autoSave();
        // the save under way (its 800 ms debounce run: runSave writes the cache before its commit, which hangs offline)
        await T.until(() => /offline edit/.test(localStorage.getItem(STORAGE_KEY()) || ''), 5000);
        const t0 = Date.now();
        await Promise.race([ManagerBridge.signOut(), T.tick(15000)]);
        return {asked: !!asked, ms: Date.now() - t0, cache: /offline edit/.test(localStorage.getItem(STORAGE_KEY()) || ''), unsaved: hasUnsavedLocal(), session: !!localStorage.getItem('schedMgr_session')};
      } finally { window.confirm = conf; }
    });
    await ca.setOffline(false);
    // The pending commit lands by itself once Firestore reconnects; a save the SDK refused offline is sent again.
    let back = await waitFor(pa, () => !hasUnsavedLocal(), 30000);
    if (!back) { await pa.evaluate(() => autoSave()); back = await waitFor(pa, () => !hasUnsavedLocal(), 30000); }
    const so4 = await pa.evaluate(async () => ((await (await loadFirestoreBackend()).loadSchedule(fsTenantId(), false)).workers.find(w => w.id === 'w1') || {}).e2eNote);
    ok(so3.asked && so3.ms < 7000 && so3.cache && so3.unsaved && so3.session && back && so4 === 'offline edit',
      'sign-out offline: asked within seconds (no hang on the pending commit), Cancel keeps the change, saved once back online ' + JSON.stringify({so3, back, so4}));
    ok(pa.errs.length === 0, 'two devices: no page errors ' + pa.errs.join(' | '));
    await ca.close();
  }
  ok(external.filter(u=>/script\.google\.com/.test(u)).length === 0, 'still no request to script.google.com');
  await b.close();
  console.log(fails ? fails + ' FAILED' : 'ALL PASSED');
  process.exit(fails ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
