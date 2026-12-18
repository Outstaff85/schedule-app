// Firestore data layer — the app's whole backend in the browser.
//
// The one copy: scripts/build-globals.mjs builds it into firestore-backend.js
// at the repo root (committed, never edited by hand), a plain script that
// defines one global, initFirestoreBackend(), for the manager page
// (loadFirestoreBackend() in schedule-manager.html) and the new pages
// (loadBackend(), src/lib/backend.ts). It loads the Firebase SDK from the CDN,
// restores the sign-in state, and returns the API the app's gs* functions and
// its fetch(API_URL) dispatcher use:
//
//   login(username, password)   login Cloud Function -> custom token -> Firebase sign-in
//   currentUser()               the signed-in Firebase user, or null
//   signOut()
//   loadSchedule(t)             {workers, clients, suppliers, weekStart, savedAt}
//   saveSchedule(t, data, first?, base?)  writes only the documents that changed
//                               (base: merged with the server's copy first;
//                               'unknown': a cache with no base, see mergeOnBase)
//   scheduleBaseOf(data)        the save base of data the app holds (cache)
//   listenPunches(t, onChange, since, onError)  live punches from `since` (the app
//                               passes the start of this month minus a week);
//                               resolves with the first snapshot's entries;
//                               onError: it stopped after that
//   punchesBetween(t, from, to) one-time read of older punches, on demand
//   savePunch / updatePunch / deletePunch / deletePunches  (a punch gets its worker's hrId)
//   idToken()                   the signed-in user's ID token (supplier portal)
//   uploadWorkerFile(t, body, onProgress)   saveWorkerPage / saveWorkerSignature /
//                               saveWorkerFile into Storage, replying {ok,id} (no link: a file opens through worker_docs;
//                               the Form 101 and sidecar kinds are gone, documents plan N6)
//   handleAction(action, params, ctx)   answers one named data action (Admin
//                               panes, telemetry, hours queue, AI reads, another
//                               firm's data) with a JSON reply, or null when no
//                               such action exists
//
// Documents are the same objects the app keeps in memory: one per worker,
// client, supplier (plus sortIndex, the array position) and one per punch
// (ts as a Timestamp, day 'yyyy-MM-dd', archived, hrId = the worker's HR).
//
// An "own workers" hr login (claims role 'hr', own) may read only the workers
// whose hrId is its uid and their punches (firestore.rules), so every read of
// workers, punches and pending hours adds that filter for it (hrOnly()).

import { readAll } from './read-all';

/* eslint-disable @typescript-eslint/no-explicit-any */
// The Firebase SDK comes from the CDN as plain ES modules, untyped here.
type Mod = any;
/** A record as the app keeps it in memory (a worker, client, supplier, punch, request body…). */
type Rec = Record<string, any>;
/** A JSON reply of an action ({ok, …} or {error}). */
type Reply = Rec;
/** Who is asking: {role, username, tenantId (the firm being worked in)}. */
export interface ActionCtx { role?: string; username?: string; tenantId?: string; [k: string]: unknown }
type Kind = 'workers' | 'clients' | 'suppliers';
type Store = Record<Kind, Map<string, string>>;
type Op = ['set', any, Rec] | ['update', any, Rec] | ['delete', any];

declare global {
  interface Window {
    FIREBASE_WEB_CONFIG?: Rec;
    initFirestoreBackend?: () => Promise<FirestoreBackend>;
  }
}

const FB_VERSION = '12.19.0';
const FB_CDN = 'https://www.gstatic.com/firebasejs/' + FB_VERSION + '/';
const LOGIN_FN_URL = 'https://europe-west3-schedule-odinson.cloudfunctions.net/login';
const USERS_ADMIN_URL = 'https://europe-west3-schedule-odinson.cloudfunctions.net/users_admin';
const AI_FN_URL = 'https://europe-west3-schedule-odinson.cloudfunctions.net/ai_read';
// The AI document actions, answered by the ai_read function.
const AI_ACTIONS = ['aiReadDoc','aiReadSefach','aiReadVisa','aiDetectAlign','aiVerifyField','aiVerifyFields','aiReadHoursTable','aiFindField'];
// Actions answered by the users_admin function.
const FUNCTION_ACTIONS = ['listTenants','setTenantActive','deleteTenant','createUser','updateTenant',
  'loadTenantProfile','listUsers','createTenantUser','updateUser','resetUserPassword','deleteUser','checkWorkerDoc','updateMyName','updateMyLanguage','updateMyTheme',
  'listTemplates','saveTemplate','deleteTemplate','linkToTemplates','deleteWorker','linkedWorkers'];
// File uploads, straight to Storage.
const UPLOAD_ACTIONS = ['saveWorkerPage','saveWorkerSignature','saveWorkerFile'];
// Reading/deleting a file in Storage (its id is the object path) goes
// through users_admin (functions-auth/files.py).
const STORAGE_FILE_ACTIONS = ['loadWorkerAssets','loadWorkerPages','deleteWorkerDoc'];
const isStoragePath = (id: unknown): boolean => typeof id === 'string' && id.indexOf('tenants/') === 0;
const PUNCH_MONTHS = 13;            // listenPunches() default window when no `since` is given
const BATCH_LIMIT = 450;            // Firestore allows 500 writes per batch

// The SDK module at that URL; Vite leaves the import as it is.
const cdn = (file: string): Promise<Mod> => import(/* @vite-ignore */ FB_CDN + file);

// Web config: Firebase Hosting serves the project's own at this path; a
// page opened elsewhere (tests, a local file) sets window.FIREBASE_WEB_CONFIG.
async function webConfig(): Promise<Rec> {
  if (window.FIREBASE_WEB_CONFIG) return window.FIREBASE_WEB_CONFIG;
  const r = await fetch('/__/firebase/init.json');
  if (!r.ok) throw new Error('Firebase web config not found (HTTP ' + r.status + ')');
  return r.json();
}

// Firestore can't store undefined; the app's objects have plenty of it.
export function plain<T>(v: T): T { return JSON.parse(JSON.stringify(v)); }
// A worker's document numbers in one standard form (upper case, letters
// and digits only), stored as docKeys so checkWorkerDoc (functions-auth
// core.py doc_keys — keep the two the same) finds a duplicate in one query.
function docKeysOf(w: Rec | null | undefined): string[] {
  const keys: string[] = [];
  ['docId','passportNo','israeliId'].forEach(f => {
    const k = String((w && w[f]) || '').toUpperCase().replace(/[^\p{L}\p{N}]/gu, '');
    if (k && !keys.includes(k)) keys.push(k);
  });
  return keys;
}
// Change signature independent of key order: the app rebuilds objects
// (applyData puts id/clientIds/token/status first), Firestore returns
// fields in its own order, and neither is a real change.
export function sig(v: unknown): string {
  if (Array.isArray(v)) return '[' + v.map(sig).join(',') + ']';
  if (v && typeof v === 'object') return '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + sig((v as Rec)[k])).join(',') + '}';
  return JSON.stringify(v);
}
// sig(plain(v)) in one walk, without the JSON round trip (save-backend-8: the save base hashes every record on each
// save and load): what JSON.stringify drops (an undefined, a function, a symbol) is dropped from an object and is
// null in an array, as are NaN and ±Infinity; toJSON (a Date) is used — byte for byte the same text
// (tests/data/punch-cache.test.mjs compares the two). undefined: nothing JSON would write.
export function sigPlain(v: unknown): string | undefined {
  if (v != null && typeof (v as {toJSON?: unknown}).toJSON === 'function') v = (v as {toJSON: () => unknown}).toJSON();
  if (v === null) return 'null';
  switch (typeof v) {
    case 'string': case 'boolean': return JSON.stringify(v);
    case 'number': return isFinite(v) ? JSON.stringify(v) : 'null';
    case 'undefined': case 'function': case 'symbol': return undefined;
    case 'bigint': return JSON.stringify(v); // throws, as JSON.stringify does
  }
  if (Array.isArray(v)) {
    const out: string[] = [];
    for (let i = 0; i < v.length; i++) { const x = sigPlain(v[i]); out.push(x === undefined ? 'null' : x); }
    return '[' + out.join(',') + ']';
  }
  const o = v as Rec, out: string[] = [];
  for (const k of Object.keys(o).sort()) { const x = sigPlain(o[k]); if (x !== undefined) out.push(JSON.stringify(k) + ':' + x); }
  return '{' + out.join(',') + '}';
}

