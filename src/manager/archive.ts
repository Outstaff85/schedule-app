// Admin → Archive: the server calls of the signed archive (functions-auth/archive_admin.py, the `archive` function;
// documents plan N5; docs/admin.md → Archive pane) — the super-admin's alone: the firms and their archived workers, a
// worker's files, a file opened (answered raw), a worker's folder as one zip, a delete (the holds released, logged) and
// the log of deletes. Each call carries the login's ID token. Never draws.
import { ARCHIVE_FN_URL } from './logic/functions';
import { loadFirestoreBackend } from './data/api';
import { openPdfInTab } from './logic/workerdocs';

export type ArchiveWorker = {
  folder: string; name: string; number: string; files: number; documents: number; bytes: number;
  archivedAt: string; lastAt: string; unheld: number;
};
/** A firm's archive folder: `firm` is the folder ("<company name> (<tenant id>)", frozen at its first write), `name` the
 * firm's name then; `legacy` — a folder written before that, by the company name alone (no tenant id). */
export type ArchiveFirm = {
  firm: string; name: string; tenantId: string; legacy: boolean; files: number; bytes: number; stray: number; workers: ArchiveWorker[];
};
export type ArchiveList = { ok: true; files: number; bytes: number; firms: ArchiveFirm[] };
export type ArchiveFile = {
  path: string; folder: '' | 'Form 101' | 'Contracts' | 'Scans'; name: string; size: number; contentType: string;
  createdAt: string; held: boolean; note: boolean;
};
export type ArchiveLogRow = {
  id: string; at: string; by: string; byName?: string; firm: string; worker: string; scope: 'worker' | 'firm';
  count: number; bytes: number; status: 'deleting' | 'done' | 'partial'; deleted?: number; deletedBytes?: number; failed?: string[];
  left?: number; unheld?: string[];
};

/** A server error with what the server sent beside it (a zip over the cap: its size and the limit). */
export class ArchiveError extends Error {
  constructor(message: string, readonly status: number, readonly info: Record<string, unknown> = {}) { super(message); }
}

async function post(body: Record<string, unknown>): Promise<Response> {
  const idToken = await (await loadFirestoreBackend()).idToken();
  return fetch(ARCHIVE_FN_URL, {
    method: 'POST',
    headers: idToken ? { 'Content-Type': 'application/json', Authorization: 'Bearer ' + idToken } : { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function call<T>(body: Record<string, unknown>): Promise<T> {
  const resp = await post(body);
  const json = await resp.json().catch(() => null);
  if (!resp.ok || !json || !json.ok) throw new ArchiveError((json && json.error) || 'HTTP ' + resp.status, resp.status, json || {});
  return json as T;
}

/** A file or a zip, answered raw (status 200, with its X-Name); an error comes as JSON with an error status. A file's own
 * type can be JSON too (a signing record, `.json`), so the status alone tells an error from a file. */
async function raw(body: Record<string, unknown>): Promise<{ blob: Blob; name: string }> {
  const resp = await post(body);
  if (!resp.ok) {
    const json = await resp.json().catch(() => null);
    throw new ArchiveError((json && json.error) || 'HTTP ' + resp.status, resp.status, json || {});
  }
  let name = 'archive';
  try { name = decodeURIComponent(resp.headers.get('X-Name') || '') || name; } catch { /* the default name */ }
  return { blob: await resp.blob(), name };
}

export const listArchive = () => call<ArchiveList>({ action: 'list' });
export const archiveFiles = (firm: string, worker: string) => call<{ files: ArchiveFile[] }>({ action: 'files', firm, worker });
export const archiveLog = () => call<{ rows: ArchiveLogRow[] }>({ action: 'log', limit: 200 });
type DeleteAnswer = { deleted: number; bytes: number; failed: string[]; left?: number };
/** Rounds of one delete at most: each call stops at the server's time budget and answers what is `left`. */
const DELETE_ROUNDS = 50;

/** Deletes for good (the holds released first): some workers' folders of a firm, or the firm's whole archive. A large
 * one is several calls — each stops at its time budget with what is `left`, the next goes on — summed into one answer;
 * a round that finds the folders already empty ends it. */
export async function deleteArchive(firm: string, target: { workers: string[] } | { all: true }): Promise<DeleteAnswer> {
  const sum: DeleteAnswer = { deleted: 0, bytes: 0, failed: [], left: 0 };
  for (let round = 0; round < DELETE_ROUNDS; round++) {
    let r: DeleteAnswer;
    try {
      r = await call<DeleteAnswer>({ action: 'delete', firm, confirm: 'delete', ...target });
    } catch (e) {
      if (round > 0 && e instanceof ArchiveError && e.status === 404) break; // nothing left
      throw e;
    }
    sum.deleted += r.deleted; sum.bytes += r.bytes; sum.left = r.left || 0;
    sum.failed = r.failed; // what the last round could not delete (a failed file is tried again by each round)
    if (!sum.left || (!r.deleted && !r.left)) break;
  }
  return sum;
}

/** An archived file opened in a new tab through the server. */
export function openArchiveFile(path: string): Promise<void> {
  return openPdfInTab(() => raw({ action: 'file', path }));
}

/** A worker's folder downloaded as one zip. */
export async function downloadArchiveZip(firm: string, worker: string): Promise<void> {
  const r = await raw({ action: 'zip', firm, worker });
  const url = URL.createObjectURL(r.blob);
  const a = document.createElement('a');
  a.href = url; a.download = r.name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

/** "12.3" — megabytes, one decimal. */
export const mb = (n: unknown) => String(Math.round(Number(n || 0) / 1024 / 102.4) / 10);
