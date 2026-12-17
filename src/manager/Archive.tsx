// Admin → Archive (docs/admin.md → Archive pane; documents plan N5, owner 2026-12-07): the signed archive — what workers
// signed by hand, kept after a person's delete of the worker or the firm — seen by the super-admin alone, through the
// `archive` function (src/manager/archive-core.ts; no browser reads archive/ in Storage). The figures; Folders — a section per
// firm, a plate per archived worker (name, ID number, archived on, files, size; "Not protected" while a file has no hold),
// a tap opens the worker's window with the files (each opened through the server), Download as zip, Delete; Select mode per
// firm (one firm selecting at a time, so one bulk bar) and the firm's ⋮ "Delete the firm's archive"; the firms paged by 10 —
// and Deletes, the log of every delete. A delete from the archive is
// irreversible: it asks first in an Alert Dialog (the one documented exception to "Delete never asks", docs/components.md)
// and has no Undo.
import * as React from 'react';
import { MoreButton } from '@/components/shared/more-button';
import {
  IconAlertTriangle, IconArchive, IconDatabase, IconDownload, IconFileText, IconFileZip, IconFolderOpen, IconHistory,
  IconLock, IconLockOpen, IconRefresh, IconTrash,
} from '@tabler/icons-react';
import { tr, uiLocale } from '@/lib/i18n';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { Empty, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Plate } from '@/components/shared/plate';
import { Figures, Section } from '@/components/shared/section';
import { PagedList } from '@/components/shared/paged-list';
import { SelectBar, SelectHead, useSelection } from '@/components/shared/select-mode';
import { Window } from '@/components/shared/window';
import type { ManagerBridge } from './bridge';
import { storageUsage, type StorageUsage, type UsagePart } from '@/scan/server';
import { Line } from './pieces';
import { sizeText } from './contracts';
import {
  ArchiveError, archiveFiles, archiveLog, deleteArchive, downloadArchiveZip, listArchive, mb, openArchiveFile,
  type ArchiveFile, type ArchiveFirm, type ArchiveList, type ArchiveLogRow, type ArchiveWorker,
} from './archive-core';