// A short hash of a signature (53-bit, cyrb53): the save base kept next to
// the offline cache (scheduleBaseOf) holds one per record instead of its JSON.
function sigHash(str: string): string {
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761); h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}
// The base a device's local data was edited from: per kind, record id -> the
// hash of the record as the app held it when it was last in step with the
// server (scheduleBaseOf). See saveSchedule's base.
export type ScheduleBase = Record<string, Record<string, string>>;
// The base of local data whose base was not kept (a cache from before the
// save base existed, a base dropped by a full localStorage): see mergeOnBase.
export type SaveBase = ScheduleBase | 'unknown';
// the hash of sig(plain(item)), computed in one walk (sigPlain): the same hashes as before, so a kept base still matches
export const itemHash = (item: unknown): string => sigHash(sigPlain(item) as string);
// A client's worker pay: written only with Edit pay (saveSchedule).
const CLIENT_PAY = ['defaultHourlyRate', 'defaultOtRate', 'defaultShabbatRate'];
// A worker's money: written only with Edit pay (saveSchedule) — the same list as samePay() / noPay() in firestore.rules.
const WORKER_PAY = ['hourlyRate', 'regRate', 'otRate', 'shabbatRate', 'payMode', 'travelAllowance', 'travelMonthly',
  'bank', 'bankBranch', 'bankAccountNumber', 'clientRates', 'dayOverrides'];
// A field written as the server holds it (missing stays missing: the rules count missing and null as the same).
function asStored(body: Rec, stored: Rec, keys: string[]): void {
  for (const k of keys) { if (stored[k] !== undefined) body[k] = stored[k]; else delete body[k]; }
}
// A worker's signed fields: written only by the server (functions/signing.py SIGNED_FIELDS, apply_signed); a save writes
// the stored values (firestore.rules refuse a change), and a device that has not seen a newer signing yet also takes the
// documents that signing put on the worker (SIGNED_DOCS and the signed docs[] entries) — documents plan N2.
const SIGNED_FIELDS = ['signedAt', 'signDate', 'signedRequestId', 'signedPrint', 'signedPrintPay', 'signedPrintMarks'];
const SIGNED_DOCS = ['docFileId', 'docSavedAt', 'docHasSignature', 'sigFileId', 'sigSavedAt'];
// The old token links as the server holds them (documents plan N6, Q5): only the server (scripts/migrate/download_tokens.py)
// takes `docUrl` / `docs[].url` off a worker, after recording them — a save neither drops one the server still has (its
// file would look unreferenced to the leftovers' cleanup and N4's migration would no longer see the worker) nor puts back
// one the server cleared (a device holding a copy from before). A file id the server set from a link in its place is
// kept too. Nothing in the app reads these links.
function linksAsStored(body: Rec, stored: Rec): void {
  const hadUrl = !!body.docUrl;
  if (stored.docUrl !== undefined) body.docUrl = stored.docUrl; else delete body.docUrl;
  if (hadUrl && !body.docFileId && stored.docFileId) body.docFileId = stored.docFileId;
  if (!Array.isArray(body.docs)) return;
  const was = new Map(((stored.docs || []) as Rec[]).filter(d => d && d.id != null).map(d => [String(d.id), d] as [string, Rec]));
  body.docs = (body.docs as Rec[]).map(d => {
    const s = d && d.id != null ? was.get(String(d.id)) : undefined;
    if (!s || !('url' in d || 'url' in s)) return d;
    const c: Rec = {...d};
    if (s.url !== undefined) c.url = s.url; else delete c.url;
    if (!c.fileId && s.fileId) c.fileId = s.fileId;
    return c;
  });
}
// The save base of data the app holds (after a load or a save).
export function scheduleBaseOf(data: Rec): ScheduleBase {
  const out: ScheduleBase = {};
  for (const kind of ['workers','clients','suppliers']) {
    const m: Record<string, string> = {};
    ((data[kind] || []) as Rec[]).forEach(item => { if (item && item.id != null) m[String(item.id)] = itemHash(item); });
    out[kind] = m;
  }
  return out;
}

function ddmmyyyyToDay(s: unknown): string | null {
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(String(s || ''));
  return m ? m[3] + '-' + m[2].padStart(2,'0') + '-' + m[1].padStart(2,'0') : null;
}

