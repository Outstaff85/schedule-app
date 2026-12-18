const { chromium } = require('playwright');
const fs = require('fs');
// Screenshots go to E2E_OUT (default: tests/e2e/out, git-ignored).
const SP = process.env.E2E_OUT || (__dirname + '/out');
fs.mkdirSync(SP, {recursive: true});
const FB = 'https://www.gstatic.com/firebasejs/12.19.0/';
const BUNDLE = fs.readFileSync(__dirname + '/build/firebase-all.js', 'utf8');
// the ports: the usual ones, or a parallel run's own (ports.js, parallel.sh)
const { BASE, FN_URL, EMU_PORTS } = require('./ports');
let fails = 0;
// A failed check is also printed as a GitHub annotation (::error::), so CI shows it without the log.
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c){ fails++; if (process.env.GITHUB_ACTIONS) console.log('::error::' + String(m).replace(/\r?\n/g, ' ').slice(0, 900)); } };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const srv = async path => (await fetch(FN_URL + path, {method:'POST', body:'{}'})).json();
// an old scan sidecar seeded on the emulator (no browser writes one since documents plan N6)
const putSidecar = async body => (await fetch(FN_URL + '/putSidecar', {method:'POST', body: JSON.stringify(body)})).json();

(async () => {
  const b = await chromium.launch(process.env.CHROMIUM_PATH ? {executablePath: process.env.CHROMIUM_PATH} : {});
  const external = [];
  // reducedMotion: og.css cuts every animation and transition to .01 ms, so no check waits out a slide or a fade
  async function newCtx(opts={}){
    const ctx = await b.newContext({reducedMotion: 'reduce', ...opts});
    // the emulators' ports for the page (src/lib/firestore-backend.ts), beside fsEmulator below
    await ctx.addInitScript(ports => localStorage.setItem('fsEmulatorPorts', ports), EMU_PORTS);
    // The page's clock starts at E2E_NOW (run.sh), the day server.py seeds from.
    if (process.env.E2E_NOW) await ctx.clock.install({time: new Date(process.env.E2E_NOW)});
    await ctx.route('**/*', async r => {
      const u = r.request().url();
      if (u.startsWith('http://127.0.0.1')) return r.continue();
      if (u === FB + 'firebase-app.js') return r.fulfill({status:200, contentType:'application/javascript', headers:{'Access-Control-Allow-Origin':'*'}, body:BUNDLE});
      if (u.startsWith(FB)) return r.fulfill({status:200, contentType:'application/javascript', headers:{'Access-Control-Allow-Origin':'*'}, body:`export * from '${FB}firebase-app.js';`});
      const fn = (u.match(/cloudfunctions\.net\/(login|users_admin|punch|supplier|hours|ai_read|weather|contract_templates|sign_documents)$/) || [])[1];
      if (fn) {
        if (r.request().method() === 'OPTIONS') return r.fulfill({status:204, headers:{'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'*','Access-Control-Allow-Methods':'POST'}});
        const h = r.request().headers();
        const res = await fetch(FN_URL + '/' + fn, {method:'POST', body:r.request().postData(), headers: h.authorization ? {Authorization: h.authorization} : {}});
        return r.fulfill({status:res.status, contentType:'application/json', headers:{'Access-Control-Allow-Origin':'*'}, body: await res.text()});
      }
      if (/fonts\.g|cdnjs|tabler|jsdelivr|unpkg/.test(u)) return r.fulfill({status:200, body:''});
      external.push(u);
      return r.fulfill({status:200, body:''});
    });
    await ctx.addInitScript(() => {
      // The worker windows are React (stage 6c-2): a field is filled as a person types (the input event).
      window.T = {
        tick: (ms = 0) => new Promise(r => setTimeout(r, ms)),
        // the user window (React, stage 6f-2): a tile's tick box, Save and its error line
        q: sel => document.querySelector('#userFormModal ' + sel),
        tile: (group, k) => document.querySelector('#userFormModal [data-testid="' + group + '"] [data-k="' + k + '"]'),
        ticked: group => [...document.querySelectorAll('#userFormModal [data-testid="' + group + '"] [data-k]')].filter(x => x.dataset.state === 'checked').map(x => x.dataset.k).join(','),
        // Save: the click, then the save running (the button off), then the save over — the button back (with its error,
        // or after the window closed and the list was read again, userSaved) or gone
        // (React draws after a microtask: a test ticks before it clicks Save, so Save sees the last change)
        async save(){ const open = () => document.getElementById('userFormOverlay').classList.contains('open'), btn = () => document.querySelector('#userFormModal [data-testid="user-save"]');
          const err0 = T.err();
          btn().click();
          // the click drawn: the save running (the button off), or over already (the window closed, the error line changed);
          // a refusal with the same error line as before ends this wait by its time-out only
          await T.until(() => !open() || !btn() || btn().disabled || T.err() !== err0, 1000);
          await T.until(() => !btn() || !btn().disabled, 15000); },
        err: () => { const e = document.querySelector('#userFormModal [data-testid="user-error"]'); return e ? e.textContent : ''; },
        async until(fn, ms = 8000){ const end = Date.now() + ms; while (Date.now() < end){ if (fn()) return true; await new Promise(r => setTimeout(r, 100)); } return !!fn(); },
        // until() for an async check (a server read): true once it holds, false at the time-out
        async poll(fn, ms = 15000){ const end = Date.now() + ms; for (;;){ try { if (await fn()) return true; } catch (e) {} if (Date.now() > end) return false; await new Promise(r => setTimeout(r, 150)); } },
        // the user window drawn for this login (id) or a new one ('')
        opened: (id, ms = 8000) => T.until(() => { const w = document.querySelector('#userFormModal [data-testid="user-window"]'); return !!w && document.getElementById('userFormOverlay').classList.contains('open') && w.dataset.edit === id; }, ms),
        fill(sel, v){ const el = typeof sel === 'string' ? (document.getElementById(sel) || document.querySelector(sel)) : sel;
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, v); el.dispatchEvent(new Event('input', {bubbles: true})); el.dispatchEvent(new Event('change', {bubbles: true})); },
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
  const page = async ctx => { const p = await ctx.newPage(); p.errs = []; p.on('pageerror', e => p.errs.push(e.message)); p.on('dialog', d => d.accept()); return p; };
  const waitFor = async (p, fn, ms=10000) => { const end = Date.now()+ms; while (Date.now() < end) { try { if (await p.evaluate(fn)) return true; } catch (e) {} await sleep(150); } return false; };
  const login = async (p, url, u, pw) => {
    await p.goto(url);
    await p.waitForSelector('#loginScreen', {state:'visible'});
    await p.fill('#loginUsername', u); await p.fill('#loginPassword', pw);
    // the sign-in reloads the page (signIn → location.reload): its wait is set before the click, so a quick reload
    // is not missed (a wait set after it would sit out its whole time-out); the caller awaits p.signedIn
    p.signedIn = p.waitForNavigation().catch(()=>{});
    await p.click(await p.$('#loginBtn') ? '#loginBtn' : 'button[onclick="submitLogin()"]');
  };

  // reload() returns once the page has loaded; every caller then waits for its data (waitFor)
  const reload = async p => { await p.reload(); };
  // The user window's "Rights come from": a template picked by its id (it also sets the role).
  const pickTemplate = async (p, tid) => {
    const sel = '#userFormModal [data-testid="user-template"]';
    if (!(await p.isVisible(sel))) await p.click('#userFormModal [data-sec="sections"] [data-slot="accordion-trigger"]');
    await p.click(sel);
    const opt = '[role="option"][data-tid="' + tid + '"]', want = ((await p.textContent(opt)) || '').replace(/\s+/g, ' ').trim();
    await p.click(opt);
    // the pick drawn: the list closed and the field showing the template (its role and ticks come in the same draw)
    await p.waitForFunction(([sel, want]) => !document.querySelector('[role="option"]') && (document.querySelector(sel) || {textContent: ''}).textContent.replace(/\s+/g, ' ').includes(want),
      [sel, want], {timeout: 8000}).catch(() => {});
  };

  // ── Owner creates an HR login and assigns Dana (w2) to it ──
  let ctx = await newCtx(); let p = await page(ctx);
  await login(p, BASE + 'schedule-manager.html', 'owner1', 'owner-pass-1');
  await p.signedIn;
  ok(await waitFor(p, () => typeof workers !== 'undefined' && workers.length === 2), 'owner: workers load');
  const made = await p.evaluate(async () => {
    workers[0].docId = '000000018'; await gsSave(getDataObj());
    switchTab('admin'); switchAdminPane('users');
    openCreateUserForm(); await T.opened('');
    // a new login has no role switch: it starts on the first template (Staff); the template says the role
    await T.until(() => !/Loading/.test(T.q('[data-testid="user-template"]').innerText) && /\S/.test(T.q('[data-testid="user-template"]').innerText));
    return {noRole: !T.q('[data-testid="user-role"]'), first: T.q('[data-testid="user-template"]').innerText.trim(), commission0: !!document.getElementById('uCommission')};
  });
  await pickTemplate(p, 'hr');
  Object.assign(made, await p.evaluate(async () => {
    const own = T.q('button[data-testid="rights-own"]');
    const r = {role: T.q('[data-testid="user-window"]').dataset.role, tabs: T.ticked('rights-tabs'), own: !!own && own.disabled && own.dataset.state === 'checked',
      shown: T.ticked('rights-shown'), acts: T.ticked('rights-actions'), tpl: T.q('[data-testid="user-template"]').innerText.trim(),
      // a tick an HR can never have is greyed with its reason
      today: T.tile('rights-tabs', 'today').dataset.cap + '|' + T.tile('rights-tabs', 'today').disabled};
    T.fill('uUsername', 'hr1'); T.fill('uPassword', 'hr-pass-111');
    T.fill('uFullName', 'Rina HR'); T.fill('uPhone', '0521112233');
    T.fill('uCommission', '4');
    return r;
  }));
  // The template with Commission (the reduced pay view): picked in the window's Rights come from.
  await pickTemplate(p, 'hrpay');
  Object.assign(made, await p.evaluate(async () => {
    const r = {tabs2: T.ticked('rights-tabs')};
    await T.save();
    await T.until(() => [...document.querySelectorAll('#adminRoot [data-testid="user-row"]')].some(x => x.innerText.includes('Rina HR')), 9000);
    const row = [...document.querySelectorAll('#adminRoot [data-testid="user-row"]')].find(x => x.innerText.includes('Rina HR'));
    r.listed = row ? row.innerText : document.querySelector('#adminRoot').innerText;
    return r;
  }));
  ok(made.noRole && /Accountant/.test(made.first) && !made.commission0 && made.role === 'hr' && /^HR · HR$/.test(made.tpl) && made.tabs === 'schedule,workers,hours' && made.own
    && made.shown === 'seePay' && made.acts === 'editSchedule,editWorkers,editPunches,approveHours,disputeHours,fixHours' && made.today === 'no|true' && made.tabs2 === 'workers,commission,hours',
    'owner: no role switch — the HR template makes it an HR (its flat ticks read-only, own-only on, Today greyed); another template picked ' + JSON.stringify(made).slice(0, 320));
  ok(/Rina HR HR\s*\nlogin: hr1 · 0521112233\nHR with pay\n.*0 workers/.test(made.listed), 'owner: user row: name first, login and phone below, its template, worker count ' + JSON.stringify(made.listed));
  const me = await p.evaluate(async () => {
    const before = document.querySelector('[data-testid=account-btn]').innerText;
    window.prompt = () => 'Avi Owner';
    await editMyName();
    return {before, after: document.querySelector('[data-testid=account-btn]').innerText, sess: getSession().fullName};
  });
  ok(/owner1/.test(me.before) && /Avi Owner/.test(me.after) && me.sess === 'Avi Owner', 'owner: header shows the login until a name is set, then the name ' + JSON.stringify(me));
  const asg = await p.evaluate(async () => {
    const hr = hrUsers()[0];
    await openEditUserForm(hr.id); await T.until(() => T.q('[data-testid="user-window"]') && T.q('[data-testid="user-window"]').dataset.edit === hr.id && T.q('[data-testid="user-add-workers"]'));
    const r = {cardWorkers: !!T.q('[data-sec="workers"]'), roleLocked: !T.q('[data-testid="user-role"]')};
    T.q('[data-testid="user-add-workers"]').click();
    await T.until(() => document.getElementById('hrAssignOverlay').classList.contains('open') && document.querySelector('#hrAssignModal [data-testid="assign-worker"][data-wid="w2"]'));
    r.choices = document.querySelectorAll('#hrAssignModal [data-testid="assign-worker"]').length;
    document.querySelector('#hrAssignModal [data-testid="assign-worker"][data-wid="w2"]').click();
    await T.until(() => document.querySelector('#hrAssignModal [data-testid="assign-worker"][data-wid="w2"]').dataset.state === 'checked', 5000);
    document.querySelector('#hrAssignModal [data-testid="assign-save"]').click();
    await T.until(() => !document.getElementById('hrAssignOverlay').classList.contains('open'), 8000);
    await T.until(() => /Dana Levi/.test((T.q('[data-testid="user-team"]') || {}).textContent || ''), 8000);
    r.hr = hr.id;
    r.dana = workers.find(w => w.id === 'w2').hrId;
    r.inCard = T.q('[data-testid="user-team"]').textContent;
    const b = await loadFirestoreBackend();
    // the assignment on the server: the worker saved with its HR (autoSave), its punches moved to the HR (setPunchesHr)
    await T.poll(async () => {
      const s = (await b.loadSchedule(fsTenantId(), false)).workers.find(x => x.id === 'w2') || {};
      const mv = (await b.punchesBetween(fsTenantId(), new Date(Date.now() - 30*864e5), new Date(Date.now() + 864e5))).filter(x => x.workerId === 'w2');
      return s.hrId === hr.id && mv.length > 0 && mv.every(x => x.hrId === hr.id);
    });
    const ps = await b.punchesBetween(fsTenantId(), new Date(Date.now() - 30*864e5), new Date(Date.now() + 864e5));
    r.punchHr = ps.filter(x => x.workerId === 'w2').map(x => x.hrId);
    r.otherHr = ps.filter(x => x.workerId === 'w1').map(x => x.hrId || null);
    closeModal('userFormOverlay');
    // Worker modal: HR select; card: HR name
    openEditWorker(workers.findIndex(w => w.id === 'w2'));
    r.select = document.getElementById('wHrId') && document.getElementById('wHrId').dataset.value;
    closeModal('workerOverlay');
    openWorkerCard(workers.findIndex(w => w.id === 'w2'));
    r.cardLine = /HR\s*Rina HR/.test(document.getElementById('workerCardModal').innerText);
    closeModal('workerCardOverlay');
    return r;
  });
  ok(asg.cardWorkers && asg.roleLocked && asg.choices === 2, 'owner: HR card has the workers list and the add-workers picker (no role switch: the template says the role)');
  ok(asg.dana === asg.hr && /Dana Levi/.test(asg.inCard), 'owner: bulk assign sets hrId and lists the worker in the HR card');
  ok(asg.punchHr.length === 2 && asg.punchHr.every(h => h === asg.hr) && asg.otherHr.every(h => h === null), 'owner: assigned worker\'s past punches carry the HR, others not ' + JSON.stringify(asg.punchHr));
  ok(asg.select === asg.hr && asg.cardLine, 'owner: worker modal HR select and card show the HR');
  ok(p.errs.length === 0, 'owner: no page errors ' + p.errs.join(' | '));
  const hrUid = asg.hr;
  const pw = await p.evaluate(async (id) => {
    await openEditUserForm(id); await T.opened(id);
    const pw = document.getElementById('uPassword');
    const r = {label: document.querySelector('label[for="uPassword"]').textContent, shown: !!pw, empty: pw.value === '',
      noKey: !document.querySelector('#adminRoot [data-testid="users"] .ti-key')};
    T.fill('uPassword', 'short');
    await T.save();
    r.shortErr = T.err();
    T.fill('uPassword', 'hr-pass-222');
    await T.save();
    r.closed = !document.getElementById('userFormOverlay').classList.contains('open');
    return r;
  }, hrUid);
  ok(pw.shown && /New password/.test(pw.label) && pw.empty && pw.noKey && pw.shortErr && pw.closed, 'owner: password changed in the user form, no key button ' + JSON.stringify(pw));
  // The HR tab (the owner's, docs/hr.md → Who does what): the firm's HR logins only — Rina HR with her one worker;
  // a tap opens her user window; New HR opens the user window as a new HR login (an HR template picked).
  const ht = await p.evaluate(async () => {
    const r = {menu: !!document.querySelector('[data-testid=shell-menu] [data-testid=tab-hr]')};
    switchTab('hr');
    await T.until(() => [...document.querySelectorAll('#hrRoot [data-testid="user-row"]')].some(x => x.innerText.includes('Rina HR')), 9000);
    const rows = [...document.querySelectorAll('#hrRoot [data-testid="user-row"]')];
    Object.assign(r, {shown: document.getElementById('sectionHr').classList.contains('visible'), roles: rows.map(x => x.dataset.role).join(),
      text: rows.map(x => x.innerText.replace(/\s+/g, ' ')).join('|'), figs: (document.querySelector('#hrRoot [data-slot=figures]') || {}).innerText || '',
      select: !!document.querySelector('#hrRoot [data-testid="hr-select"] button')});
    // a tap (touch) reads: the user window
    const pl = rows[0].querySelector('.og-plate');
    for (const t of ['pointerdown', 'pointerup']) pl.dispatchEvent(new PointerEvent(t, {bubbles: true, pointerType: 'touch', isPrimary: true}));
    await T.until(() => document.getElementById('userFormOverlay').classList.contains('open') && T.q('[data-testid="user-window"]'), 5000);
    r.tapOpen = (T.q('[data-testid="user-window"]') || {dataset: {}}).dataset.edit === rows[0].dataset.uid;
    closeModal('userFormOverlay'); await T.until(() => !document.getElementById('userFormOverlay').classList.contains('open'));
    // New HR: the window drawn as a new login (not the one just closed)
    document.querySelector('#hrRoot [data-testid="hr-new"]').click(); await T.opened('');
    r.open = document.getElementById('userFormOverlay').classList.contains('open');
    await T.until(() => / · HR$/.test(T.q('[data-testid="user-template"]').innerText.trim()), 8000);
    r.role = T.q('[data-testid="user-window"]').dataset.role; r.edit = T.q('[data-testid="user-window"]').dataset.edit;
    r.tpl = T.q('[data-testid="user-template"]').innerText.trim();
    closeModal('userFormOverlay'); await T.until(() => !document.getElementById('userFormOverlay').classList.contains('open'));
    switchTab('admin'); switchAdminPane('users');
    return r;
  });
  ok(ht.menu && ht.shown && ht.roles === 'hr' && /Rina HR/.test(ht.text) && /login: hr1/.test(ht.text) && /\b1 worker\b/.test(ht.text) && /HR logins/.test(ht.figs) && ht.select,
    'owner: the HR tab lists the firm\'s HR logins only, with their workers, figures and Select ' + JSON.stringify(ht));
  ok(ht.tapOpen && ht.open && ht.role === 'hr' && ht.edit === '' && / · HR$/.test(ht.tpl), 'owner: HR tab — a tap opens the HR\'s user window; New HR opens a new login on an HR template ' + JSON.stringify(ht));

  // ── HR session ──
  let hctx = await newCtx(); let h = await page(hctx);
  await login(h, BASE + 'schedule-manager.html', 'hr1', 'hr-pass-222');
  await h.signedIn;
  ok(await waitFor(h, () => typeof workers !== 'undefined' && workers.length === 1), 'hr: loads only its own workers');
  ok(await h.evaluate(() => { const a = document.querySelector('[data-testid=account-btn]').innerText; return /Rina HR/.test(a) && !/hr1/.test(a); }), 'hr: header shows its name, not the login');
  await waitFor(h, () => getPunchLog().length >= 2);
  const hv = await h.evaluate(() => {
    // the React frame's side menu shows only the sections this login may see
    const vis = k => !!document.querySelector('[data-testid=shell-menu] [data-testid=tab-' + k + ']');
    return {tab: currentTab, today: vis('dashboard'), admin: vis('admin'), workersTab: vis('workers'), sched: vis('schedule'),
      acc: vis('accounting'), com: vis('commission'), hours: vis('hours'), hrTab: vis('hr'), name: workers[0].name, punches: getPunchLog().map(e => e.workerId)};
  });
  // The HR tab is the owner's: an HR login has none, and asking for it lands on its home tab.
  const hno = await h.evaluate(() => { switchTab('hr'); const r = {tab: currentTab, shown: document.getElementById('sectionHr').classList.contains('visible')}; switchTab('workers'); return r; });
  ok(!hv.hrTab && hno.tab === 'workers' && !hno.shown, 'hr: no HR tab; switching to it lands on Workers ' + JSON.stringify(hno));
  ok(hv.tab === 'workers' && !hv.today && !hv.admin && hv.workersTab && !hv.sched && !hv.acc && hv.com && hv.hours,
    'hr: the Workers tab, Commission (its template\'s Commission tick) and Hours (its hours ticks), never Accounting; lands on Workers ' + JSON.stringify(hv));
  const pv = await h.evaluate(async () => {
    switchTab('commission'); await ManagerBridge.setPeriod('all');
    // the tab drawn: its Salary rows and its figures
    await T.until(() => document.querySelector('#commissionRoot [data-testid=sal-table] tbody tr') && /My commission/i.test((document.querySelector('#commissionRoot #accSecSalary') || {}).innerText || ''));
    const root = document.getElementById('commissionRoot'), vis = sel => !!root.querySelector(sel);
    const txt = (root.querySelector('#accSecSalary') || {}).innerText || '';
    const rows = [...root.querySelectorAll('[data-testid=sal-table] tbody tr')].map(r => r.dataset.rowId);
    const e = ManagerAcc.salaryEntriesFor(accData(), 'all').byWorker;
    return {rows, com: /My commission/i.test(txt) && [...root.querySelectorAll('[data-testid=acc-figs] [data-slot=figures] span.truncate')].some(x => /My commission/.test(x.textContent)), tabs: vis('#accTabs'), payable: vis('[data-testid=acc-billing]'), pend: vis('#accSecPending'),
      alerts: vis('#accSecAlerts'), view: (root.querySelector('[data-testid=accounting]') || {dataset: {}}).dataset.view, noExport: !vis('[data-testid=sal-export]'), noSelect: !vis('[data-testid=sal-select]'),
      hours: rows.reduce((t, id) => t + e[id].hours, 0), comText: txt, figs: [...root.querySelectorAll('[data-testid=acc-figs] [data-slot=figures] span.truncate')].map(x => x.textContent).join()};
  });
  ok(pv.rows.length === 1 && pv.rows[0] === 'w2' && pv.com && pv.figs === 'Pay,Travel ₪,Total Pay,My commission' && pv.view === 'pay' && !pv.tabs && !pv.payable && !pv.pend && !pv.alerts && pv.noExport && pv.noSelect,
    'hr Commission tab: own worker only, its commission, no tabs, no export, nothing else of Accounting ' + JSON.stringify(pv).slice(0, 300));
  ok(pv.comText.includes('₪' + (pv.hours * 4).toFixed(0)), 'hr Commission tab: commission = hours × 4 ' + pv.hours);
  // The firm's signature and stamp (docs/contracts.md): an HR without the right "Firm's signature and stamp" gets no way to them
  // in the worker window's Contract section (the server refuses its changes too — tests/auth/test_seal.py).
  const hseal = await h.evaluate(async () => {
    switchTab('workers'); await T.until(() => document.getElementById('sectionWorkers').classList.contains('visible'));
    openEditWorker(0); await T.until(() => document.querySelector('[data-sec="contract"] button'), 5000);
    document.querySelector('[data-sec="contract"] button').click();
    await T.until(() => document.querySelector('[data-testid="editor-contract"]'), 5000);
    const r = {section: !!document.querySelector('[data-testid="editor-contract"]'), seal: !!document.querySelector('[data-testid="editor-contract-seal"]')};
    document.querySelectorAll('.overlay.open').forEach(o => closeModal(o.id)); await T.until(() => !document.querySelector('.overlay.open'));
    return r;
  });
  ok(hseal.section && !hseal.seal, 'hr: no Firm\'s signature and stamp button without its right ' + JSON.stringify(hseal));
  // The HR's Hours tab (hours ticks): the shared React screen (src/hours-review/); its own worker's days; approve one.
  const hrReady = () => !!document.querySelector('#hoursRoot #accSecReview [data-testid="hours-review"][data-ready="1"]');
  await h.evaluate(() => switchTab('hours'));
  await waitFor(h, hrReady, 15000);
  if (!(await h.evaluate(() => document.querySelectorAll('#accSecReview [data-day-key]').length))) {
    // the month before drawn: ready, with its days (the one without days, shown before the click, was ready too)
    await h.click('#accSecReview button[aria-label="Previous month"]');
    await waitFor(h, () => !!document.querySelector('#hoursRoot #accSecReview [data-testid="hours-review"][data-ready="1"]') && document.querySelectorAll('#accSecReview [data-day-key]').length > 0, 15000);
  }
  const hrv0 = await h.evaluate(() => ({shown: !!document.getElementById('accSecReview'), names: [...document.querySelectorAll('#accSecReview [data-slot="section"] .og-label > span:first-child')].map(b => b.textContent),
    days: document.querySelectorAll('#accSecReview [data-day-key]').length, key: (document.querySelector('#accSecReview [data-day-key]') || {dataset: {}}).dataset.dayKey}));
  if (hrv0.key) {
    await h.click(`#accSecReview [data-day-key="${hrv0.key}"] button[aria-label="Actions"]`); await h.waitForSelector('[role="menuitem"]');
    await h.click('[role="menuitem"]:has-text("Approve this day")');
    await h.waitForFunction(k => (document.querySelector(`#accSecReview [data-day-key="${k}"]`) || {dataset: {}}).dataset.state === 'approved', hrv0.key, {timeout: 10000}).catch(() => {});
  }
  const hrv = {...hrv0, st: await h.evaluate(k => (document.querySelector(`#accSecReview [data-day-key="${k}"]`) || {dataset: {}}).dataset.state, hrv0.key)};
  await (await h.$('#accSecReview')).screenshot({path: SP + '/hr-hours-review.png'}).catch(()=>{});
  ok(hrv.shown && hrv.names.join() === 'Dana Levi' && hrv.days >= 1 && hrv.st === 'approved', 'hr: the Hours tab — own workers only, approves a day ' + JSON.stringify(hrv));
  const mh = await h.evaluate(async () => {
    const r = {};
    openHoursImportModal('w2');
    await T.until(() => document.querySelector('#hoursImportModal [data-testid="hours-add-row"]'), 5000);
    document.querySelector('#hoursImportModal [data-testid="hours-add-row"]').click();
    await T.until(() => document.querySelectorAll('#hoursManualRows [data-row="0"] input[type=time]').length >= 2, 5000);
    const times = [...document.querySelectorAll('#hoursManualRows [data-row="0"] input[type=time]')];
    // React takes the typed times before Submit reads them: no sign of it in the page to wait for, one turn of the loop
    T.fill(times[0], '09:00'); T.fill(times[1], '13:00'); await T.tick();
    r.date = document.querySelector('#hoursManualRows [data-row="0"]').dataset.date;
    document.getElementById('hoursImportSubmitBtn').click();
    await T.until(() => /Sent for review/i.test(document.getElementById('hoursSentList').innerText), 6000);
    r.list = document.getElementById('hoursSentList').innerText;
    closeModal('hoursImportOverlay');
    return r;
  });
  ok(/^\d{4}-\d{2}-\d{2}$/.test(mh.date) && /entered by hand/.test(mh.list) && /Sent for review/i.test(mh.list), 'hr: shifts entered by hand are sent for review and listed with their status ' + JSON.stringify(mh));
  const pm = await h.evaluate(async () => {
    const r = {};
    workers.find(w => w.id === 'w2').bank = 'Hapoalim';
    switchTab('commission'); await T.until(() => document.querySelector('#commissionRoot [data-testid=sal-table] tbody tr'), 5000);
    const row = document.querySelector('#commissionRoot [data-testid=sal-table] tbody tr');
    r.own = Object.keys(ManagerAcc.salaryEntriesFor(accData(), accPeriod).byWorker).filter(id => (workers.find(w => w.id === id) || {}).hrId).length;
    if (row) { row.querySelector('td:nth-child(2)').click(); await T.until(() => document.querySelector('[data-testid=window] [data-testid=sal-det]'), 5000); }
    r.cards = [...document.querySelectorAll('#commissionRoot [data-testid=sal-table] tbody tr')].map(c => c.textContent.replace(/\s+/g, ' ') + ' ' + ((document.querySelector('[data-testid=window] [data-testid=sal-det]') || {}).textContent || ''));
    r.noPayBtn = !document.querySelector('[data-testid=window] [data-testid=sal-pay]');
    document.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true})); await T.until(() => !document.querySelector('[data-testid=window] [data-testid=sal-det]'), 5000);
    openPayModal('w2'); await T.until(() => document.getElementById('payOverlay').classList.contains('open') && document.querySelector('#payModal [data-testid="pay-window"] input'), 5000);
    r.modal = document.getElementById('payOverlay').classList.contains('open');
    r.allDisabled = [...document.querySelectorAll('#payModal input, #payModal button[role=combobox]')].every(el => el.disabled);
    r.noSave = ![...document.querySelectorAll('#payModal button')].some(b => /Save/.test(b.textContent));
    r.canEdit = canEditPay();
    closeModal('payOverlay'); delete workers.find(w => w.id === 'w2').bank;
    return r;
  });
  ok(pm.cards.length === Math.min(pm.own, 10) && pm.own >= 1 && pm.cards.some(t => /Hapoalim/.test(t)) && pm.noPayBtn && pm.modal && pm.allDisabled && pm.noSave && !pm.canEdit, 'hr: sees its workers\' Salary rows with the bank, the pay window read-only ' + JSON.stringify(pm));
  // Without "Edit own workers' pay" the pay and the HR are never written from this device: a copy that differs from the
  // server's (stale — another device changed them — or changed here) is saved with the stored pay and hrId, so the
  // rules never refuse the whole save and the other edits still land.
  const nope = await h.evaluate(async () => {
    const b = await loadFirestoreBackend();
    const w = workers.find(x => x.id === 'w2'), keep = w.hourlyRate, keepBank = w.bank, keepHr = w.hrId;
    w.hourlyRate = 99; w.bank = 'Fake'; w.hrId = 'u-someone-else'; w.phone = (w.phone || '') + '1';
    const saved = await gsSave(getDataObj());
    const s = (await b.loadSchedule(fsTenantId(), false)).workers.find(x => x.id === 'w2') || {};
    const r = {saved, rate: s.hourlyRate === keep, bank: s.bank === keepBank, hr: !!keepHr && s.hrId === keepHr, phone: s.phone === w.phone};
    w.hourlyRate = keep; w.hrId = keepHr; if (keepBank === undefined) delete w.bank; else w.bank = keepBank;
    return r;
  });
  ok(nope.saved === true && nope.rate && nope.bank && nope.hr && nope.phone, 'hr: without "Edit own workers\' pay" a save with a stale or changed rate, bank or HR goes through with the stored ones, the other edits saved ' + JSON.stringify(nope));
  // The owner puts the HR on a template with "Edit own workers' pay"; the HR signs in again.
  const tick = await p.evaluate(async (id) => {
    await openEditUserForm(id); await T.until(() => T.q('[data-testid="user-window"]') && T.q('[data-testid="user-window"]').dataset.edit === id && T.tile('rights-actions', 'editPay'));
    const chip = T.tile('rights-actions', 'editPay'); return {shown: !!chip, off: !!chip && chip.disabled && chip.dataset.state !== 'checked'};
  }, hrUid);
  await pickTemplate(p, 'hrpayedit');
  Object.assign(tick, await p.evaluate(async () => {
    const r = {on: T.tile('rights-actions', 'editPay').dataset.state === 'checked'};
    await T.save();
    r.closed = !document.getElementById('userFormOverlay').classList.contains('open');
    return r;
  }));
  ok(tick.shown && tick.off && tick.on && tick.closed, 'owner: puts the HR on a template with Edit pay ' + JSON.stringify(tick));
  await hctx.close(); hctx = await newCtx(); h = await page(hctx);
  await login(h, BASE + 'schedule-manager.html', 'hr1', 'hr-pass-222');
  await h.signedIn;
  await waitFor(h, () => typeof workers !== 'undefined' && workers.length === 1);
  await waitFor(h, () => getPunchLog().length >= 2);
  const pe = await h.evaluate(async () => {
    const r = {};
    r.canEdit = canEditPay(workers.find(w => w.id === 'w2'));
    r.notOthers = !canEditPay({id: 'x', hrId: 'someone-else'});
    switchTab('commission');
    openPayModal('w2'); await T.until(() => document.getElementById('payOverlay').classList.contains('open') && document.querySelector('#payModal #payRate'), 5000);
    r.enabled = !document.getElementById('payRate').disabled;
    T.fill('payRate', '52'); T.fill('payBank', 'Discount'); T.fill('payBankAccount', '777');
    // React takes the typed values before Save reads them: no sign of it in the page to wait for, one short turn
    await T.tick(20);
    // Save puts the pay on the worker and closes the window at once (savePay)
    document.querySelector('#payModal [data-testid=pay-save]').click(); await T.until(() => !document.getElementById('payOverlay').classList.contains('open'), 5000);
    r.saved = await gsSave(getDataObj());
    const d = await (await loadFirestoreBackend()).loadSchedule(fsTenantId(), false);
    const w = d.workers.find(x => x.id === 'w2'); r.stored = w && [w.hourlyRate, w.bank, w.bankAccountNumber].join('|');
    switchTab('workers');
    return r;
  });
  ok(pe.canEdit && pe.notOthers && pe.enabled && pe.saved && pe.stored === '52|Discount|777', 'hr: with "Edit own workers\' pay" edits its own worker\'s rate and bank, not other workers ' + JSON.stringify(pe));
  // An edit made by the owner reaches the HR's open app without a reload.
  await p.evaluate(async () => {
    await loadData();
    const w = workers.find(x => x.id === 'w2'); w.phone = '0520000999';
    await gsSave(getDataObj());
  });
  ok(await waitFor(h, () => (workers.find(w => w.id === 'w2') || {}).phone === '0520000999', 15000), 'hr: an owner\'s edit of its worker arrives live (no reload)');
  // The save base follows the live change: the HR closes the app with changes kept on the device (a failed
  // save), the owner edits the worker again, and the merged save on the next open keeps the owner's newer
  // edit — the copy the watcher delivered is not taken for an edit made here.
  const hb = await h.evaluate(async () => {
    const base = JSON.parse(localStorage.getItem(STORAGE_KEY() + '_base') || 'null');
    const now = (await loadFirestoreBackend()).scheduleBaseOf(getDataObj());
    localStorage.setItem(UNSAVED_KEY(), String(Date.now()));
    return {base: !!base, inStep: !!base && base.workers.w2 === now.workers.w2};
  });
  await h.close();
  await p.evaluate(async () => {
    await loadData();
    const w = workers.find(x => x.id === 'w2'); w.phone = '0520000777';
    await gsSave(getDataObj());
  });
  h = await page(hctx);
  await h.goto(BASE + 'schedule-manager.html');
  const hm = await waitFor(h, () => typeof workers !== 'undefined' && workers.some(w => w.id === 'w2') && !hasUnsavedLocal(), 20000);
  const hs = await h.evaluate(async () => {
    const d = await (await loadFirestoreBackend()).loadSchedule(fsTenantId(), false);
    return {server: (d.workers.find(x => x.id === 'w2') || {}).phone, local: (workers.find(x => x.id === 'w2') || {}).phone};
  });
  ok(hb.base && hb.inStep && hm && hs.server === '0520000777' && hs.local === '0520000777',
    'hr: a live change moves the save base too — a later merged save keeps the owner\'s newer edit ' + JSON.stringify({hb, hm, hs}));
  ok(hv.name === 'Dana Levi' && hv.punches.length === 2 && hv.punches.every(w => w === 'w2'), 'hr: sees only its workers\' punches ' + JSON.stringify(hv));
  // A scanned visa for its own worker (owner, 2026-12-17: an HR scans its workers' visas as the manager does): a visa
  // alone on Rescan of its worker → saved as that worker's visa document (the file stamped with the HR, the document
  // in the worker's docs, its expiry the visa's valid-until date). A visa whose passport number is a worker it does
  // not have: no worker opens, and the save is refused (the server's whole-firm check) — nothing written. The AI and
  // the training collection answered here (every value made up).
  await h.route(/cloudfunctions\.net\/(ai_read|scan_feedback)$/, r => r.request().method() === 'OPTIONS'
    ? r.fulfill({status: 204, headers: {'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': 'POST'}})
    : r.fulfill({status: 200, contentType: 'application/json', headers: {'Access-Control-Allow-Origin': '*'}, body: JSON.stringify({ok: true, found: {}, values: {}})}));
  const hvisa = await h.evaluate(async jpg => {
    const r = {}, b = await loadFirestoreBackend();
    const isOpen = () => document.getElementById('workerOverlay').classList.contains('open');
    const scanVisa = async (rescanId, visa) => {
      window.__aiRescanWorkerId = rescanId; window.__aiScanImage = null;
      window.__aiPacketOtherPages = [{b64: jpg, mediaType: 'image/jpeg', kind: 'visa', visa}];
      openWorkerModalFromScan(null, [], visa);
      await T.until(() => isOpen() && document.getElementById('wGiven').value === visa.given, 5000);
    };
    // its own worker: the visa its document
    await scanVisa('w2', {type: 'visa', given: 'Dana', surname: 'Levi', validUntil: '31/12/2030', workAllowed: true});
    await saveWorker({auto: true});
    await T.until(() => !isOpen(), 15000);
    r.own = await T.poll(async () => ((await b.loadSchedule(fsTenantId(), false)).workers.find(w => w.id === 'w2').docs || []).some(d => d.type === 'visa' && d.expiry === '2030-12-31' && /\/workers\/w2\/docs\//.test(d.fileId)), 20000);
    r.name = workers.find(w => w.id === 'w2').name;
    // a worker it does not have (w1's number): not opened, not saved
    const before = workers.length;
    await scanVisa(null, {type: 'visa', given: 'Other', surname: 'Person', passportNo: '000000018', validUntil: '31/12/2030'});
    r.notOpened = !workers.some(w => w.id === 'w1') && document.getElementById('wDocId').value === '000000018';
    await saveWorker({auto: true});
    await T.tick(1500);
    r.refused = workers.length === before && !workers.some(w => w.docGiven === 'Other');
    closeModal('workerOverlay'); window.__aiRescanWorkerId = null; window.__aiRescannedWorkerId = null; window.__aiPacketOtherPages = [];
    return r;
  }, '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDABALDA4MChAODQ4SERATGCgaGBYWGDEjJR0oOjM9PDkzODdASFxOQERXRTc4UG1RV19iZ2hnPk1xeXBkeFxlZ2P/2wBDARESEhgVGC8aGi9jQjhCY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2NjY2P/wAARCAAIAAgDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDpKKKKAP/Z');
  ok(hvisa.own && hvisa.name === 'Dana Levi', 'hr: a visa scanned for its own worker is saved as that worker\'s visa document ' + JSON.stringify(hvisa));
  ok(hvisa.notOpened && hvisa.refused, 'hr: a visa of a worker it does not have opens no worker and is not saved ' + JSON.stringify(hvisa));
  await h.unroute(/cloudfunctions\.net\/(ai_read|scan_feedback)$/);
  const add = await h.evaluate(async () => {
    window.autoUploadWithRetry = async () => {};
    const r = {};
    // duplicate document number of a worker it can't see → refused
    openAddWorker(); T.fill('wGiven', 'Dup'); T.fill('wSurname', 'Person'); T.fill('wDocId', '000000018');
    await saveWorker();
    r.afterDup = workers.length;
    closeModal('workerOverlay');
    openAddWorker(); T.fill('wGiven', 'New'); T.fill('wSurname', 'Hire'); T.fill('wDocId', '000000026');
    r.noHrField = !document.getElementById('wHrId');
    await saveWorker();
    const b = await loadFirestoreBackend();
    // the new worker saved: in the list here and on the server (autoSave)
    await T.until(() => workers.some(w => w.name === 'New Hire'), 15000);
    await T.poll(async () => (await b.loadSchedule(fsTenantId(), false)).workers.some(w => w.name === 'New Hire'));
    const nw = workers.find(w => w.name === 'New Hire');
    r.newHr = nw && nw.hrId;
    const d = await b.loadSchedule(fsTenantId(), false);
    r.saved = d.workers.map(w => w.name).sort().join(',');
    // edit rates of its worker
    const di = workers.findIndex(w => w.id === 'w2'); workers[di].hourlyRate = 47;
    r.saveOk = await gsSave(getDataObj());
    // a manual punch is stamped with the HR
    await b.savePunch(fsTenantId(), {id: 'man-1', workerId: nw.id, workerName: 'New Hire', type: 'in', time: '08:00', date: '01/10/2026', ts: new Date().toISOString()});
    r.manual = (await b.punchesBetween(fsTenantId(), new Date(Date.now() - 864e5), new Date(Date.now() + 864e5))).filter(x => x.id === 'man-1').map(x => x.hrId);
    // a file for its worker: upload and read back its link
    const up = await uploadWorkerFile({action: 'saveWorkerFile', workerId: nw.id, fileName: 'visa.jpg', fileBase64: btoa('img'), mimeType: 'image/jpeg'}, () => {});
    r.upload = !!(up && up.ok && up.id && !up.url); // no token link since N2b: the file opens through worker_docs
    // hours upload goes to the queue as pending; reading it shows only its own batches
    const s1 = await (await fetch(API_URL, {method: 'POST', body: JSON.stringify({action: 'savePendingHoursBatch', entries: [{workerId: 'w2', date: '01/10/2026', inTime: '08:00', outTime: '12:00'}]})})).json();
    const q = await (await fetch(API_URL, {method: 'POST', body: JSON.stringify({action: 'loadPendingHours'})})).json();
    r.queue = s1.ok && q.batches && q.batches.length === 2; // + the one entered by hand above
    return r;
  });
  ok(add.afterDup === 1, 'hr: a document number already in the firm is refused (server check)');
  ok(add.noHrField && add.newHr === hrUid && add.saved === 'Dana Levi,New Hire', 'hr: a new worker is its own (hrId set), no HR select ' + JSON.stringify(add));
  ok(add.saveOk, 'hr: edits its worker\'s rate');
  ok(add.manual.length === 1 && add.manual[0] === hrUid, 'hr: a manual punch carries the HR');
  ok(add.upload, 'hr: uploads a file and gets its id (no link)');
  ok(add.queue, 'hr: hours go to the queue; it sees only its own batch');
  ok(h.errs.length === 0, 'hr: no page errors ' + h.errs.join(' | '));

  // ── Stage 1 fixes ──
  const s1 = await p.evaluate(async (hrUid) => {
    const r = {};
    // editing only the HR's name keeps its session; the owner row edits name only
    await openEditUserForm(hrUid); await T.opened(hrUid);
    T.fill('uFullName', 'Rina Cohen');
    await T.save();
    r.hrErr = T.err();
    const own = (await (await fetch(API_URL,{method:'POST',body:JSON.stringify({action:'listUsers'})})).json()).users.find(u=>u.role==='tenant_admin');
    // the list read again after the save (userSaved): the new name in it
    await T.until(() => [...document.querySelectorAll('#adminRoot [data-testid="user-row"]')].some(x => x.innerText.includes('Rina Cohen')), 5000);
    await openEditUserForm(own.id); await T.opened(own.id);
    r.ownerRoleHidden = !T.q('[data-testid="user-template"]') && !T.q('[data-testid="rights-tiles"]') && !T.q('[data-sec="sections"]');
    T.fill('uFullName', 'Avi Boss');
    await T.save();
    r.ownerErr = T.err();
    r.header = document.querySelector('[data-testid=account-btn]').innerText;
    return r;
  }, hrUid);
  ok(!s1.hrErr && s1.ownerRoleHidden && !s1.ownerErr && /Avi Boss/.test(s1.header), 'owner: edits an HR name and the owner row (name only) ' + JSON.stringify(s1));
  ok(await h.evaluate(async () => { const r = await (await fetch(API_URL,{method:'POST',body:JSON.stringify({action:'checkWorkerDoc',docId:'X1'})})).json(); return r && r.ok === true; }), 'hr: session still valid (not revoked) after its name was changed');
  const ord = await h.evaluate(async () => {
    const w = workers.find(x => x.id === 'w2'); w.hourlyRate = 51;
    await gsSave(getDataObj());
    return true;
  });
  const ownerOrder = await p.evaluate(async () => { const d = await (await loadFirestoreBackend()).loadSchedule(fsTenantId(), false); return d.workers.map(w => w.id).join(','); });
  ok(ownerOrder.indexOf('w1') < ownerOrder.indexOf('w2'), 'owner order kept after an HR save ' + ownerOrder);
  const rc = await p.evaluate(async () => {
    const r = {};
    const sup = (await (await fetch(API_URL,{method:'POST',body:JSON.stringify({action:'listUsers'})})).json()).users.find(u=>u.role==='supplier');
    await openEditUserForm(sup.id); await T.opened(sup.id);
    r.enabled = !T.q('[data-testid="user-role"]') && T.q('[data-testid="user-window"]').dataset.role === 'supplier';
    return r;
  });
  // a staff template makes the supplier login a staff one
  await pickTemplate(p, 'staffworkers');
  Object.assign(rc, await p.evaluate(async () => {
    const r = {};
    const sup = (await (await fetch(API_URL,{method:'POST',body:JSON.stringify({action:'listUsers'})})).json()).users.find(u=>u.role==='supplier');
    await T.save();
    r.err = T.err();
    const u2 = (await (await fetch(API_URL,{method:'POST',body:JSON.stringify({action:'listUsers'})})).json()).users.find(u=>u.id===sup.id);
    r.role = u2.role; r.rights = u2.rights; r.tpl = u2.templateId;
    return r;
  }));
  ok(rc.enabled && !rc.err && rc.role === 'staff' && JSON.stringify(rc.rights) === '["today","workers","punchlog","editSchedule","editWorkers","editPunches"]' && rc.tpl === 'staffworkers', 'owner: a staff template turns a supplier login into staff ' + JSON.stringify(rc));
  const scSide = await putSidecar({workerId:'w1', scanB64:'', sigPng:'data:image/png;base64,QUJD', fileNameBase:'sig'});
  const sc = await p.evaluate(async (sideId) => {
    const back = await (await fetch(API_URL,{method:'POST',body:JSON.stringify({action:'loadWorkerAssets', fileId: sideId})})).json();
    return {ok: !!back.ok, sig: back.sigPng, scan: back.scanB64};
  }, scSide.id);
  ok(sc.ok && sc.sig === 'data:image/png;base64,QUJD' && !sc.scan, 'owner: an old signature-only sidecar is read back ' + JSON.stringify(sc));

  // ── Owner sees everything, approves the HR's hours; unassigns Dana ──
  await reload(p);
  ok(await waitFor(p, () => typeof workers !== 'undefined' && workers.length === 3), 'owner: sees all three workers');
  ok(await p.evaluate(() => /Avi Boss/.test(document.querySelector('[data-testid=account-btn]').innerText)), 'owner: name kept after reload');
  const fin = await p.evaluate(async (hrUid) => {
    const r = {};
    const q = await (await fetch(API_URL, {method: 'POST', body: JSON.stringify({action: 'loadPendingHours'})})).json();
    const bid = q.batches.find(b => b.status === 'pending').batchId;
    await (await fetch(API_URL, {method: 'POST', body: JSON.stringify({action: 'approvePendingHours', batchId: bid})})).json();
    const b = await loadFirestoreBackend();
    r.approved = (await b.punchesOfBatch(fsTenantId(), bid)).map(x => x.hrId);
    await assignWorkersToHr(['w2'], null);
    // the unassignment on the server (autoSave)
    await T.poll(async () => !((await b.loadSchedule(fsTenantId(), false)).workers.find(x => x.id === 'w2') || {}).hrId);
    r.dana = workers.find(w => w.id === 'w2').hrId || null;
    return r;
  }, hrUid);
  ok(fin.approved.length === 2 && fin.approved.every(x => x === hrUid), 'owner: approved hours of an HR worker carry the HR');
  // Live, without a reload: the unassigned worker leaves the HR's list, a newly assigned one appears.
  ok(await waitFor(h, () => !workers.some(w => w.id === 'w2')), 'hr: an unassigned worker leaves its list live');
  await p.evaluate(async (hrUid) => { await assignWorkersToHr(['w1'], hrUid); }, hrUid);
  ok(await waitFor(h, () => workers.some(w => w.id === 'w1')), 'hr: a newly assigned worker appears live');
  await p.evaluate(async () => { await assignWorkersToHr(['w1'], null); });
  ok(await waitFor(h, () => !workers.some(w => w.id === 'w1')), 'hr: and leaves again live');
  await reload(h);
  ok(await waitFor(h, () => typeof workers !== 'undefined' && workers.length === 1 && workers[0].name === 'New Hire'), 'hr: an unassigned worker is gone from its view');
  ok(await waitFor(h, () => getPunchLog().every(e => e.workerId !== 'w2')), 'hr: and so are its punches');
  // The firm's owner reads the permission templates: no New template, no Save, the fields off.
  await p.evaluate(() => { switchTab('admin'); switchAdminPane('users'); });
  await p.waitForSelector('#adminRoot [data-testid="template-row"][data-tid="hr"]');
  await p.click('#adminRoot [data-testid="template-row"][data-tid="hr"]');
  await p.waitForSelector('[data-testid="template-window"]');
  const ro = await p.evaluate(() => ({newBtn: !!document.querySelector('#adminRoot [data-testid="template-new"]'), save: !!document.querySelector('[data-testid="template-save"]'),
    name: document.getElementById('tplName').disabled, tick: document.querySelector('[data-testid="template-window"] [data-testid="rights-tabs"] [data-k="workers"]').disabled,
    edits: [...document.querySelectorAll('[data-testid="template-window"] [data-testid="rights-actions"] [data-k]')].filter(x => x.dataset.state === 'checked').map(x => x.dataset.k).join(),
    count: document.querySelector('#adminRoot [data-testid="template-row"][data-tid="hrpayedit"]').innerText}));
  await p.keyboard.press('Escape');
  ok(!ro.newBtn && !ro.save && ro.name && ro.tick && ro.edits === 'editSchedule,editWorkers,editPunches,approveHours,disputeHours,fixHours' && /1 login/.test(ro.count), 'owner: the permission templates read-only, with the firm\'s logins on each ' + JSON.stringify(ro));
  // Sign-out leaves nothing of the firm on the device (purgeDeviceData); a different login signing in on it
  // (an owner's session that ended without Sign out, with unsaved changes left) starts with no cache (adoptLogin).
  // Kept: the punch page's own history and worker cache (the same origin: a foreman's phone).
  await p.evaluate(() => {
    localStorage.setItem('punchLog', JSON.stringify([{id: 1, workerId: 'w1', workerName: 'Own punch', type: 'in', ts: new Date().toISOString(), time: '08:00'}]));
    localStorage.setItem('punchWorkers_v1', JSON.stringify({workers: [{id: 'w1', name: 'Own worker', token: 't'}]}));
    localStorage.setItem('schedMgr_v1', JSON.stringify({workers: [{id: 'wOld', name: 'Old unscoped copy'}]}));
    ManagerBridge.signOut();
  });
  await p.waitForSelector('#loginScreen', {state: 'visible', timeout: 15000});
  const purged = await p.evaluate(() => Object.keys(localStorage).filter(k => /^schedMgr_v1|^punchLog:/.test(k)));
  const kept = await p.evaluate(() => {
    const r = {punchLog: /Own punch/.test(localStorage.getItem('punchLog') || ''), punchWorkers: /Own worker/.test(localStorage.getItem('punchWorkers_v1') || '')};
    localStorage.removeItem('punchLog'); localStorage.removeItem('punchWorkers_v1');
    return r;
  });
  ok(kept.punchLog && kept.punchWorkers, "sign-out: the punch page's punchLog and worker cache stay on the device " + JSON.stringify(kept));
  await p.evaluate(() => {
    localStorage.setItem('schedMgr_v1_tenant-one', JSON.stringify({workers: [{id: 'wX', name: 'Leaked Owner Worker', clientIds: []}], clients: [{id: 'c1', name: 'Site A'}], suppliers: []}));
    localStorage.setItem('schedMgr_v1_tenant-one_unsaved', String(Date.now()));
    localStorage.setItem('punchLog:tenant-one', JSON.stringify([{id: 'px', workerId: 'wX', workerName: 'Leaked Owner Worker', type: 'in', ts: new Date().toISOString(), time: '08:00'}]));
    localStorage.setItem('schedMgr_lastUid', 'u-admin1');
  });
  await p.fill('#loginUsername', 'hr1'); await p.fill('#loginPassword', 'hr-pass-222');
  // the sign-in's reload: its wait set before the click (as in login())
  const pIn = p.waitForNavigation().catch(()=>{}); await p.click('#loginBtn'); await pIn;
  const hrIn = await waitFor(p, () => typeof workers !== 'undefined' && workers.length === 1 && workers[0].name === 'New Hire', 15000);
  // a pause on purpose: nothing may happen in it — the last login's cache must not come back (a late load or merge)
  const left = await p.evaluate(async () => { await new Promise(r => setTimeout(r, 1500));
    return {leak: workers.some(w => w.id === 'wX'), punch: getPunchLog().some(e => e.workerId === 'wX'), cache: /Leaked/.test(localStorage.getItem('schedMgr_v1_tenant-one') || '')}; });
  ok(purged.length === 0 && hrIn && !left.leak && !left.punch && !left.cache,
    'sign-out: the firm\'s cache (and the old unscoped copy) and punches leave the device; another login starts without the last one\'s cache ' + JSON.stringify({purged, hrIn, left}));
  // An own-only HR loads only its own workers: a client's or supplier's delete would take the id off those alone and
  // leave it on the firm's others (Avi, not its own, is on Site A and Agency). The server counts them (linkedWorkers)
  // and the delete is refused before anything changes: the client / supplier stays, here and on the server.
  const hid = await p.evaluate(async () => {
    const toast = re => re.test(document.body.innerText);
    const r = {own: getSession().ownOnly === true, sees: workers.map(w => w.id).join()};
    ManagerBridge.deleteClients(['c1']);
    r.cToast = await T.until(() => toast(/Site A was not deleted — other workers of the firm are on it/), 8000);
    ManagerBridge.deleteSuppliers(['s-1']);
    r.sToast = await T.until(() => toast(/Agency was not deleted — other workers of the firm are on it/), 8000);
    await T.tick(500);
    r.kept = clients.some(c => c.id === 'c1') && suppliers.some(s => s.id === 's-1');
    const d = await (await loadFirestoreBackend()).loadSchedule(fsTenantId(), false);
    r.server = d.clients.some(c => c.id === 'c1') && d.suppliers.some(s => s.id === 's-1');
    return r;
  });
  ok(hid.own && !/\bw1\b/.test(hid.sees) && hid.cToast && hid.sToast && hid.kept && hid.server,
    'hr (own workers only): a client / supplier other workers of the firm are on is not deleted ' + JSON.stringify(hid));
  // A login that may not write the workers a client's delete changes (an HR with Clients but without Edit pay, and a
  // worker with a rate at that client) is refused before anything is saved: the client stays, a toast says why.
  const octx = await newCtx(); const o = await page(octx);
  await login(o, BASE + 'schedule-manager.html', 'owner1', 'owner-pass-1');
  await o.signedIn;
  ok(await waitFor(o, () => typeof workers !== 'undefined' && workers.length >= 2 && typeof clients !== 'undefined' && clients.length >= 2, 15000), 'owner (again): data loads');
  const cd = await o.evaluate(async () => {
    const keep = localStorage.getItem('schedMgr_session'), s = JSON.parse(keep);
    const w = workers.find(x => (x.clientIds || []).includes('c1')) || workers[0];
    w.clientRates = Object.assign({}, w.clientRates, {c1: {rate: 44}});
    localStorage.setItem('schedMgr_session', JSON.stringify(Object.assign({}, s, {role: 'hr', rights: ['workers', 'clients', 'editSchedule', 'editWorkers', 'editPunches']})));
    // refused before anything is saved: the toast says why
    ManagerBridge.deleteClients(['c1']); await T.until(() => /not deleted/.test(document.body.innerText), 5000);
    const r = {kept: clients.some(c => c.id === 'c1'), rate: !!(w.clientRates && w.clientRates.c1), toast: /not deleted/.test(document.body.innerText)};
    localStorage.setItem('schedMgr_session', keep);
    delete w.clientRates.c1;
    return r;
  });
  ok(cd.kept && cd.rate && cd.toast, 'clients: a delete that would change workers this login may not edit is refused, the client stays ' + JSON.stringify(cd));
  // A client deleted and the login signed out within its Undo time: the sign-out makes the delete first (finishUndo,
  // awaited) and saves it before the session ends — the client is gone on the server, not just on the device.
  await o.evaluate(async () => { clients.push({id: 'cgone', name: 'Gone Site', color: '#60a5fa'}); await gsSave(getDataObj()); switchTab('clients'); renderClientsPage(); });
  const cgone = '#clientsRoot [data-testid="client-plate"][data-cid="cgone"]';
  await o.waitForSelector(cgone);
  await o.click(cgone + ' button[aria-label="Actions"]'); await o.waitForSelector('[role="menuitem"]');
  await o.click('[role="menuitem"]:has-text("Delete")');
  const pend = await waitFor(o, () => /Gone Site/.test((document.querySelector('[data-testid="undo-snack"]') || {}).textContent || '') && clients.some(c => c.id === 'cgone'), 5000);
  await o.evaluate(() => ManagerBridge.signOut());
  const outU = await o.waitForSelector('#loginScreen', {state: 'visible', timeout: 15000}).then(() => true, () => false);
  await o.fill('#loginUsername', 'owner1'); await o.fill('#loginPassword', 'owner-pass-1');
  const oIn0 = o.waitForNavigation().catch(()=>{}); await o.click('#loginBtn'); await oIn0;
  const back = await waitFor(o, () => typeof clients !== 'undefined' && clients.some(c => c.id === 'c1'), 15000);
  const gone = await o.evaluate(async () => ({here: clients.some(c => c.id === 'cgone'),
    server: (await (await loadFirestoreBackend()).loadSchedule(fsTenantId(), false)).clients.some(c => c.id === 'cgone')}));
  ok(pend && outU && back && !gone.here && !gone.server, 'clients: a delete behind the Undo snack is made and saved by a sign-out within its 5 s ' + JSON.stringify({pend, outU, back, gone}));
  // One's own password changed together with the phone: the phone is saved first, then the password, then the
  // session ends on purpose (sign-in screen) — no "Session expired" error in the window.
  const sp = await o.evaluate(async () => {
    switchTab('admin'); switchAdminPane('users');
    const me = getSession().uid;
    await openEditUserForm(me); await T.opened(me);
    T.fill('uPhone', '0549998877'); T.fill('uPassword', 'owner-pass-2');
    // React takes the typed values before Save reads them: no sign of it in the page to wait for, one short turn
    await T.tick(50);
    document.querySelector('#userFormModal [data-testid="user-save"]').click();
    await T.until(() => !document.getElementById('userFormOverlay').classList.contains('open') || !!T.err(), 15000);
    return {err: T.err(), closed: !document.getElementById('userFormOverlay').classList.contains('open')};
  }).catch(e => ({gone: String(e)}));  // the page may already be reloading to the sign-in screen
  const out = await o.waitForSelector('#loginScreen', {state: 'visible', timeout: 15000}).then(() => true, () => false);
  await o.fill('#loginUsername', 'owner1'); await o.fill('#loginPassword', 'owner-pass-2');
  const oIn = o.waitForNavigation().catch(()=>{}); await o.click('#loginBtn'); await oIn;
  ok(await waitFor(o, () => typeof workers !== 'undefined' && workers.length >= 2, 15000), 'owner: signs in with the new password');
  const phone = await o.evaluate(async () => (await (await fetch(API_URL, {method: 'POST', body: JSON.stringify({action: 'listUsers'})})).json()).users.find(u => u.id === getSession().uid).phone);
  ok(!sp.err && out && phone === '0549998877', 'users: one\'s own password and phone saved together, then signed out on purpose ' + JSON.stringify({sp, out, phone}));
  ok(h.errs.length === 0 && p.errs.length === 0 && o.errs.length === 0, 'no page errors ' + h.errs.concat(p.errs, o.errs).join(' | '));
  await b.close();
  console.log(fails ? fails + ' FAILED' : 'ALL PASSED');
  process.exit(fails ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
