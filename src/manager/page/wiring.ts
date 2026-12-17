// The manager page's own script, part "wiring": the data layer's events and the page's answers to them.
// One of the modules of src/manager/page/ (React migration stage 8c-3; the
// former inline script of schedule-manager.html, split by section, the same
// code in the same order — page/entry.ts imports them in that order), typed
// (strict TypeScript; loose records are `any`). Its top-level functions and variables stay
// reachable under their old global names through the window accessors below
// (the markup's onclick handlers, the React bridge, the
// other parts and the browser tests use them).
import { byId } from './dom';
import { tr } from '../logic/i18n';
import { flushSave, pendingHoursCount, savePending } from '../data/store';
import { adoptLogin, clearSession, getSession, purgeDeviceData, saveSession, unsavedFirms } from '../data/session';
import { FIRMS_CACHE_KEY, clearAdminCaches } from '../logic/admin';
import { loadFirestoreBackend } from '../data/api';
import { render } from './render';
import { refreshBell } from './header';
import { showToast } from '../toast';
import { setFrame } from '../frame-core';
import { island } from '../bridge';
import { isAccTab } from '../logic/access';
import { clearPortalSessions } from './gate';
import { finishUndo } from '@/components/shared/undo';
Object.defineProperties(window, {
  "backToFirmsList": {get: () => backToFirmsList, configurable: true},
});

// --- Export dropdown ----------------------------------------------------------

// --- Export Excel / PDF / JSON: exportExcel(), exportPDF(), exportJSON() are
// src/manager/logic/exports.ts.

// --- Save / Load -------------------------------------------------------------
// The data layer — the session (getSession, gsAuth), the fetch(API_URL)
// dispatcher, load / save / cache (loadData, autoSave), the punches, the
// uploads and the telemetry — is src/manager/data/, loaded before this script
// under the same names through ../globals.ts (React migration stage 8b).

// ── The data layer's events (src/manager/data/events.ts) ──
// The data layer never draws, shows a toast or looks at the screen: it
// emits events, and this is the one place the page answers them. Its texts
// come untranslated ({text, vars}) and are translated here.
ManagerData.setHost({
  // an HR's live worker list waits while one of these is open
  workerWindowOpen:()=>['workerOverlay','workerCardOverlay','payOverlay'].some((id?: any)=>byId(id)?.classList.contains('open')),
});
ManagerData.on('data', ()=>render());
// New punches redraw the tab shown — Today, Workers (the today pin, the month's hours), Accounting, Admin — and the
// open windows. Hours approvals compare each day with the punches: they redraw too, or a day could keep showing a
// stale "Changed after approval". A burst of punch events (a month window's loads, a live sync) is one redraw.
const PUNCH_REDRAW_MS=200;
let punchRedraw: ReturnType<typeof setTimeout>|null=null;
ManagerData.on('punches', ()=>{
  if(punchRedraw) clearTimeout(punchRedraw);
  punchRedraw=setTimeout(()=>{
    punchRedraw=null;
    if(currentTab==='dashboard') renderDashboard(); else if(currentTab==='workers') renderWorkersPage(); else if(isAccTab(currentTab)) renderAccounting(); else if(currentTab==='admin') renderAdmin();
    if(island()) island()!.refreshWindows();
  }, PUNCH_REDRAW_MS);
});
// An open worker card shows the worker's latest hours batch live.
ManagerData.on('hours', ()=>{ updateHoursBadge(); refreshBell(); if(island()) island()!.refreshWindows(); if(isAccTab(currentTab)) renderAccounting(); });
ManagerData.on('save', (s?: any)=>setSaveStatus(s));
ManagerData.on('notice', ({msg, ms}: any)=>showToast(typeof msg==='string'?msg:tr(msg.text, msg.vars), ms));
ManagerData.on('requests', ()=>{ if(currentTab==='schedule') renderSchedulePage(); if(currentTab==='workers') renderWorkersPage(); if(island()) island()!.refreshWindows(); });
export function setSaveStatus(s?: any){ setFrame({save:s==='saving'?'saving':'saved'}); }
// The count of hours batches waiting for a decision, on the Accounting tab.
function updateHoursBadge(){ setFrame({counts:{accounting:pendingHoursCount()}}); }

export const LOGIN_FN_URL = 'https://europe-west3-schedule-odinson.cloudfunctions.net/login';