export async function initFirestoreBackend() {
  // The web config is fetched together with the SDK, not after it.
  const [appMod, authMod, fsMod, config] = await Promise.all([
    cdn('firebase-app.js'),
    cdn('firebase-auth.js'),
    cdn('firebase-firestore.js'),
    webConfig(),
  ]);
  const app = appMod.initializeApp(config);
  const auth = authMod.getAuth(app);
  const db = fsMod.getFirestore(app);
  const F = fsMod;
  // Emulators for tests: localStorage fsEmulator = '127.0.0.1' (host); fsEmulatorPorts = '<firestore>,<auth>,<storage>'
  // (optional: a browser test run beside another on its own ports; the usual 8080, 9099, 9199 when absent).
  const emu = localStorage.getItem('fsEmulator');
  const emuPorts = (localStorage.getItem('fsEmulatorPorts') || '').split(',').map(Number);
  const emuPort = (i: number, usual: number) => (Number.isInteger(emuPorts[i]) && emuPorts[i] > 0 ? emuPorts[i] : usual);
  if (emu) {
    F.connectFirestoreEmulator(db, emu, emuPort(0, 8080));
    authMod.connectAuthEmulator(auth, 'http://' + emu + ':' + emuPort(1, 9099), {disableWarnings: true});
  }
  // Storage (file uploads only) is not loaded with the rest: on the first
  // upload, or a few seconds after a signed-in start, whichever comes first.
  let stMod: Mod = null, storage: Mod = null, stLoading: Promise<void> | null = null;
  function loadStorage(): Promise<void> {
    return stLoading || (stLoading = cdn('firebase-storage.js').then(m => {
      stMod = m; storage = m.getStorage(app);
      if (emu) m.connectStorageEmulator(storage, emu, emuPort(2, 9199));
    }).catch(e => { stLoading = null; throw e; }));
  }
  await auth.authStateReady();
  if (auth.currentUser) setTimeout(() => loadStorage().catch(() => {}), 4000);

  const col = (t: string, name: string) => F.collection(db, 'tenants', t, name);
  const emptyStore = (): Store => ({workers: new Map(), clients: new Map(), suppliers: new Map()});
  // Last JSON written/read per document, so a save sends only real changes.
  const known: Store = emptyStore();
  let knownTenant: string | null = null;
  // Worker id -> hrId (null: no HR), from the last load/save: a punch
  // written here is stamped with its worker's current HR.
  const workerHr = new Map<string, string | null>();

  // The signed-in login's claims (role, own, perms); refreshed per sign-in.
  let claimsFor: string | null = null, claims: Rec = {};
  async function myClaims(): Promise<Rec> {
    const u = auth.currentUser;
    if (!u) return {};
    if (claimsFor !== u.uid) { claims = (await u.getIdTokenResult()).claims || {}; claimsFor = u.uid; }
    return claims;
  }
  // The uid to filter by for an own-workers hr login, else null.
  async function hrOnly(): Promise<string | null> {
    const c = await myClaims();
    return c.role === 'hr' && c.own === true ? auth.currentUser.uid : null;
  }
  // A login may write that kind of record (an hr without the clients /
  // suppliers section only reads them, firestore.rules).
  async function mayWrite(kind: Kind): Promise<boolean> {
    const c = await myClaims();
    if (c.role !== 'hr' || kind === 'workers') return true;
    return Array.isArray(c.rt) && c.rt.includes(kind);
  }
  const hrWhere = (hr: string | null) => hr ? [F.where('hrId', '==', hr)] : [];

  async function login(username: string, password: string): Promise<Reply> {
    const res = await fetch(LOGIN_FN_URL, {method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({username, password})});
    let json: Reply;
    try { json = await res.json(); } catch { return {error: 'The login server returned an error (HTTP ' + res.status + ')'}; }
    if (!json || json.error) return json || {error: 'Could not sign in'};
    await authMod.signInWithCustomToken(auth, json.token);
    return json;
  }

  // The stored sortIndex of each worker an own-workers HR loaded: its saves
  // keep it, so the owner's order isn't rewritten with the HR's positions.
  const storedPos = new Map<string, number>();
  function listOf(snap: any, kind: Kind, store: Store): Rec[] {
    const map = store[kind]; map.clear();
    if (kind === 'workers' && store === known) storedPos.clear();
    const items: {pos: number; data: Rec}[] = [];
    snap.forEach((d: any) => {
      const data: Rec = d.data();
      const pos = typeof data.sortIndex === 'number' ? data.sortIndex : 1e9;
      delete data.sortIndex;
      if (data.id == null) data.id = d.id;
      // docKeys stays in the stored copy (its signature) but not in the app's.
      map.set(d.id, sig(data) + '#' + pos);
      if (kind === 'workers') delete data.docKeys;
      items.push({pos, data});
      if (kind === 'workers' && store === known) storedPos.set(d.id, pos);
    });
    items.sort((a, b) => a.pos - b.pos || String(a.data.id).localeCompare(String(b.data.id)));
    return items.map(x => x.data);
  }

  async function loadSchedule(t: string, track = true): Promise<Rec> {
    const hr = await hrOnly();
    const [w, c, s, set] = await Promise.all([
      F.getDocs(F.query(col(t,'workers'), ...hrWhere(hr))), F.getDocs(col(t,'clients')), F.getDocs(col(t,'suppliers')),
      F.getDoc(F.doc(db, 'tenants', t, 'settings', 'schedule')),
    ]);
    const settings: Rec = set.exists() ? set.data() : {};
    // track=false (another firm's data, read for the super-admin's summary)
    // must not become the reference the next save is compared with.
    const keep = track ? known : emptyStore();
    const out = {workers: listOf(w,'workers',keep), clients: listOf(c,'clients',keep), suppliers: listOf(s,'suppliers',keep),
                 weekStart: settings.weekStart || null, savedAt: settings.savedAt || null};
    if (track) {
      knownTenant = t;
      workerHr.clear(); out.workers.forEach(x => workerHr.set(String(x.id), x.hrId || null));
    }
    return out;
  }

  // Local data edited from base, merged with the server's fresh copy: a
  // record edited (or added) here keeps this copy; one untouched here takes
  // the server's (an edit made elsewhere stays); one deleted elsewhere and
  // untouched here stays deleted; one deleted here stays deleted (a worker
  // still on the server stays: only the server deletes one); one added
  // elsewhere (on the server, not in the base) is kept. A kind this login
  // may not write is the server's.
  // base 'unknown' (no base was kept): nothing tells what was edited here,
  // so a record on the server keeps the server's copy, a record only here is
  // kept and nothing is deleted; `dropped` counts the records here that
  // differed from the server's copy (their local changes are not saved).
  async function mergeOnBase(local: Rec, server: Rec, base: SaveBase): Promise<{data: Rec; dropped: number}> {
    const out: Rec = Object.assign({}, local);
    let dropped = 0;
    for (const kind of ['workers','clients','suppliers'] as Kind[]) {
      const srv = (server[kind] || []) as Rec[];
      if (!(await mayWrite(kind))) { out[kind] = srv; continue; }
      const list: Rec[] = [], seen = new Set<string>();
      const byId = new Map(srv.map(x => [String(x.id), x]));
      let b: Record<string, string>;
      if (base === 'unknown') {
        b = {};
        ((local[kind] || []) as Rec[]).forEach(item => {
          if (!item || item.id == null) return;
          const s = byId.get(String(item.id));
          if (!s) return;
          b[String(item.id)] = itemHash(item);
          if (itemHash(s) !== b[String(item.id)]) dropped++;
        });
      } else b = base[kind] || {};
      ((local[kind] || []) as Rec[]).forEach(item => {
        if (!item || item.id == null) return;
        const id = String(item.id); seen.add(id);
        if (!(id in b) || itemHash(item) !== b[id]) { list.push(item); return; }
        const s = byId.get(id);
        if (s) list.push(s);
      });
      // a worker still on the server was not deleted (only the server deletes one, deleteWorker): it stays
      srv.forEach(s => { const id = String(s.id); if (!seen.has(id) && (kind === 'workers' || !(id in b))) list.push(s); });
      out[kind] = list;
    }
    return {data: out, dropped};
  }

  // Writes the workers/clients/suppliers that differ from what was last
  // loaded or saved, and deletes the ones that are gone. Each document is
  // its own record, so two managers editing different workers never
  // overwrite each other.
  // first (optional): {ops, ids} — writes that must land together with the
  // documents of those ids (a confirmed shift offer: the request and its two
  // workers). They go first, in the first batch, so all of them commit or none.
  // base (optional): the data was edited from that base, not from the last
  // load or save of this page (changes kept on the device while offline, or
  // an edit on the cached list): the server's copy is read fresh and merged
  // with it first (mergeOnBase), so a record added or edited elsewhere is
  // never deleted or overwritten; the reply's `data` is what was saved, and
  // `dropped` the local records whose changes could not be merged (base
  // 'unknown').
  async function saveSchedule(t: string, data: Rec, first?: {ops: Op[]; ids?: unknown[]}, base?: SaveBase | null): Promise<Reply> {
    let merged: Rec | null = null, dropped = 0;
    if (base) { const m = await mergeOnBase(data, await loadSchedule(t), base); merged = data = m.data; dropped = m.dropped; }
    else if (knownTenant !== t) await loadSchedule(t); // never diff against another firm
    const hrScoped = !!(await hrOnly());
    const ops: Op[] = [];
    const moves = new Set<Op>();   // the position-only updates (see below)
    const next = {} as Store;
    for (const kind of ['workers','clients','suppliers'] as Kind[]) {
      if (!(await mayWrite(kind))) { next[kind] = known[kind]; continue; }
      next[kind] = new Map();
      ((data[kind] || []) as Rec[]).forEach((item, idx) => {
        if (!item || item.id == null) return;
        const id = String(item.id), body = plain(item);
        if (kind === 'workers') body.docKeys = docKeysOf(body);
        // An own-workers HR sees only part of the list: its positions are
        // not the firm's. It keeps a worker's stored place; a new one goes last.
        let pos = idx;
        if (hrScoped && kind === 'workers') {
          if (!storedPos.has(id)) storedPos.set(id, 1e6 + Date.now() % 1e6 + idx);
          pos = storedPos.get(id)!;
        }
        const bs = sig(body), s = bs + '#' + pos, was = known[kind].get(id);
        next[kind].set(id, s);
        if (was === s) return;
        // Only its place in the list moved (a record deleted or moved above it): the position alone is written —
        // no full set, no read of the stored copy (firestore.rules let an edit of sortIndex alone through).
        if (was !== undefined && was.slice(0, was.lastIndexOf('#')) === bs) {
          const op: Op = ['update', F.doc(db,'tenants',t,kind,id), {sortIndex: pos}];
          moves.add(op); ops.push(op); return;
        }
        ops.push(['set', F.doc(db,'tenants',t,kind,id), Object.assign(body, {sortIndex: pos})]);
      });
      // A worker is never deleted here: Delete worker is one server call (deleteWorker: the signed archive first,
      // then the files and the record) and firestore.rules refuse a browser's delete of a worker.
      if (kind !== 'workers') known[kind].forEach((_, id) => { if (!next[kind].has(id)) ops.push(['delete', F.doc(db,'tenants',t,kind,id)]); });
    }
    // What only some logins change (firestore.rules): a client's worker pay (the three default rates) and a worker's
    // money only with Edit pay, a worker's HR (hrId) and a supplier's own commission only the owner or a super-admin.
    // Without the right the record is written with what the server holds, never this device's copy (it may be stale:
    // another device changed it), so a refused write never blocks every later save.
    const c = await myClaims();
    const admin = c.role === 'tenant_admin' || c.role === 'superadmin';
    const payOk = admin || (Array.isArray(c.rt) && c.rt.includes('editPay'));
    // The stored copies are read together (at most READ_PARALLEL at a time), not one after another; what is
    // done with each one below is the same as before and in the same order.
    type SetOp = ['set', any, Rec];
    const firmOps = admin ? [] : ops.filter((op): op is SetOp => op[0] === 'set' && (op[1].parent.id === 'suppliers' || (op[1].parent.id === 'clients' && !payOk)));
    const workerOps = ops.filter((op): op is SetOp => op[0] === 'set' && op[1].parent.id === 'workers');
    const [firmSnaps, workerSnaps] = await Promise.all([
      readAll<SetOp, any>(firmOps, op => F.getDoc(op[1])),
      // a new worker an own-workers HR adds cannot be read before it exists (firestore.rules): nothing stored to keep
      readAll<SetOp, any>(workerOps, op => F.getDoc(op[1]).catch(() => null)),
    ]);
    firmOps.forEach((op, i) => {
      const cur = firmSnaps[i];
      const stored: Rec = cur.exists() ? cur.data() : {};
      asStored(op[2], stored, op[1].parent.id === 'clients' ? CLIENT_PAY : ['commission']);
    });
    for (let i = 0; i < workerOps.length; i++) {
      const op = workerOps[i];
      const cur = workerSnaps[i];
      if (!cur || !cur.exists()) continue;
      const stored: Rec = cur.data(), body = op[2];
      if (!payOk) asStored(body, stored, WORKER_PAY);
      if (!admin) asStored(body, stored, ['hrId']);
      linksAsStored(body, stored);
      if (stored.signedRequestId && stored.signedRequestId !== body.signedRequestId) {
        for (const k of SIGNED_DOCS) { if (stored[k] !== undefined) body[k] = stored[k]; }
        const signedDocs = ((stored.docs || []) as Rec[]).filter(d => d && d.signed);
        body.docs = [...((body.docs || []) as Rec[]).filter(d => !(d && d.signed)), ...signedDocs];
      }
      for (const k of SIGNED_FIELDS) { if (stored[k] !== undefined) body[k] = stored[k]; else delete body[k]; }
    }
    if (first) {
      const linked = new Set((first.ids || []).map(String));
      const isLinked = (op: Op) => op[1].parent.id === 'workers' && linked.has(op[1].id);
      ops.splice(0, ops.length, ...first.ops, ...ops.filter(isLinked), ...ops.filter(op => !isLinked(op)));
    }
    const commit = (part: Op[]) => {
      const batch = F.writeBatch(db);
      part.forEach(op => op[0] === 'set' ? batch.set(op[1], op[2])
        : op[0] === 'update' ? batch.update(op[1], op[2]) : batch.delete(op[1]));
      return batch.commit();
    };
    let written = ops.length;
    for (let i = 0; i < ops.length; i += BATCH_LIMIT) {
      const part = ops.slice(i, i + BATCH_LIMIT);
      try { await commit(part); }
      catch (e: any) {
        // A position-only update of a record another device deleted meanwhile fails the whole batch (an update needs
        // the document): those moves are skipped — a move alone never brings a deleted record back — and the rest
        // is written.
        const moved = part.filter(op => moves.has(op));
        if (!(e && e.code === 'not-found') || !moved.length) throw e;
        const snaps = await readAll<Op, any>(moved, op => F.getDoc(op[1]));
        const gone = new Set(moved.filter((_, j) => !snaps[j].exists()));
        if (!gone.size) throw e;
        written -= gone.size;
        await commit(part.filter(op => !gone.has(op)));
      }
    }
    for (const kind in next) known[kind as Kind] = next[kind as Kind];
    workerHr.clear(); ((data.workers || []) as Rec[]).forEach(x => { if (x && x.id != null) workerHr.set(String(x.id), x.hrId || null); });
    return merged ? {ok: true, written, data: merged, dropped} : {ok: true, written};
  }

  function punchFromDoc(d: any): Rec {
    const x: Rec = d.data();
    const ts = x.ts && typeof x.ts.toDate === 'function' ? x.ts.toDate().toISOString() : (x.tsRaw || null);
    const e: Rec = Object.assign({}, x, {ts});
    delete e.day; delete e.archived; delete e.tsRaw;
    if (e.id == null) e.id = d.id;
    return e;
  }
  // hrId: the worker's HR when the caller knows it (approved hours read the
  // workers); otherwise the one from the last load/save, else the entry's.
  function punchDoc(entry: Rec, hrId?: string | null): Rec {
    const body = plain(entry);
    delete body.tenantId;
    const when = new Date(entry.ts || Date.now());
    body.ts = isNaN(when.getTime()) ? null : F.Timestamp.fromDate(when);
    body.day = ddmmyyyyToDay(entry.date);
    body.archived = false;
    const wid = String(entry.workerId);
    const hr = hrId !== undefined ? hrId : (workerHr.has(wid) ? workerHr.get(wid) : entry.hrId);
    if (hr) body.hrId = hr; else delete body.hrId;
    return body;
  }

  // An HR's worker list, live (2026-10-05): a worker the owner assigns to
  // it appears, one taken away disappears, and an edit made elsewhere (a
  // rate, a phone…) arrives, without a reload. Reported as {added, removed,
  // changed}; a changed worker comes with `unsaved(item)`, true when this
  // device's copy has edits not yet saved (the app keeps those). This
  // device's own writes (pending) are skipped. The reference copy (known /
  // storedPos / workerHr) follows, so the next save neither deletes an added
  // worker nor tries to delete one it can no longer touch.
  let workersUnsub: (() => void) | null = null;
  /** One worker as stored (null when there is none): what the app reads after the server put a signing on it. */
  async function readWorker(t: string, id: string): Promise<Rec | null> {
    const d = await F.getDoc(F.doc(db, 'tenants', t, 'workers', String(id)));
    return d.exists() ? d.data() : null;
  }

  function listenWorkers(t: string, onChange: (c: {added: Rec[]; removed: string[]; changed: {data: Rec; unsaved: (item: Rec) => boolean}[]}) => void): Promise<void> {
    if (workersUnsub) workersUnsub();
    return hrOnly().then(hr => {
      const q = F.query(col(t,'workers'), ...hrWhere(hr));
      workersUnsub = F.onSnapshot(q, (snap: any) => {
        if (knownTenant !== t) return;
        const ids = new Set(snap.docs.map((d: any) => d.id));
        const added: Rec[] = [], changed: {data: Rec; unsaved: (item: Rec) => boolean}[] = [];
        snap.docs.forEach((d: any) => {
          if (known.workers.has(d.id)) {
            if (d.metadata.hasPendingWrites) return;
            const data: Rec = d.data();
            const pos = typeof data.sortIndex === 'number' ? data.sortIndex : 1e9;
            delete data.sortIndex;
            if (data.id == null) data.id = d.id;
            const before = known.workers.get(d.id)!, now = sig(data) + '#' + pos;
            if (before === now) return;
            const baseSig = before.slice(0, before.lastIndexOf('#'));
            known.workers.set(d.id, now);
            storedPos.set(d.id, pos);
            workerHr.set(String(data.id), data.hrId || null);
            delete data.docKeys;
            changed.push({data, unsaved: item => { const b = plain(item); b.docKeys = docKeysOf(b); return sig(b) !== baseSig; }});
            return;
          }
          const data: Rec = d.data();
          const pos = typeof data.sortIndex === 'number' ? data.sortIndex : 1e9;
          delete data.sortIndex;
          if (data.id == null) data.id = d.id;
          known.workers.set(d.id, sig(data) + '#' + pos);
          storedPos.set(d.id, pos);
          delete data.docKeys;
          workerHr.set(String(data.id), data.hrId || null);
          added.push(data);
        });
        const removed = [...known.workers.keys()].filter(id => !ids.has(id));
        removed.forEach(id => { known.workers.delete(id); storedPos.delete(id); workerHr.delete(id); });
        if (added.length || removed.length || changed.length) onChange({added, removed, changed});
      }, (err: unknown) => console.warn('Worker listener stopped:', err));
    });
  }

  // The hours batches this login may see (an own-workers HR: only its own),
  // live: every change (sent, approved, rejected) calls onChange with the
  // whole list, shaped like loadPendingHours.
  let hoursUnsub: (() => void) | null = null;
  function listenPendingHours(t: string, onChange: (batches: Rec[]) => void): Promise<void> {
    if (hoursUnsub) hoursUnsub();
    return hrOnly().then(hr => {
      const q = hr ? F.query(col(t,'pendingHours'), F.where('createdBy','==',hr)) : col(t,'pendingHours');
      hoursUnsub = F.onSnapshot(q, (snap: any) => onChange(snap.docs.map(batchFromDoc)),
        (err: unknown) => console.warn('Hours listener stopped:', err));
    });
  }

  let punchUnsub: (() => void) | null = null;
  // onError: the listener stopped after its first answer (the app subscribes again on its next refresh).
  // Each document is read into an entry once (C11): a later snapshot reads only the documents it changed
  // (docChanges) and hands every entry over as a fresh copy, in the query's order — the same list as before.
  function listenPunches(t: string, onChange: (entries: Rec[]) => void, since?: Date, onError?: (err: unknown) => void): Promise<Rec[]> {
    if (punchUnsub) punchUnsub();
    if (!since) { since = new Date(); since.setMonth(since.getMonth() - PUNCH_MONTHS); since.setDate(1); since.setHours(0,0,0,0); }
    const from = since;
    return hrOnly().then(hr => new Promise<Rec[]>((resolve, reject) => {
      const q = F.query(col(t,'punches'), ...hrWhere(hr), F.where('ts', '>=', F.Timestamp.fromDate(from)));
      let first = true;
      const read = new Map<string, Rec>();
      punchUnsub = F.onSnapshot(q, (snap: any) => {
        if (first) read.clear();
        else snap.docChanges().forEach((ch: any) => { if (ch.type === 'removed') read.delete(ch.doc.id); else read.set(ch.doc.id, punchFromDoc(ch.doc)); });
        const entries: Rec[] = snap.docs.map((d: any) => {
          let e = read.get(d.id);
          if (!e) { e = punchFromDoc(d); read.set(d.id, e); }
          return Object.assign({}, e);
        });
        // Every snapshot counts, this device's own writes included: an
        // approved hours batch is written here but not by the app's punch code.
        if (first) { first = false; resolve(entries); }
        else onChange(entries);
      }, (err: unknown) => {
        if (first) { first = false; reject(err); }
        else { console.warn('Punch listener stopped:', err); if (onError) onError(err); }
      });
    }));
  }
  // Older punches, read once when the app needs them (a past month's
  // salary, an export, Clear Log): [from, to).
  async function punchesBetween(t: string, from: Date, to: Date): Promise<Rec[]> {
    const snap = await F.getDocs(F.query(col(t,'punches'), ...hrWhere(await hrOnly()),
      F.where('ts','>=',F.Timestamp.fromDate(from)), F.where('ts','<',F.Timestamp.fromDate(to))));
    return snap.docs.map(punchFromDoc);
  }
  // Punches an approved hours batch wrote (ids imp-<batch>-<row>-in|out).
  async function punchesOfBatch(t: string, batchId: string): Promise<Rec[]> {
    const pre = 'imp-' + batchId + '-';
    const snap = await F.getDocs(F.query(col(t,'punches'), ...hrWhere(await hrOnly()),
      F.where(F.documentId(),'>=',pre), F.where(F.documentId(),'<',pre + '')));
    return snap.docs.map(punchFromDoc);
  }
  // A login other than the owner or a superadmin must stamp the worker's
  // hrId as the server holds it (firestore.rules): it is read fresh, so a
  // change of the worker's HR made on another device never refuses the punch.
  async function savePunch(t: string, entry: Rec): Promise<Reply> {
    const c = await myClaims();
    let hr: string | null | undefined;
    if (c.role !== 'tenant_admin' && c.role !== 'superadmin' && entry.workerId != null) {
      try {
        const w = await F.getDoc(F.doc(db,'tenants',t,'workers',String(entry.workerId)));
        if (w.exists()) { hr = (w.data().hrId as string) || null; workerHr.set(String(entry.workerId), hr); }
      } catch { /* not readable here: the last load's copy */ }
    }
    await F.setDoc(F.doc(db,'tenants',t,'punches',String(entry.id)), punchDoc(entry, hr));
    return {ok: true, id: entry.id};
  }
  async function updatePunch(t: string, data: Rec): Promise<Reply> {
    const upd: Rec = {editedAt: new Date().toISOString()};
    ['type','time','site','notes','clientId'].forEach(k => { if (data[k] !== undefined) upd[k] = k === 'clientId' ? (data[k] || null) : data[k]; });
    if (data.ts) { const when = new Date(data.ts); if (!isNaN(when.getTime())) upd.ts = F.Timestamp.fromDate(when); }
    // date (DD/MM/YYYY, what the punch log shows) and day (YYYY-MM-DD) follow
    // an edited time moved to the day before or after.
    const day = ddmmyyyyToDay(data.date);
    if (day) { upd.date = data.date; upd.day = day; }
    await F.updateDoc(F.doc(db,'tenants',t,'punches',String(data.id)), upd);
    return {ok: true};
  }
  async function deletePunch(t: string, id: unknown): Promise<Reply> {
    await F.deleteDoc(F.doc(db,'tenants',t,'punches',String(id)));
    return {ok: true};
  }
  /** Several punches deleted in batch writes of BATCH_LIMIT, all sent at once (so a live snapshot between two of them
   *  never brings back rows still to be deleted) and awaited. A batch that is refused (an own-workers HR's batch holding
   *  a punch gone from the server or no longer its own) is tried one punch at a time, so the rest still go. A failure
   *  throws the first error, with `done` on it: the ids deleted (the rest are still there). */
  async function deletePunches(t: string, ids: unknown[]): Promise<Reply> {
    const list = [...new Set((ids || []).map(String))];
    const ref = (id: string) => F.doc(db,'tenants',t,'punches',id);
    const parts: string[][] = [];
    for (let i = 0; i < list.length; i += BATCH_LIMIT) parts.push(list.slice(i, i + BATCH_LIMIT));
    const done: string[] = [];
    let first: any = null;
    await Promise.all(parts.map(async part => {
      try {
        const batch = F.writeBatch(db);
        part.forEach(id => batch.delete(ref(id)));
        await batch.commit();
        done.push(...part);
      } catch (e) {
        const one = await Promise.allSettled(part.map(id => F.deleteDoc(ref(id))));
        one.forEach((r, k) => { if (r.status === 'fulfilled') done.push(part[k]); else if (!first) first = r.reason || e; });
      }
    }));
    if (first) {
      const err: any = first && typeof first === 'object' ? first : new Error(String(first));
      err.done = done;
      throw err;
    }
    return {ok: true, deleted: list.length};
  }

  // ── Named data actions (handleAction) ────────────────────────────────
  // params: the action's request body (POST) or query (GET), as the app
  // built it — including asTenantId from gsAuth(). ctx: who is asking.
  async function callUsersAdmin(params: Rec, url = USERS_ADMIN_URL): Promise<Reply> {
    const idToken = await auth.currentUser.getIdToken();
    const res = await fetch(url, {method: 'POST',
      headers: {'Content-Type': 'application/json', Authorization: 'Bearer ' + idToken},
      body: JSON.stringify(Object.assign({}, params, {token: undefined, secret: undefined}))});
    try { return await res.json(); } catch { return {error: 'The server returned an error (HTTP ' + res.status + ')'}; }
  }
  // Telemetry (src/manager/data/telemetry.ts): an item's `id` (TELEMETRY_ID_RE) is its document id, its `at` (an
  // ISO time: when it happened) is kept as `at`, and `when` is the time of this write (what Admin → Errors /
  // Timings read by). A batch sent again by the next open of the app (kept on the device at the page's close)
  // writes nothing twice: the rules let a write to an existing telemetry document change only its `when`.
  // A refused batch is written one item at a time, so the others still land, and the refusal is returned.
  const TELEMETRY_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
  async function writeTelemetry(params: Rec): Promise<Reply> {
    const items: Rec[] = params.action === 'logBatch' ? (params.items || []).slice(0, 60)
      : [Object.assign({type: params.action === 'logTiming' ? 'timing' : 'error'}, params)];
    const clip = (v: unknown, n: number) => String(v == null ? '' : v).slice(0, n);
    const when = new Date().toISOString();
    const writes: [any, Rec][] = items.map(d => {
      const name = d.type === 'timing' ? 'timings' : 'errors';
      const ref = TELEMETRY_ID_RE.test(String(d.id || '')) ? F.doc(db, name, String(d.id)) : F.doc(F.collection(db, name));
      const v: Rec = d.type === 'timing' ? {when, kind: clip(d.kind,40),
        totalMs: Math.max(0, Math.round(Number(d.totalMs) || 0)), tenantId: clip(d.tenantId,80), user: clip(d.user,80),
        role: clip(d.role,40), details: plain(d.details || {})}
        : {when, page: clip(d.page,200), role: clip(d.role,40),
        worker: clip(d.worker,80), message: clip(d.message,500), source: clip(d.source,300), stack: clip(d.stack,1200)};
      if (ISO_RE.test(String(d.at || ''))) v.at = String(d.at);
      return [ref, v];
    });
    try {
      const batch = F.writeBatch(db);
      writes.forEach(([ref, v]) => batch.set(ref, v));
      await batch.commit();
    } catch (e) {
      const one = await Promise.allSettled(writes.map(([ref, v]) => F.setDoc(ref, v)));
      const bad = one.find(r => r.status === 'rejected') as PromiseRejectedResult | undefined;
      if (bad) throw bad.reason || e;
    }
    return {ok: true};
  }
  // Errors / Timings panes: the newest rows first, each with its doc id.
  // With from/to (ISO times, from the period picker) only that period, up
  // to `max` rows; with `since` too (an incremental read, docs/admin.md →
  // Errors and Timings) only the rows at or after it. `when` is an ISO
  // string, so the range compares as text.
  const ISO_RE = /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/;
  async function readLog(name: string, max: number, from: unknown, to: unknown, since?: unknown): Promise<Reply> {
    const parts: any[] = [F.collection(db, name)];
    const lo = [from, since].map(v => String(v || '')).filter(v => ISO_RE.test(v)).sort().pop();
    if (lo) parts.push(F.where('when','>=',lo));
    if (ISO_RE.test(String(to || ''))) parts.push(F.where('when','<',to));
    parts.push(F.orderBy('when','desc'), F.limit(max));
    const snap = await F.getDocs(F.query(...parts));
    return {rows: snap.docs.map((d: any) => Object.assign({id: d.id}, d.data()))};
  }
  // Admin → Errors / Timings "Reset": every error and every measurement,
  // of every firm and period, deleted (super-admin; firestore.rules lets
  // only a super-admin delete them). In batches of 400 until none is left.
  async function resetLogs(): Promise<Reply> {
    const out: Record<string, number> = {errors: 0, timings: 0};
    for (const name of ['errors', 'timings']) {
      for (;;) {
        const snap = await F.getDocs(F.query(F.collection(db, name), F.limit(400)));
        if (snap.empty) break;
        const batch = F.writeBatch(db);
        snap.docs.forEach((d: any) => batch.delete(d.ref));
        await batch.commit();
        out[name] += snap.size;
      }
    }
    return Object.assign({ok: true}, out);
  }
  async function deletePunchesByMonths(t: string, ctx: ActionCtx, months: unknown): Promise<Reply> {
    if (ctx.role !== 'tenant_admin' && ctx.role !== 'superadmin') return {error: 'Only the firm owner or super-admin can delete punch records'};
    const list0 = ((months || []) as unknown[]).filter(m => /^\d{4}-\d{2}$/.test(String(m))) as string[];
    if (!list0.length) return {error: 'No months selected'};
    // Every month's two queries run together (C17), their answers taken in the months' order as before.
    const reads = await Promise.all(list0.map(m => {
      const [y, mo] = m.split('-').map(Number);
      return Promise.all([
        F.getDocs(F.query(col(t,'punches'), F.where('day','>=',m + '-01'), F.where('day','<=',m + '-31'))),
        // A punch without a readable date has no day; its timestamp decides.
        F.getDocs(F.query(col(t,'punches'),
          F.where('ts','>=',F.Timestamp.fromDate(new Date(y, mo-1, 1))), F.where('ts','<',F.Timestamp.fromDate(new Date(y, mo, 1))))),
      ]);
    }));
    const refs = new Map<string, any>();
    for (const [byDay, byTs] of reads) {
      byDay.forEach((d: any) => refs.set(d.id, d.ref));
      byTs.forEach((d: any) => { if (!d.data().day) refs.set(d.id, d.ref); });
    }
    const list = [...refs.values()];
    // the deletes are committed together too
    const parts: any[][] = [];
    for (let i = 0; i < list.length; i += BATCH_LIMIT) parts.push(list.slice(i, i + BATCH_LIMIT));
    await Promise.all(parts.map(part => { const batch = F.writeBatch(db); part.forEach(r => batch.delete(r)); return batch.commit(); }));
    return {ok: true, deleted: list.length};
  }
  // Hours-import queue (savePendingHoursBatch / loadPendingHours /
  // approvePendingHours / rejectPendingHours). One document per batch.
  async function savePendingHours(t: string, ctx: ActionCtx, params: Rec): Promise<Reply> {
    if (ctx.role === 'supplier') return {error: 'Not available for the supplier role'};
    const entries: Rec[] = Array.isArray(params.entries) ? params.entries : [];
    if (!entries.length) return {error: 'No recognized shifts to upload'};
    // Only dd/MM/yyyy dates: a shift with another date would not become a punch on its day.
    if (entries.some(e => !/^\d{2}\/\d{2}\/\d{4}$/.test(String(e.date || '')))) return {error: 'A shift has a date that is not dd/MM/yyyy'};
    // Times only as HH:MM, and an OUT only with its IN: anything else would make no punch, or an OUT alone.
    const hhmm = (v: unknown) => /^([01]\d|2[0-3]):[0-5]\d$/.test(String(v));
    if (entries.some(e => (e.inTime && !hhmm(e.inTime)) || (e.outTime && !hhmm(e.outTime)) || (e.outTime && !e.inTime))) return {error: 'A shift has a time that is not HH:MM'};
    const ref = F.doc(col(t,'pendingHours'));
    const rows = entries.map(e => ({rowId: crypto.randomUUID(), workerId: e.workerId || '', clientId: e.clientId || null,
      date: e.date || '', inTime: e.inTime || '', outTime: e.outTime || ''}));
    await F.setDoc(ref, {status: 'pending', fileName: params.fileName || '', uploadedBy: ctx.username || '',
      createdBy: auth.currentUser.uid, uploadedAt: new Date().toISOString(), createdAt: F.Timestamp.now(), rows});
    return {ok: true, batchId: ref.id, count: rows.length};
  }
  async function loadPendingHours(t: string, ctx: ActionCtx): Promise<Reply> {
    if (ctx.role === 'supplier') return {error: 'Not available for the supplier role'};
    // An own-workers hr reads only the batches it uploaded.
    const hr = await hrOnly();
    const snap = await F.getDocs(hr ? F.query(col(t,'pendingHours'), F.where('createdBy','==',hr)) : col(t,'pendingHours'));
    return {batches: snap.docs.map(batchFromDoc)};
  }
  function batchFromDoc(d: any): Rec {
    const x: Rec = d.data();
    return {batchId: d.id, fileName: x.fileName || '', uploadedBy: x.uploadedBy || '', uploadedAt: x.uploadedAt || '',
      decidedAt: x.decidedAt || '', status: x.status, entries: x.rows || []};
  }
  function approver(ctx: ActionCtx): boolean { return ctx.role === 'tenant_admin' || ctx.role === 'superadmin'; }
  const APPROVER_ERROR = 'Only the firm owner or the super-admin can approve uploaded hours';
  // Approving turns each row into an IN and an OUT punch (ids derived from
  // the batch, so approving twice can't duplicate) and then marks the batch.
  // The punches go in batch writes of BATCH_LIMIT (Firestore allows 500
  // writes per batch); the batch is marked approved only after all of them
  // are written, so a failure part way leaves it pending, and approving again
  // rewrites the same punch documents (rejecting it deletes them).
  async function approvePendingHours(t: string, ctx: ActionCtx, batchId: unknown): Promise<Reply> {
    if (!approver(ctx)) return {error: APPROVER_ERROR};
    const ref = F.doc(db,'tenants',t,'pendingHours',String(batchId));
    const snap = await F.getDoc(ref);
    if (!snap.exists()) return {error: 'Batch not found'};
    const b: Rec = snap.data();
    if (b.status !== 'pending') return {ok: true, created: 0};
    // Only the batch's own workers are read (C15), together (at most READ_PARALLEL at a time): a worker not found
    // stamps no name and no HR, as before.
    const names: Record<string, string> = {}, hrs: Record<string, string | null> = {};
    const wids = [...new Set(((b.rows || []) as Rec[]).map(r => String(r.workerId || '')).filter(Boolean))];
    const wsnaps = await readAll<string, any>(wids, id => F.getDoc(F.doc(db,'tenants',t,'workers',id)));
    wsnaps.forEach((d: any) => { if (d.exists()) { names[d.id] = d.data().name || ''; hrs[d.id] = d.data().hrId || null; } });
    const note = 'Imported' + (b.fileName ? ' from ' + b.fileName : '');
    // A row whose date or time is not readable makes no punch (null), never one at "now"
    // (savePendingHours lets only dd/MM/yyyy and HH:MM through; an older batch may hold others).
    const tsFor = (date: string, time: string): string | null => {
      const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(date || '');
      const tm = /^(\d{1,2}):(\d{2})/.exec(String(time || '').trim());
      if (!m || !tm) return null;
      const d = new Date(Number(m[3]), Number(m[2])-1, Number(m[1]), Number(tm[1]), Number(tm[2]));
      return isNaN(+d) || d.getDate() !== Number(m[1]) ? null : d.toISOString();
    };
    const ddmmyyyy = (d: Date) => String(d.getDate()).padStart(2,'0') + '/' + String(d.getMonth()+1).padStart(2,'0') + '/' + d.getFullYear();
    const writes: [any, Rec][] = [];
    let created = 0, first: string | null = null;   // first: the earliest punch written (the app loads back to it)
    ((b.rows || []) as Rec[]).forEach((r, i) => {
      // An IN that is missing or not readable: the whole row is skipped, so no OUT is left alone.
      const inTs = r.inTime ? tsFor(r.date, r.inTime) : null;
      if (!inTs) return;
      created++;
      ([['in', r.inTime], ['out', r.outTime]] as [string, string][]).forEach(([type, time]) => {
        if (!time) return;
        let ts = tsFor(r.date, time), date = r.date;
        if (!ts) return;
        // A night shift (out at or before in) ends the next day.
        if (type === 'out' && inTs && ts <= inTs) {
          const next = new Date(ts); next.setDate(next.getDate() + 1);
          ts = next.toISOString(); date = ddmmyyyy(next);
        }
        if (!first || ts < first) first = ts;
        const id = 'imp-' + batchId + '-' + i + '-' + type;
        writes.push([F.doc(db,'tenants',t,'punches',id), punchDoc({id, workerId: r.workerId, workerName: names[r.workerId] || '',
          type, time, date, ts, clientId: r.clientId || '', notes: note, gpsWarnings: []},
          hrs[r.workerId] || null)]);
      });
    });
    for (let i = 0; i < writes.length; i += BATCH_LIMIT) {
      const batch = F.writeBatch(db);
      writes.slice(i, i + BATCH_LIMIT).forEach(([r, d]) => batch.set(r, d));
      await batch.commit();
    }
    await F.updateDoc(ref, {status: 'approved', decidedAt: new Date().toISOString()});
    return {ok: true, created, first};
  }
  async function rejectPendingHours(t: string, ctx: ActionCtx, batchId: unknown): Promise<Reply> {
    if (!approver(ctx)) return {error: APPROVER_ERROR};
    const ref = F.doc(db,'tenants',t,'pendingHours',String(batchId));
    const snap = await F.getDoc(ref);
    if (!snap.exists()) return {error: 'Batch not found'};
    if (snap.data().status !== 'pending') return {ok: true, rejected: 0};
    // An approve that failed part way left some of the batch's punches
    // written (approvePendingHours): they go before the batch is marked.
    const left = await punchesOfBatch(t, String(batchId));
    for (let i = 0; i < left.length; i += BATCH_LIMIT) {
      const batch = F.writeBatch(db);
      left.slice(i, i + BATCH_LIMIT).forEach(p => batch.delete(F.doc(db,'tenants',t,'punches',String(p.id))));
      await batch.commit();
    }
    await F.updateDoc(ref, {status: 'rejected', decidedAt: new Date().toISOString()});
    return {ok: true, rejected: (snap.data().rows || []).length};
  }
  // A worker's HR changed (worker modal, the HR card's bulk assign): its
  // punches carry the new hrId, so the new HR sees its history and the old
  // one no longer does. Owner or super-admin only.
  async function setPunchesHr(t: string, ctx: ActionCtx, workerIds: unknown, hrId: unknown): Promise<Reply> {
    if (!approver(ctx)) return {error: 'Only the firm owner or the super-admin can assign an HR'};
    const ids = (Array.isArray(workerIds) ? workerIds : []).map(String).filter(Boolean);
    const val = hrId ? String(hrId) : F.deleteField();
    // Several workers at once (8 in flight): a bulk assign of dozens of
    // workers one after another was slow.
    let n = 0, next = 0;
    // The worker's days off and shift offers move with it too, so the new
    // own-workers HR sees them and the old one no longer does.
    async function one(wid: string) {
      const snaps = await Promise.all(['punches', 'shiftRequests'].map(c => F.getDocs(F.query(col(t,c), F.where('workerId','==',wid)))));
      const refs = snaps.flatMap((s: any) => s.docs).filter((d: any) => (d.data().hrId || null) !== (hrId || null)).map((d: any) => d.ref);
      const commits: Promise<void>[] = [];
      for (let i = 0; i < refs.length; i += BATCH_LIMIT) {
        const batch = F.writeBatch(db);
        refs.slice(i, i + BATCH_LIMIT).forEach((r: any) => batch.update(r, {hrId: val}));
        commits.push(batch.commit());
      }
      await Promise.all(commits);
      n += refs.length;
    }
    async function lane() { while (next < ids.length) await one(ids[next++]); }
    await Promise.all(Array.from({length: Math.min(8, ids.length)}, lane));
    return {ok: true, updated: n};
  }
  // Another firm's punches for the super-admin summary (this week): the
  // same window the app keeps live — this month, plus the week before it.
  // `from` (an ISO time, optional): read from then instead (the super-admin's payable summary needs only this week).
  async function punchesOnce(t: string, from?: unknown): Promise<Reply> {
    let since = new Date(); since.setDate(1); since.setHours(0,0,0,0); since.setDate(since.getDate() - 7);
    const asked = typeof from === 'string' ? new Date(from) : null;
    if (asked && !isNaN(asked.getTime())) since = asked;
    const snap = await F.getDocs(F.query(col(t,'punches'), ...hrWhere(await hrOnly()), F.where('ts','>=',F.Timestamp.fromDate(since))));
    return {entries: snap.docs.map(punchFromDoc)};
  }

  // ── Worker files in Storage ──────────────────────────────────────────
  // tenants/<t>/workers/<workerId>/{form101,pages,signature,assets,docs}/<time>-<name>.
  // The object path is the file's id on the worker record (docFileId,
  // scanPages[].fileId, sigFileId, assetsFileId — the old sidecar —,
  // docs[].fileId). No file gets a download URL (N2b, docs/documents-plan.md →
  // N2): the app opens a Form 101 or a document through worker_docs `file`,
  // and reads a scanned page or the signature through users_admin loadWorkerPages.
  // The browser writes only pages/, signature/ and docs/ (form101/ is the server's,
  // assets/ — the old sidecar — is only read, through the server: documents plan N6).
  function safeName(name: unknown): string {
    return String(name || 'file').replace(/[\/\\#?\[\]*\u0000-\u001f]/g, '_').slice(0, 150) || 'file';
  }
  function b64Bytes(b64: unknown): Uint8Array {
    const bin = atob(String(b64 || ''));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  async function uploadWorkerFile(t: string, body: Rec, onProgress?: (sent: number, total: number) => void): Promise<Reply> {
    if (!auth.currentUser) return {error: 'Session expired or invalid — please sign in again'};
    if (!t) return {error: 'No firm'};
    const action = body.action;
    // a document may come as the file itself (`file`, a Blob: no base64 made or decoded on the main thread), else as base64
    let kind: string, name: string, bytes: Uint8Array | Blob, type: string;
    if (action === 'saveWorkerPage') {
      // One scanned page, a JPEG (docs/contracts.md → Scanned pages).
      if (!body.fileBase64) return {error: 'No fileBase64'};
      kind = 'pages'; name = (body.index != null ? body.index + '-' : '') + safeName(body.kind || 'other') + '.jpg';
      bytes = b64Bytes(body.fileBase64); type = 'image/jpeg';
    } else if (action === 'saveWorkerSignature') {
      if (!body.fileBase64) return {error: 'No fileBase64'};
      kind = 'signature'; name = 'signature.png'; bytes = b64Bytes(body.fileBase64); type = 'image/png';
    } else if (action === 'saveWorkerFile') {
      const blob = typeof Blob !== 'undefined' && body.file instanceof Blob ? body.file : null;
      if ((!blob && !body.fileBase64) || !body.fileName) return {error: 'Missing fileBase64 or fileName'};
      kind = 'docs'; name = body.fileName; bytes = blob || b64Bytes(body.fileBase64); type = body.mimeType || (blob && blob.type) || 'application/octet-stream';
    } else return {error: 'Unknown action'};
    const wid = safeName(body.workerId || '_');
    const path = 'tenants/' + t + '/workers/' + wid + '/' + kind + '/' + Date.now() + '-' + safeName(name);
    await loadStorage();
    const ref = stMod.ref(storage, path);
    const meta: Rec = {contentType: type, customMetadata: {workerId: String(body.workerId || ''), kind}};
    // An own-workers hr writes, and reads with the Workers right, only files
    // stamped with its uid (storage.rules).
    const hr = await hrOnly();
    if (hr) meta.customMetadata.hrId = hr;
    const priv = kind === 'pages' || kind === 'signature';
    if (!priv) meta.contentDisposition = "inline; filename*=UTF-8''" + encodeURIComponent(safeName(name));
    await new Promise((resolve, reject) => {
      const task = stMod.uploadBytesResumable(ref, bytes, meta);
      task.on('state_changed', (snap: any) => { if (onProgress) onProgress(snap.bytesTransferred, snap.totalBytes); }, reject, resolve);
    });
    return {ok: true, id: path};
  }

  async function handleAction(action: string, params: Rec, ctx: ActionCtx): Promise<Reply | null> {
    const t: string = params.asTenantId || ctx.tenantId;
    // Telemetry before the Firebase sign-in has nowhere to go: dropped.
    if (['logBatch','logError','logTiming'].includes(action)) return auth.currentUser ? writeTelemetry(params) : {ok: false, skipped: true};
    if (!auth.currentUser) return {error: 'Session expired or invalid — please sign in again'};
    if (FUNCTION_ACTIONS.includes(action)) return callUsersAdmin(params);
    if (AI_ACTIONS.includes(action)) return callUsersAdmin(params, AI_FN_URL);
    if (STORAGE_FILE_ACTIONS.includes(action)) {
      if (action === 'loadWorkerPages') return Array.isArray(params.fileIds) && params.fileIds.every(isStoragePath) ? callUsersAdmin(params) : {error: 'File not found'};
      if (isStoragePath(params.fileId)) return callUsersAdmin(params);
      // Not a Storage path: nothing of ours to delete, nothing to read.
      return action === 'deleteWorkerDoc' ? {ok: true} : {error: 'File not found'};
    }
    switch (action) {
      case 'loadErrors':  return ctx.role === 'superadmin' ? readLog('errors', params.from ? 2000 : 100, params.from, params.to, params.since) : {error: 'Super-admin only'};
      case 'loadTimings': return ctx.role === 'superadmin' ? readLog('timings', params.from ? 5000 : 500, params.from, params.to, params.since) : {error: 'Super-admin only'};
      case 'resetLogs':   return ctx.role === 'superadmin' ? resetLogs() : {error: 'Super-admin only'};
      case 'loadSchedule': return loadSchedule(t, false);
      case 'loadPunchLog': return punchesOnce(t, params.since);
      case 'deletePunchesByMonths': return deletePunchesByMonths(t, ctx, params.months);
      case 'savePendingHoursBatch': return savePendingHours(t, ctx, params);
      case 'loadPendingHours': return loadPendingHours(t, ctx);
      case 'approvePendingHours': return approvePendingHours(t, ctx, params.batchId);
      case 'rejectPendingHours': return rejectPendingHours(t, ctx, params.batchId);
      case 'setPunchesHr': return setPunchesHr(t, ctx, params.workerIds, params.hrId);
      // Workers' days off and shift offers (stage 5b; the punch function
      // writes them): from today on. An own-workers hr reads its workers'.
      case 'loadShiftRequests': {
        if (ctx.role === 'supplier' || ctx.role === 'client') return {error: 'Not available for this login'};
        // no firm yet (a super-admin on the Firms screen, not viewing one): nothing to read — an empty tenant id made
        // Firestore throw "Cannot read properties of null (reading 'indexOf')" (Admin → Errors, 2026-12-09)
        if (!t) return {ok: true, requests: []};
        const hr = await hrOnly();
        const today = new Date(); const d0 = today.getFullYear()+'-'+String(today.getMonth()+1).padStart(2,'0')+'-'+String(today.getDate()).padStart(2,'0');
        // Only today's and later ones are read (a request's date is 'yyyy-MM-dd'); an own-workers HR's query needs the
        // hrId + date index (firestore.indexes.json) — while it is still being built the HR reads all its requests and
        // keeps the upcoming ones.
        const reqs = col(t,'shiftRequests'), from = F.where('date','>=',d0);
        const snap = !hr ? await F.getDocs(F.query(reqs, from))
          : await F.getDocs(F.query(reqs, F.where('hrId','==',hr), from)).catch((e: any) => {
            if (!(e && e.code === 'failed-precondition')) throw e;
            return F.getDocs(F.query(reqs, F.where('hrId','==',hr)));
          });
        return {ok: true, requests: snap.docs.map((d: any) => ({id: d.id, ...d.data()})).filter((r: Rec) => typeof r.date === 'string' && r.date >= d0)};
      }
      // A manager confirms or declines a pending shift offer: only its status
      // and who / when (firestore.rules; decidedByUid must be the caller).
      // Confirming carries the schedule with both workers' dates changed:
      // the request and the two worker documents commit in one batch, so a
      // failed write never leaves the shift handed over with the offer pending.
      case 'decideShiftRequest': {
        const status = params.status === 'confirmed' ? 'confirmed' : 'declined';
        const ref = F.doc(db, 'tenants', t, 'shiftRequests', String(params.id));
        const fields = {status, decidedAt: new Date().toISOString(), decidedBy: ctx.username || auth.currentUser.uid,
          decidedByUid: auth.currentUser.uid};
        if (status === 'confirmed' && params.schedule)
          return saveSchedule(t, params.schedule, {ops: [['update', ref, fields]], ids: params.workerIds});
        await F.updateDoc(ref, fields);
        return {ok: true};
      }
      // The notifications this login has read (the bell's "Mark all read"),
      // one doc per login: notifReads/{uid} = {ids, at}. Manager-side logins.
      case 'loadNotifReads': {
        const snap = await F.getDoc(F.doc(db, 'notifReads', auth.currentUser.uid));
        return {ok: true, ids: snap.exists() ? (snap.data().ids || []) : []};
      }
      // The firm's message templates (stage 11a: the WhatsApp "no punch"
      // reminder), tenants/{t}/settings/messages = {waTemplate, at}; read by
      // every manager-side login, written by the owner (firestore.rules).
      case 'loadFirmMessages': {
        const snap = await F.getDoc(F.doc(db, 'tenants', t, 'settings', 'messages'));
        return {ok: true, messages: snap.exists() ? snap.data() : {}};
      }
      case 'saveFirmMessages': {
        const waTemplate = String(params.waTemplate == null ? '' : params.waTemplate).slice(0, 1000);
        await F.setDoc(F.doc(db, 'tenants', t, 'settings', 'messages'), {waTemplate, at: new Date().toISOString()}, {merge: true});
        return {ok: true};
      }
      case 'saveNotifReads': {
        // Merged with what is stored (never a blind overwrite): another device's
        // reads, or ones this device had not loaded yet, are kept. The ids sent
        // go last, so the cut to the last 500 drops the oldest stored ones first.
        const sent = ((params.ids || []) as unknown[]).filter((x): x is string => typeof x === 'string' && x.length <= 200);
        const ref = F.doc(db, 'notifReads', auth.currentUser.uid);
        await F.runTransaction(db, async (tx: any) => {
          const snap = await tx.get(ref);
          const mine = new Set(sent);
          const stored = (snap.exists() ? (snap.data().ids || []) : []).filter((x: unknown) => typeof x === 'string' && !mine.has(x as string));
          const ids = [...new Set([...stored, ...sent])].slice(-500);
          tx.set(ref, {ids, at: new Date().toISOString()});
        });
        return {ok: true};
      }
    }
    return null;
  }

  return {
    login, loadSchedule, saveSchedule, scheduleBaseOf, listenWorkers, readWorker, listenPendingHours, listenPunches, punchesBetween, punchesOfBatch, savePunch, updatePunch, deletePunch, deletePunches, handleAction,
    uploadWorkerFile, UPLOAD_ACTIONS, isStoragePath,
    // A link to open a firm's file outside its workers (storage.rules: the firm's
    // managers read; never a worker's file — those go through the server), e.g. a
    // client's signed month (hours.py sign) or a client's signed contract.
    storageUrl: async (path: string): Promise<string> => { await loadStorage(); return stMod.getDownloadURL(stMod.ref(storage, path)); },
    currentUser: (): {uid: string} | null => auth.currentUser,
    idToken: (): Promise<string | null> => auth.currentUser ? auth.currentUser.getIdToken() : Promise.resolve(null),
    // The flat rights of this login as its ID token has them (claim rt,
    // docs/admin.md → Permission templates); null for an owner or a superadmin.
    rights: async (): Promise<string[] | null> => { const v = (await myClaims()).rt; return Array.isArray(v) ? v : null; },
    signOut: (): Promise<void> => { if (punchUnsub) punchUnsub(); claimsFor = null; claims = {}; return authMod.signOut(auth); },
  };
}

/** The API initFirestoreBackend() returns. */
export type FirestoreBackend = Awaited<ReturnType<typeof initFirestoreBackend>>;