const day = (iso: string) => {
  const d = iso ? new Date(iso) : null;
  return d && !isNaN(d.getTime()) ? d.toLocaleDateString(uiLocale(), { day: 'numeric', month: 'short', year: 'numeric' }) : '';
};
const when = (iso: string) => {
  const d = iso ? new Date(iso) : null;
  return d && !isNaN(d.getTime()) ? d.toLocaleString(uiLocale(), { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
};
const filesText = (n: number) => (n === 1 ? tr('1 file') : tr('{0} files', { 0: n }));

/** What a confirmed delete takes: some workers' folders of a firm, or the firm's whole archive. */
type Pending = { firm: string; name: string; workers: ArchiveWorker[] | 'all'; files: number; bytes: number; folders: number };

function zipError(e: unknown): string {
  if (e instanceof ArchiveError && e.status === 413 && e.info.limit) {
    return tr('The folder is too large for one zip ({0} MB; the limit is {1} MB) — open its files one by one', { 0: mb(e.info.bytes), 1: mb(e.info.limit) });
  }
  return tr(e instanceof Error ? e.message : String(e));
}

export function ArchivePane({ api }: { api: ManagerBridge }) {
  const [data, setData] = React.useState<ArchiveList | null>(null);
  const [error, setError] = React.useState('');
  const [view, setView] = React.useState<'folders' | 'deletes'>('folders');
  const [log, setLog] = React.useState<ArchiveLogRow[] | null>(null);
  const [open, setOpen] = React.useState<{ firm: string; w: ArchiveWorker } | null>(null);
  const [pending, setPending] = React.useState<Pending | null>(null);
  // the one firm whose list is selecting: another firm's Select ends it, so only one bulk bar is ever drawn
  const [selecting, setSelecting] = React.useState<string | null>(null);

  const load = React.useCallback(async () => {
    try { setData(await listArchive()); setError(''); } catch (e) { setError(tr(e instanceof Error ? e.message : String(e))); }
  }, []);
  const loadLog = React.useCallback(async () => {
    try { setLog((await archiveLog()).rows); } catch (e) { api.toast(tr(e instanceof Error ? e.message : String(e))); }
  }, [api]);
  React.useEffect(() => { void load(); }, [load]);
  React.useEffect(() => { if (view === 'deletes' && !log) void loadLog(); }, [view, log, loadLog]);

  const zip = (firm: string, w: ArchiveWorker) => {
    api.toast(tr('Preparing the zip…'));
    downloadArchiveZip(firm, w.folder).catch(e => api.toast(zipError(e), 6000));
  };
  const firmName = (firm: string) => data?.firms.find(f => f.firm === firm)?.name || firm;
  const askDelete = (firm: string, workers: ArchiveWorker[]) => {
    if (!workers.length) return;
    setPending({ firm, name: firmName(firm), workers, folders: workers.length, files: workers.reduce((t, w) => t + w.files, 0), bytes: workers.reduce((t, w) => t + w.bytes, 0) });
  };
  const askDeleteFirm = (f: ArchiveFirm) => setPending({ firm: f.firm, name: f.name || f.firm, workers: 'all', folders: f.workers.length, files: f.files, bytes: f.bytes });
  const done = async () => {
    setOpen(null);
    setSelecting(null); // the deleted ticks go with the delete; a Cancel in the confirm keeps them

    await load();
    if (log) void loadLog(); else setLog(null);
  };

  const figs = data ? {
    firms: data.firms.length, workers: data.firms.reduce((t, f) => t + f.workers.length, 0), files: data.files, bytes: data.bytes,
  } : null;

  return (
    <div data-testid="archive" data-view={view}>
      {figs && (
        <Figures className="min-[701px]:max-w-[680px]" items={[
          { key: 'firms', label: tr('Firms'), value: figs.firms, color: 'var(--ink)' },
          { key: 'workers', label: tr('Workers'), value: figs.workers, color: 'var(--ink)' },
          { key: 'files', label: tr('Files'), value: figs.files, color: 'var(--ink)' },
          { key: 'size', label: tr('Size'), value: figs.bytes ? sizeText(figs.bytes) : '0', color: 'var(--ink)' },
        ]} />
      )}
      <StorageUsed />
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <ToggleGroup type="single" value={view} onValueChange={v => { if (v === 'folders' || v === 'deletes') setView(v); }} className="w-auto" data-testid="archive-view">
          <ToggleGroupItem value="folders" data-v="folders" className="flex-none whitespace-nowrap">{tr('Folders')}</ToggleGroupItem>
          <ToggleGroupItem value="deletes" data-v="deletes" className="flex-none whitespace-nowrap">{tr('Deletes')}</ToggleGroupItem>
        </ToggleGroup>
      </div>
      {error && <p className="mb-3 text-[13px] text-bad" data-testid="archive-error">{error}</p>}

      {view === 'folders' ? (
        !data ? (!error && <Loading />) : data.firms.length ? (
          <PagedList items={data.firms} render={f => (
            <FirmSection key={f.firm} f={f} onOpen={w => setOpen({ firm: f.firm, w })} onZip={w => zip(f.firm, w)}
              selecting={selecting === f.firm} onSelecting={on => setSelecting(cur => (on ? f.firm : cur === f.firm ? null : cur))}
              onDelete={ws => askDelete(f.firm, ws)} onDeleteFirm={() => askDeleteFirm(f)} />
          )} />
        ) : <Empty data-testid="archive-empty"><EmptyMedia><IconArchive /></EmptyMedia><EmptyTitle>{tr('The archive is empty')}</EmptyTitle></Empty>
      ) : (
        !log ? <Loading /> : (
          <PagedList items={log} render={r => <LogPlate key={r.id} r={r} />}
            empty={<Empty data-testid="archive-log-empty"><EmptyMedia><IconHistory /></EmptyMedia><EmptyTitle>{tr('Nothing was deleted from the archive')}</EmptyTitle></Empty>} />
        )
      )}

      {open && <WorkerWindow key={open.firm + '/' + open.w.folder} firm={open.firm} firmName={firmName(open.firm)} w={open.w} api={api}
        onClose={() => setOpen(null)} onZip={() => zip(open.firm, open.w)} onDelete={() => askDelete(open.firm, [open.w])} />}
      {pending && <ConfirmDelete p={pending} api={api} onClose={() => setPending(null)} onDone={() => void done()} />}
    </div>
  );
}

const mbText = (n: unknown) => tr('{0} MB', { 0: Number(mb(n)).toLocaleString(uiLocale()) });
const partText = (p: UsagePart) => ('error' in p ? (p.error === 'no token' ? tr('Not connected') : tr('No access')) : mbText(p.bytes));
const FB_PARTS: [string, string][] = [['workers', "Firms' files"], ['archive', 'Signed archive'], ['training', 'Training data'], ['other', 'Other']];
const FB_KINDS: [string, string][] = [['scans', 'Scans'], ['documents', 'Documents (contracts, visas…)'], ['form101', 'Form 101'], ['signed', 'Signed documents'],
  ['signatures', 'Signatures'], ['templates', 'Contract templates'], ['seals', "Firm's signature and stamp"], ['clients', 'Clients'], ['other', 'Other']];

/** Storage used (owner, 2026-12-09): how many MB the project's files take — Firebase Storage and Hugging Face, and the
 * whole, with when it was counted; a tap shows the parts. Counted by the server (scan_feedback `usage`) and kept there
 * for a while (usage.FRESH_S): an open within that time shows the kept count; ⋮ Count again counts now. */
function StorageUsed() {
  const [u, setU] = React.useState<StorageUsage | null>(null);
  const [err, setErr] = React.useState('');
  const [open, setOpen] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const live = React.useRef(true);
  const load = React.useCallback((refresh: boolean) => {
    setBusy(true);
    setErr('');
    storageUsage(refresh).then(r => { if (live.current) setU(r); }, e => { if (live.current) setErr(String(e?.message || e)); })
      .finally(() => { if (live.current) setBusy(false); });
  }, []);
  React.useEffect(() => { live.current = true; load(false); return () => { live.current = false; }; }, [load]);
  const counted = u?.computedAt ? when(new Date(u.computedAt).toISOString()) : '';
  const hfBytes = u ? [u.hf.bucket, u.hf.models].reduce((t, p) => t + ('bytes' in p ? p.bytes : 0), 0) : 0;
  const hfAll = u ? !('error' in u.hf.bucket) && !('error' in u.hf.models) : false;
  const line = (label: string, value: string, key: string) => (
    <div key={key} className="flex justify-between gap-3 py-0.5 text-[13px]" data-testid="usage-line" data-k={key}>
      <span className="text-ink-2">{label}</span><span className="font-mono tabular-nums text-ink">{value}</span>
    </div>
  );
  return (
    <div className="mb-3 min-[701px]:max-w-[680px]" data-testid="storage-used">
      <Plate color="var(--accent)" icon={<IconDatabase />} title={tr('Storage used')}
        sub={err ? tr('Could not count: {0}', { 0: tr(err) }) : !u || busy ? tr('Counting…')
          : tr('Firebase {0} · Hugging Face {1}', { 0: mbText(u.firebase.bytes), 1: hfAll ? mbText(hfBytes) : hfBytes ? mbText(hfBytes) + '+' : partText(u.hf.bucket) })
            + (counted ? ' · ' + tr('counted {0}', { 0: counted }) : '')}
        right={u ? <span data-testid="usage-total">{mbText(u.total)}</span> : undefined}
        actions={busy ? undefined : [{ label: tr('Count again'), icon: <IconRefresh />, onSelect: () => load(true) }]}
        data-computed-at={u?.computedAt || undefined}
        expanded={open && !!u} onOpen={() => setOpen(o => !o)}>
        {u && (
          <div className="grid gap-2 pb-1 pt-1" data-testid="usage-parts">
            <div>
              {line(tr('Firebase'), mbText(u.firebase.bytes), 'firebase')}
              {FB_PARTS.filter(([k]) => u.firebase.parts[k]).map(([k, l]) => (
                <React.Fragment key={k}>
                  {line('· ' + tr(l), mbText(u.firebase.parts[k].bytes), 'fb-' + k)}
                  {k === 'workers' && FB_KINDS.filter(([c]) => u.firebase.kinds?.[c]).map(([c, cl]) => line('   – ' + tr(cl), mbText(u.firebase.kinds![c].bytes), 'fbk-' + c))}
                </React.Fragment>
              ))}
            </div>
            <div>
              {line(tr('Hugging Face'), hfAll ? mbText(hfBytes) : hfBytes ? mbText(hfBytes) + '+' : '—', 'hf')}
              {line('· ' + tr('Training data'), partText(u.hf.bucket), 'hf-bucket')}
              {line('· ' + tr('Models (every version)'), partText(u.hf.models), 'hf-models')}
            </div>
          </div>
        )}
      </Plate>
    </div>
  );
}

function Loading() {
  return (
    <div data-testid="archive-loading" aria-busy="true" className="grid gap-2">
      {[0, 1, 2].map(i => <Skeleton key={i} className="h-[62px]" />)}
    </div>
  );
}

function FirmSection({ f, selecting, onSelecting, onOpen, onZip, onDelete, onDeleteFirm }: {
  f: ArchiveFirm; selecting: boolean; onSelecting: (on: boolean) => void; onOpen: (w: ArchiveWorker) => void; onZip: (w: ArchiveWorker) => void;
  onDelete: (ws: ArchiveWorker[]) => void; onDeleteFirm: () => void;
}) {
  const ids = React.useMemo(() => f.workers.map(w => w.folder), [f.workers]);
  const sel = useSelection(ids);
  const { on, end } = sel;
  // this firm's Select tells the pane; the pane picking another firm (or a delete done) ends it here
  React.useEffect(() => { onSelecting(on); }, [on]); // eslint-disable-line react-hooks/exhaustive-deps
  React.useEffect(() => { if (!selecting && on) end(); }, [selecting]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <Section panel data-testid="archive-firm" data-firm={f.firm} data-tenant={f.tenantId || undefined} icon={<IconFolderOpen />}
      label={f.name || f.firm} count={f.workers.length}
      tools={(
        <span className="flex shrink-0 items-center gap-1">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <MoreButton data-testid="archive-firm-menu" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem destructive data-testid="archive-delete-firm" onSelect={onDeleteFirm}><IconTrash />{tr("Delete the firm's archive")}</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          {f.workers.length > 0 && <SelectHead sel={sel} testid="archive-select" />}
        </span>
      )}>
      <PagedList items={f.workers} columns render={w => (
        <Plate key={w.folder} data-testid="archive-worker" data-folder={w.folder} className="mb-1.5"
          color={w.unheld ? 'var(--warn)' : 'var(--accent)'} icon={<IconArchive />}
          title={w.name || w.folder}
          sub={<Line parts={[
            w.number && <span key="n" className="font-mono">{w.number}</span>,
            day(w.archivedAt) && <span key="d">{tr('Archived {0}', { 0: day(w.archivedAt) })}</span>,
            <span key="f">{filesText(w.files)}</span>,
            <span key="s">{sizeText(w.bytes)}</span>,
            w.unheld > 0 && <span key="u" className="inline-flex items-center gap-0.5 text-warn" data-testid="archive-unheld"><IconLockOpen className="size-3.5" />{tr('Not protected')}</span>,
          ]} />}
          onOpen={() => onOpen(w)}
          actions={[
            { label: tr('Open'), icon: <IconFolderOpen />, onSelect: () => onOpen(w) },
            { label: tr('Download as zip'), icon: <IconFileZip />, onSelect: () => onZip(w) },
          ]}
          onDelete={() => onDelete([w])}
          selecting={sel.on} selected={sel.picked.has(w.folder)} onToggle={() => sel.toggle(w.folder)} />
      )} />
      {f.stray > 0 && <p className="mt-1 text-xs text-ink-3">{tr('{0} more files directly in the firm folder', { 0: f.stray })}</p>}
      {/* Delete asks first (ConfirmDelete), so it is the bar's own button here: the ticks stay through a Cancel */}
      <SelectBar sel={sel}>
        <Button variant="danger" size="sm" data-testid="archive-select-delete" disabled={!sel.picked.size}
          onClick={() => onDelete(f.workers.filter(w => sel.picked.has(w.folder)))}>
          <IconTrash className="size-4" />{tr('Delete')}
        </Button>
      </SelectBar>
    </Section>
  );
}

const GROUPS: ArchiveFile['folder'][] = ['Form 101', 'Contracts', 'Scans', ''];

function WorkerWindow({ firm, firmName, w, api, onClose, onZip, onDelete }: {
  firm: string; firmName: string; w: ArchiveWorker; api: ManagerBridge; onClose: () => void; onZip: () => void; onDelete: () => void;
}) {
  const [shown, setShown] = React.useState(true);
  const [files, setFiles] = React.useState<ArchiveFile[] | null>(null);
  const [error, setError] = React.useState('');
  React.useEffect(() => {
    archiveFiles(firm, w.folder).then(r => setFiles(r.files)).catch(e => setError(tr(e instanceof Error ? e.message : String(e))));
  }, [firm, w.folder]);
  const close = () => { setShown(false); window.setTimeout(onClose, 200); };
  const openFile = (path: string) => { openArchiveFile(path).catch(e => api.toast(tr(e instanceof Error ? e.message : String(e)))); };
  const label = (g: ArchiveFile['folder']) => (g ? tr(g) : tr('Other files'));
  return (
    <Window open={shown} onOpenChange={o => { if (!o) close(); }} wide
      title={<span className="inline-flex items-center gap-1.5 [&_svg]:size-5"><IconArchive />{w.name || w.folder}</span>}
      description={<Line parts={[firmName, w.number && <span key="n" className="font-mono">{w.number}</span>, day(w.archivedAt) && tr('Archived {0}', { 0: day(w.archivedAt) }), filesText(w.files), sizeText(w.bytes)]} />}
      footer={<>
        <Button variant="primary" data-testid="archive-zip" onClick={onZip}><IconDownload className="size-4" />{tr('Download as zip')}</Button>
        <Button variant="danger" data-testid="archive-delete" onClick={onDelete}><IconTrash className="size-4" />{tr('Delete')}</Button>
      </>}>
      <div className="grid gap-1" data-testid="archive-window">
        {error && <p className="text-[13px] text-bad">{error}</p>}
        {!files && !error && <Loading />}
        {files && GROUPS.map(g => {
          const rows = files.filter(f => f.folder === g);
          if (!rows.length) return null;
          return (
            <Section key={g || 'other'} label={label(g)} count={rows.length} data-testid="archive-group" data-g={g}>
              <PagedList items={rows} render={f => (
                <Plate key={f.path} data-testid="archive-file" data-path={f.path} size="sm" className="mb-1.5"
                  color={f.note ? 'var(--neutral)' : 'var(--info)'} icon={<IconFileText />}
                  title={f.name}
                  sub={<Line parts={[f.note && tr('Signing record'), sizeText(f.size), day(f.createdAt)]} />}
                  right={f.held
                    ? <span className="text-ink-3" title={tr('Protected')}><IconLock className="size-4" /></span>
                    : <span className="text-warn" title={tr('Not protected')}><IconAlertTriangle className="size-4" /></span>}
                  onOpen={() => openFile(f.path)} />
              )} />
            </Section>
          );
        })}
      </div>
    </Window>
  );
}

function ConfirmDelete({ p, api, onClose, onDone }: { p: Pending; api: ManagerBridge; onClose: () => void; onDone: () => void }) {
  const [shown, setShown] = React.useState(true);
  const [busy, setBusy] = React.useState(false);
  const close = () => { setShown(false); window.setTimeout(onClose, 200); };
  const go = async (ev: React.MouseEvent) => {
    ev.preventDefault();
    if (busy) return;
    setBusy(true);
    try {
      const r = await deleteArchive(p.firm, p.workers === 'all' ? { all: true } : { workers: p.workers.map(w => w.folder) });
      const left = (r.left || 0) + r.failed.length;
      api.toast(left
        ? tr('{0} files deleted; {1} could not be deleted — try again', { 0: r.deleted, 1: left })
        : tr('Deleted from the archive: {0}, {1}', { 0: filesText(r.deleted), 1: sizeText(r.bytes) }), left ? 6000 : undefined);
      close();
      onDone();
    } catch (e) {
      api.toast(tr(e instanceof Error ? e.message : String(e)));
      setBusy(false);
    }
  };
  const what = p.workers === 'all'
    ? tr("The whole archive of {0}", { 0: p.name })
    : p.workers.length === 1 ? (p.workers[0].name || p.workers[0].folder) : tr('{0} workers of {1}', { 0: p.workers.length, 1: p.name });
  return (
    <AlertDialog open={shown} onOpenChange={o => { if (!o) close(); }}>
      <AlertDialogContent data-testid="archive-confirm">
        <AlertDialogHeader>
          <AlertDialogTitle>{tr('Delete from the archive for good?')}</AlertDialogTitle>
          <AlertDialogDescription>
            <b className="text-ink">{what}</b> · {filesText(p.files)} · {sizeText(p.bytes)}
            <br />{tr('This cannot be undone — the files are removed for good.')}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{tr('Cancel')}</AlertDialogCancel>
          <AlertDialogAction danger data-testid="archive-confirm-delete" disabled={busy} onClick={ev => void go(ev)}>
            <IconTrash className="size-4" />{busy ? tr('Deleting…') : tr('Delete')}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function LogPlate({ r }: { r: ArchiveLogRow }) {
  const partial = r.status !== 'done';
  return (
    <Plate data-testid="archive-log-row" data-firm={r.firm} data-worker={r.worker} className="mb-1.5"
      color={partial ? 'var(--warn)' : 'var(--neutral)'} icon={<IconTrash />}
      title={r.worker ? r.worker : r.firm}
      sub={<Line parts={[
        r.worker && r.firm,
        <span key="by" data-testid="archive-log-by">{tr('by {0}', { 0: r.byName || r.by })}</span>,
        when(r.at),
        filesText(r.count),
        <span key="b" data-testid="archive-log-bytes">{sizeText(r.bytes)}</span>,
        r.scope === 'firm' && tr("With the firm's archive"),
        partial && <span key="p" className="text-warn">{r.status === 'partial' ? tr('{0} could not be deleted', { 0: (r.failed || []).length + (r.left || 0) }) : tr('Not finished')}</span>,
      ]} />} />
  );
}
