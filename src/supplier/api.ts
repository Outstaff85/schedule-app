// The supplier portal's data (docs/portals.md): its own session key,
// and every call to the `supplier` function (functions-auth/portal.py) with
// the Firebase ID token. That function hands out only this supplier's own
// workers and punches through its allow-lists (no client billing, GPS,
// punch-link tokens or file links; wages only with "sees pay") and writes only
// through its narrow actions. Reads go through TanStack Query: the data stays
// cached across a language change and is refreshed after every write.
import { QueryClient, useQuery } from '@tanstack/react-query';
import { loadBackend } from '@/lib/backend';
import type { PayClient, PayWorker, Punch } from '@/lib/payroll';

export const SESSION_KEY = 'supplierPortal_session';
export type SupplierSession = { uid: string; role: 'supplier'; tenantId?: string; supplierId?: string; username?: string };

export function getSession(): SupplierSession | null {
  try {
    const s = JSON.parse(localStorage.getItem(SESSION_KEY) || 'null');
    if (!s || !s.uid || s.role !== 'supplier') { localStorage.removeItem(SESSION_KEY); return null; }
    return s;
  } catch { return null; }
}
export const toLogin = () => location.replace('schedule-manager.html');

// Sign out: this portal's session and the site's Firebase sign-in end, and the one login page opens.
export async function logout() {
  localStorage.removeItem(SESSION_KEY);
  try { await (await loadBackend()).signOut(); } catch { /* already out */ }
  location.href = 'schedule-manager.html';
}

export const SUPPLIER_FN_URL = 'https://europe-west3-schedule-odinson.cloudfunctions.net/supplier';

/** One supplier action; resolves with the JSON reply ({error} on refusal). */
export async function supplierCall<T = Record<string, unknown>>(body: Record<string, unknown>): Promise<T & { error?: string }> {
  const token = await (await loadBackend()).idToken();
  const res = await fetch(SUPPLIER_FN_URL, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token }, body: JSON.stringify(body) });
  const r = await res.json();
  if (r && r.error && /session|sign in|token/i.test(r.error)) void logout();
  return r;
}

// ── Shapes: only what the server sends this role (portal.py strip_worker) ──
export interface SWorker extends PayWorker {
  id: string;
  name: string;
  docGiven?: string;
  docSurname?: string;
  docId?: string;
  docDob?: string;
  docSex?: string;
  docType?: string;
  docExpiry?: string;
  healthFund?: string;
  phone?: string;
  address?: string;
  houseNumber?: string;
  city?: string;
  clientIds?: string[];
  supplierRate?: number | null;
  supplierDayRate?: number | null;
  createdAt?: string;
}
export interface SClient extends PayClient { name: string; object?: string }
export interface SPunch extends Punch { id?: string; workerId: string; workerName?: string; clientId?: string; site?: string; date?: string }
export interface CommissionRate { from?: string; mode?: 'hour' | 'day'; rate?: number | string | null }
export interface SupplierData {
  workers: SWorker[];
  clients: SClient[];
  punches: SPunch[];
  showPay: boolean;
  commission: CommissionRate[];
}
/** A sent batch as the list gives it: a summary, without its rows (the newest 50 only). */
export interface HoursBatch {
  batchId?: string;
  status?: 'pending' | 'approved' | 'rejected';
  uploadedAt?: string;
  decidedAt?: string;
  workerId?: string;
  count?: number;
  firstDate?: string;
  lastDate?: string;
}
/** An opened batch: the summary and its rows (`supplierGetHours`). */
export interface HoursBatchFull extends HoursBatch {
  entries?: { workerId?: string; date?: string; inTime?: string; outTime?: string }[];
}

export const queryClient = new QueryClient({ defaultOptions: { queries: { retry: 1, refetchOnWindowFocus: false, staleTime: 30_000 } } });
export const DATA_KEY = ['supplier', 'data'] as const;
export const SENT_KEY = ['supplier', 'sentHours'] as const;

/** The sites of its workers (loadSchedule) and those its punches name (loadPunchLog: a worker since moved), each once. */
export function mergeClients(a: SClient[], b: SClient[]): SClient[] {
  const seen = new Set(a.map(c => c.id));
  return [...a, ...b.filter(c => c && !seen.has(c.id) && (seen.add(c.id), true))];
}

