// The Cloud Functions the page calls directly, and their warm-up (from
// schedule-manager.html). A cold ai_read
// instance costs seconds on first use (the Timings pane showed ~4-5 s in
// "Enhance (server)"), so a {"ping":true} call wakes them while the user is
// still photographing or filling the form; the functions answer a ping at
// once without doing any work. At most once per URL per 4 minutes. The
// results are kept in fnWarm.

// The scanner's training examples and their counts (docs/scan-plan.md → S6).
export const SCAN_FEEDBACK_FN_URL = 'https://europe-west3-schedule-odinson.cloudfunctions.net/scan_feedback';
// Contract templates: made light, their marks, filled (functions/contracts.py; docs/contracts.md).
export const CONTRACTS_FN_URL = 'https://europe-west3-schedule-odinson.cloudfunctions.net/contract_templates';
// One signature for Form 101 and the contract (functions/signing.py; docs/contracts.md → Signing).
export const SIGN_FN_URL = 'https://europe-west3-schedule-odinson.cloudfunctions.net/sign_documents';
// The worker's documents built on request: Download data and the Form 101 preview (functions/workerdocs.py; docs/workers.md → Download data).
export const WORKER_DOCS_FN_URL = 'https://europe-west3-schedule-odinson.cloudfunctions.net/worker_docs';
// The AI reads (firestore-backend.js sends them).
export const AI_FN_URL = 'https://europe-west3-schedule-odinson.cloudfunctions.net/ai_read';
export const USERS_ADMIN_FN_URL = 'https://europe-west3-schedule-odinson.cloudfunctions.net/users_admin';
// Admin → Archive: the signed archive, the super-admin's alone (functions-auth/archive_admin.py; docs/admin.md → Archive pane).
export const ARCHIVE_FN_URL = 'https://europe-west3-schedule-odinson.cloudfunctions.net/archive';
/** the functions a contract uses (C32): woken when a screen that may sign or fill one opens — the Clients tab, a client's or
 * a worker's window — so a first Sign here / Send to sign / template list does not wait for a cold start */
export function CONTRACT_WARM_URLS(): string[] { return [SIGN_FN_URL, CONTRACTS_FN_URL]; }
/** the functions a scan uses */
export function SCAN_WARM_URLS(): string[] { return [AI_FN_URL]; }

export const fnWarm: Record<string, {at: number; ms: number | null}> = {};
export function warmCloudFunctions(urls: string[]): void {
  const now = Date.now();
  for (const url of urls) {
    const w = fnWarm[url];
    if (w && now - w.at < 240000) continue;
    const rec: {at: number; ms: number | null} = {at: now, ms: null}; fnWarm[url] = rec;
    fetch(url, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: '{"ping":true}'})
      .then(() => { rec.ms = Date.now() - rec.at; }).catch(() => {});
  }
}