// Sign out: this page's session (and a supplier's or client's portal session, gate.ts) and the Firebase sign-in end,
// and the firms' data kept on this device goes (purgeDeviceData). A change not saved yet is saved first
// (flushSave: at most 5 s, not at all offline); when it still could not reach the server — or another firm
// opened on this device still has changes kept after a failed save (unsavedFirms) — the user is asked first.
export async function logout(){
  await finishUndo('commit');   // a delete still behind the Undo snack is made (and its server check awaited) before the session ends
  let saved = false;
  try{ saved = await flushSave(); }catch(e: any){}
  if(saved && unsavedFirms().length) saved = false;
  if(!saved && !confirm(tr('Changes on this device have not reached the server yet and will be lost. Sign out anyway?'))) return;
  try{ localStorage.removeItem(FIRMS_CACHE_KEY); }catch(e: any){}
  clearAdminCaches(); clearSession(); clearPortalSessions(); purgeDeviceData();
  try{ await (await loadFirestoreBackend()).signOut(); }catch(e: any){}
  location.reload();
}



// The login Cloud Function checks the password and signs this device in to
// Firebase (firestore-backend.js login()); the session keeps who that is. The
// sign-in card is React (src/manager/SignIn.tsx): this returns the error text
// to show, or reloads the page signed in.
export async function signIn(username?: any, password?: any): Promise<string | null>{
  if(!username || !password) return tr('Enter a username and password');
  const t0 = Date.now();
  let backend: any;
  try{ backend = await loadFirestoreBackend(); }
  catch(e: any){ return tr('Could not load Firebase — check the network'); }
  let fb: any;
  try{ fb = await backend.login(username, password); }
  catch(e: any){ return tr('No network — try again'); }
  if(!fb || fb.error) return tr((fb&&fb.error)||'') || tr('Could not sign in');
  // The language this user last picked (on any device) wins over this device's.
  if(fb.language) try{ localStorage.setItem('uiLang', fb.language); }catch(e: any){}
  // So does the theme (Dark / Light / System).
  if(fb.theme) setTheme(fb.theme, {save:false});
  // A supplier login belongs in the supplier portal: hand the session over
  // (same origin, same Firebase sign-in) and go there.
  adoptLogin(fb.uid); // another login than the last one here: no cache of its firm data
  try{ sessionStorage.setItem('pendingLoginTiming', JSON.stringify({t0, loginMs:Date.now()-t0, pingMs:window.__pingMs==null?null:window.__pingMs, pingDone:window.__pingMs!=null})); }catch(e: any){}
  saveSession({
    uid: fb.uid, role: fb.role, tenantId: fb.tenantId, username: fb.username, tenantProfile: fb.tenantProfile,
    supplierId: fb.supplierId, clientId: fb.clientId || null,
    ownOnly: fb.ownOnly === true, fullName: fb.fullName || '',
    commissionRate: Number(fb.commissionRate) || 0,
    rights: Array.isArray(fb.rights) ? fb.rights : null, // the flat rights; null: an owner or a superadmin
    commissionDayRate: Number(fb.commissionDayRate) || 0,
    viewingTenantId: fb.tenantId, // a super-admin (tenantId null) picks one on the Firms screen
  });
  location.reload();
  return null;
}
// Wakes a cold login function while the user types, so the login request
// itself doesn't pay the cold start.
export function pingLogin(){
  const pingT0=Date.now();
  fetch(LOGIN_FN_URL, {method:'POST', headers:{'Content-Type':'application/json'}, body:'{"ping":true}'})
  .then(()=>{ window.__pingMs=Date.now()-pingT0; }).catch(()=>{});
}

// A super-admin drilling into one firm's normal view — every subsequent API
// call sends asTenantId until they switch again or log out. Also caches that
// firm's own profile (from the already-fetched Firms list — __firmsCache) as
// viewingTenantProfile, since aiFillForm101() needs it for Form 101 section א
// and a super-admin's own login never carries a tenantProfile (they have no
// fixed tenant of their own).
// An edit still waiting for its 800 ms save is sent first (flushSave: at most 5 s, not at all offline); one that
// does not get through stays on the device under the open firm's _unsaved flag (keepPendingOnDevice, at pagehide).
export async function switchToTenant(tenantId?: any){
  const s0 = getSession();
  if(!s0 || s0.role !== 'superadmin') return;
  await finishUndo('commit');   // a delete still behind the Undo snack is made in the firm it was made in (its server check awaited)
  if(savePending()){ try{ await flushSave(); }catch(e: any){} }
  const s = getSession();
  if(!s) return;
  const t = __firmsCache.find((x?: any) => x.tenantId === tenantId);
  s.viewingTenantId = tenantId;
  s.viewingTenantName = (t && t.companyName) || tenantId;
  s.viewingTenantProfile = t || null;
  saveSession(s);
  location.reload();
}
async function backToFirmsList(){
  const s0 = getSession();
  if(!s0 || s0.role !== 'superadmin') return;
  await finishUndo('commit');   // a delete still behind the Undo snack is made in the firm it was made in (its server check awaited)
  if(savePending()){ try{ await flushSave(); }catch(e: any){} }
  const s = getSession();
  if(!s) return;
  s.viewingTenantId = null;
  s.viewingTenantName = null;
  saveSession(s);
  location.reload();
}