async function loadData(): Promise<SupplierData> {
  const [sch, pl] = await Promise.all([
    supplierCall<Partial<SupplierData> & { entries?: never }>({ action: 'loadSchedule' }),
    supplierCall<{ entries?: SPunch[]; clients?: SClient[] }>({ action: 'loadPunchLog' }),
  ]);
  if (sch.error) throw new Error(sch.error);
  // a failed punch log is an error (the Retry state), never "no punches": ₪0 pay and false No punch alerts
  if (pl.error) throw new Error(pl.error);
  return {
    workers: sch.workers || [],
    clients: mergeClients(sch.clients || [], pl.clients || []),
    punches: pl.entries || [],
    showPay: sch.showPay === true,
    commission: Array.isArray(sch.commission) ? sch.commission : [],
  };
}

const EMPTY: SupplierData = { workers: [], clients: [], punches: [], showPay: false, commission: [] };
export function useSupplierData() {
  const q = useQuery({ queryKey: DATA_KEY, queryFn: loadData });
  return { ...q, d: q.data || EMPTY };
}
export const refreshData = () => queryClient.invalidateQueries({ queryKey: DATA_KEY });

export function useSentHours() {
  return useQuery({
    queryKey: SENT_KEY,
    queryFn: async () => {
      const r = await supplierCall<{ batches?: HoursBatch[] }>({ action: 'supplierListHours' });
      if (r.error) throw new Error(r.error);
      return r.batches || [];
    },
  });
}

/** One sent batch with its rows, read only when it is opened. */
export function useSentBatch(batchId: string | null) {
  return useQuery({
    queryKey: [...SENT_KEY, batchId],
    enabled: !!batchId,
    queryFn: async () => {
      const r = await supplierCall<{ batch?: HoursBatchFull }>({ action: 'supplierGetHours', batchId });
      if (r.error) throw new Error(r.error);
      return r.batch || {};
    },
  });
}

// ── After a write: the cache patched with what the server returned, without reading both loads again ──
/** A worker saved (supplierAddWorker / supplierUpdateWorker reply the worker as loadSchedule gives it): put in its place, or added. */
export function patchWorker(w: SWorker) {
  queryClient.setQueryData<SupplierData>(DATA_KEY, d => {
    if (!d) return d;
    const i = d.workers.findIndex(x => x.id === w.id);
    return { ...d, workers: i < 0 ? [...d.workers, w] : d.workers.map((x, j) => (j === i ? w : x)) };
  });
}
/** Workers deleted: out of the list, and their punches with them (the server no longer sends them). */
export function dropWorkers(ids: string[]) {
  const gone = new Set(ids);
  queryClient.setQueryData<SupplierData>(DATA_KEY, d => d && { ...d, workers: d.workers.filter(w => !gone.has(w.id)), punches: d.punches.filter(e => !gone.has(e.workerId)) });
}

/** At most `limit` of `run` at once, every item run; the results in the items' order (Promise.allSettled's shape). */
export async function settleLimited<T, R>(items: T[], limit: number, run: (x: T) => Promise<R>): Promise<PromiseSettledResult<R>[]> {
  const out: PromiseSettledResult<R>[] = new Array(items.length);
  let next = 0;
  const lane = async () => {
    while (next < items.length) {
      const i = next++;
      try { out[i] = { status: 'fulfilled', value: await run(items[i]) }; } catch (e) { out[i] = { status: 'rejected', reason: e }; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
  return out;
}

// ── Lookups made once per load (the data object is new on every load or patch, so a WeakMap never goes stale) ──
const lastByWorker = new WeakMap<SPunch[], Map<string, { e: SPunch; t: number }>>();
/** The worker's last punch (IN = on site now): one pass over the punches per load, then a Map lookup. */
export function lastEntryFor(punches: SPunch[], workerId: string): SPunch | null {
  let m = lastByWorker.get(punches);
  if (!m) {
    m = new Map();
    for (const e of punches) {
      const t = new Date(e.ts).getTime(), b = m.get(e.workerId);
      if (!b || t > b.t) m.set(e.workerId, { e, t });
    }
    lastByWorker.set(punches, m);
  }
  return m.get(workerId)?.e || null;
}
const namesOf = new WeakMap<SClient[], Map<string, string>>();
export const clientName = (clients: SClient[], id?: string) => {
  let m = namesOf.get(clients);
  if (!m) { m = new Map(); for (const c of clients) if (c.id != null && !m.has(c.id)) m.set(c.id, c.name); namesOf.set(clients, m); }
  return (id != null && m.get(id)) || '';
};
const workersById = new WeakMap<SWorker[], Map<string, SWorker>>();
/** A worker by id (the first with it, as Array.find). */
export function workerById(workers: SWorker[], id?: string): SWorker | undefined {
  let m = workersById.get(workers);
  if (!m) { m = new Map(); for (const w of workers) if (!m.has(w.id)) m.set(w.id, w); workersById.set(workers, m); }
  return id == null ? undefined : m.get(id);
}
