// One signature for Form 101 and the contract — the manager app's side (docs/contracts.md →
// Signing, D3): the calls to the `sign_documents` function (functions/signing.py) with the
// login's ID token, the firm's requests kept in memory (Sent to sign / Signed on the worker),
// and a signing the server put on its worker (Form 101 as `docFileId`, the contract in `docs` (signed), the signature,
// the date — the replaced signed documents' files kept, docs/contracts.md → Signed files are kept) read back onto this
// device's copy of the worker. Never draws: it emits events.
import { state, type Rec } from '../data/state';
import { emit } from '../data/events';
import { loadFirestoreBackend } from '../data/api';
import { takeSigned } from '../data/store';
import { fsTenantId } from '../data/session';
import { gsAuth } from '../data/session';
import { SIGN_FN_URL } from './functions';

export type SignRequest = {
  id: string; workerId: string; status: 'sent' | 'signing' | 'signed' | 'replaced' | 'withdrawn'; way?: string;
  templateId?: string; templateName?: string; templateVersion?: number; signDate?: string | null; dateFixed?: boolean;
  sentAt?: string; signedAt?: string; signedAtIso?: string; sigPath?: string; appliedAt?: string; printHash?: string; printPay?: boolean; printMarks?: string[];
  /** why a document could not be built after the signature (the server's text) */
  buildError?: string | null;
  parts?: Record<'form101' | 'contract', { path: string; name: string; size: number }>;
};

/** How long a signature may wait for its documents with no error: signing.STUCK_AFTER_S in functions/signing.py. */
const STUCK_AFTER_MS = 10 * 60e3;
/** A signature nobody is finishing: its build failed, or it has been waiting for longer than any build takes. */
export function isStuck(r: Pick<SignRequest, 'status' | 'buildError' | 'signedAtIso'> | null | undefined): boolean {
  if (!r || r.status !== 'signing') return false;
  // a date that cannot be read counts as stuck, as on the server
  return !!r.buildError || !(Date.now() - Date.parse(r.signedAtIso || '') <= STUCK_AFTER_MS);
}

/** A worker who signed (a request taken on, or an older signing / a move from another firm). */
export function isSignedWorker(w: Rec | null | undefined): boolean {
  return !!(w && (w.signedAt || w.signedRequestId));
}

export async function signCall<T = Rec>(body: Rec): Promise<T> {
  const idToken = await (await loadFirestoreBackend()).idToken();
  const resp = await fetch(SIGN_FN_URL, {
    method: 'POST',
    headers: idToken ? { 'Content-Type': 'application/json', Authorization: 'Bearer ' + idToken } : { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...gsAuth(), ...body }),
  });
  const json = await resp.json().catch(() => null);
  if (!resp.ok || !json || !json.ok) throw new Error((json && json.error) || 'HTTP ' + resp.status);
  return json as T;
}

let reqs: SignRequest[] = [], at = 0, busy: Promise<void> | null = null;
/** The worker's latest request (not replaced), or null. */
export function signRequestOf(workerId: string): SignRequest | null {
  return reqs.filter(r => r.workerId === workerId && r.status !== 'replaced')
    .sort((a, b) => String(b.sentAt || '').localeCompare(String(a.sentAt || '')))[0] || null;
}

/** Reads the firm's requests (at most once a minute — or once in `maxAge` ms — unless forced) and takes the signed
 * ones onto the workers. A forced read while another is on its way reads again after it: the one on its way may
 * have left before what the caller waits for (a signing just built) was there. */
export function loadSignRequests(force?: boolean, maxAge = 60e3): Promise<void> {
  if (busy) return force ? busy.then(() => loadSignRequests(true)) : busy;
  if (!force && Date.now() - at < maxAge) return Promise.resolve();
  at = Date.now();
  busy = (async () => {
    try {
      const j = await signCall<{ requests: SignRequest[]; defaultContract?: boolean }>({ action: 'list' });
      reqs = j.requests || [];
      await readBackSigned();
      const had = state.firmDefaultContract;
      state.firmDefaultContract = !!j.defaultContract;
      emit('requests');
      if (had !== state.firmDefaultContract) emit('data'); // the workers' Missing lines change
    } catch { /* kept as it was: no network, or a login without workers */ }
    finally { busy = null; }
  })();
  return busy;
}

/** A sent request, known at once (the list is read again later). */
export function rememberRequest(r: SignRequest): void {
  reqs = [r, ...reqs.filter(x => x.id !== r.id).map(x => (x.workerId === r.workerId && x.status === 'sent' ? { ...x, status: 'replaced' as const } : x))];
  emit('requests');
}

/** A signing the server has put on its worker (functions/signing.py `apply_signed`: at the build that completes it, or
 * by the `list` just read — `apply_pending`, documents plan N6) shown on this device's copy: the worker's signed fields
 * and documents read back from the server (`readWorker`, `takeSigned`). An owner's or staff device has no live worker
 * listener, so a signing finished on the worker's phone reaches it only this way. The browser never writes them
 * (firestore.rules refuse it) and asks nothing of the server. */
async function readBackSigned(): Promise<void> {
  const latest = new Map<string, SignRequest>();
  for (const r of reqs) {
    if (r.status !== 'signed' || !r.parts?.form101 || !r.parts?.contract) continue;
    const had = latest.get(r.workerId);
    if (!had || String(r.signedAtIso || '') > String(had.signedAtIso || '')) latest.set(r.workerId, r);
  }
  const todo = [...latest.values()].filter(r => {
    const w = state.workers.find(x => x.id === r.workerId);
    return !!w && w.signedRequestId !== r.id && !!r.appliedAt;
  });
  if (!todo.length) return;
  const b = await loadFirestoreBackend();
  let changed = false;
  for (const r of todo) {
    const w = state.workers.find(x => x.id === r.workerId);
    if (!w || w.signedRequestId === r.id) continue;
    const stored = await b.readWorker(fsTenantId(), r.workerId).catch(() => null);
    if (stored && stored.signedRequestId === r.id) { takeSigned(w, stored); changed = true; }
  }
  if (changed) emit('data');
}
