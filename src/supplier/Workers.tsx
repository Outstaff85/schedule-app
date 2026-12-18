// My Workers: a plate per own worker (name and NEW, phone · clients, the
// commission ₪/h or ₪/day; green while on site); a tap, a double click or a
// long press opens the edit form; ⋮ and a swipe: Edit, Delete. A new worker
// comes from the manager's one create button: its main part scans a passport /
// ID (the same scanner and scan process — the phone's camera or a computer's
// photos and PDFs), its ▾ menu enters one by hand; the edit form's Rescan scans an
// own worker again (the same scanner, the manager's rescan rule). Delete never
// asks — the plate goes behind the Undo snack and the server delete
// (supplierDeleteWorker) runs only after its 5 s; Select deletes several the
// same way. Every write goes through the supplier function's narrow actions.
import { Suggest } from '@/components/shared/suggest';
import { suggestCities, suggestStreets } from '@/lib/addresses';
import * as React from 'react';
import { f101, f101Dir } from '@/manager/worker-labels';
import { AnimatePresence } from 'motion/react';
import { useForm, useWatch } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { toast } from 'sonner';
import { IconAlertTriangle, IconCheck, IconChevronDown, IconHome, IconScan, IconUser, IconUserPlus } from '@tabler/icons-react';
import { tr } from '@/lib/i18n';
import { PageHead } from '@/components/shared/page-head';
import { Section } from '@/components/shared/section';
import { Plate } from '@/components/shared/plate';
import { PagedList } from '@/components/shared/paged-list';
import { SelectBar, SelectHead, useSelection } from '@/components/shared/select-mode';
import { undoDelete } from '@/components/shared/undo';
import { Window } from '@/components/shared/window';
import { NewBadge } from '@/components/shared/new-badge';
import { Button } from '@/components/ui/button';
import { ButtonGroup } from '@/components/ui/button-group';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { DateInput } from '@/components/ui/date-picker';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { openScanner } from '@/scan/open';
import { readScan, resetScan, scanDocument } from '@/scan-process/session';
import { snapAddress, workerFields } from '@/scan-process/worker';
import { passKey, visaDateIso, visaWorkerFields } from '@/scan-process/visa';
import { sendScanDocument } from '@/scan/server';
import { imagesToPdf } from '@/scan/pdf';
import { pageForStorage } from '@/manager/logic/uploads';
import { reportError } from '@/manager/data/telemetry';
import { pageKind } from '@/manager/data/pages';
import { HEALTH_FUND_LABELS, SEX_LABELS } from '@/manager/worker';
import { cn } from '@/lib/utils';
import { Input } from '@/components/ui/input';
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from '@/components/ui/accordion';
import { FieldRow, Form, FormControl, FormField, FormItem, FormLabel, FormMessage } from '@/components/ui/form';
import { clientName, dropWorkers, lastEntryFor, patchWorker, refreshData, settleLimited, supplierCall, useSupplierData, type SWorker } from './api';
import { plateRate } from './money';

async function deleteNow(id: string): Promise<boolean> {
  try {
    const r = await supplierCall({ action: 'supplierDeleteWorker', workerId: id });
    if (r.error) { toast.error(tr(r.error)); return false; }
    return true;
  } catch (e) { toast.error(tr('Failed: {0}', { 0: (e as Error).message })); return false; }
}

export function Workers() {
  const { d } = useSupplierData();
  const [hidden, setHidden] = React.useState<Set<string>>(new Set());
  const [edit, setEdit] = React.useState<SWorker | 'new' | null>(null);
  const [scan, setScan] = React.useState<Scan | null>(null);
  const scanNew = async () => {
    try {
      const got = await scanWorker();
      if (got) { setScan(got); setEdit('new'); }
    } catch (e) { toast.error(tr('Failed: {0}', { 0: (e as Error).message })); }
  };
  const byHand = () => { setScan(null); setEdit('new'); };
  // Rescan from an own worker's edit form: the window closes while the scanner is open (a window under the scanner
  // would close on its taps) and opens again with what was typed and the scan's fields (applyRescan), as the
  // manager's rescan keeps the window's draft (rescanFromWorkerModal)
  const [again, setAgain] = React.useState<Again | null>(null);
  const [opened, setOpened] = React.useState(0);
  const rescanWorker = async (w: SWorker, vals: WorkerFields, typed: string[]) => {
    setEdit(null);
    let got: Scan | null = null;
    try { got = await scanWorker(w); } catch (e) { toast.error(tr('Failed: {0}', { 0: (e as Error).message })); }
    setAgain({ scan: got, vals, typed });
    setOpened(n => n + 1);
    setEdit(w);
  };
  const list = d.workers.filter(w => !hidden.has(w.id));
  const sel = useSelection(React.useMemo(() => list.map(w => w.id), [list]));

  const hide = (ids: string[], on: boolean) => setHidden(h => { const n = new Set(h); ids.forEach(id => (on ? n.add(id) : n.delete(id))); return n; });
  const remove = (ids: string[]) => {
    const one = d.workers.find(w => w.id === ids[0]);
    hide(ids, true);
    undoDelete(
      ids.length === 1 && one ? tr('{name} deleted', { name: one.name }) : tr('{n} workers deleted', { n: ids.length }),
      async () => {
        // the deletes side by side, at most 5 at once; then one update of the list: the deleted out of the cache,
        // a failed one (its toast shown) back in the list as it was
        const res = await settleLimited(ids, 5, deleteNow);
        const done = ids.filter((_, i) => { const r = res[i]; return r.status === 'fulfilled' && r.value; });
        if (done.length) { toast.success(tr('Removed')); dropWorkers(done); }
        hide(ids, false);
      },
      () => hide(ids, false),
    );
  };

  return (
    <div data-testid="workers">
      <PageHead title={tr('My Workers')}>
        {/* One create button, as the manager's Workers tab (owner, 2026-12-06): a scan, or ▾ by hand. */}
        <ButtonGroup attached data-testid="workers-create">
          <Button variant="primary" className="og-new" data-testid="workers-new" title={tr('Scan a passport / ID')} onClick={() => void scanNew()}><IconScan />{tr('New worker')}</Button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="primary" className="og-new" size="icon" data-testid="workers-new-more" aria-label={tr('More ways to add a worker')}><IconChevronDown /></Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem data-testid="workers-new-hand" onSelect={byHand}><IconUserPlus />{tr('Enter by hand')}</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </ButtonGroup>
      </PageHead>
      {!d.workers.length
        ? <div className="py-4 text-sm text-faint">{tr('No workers yet')}</div>
        : (
          <Section label={tr('Workers')} count={list.length} tools={<SelectHead sel={sel} testid="workers-select" />}>
            <AnimatePresence initial={false}>
              <PagedList items={list} render={w => {
                const onSite = lastEntryFor(d.punches, w.id)?.type === 'in';
                return (
                  <Plate
                    key={w.id}
                    data-worker-id={w.id}
                    color={onSite ? 'var(--green)' : 'var(--neutral)'}
                    title={w.name}
                    chips={<NewBadge createdAt={w.createdAt} />}
                    sub={[w.phone || '', (w.clientIds || []).map(id => clientName(d.clients, id)).filter(Boolean).join(', ')].filter(Boolean).join(' · ')}
                    right={plateRate(w) || undefined}
                    onOpen={() => setEdit(w)}
                    onEdit={() => setEdit(w)}
                    onDelete={() => remove([w.id])}
                    selecting={sel.on}
                    selected={sel.picked.has(w.id)}
                    onToggle={() => sel.toggle(w.id)}
                  />
                );
              }} />
            </AnimatePresence>
          </Section>
        )}
      <SelectBar sel={sel} onDelete={remove} />
      <WorkerWindow key={opened} worker={edit} scan={edit === 'new' ? scan : null} again={edit !== 'new' ? again : null} onRescan={rescanWorker}
        onClose={() => { setEdit(null); setScan(null); setAgain(null); }} />
    </div>
  );
}

// ── A new worker's scan: the manager's scanner (src/scan/open.tsx) and scan process
// (src/scan-process/: the AI reads through ai_read, which lets a supplier ask only for a
// scan's reads) → the form's fields, the fields the zoomed re-read was unsure of, and
// the pages, saved with the worker after its add (supplierScanPage, one request per page).
// A visa in the scan (owner, 2026-12-17: a supplier scans its workers' visas as their passports; docs/scan.md →
// Visas): read on its own as the manager's, never one of the scan's pages — its pages saved as the worker's visa
// document (supplierScanVisa, one PDF); a scan of a visa alone makes the new worker from the visa (visaWorkerFields:
// its names, passport number as printed, birth date, sex, and its valid-until date as the document's expiry).
// A rescan of an own worker (owner, 2026-12-17) takes the manager's rule (src/manager/page/scan.ts
// openWorkerModalFromScan): the scan's values over the stored worker's, the visa's rule over that (its passport number
// replaces a different one, framed "check it"), then what was typed in the window back (applyRescan below).
type Scan = { fields: Record<string, unknown>; check: string[]; pages: { b64: string; mediaType: string; kind: string | null }[];
  visa: { read: Record<string, unknown>; pages: { b64: string; mediaType: string }[] } | null;
  /** the scan read an ID card or passport (its first page the document); false on a visa alone */
  primary: boolean;
  /** the worker the visa was checked against (the stored worker with the scan's values) and whether its number differed */
  before: Record<string, unknown>; mismatch: boolean };

async function scanWorker(current?: SWorker): Promise<Scan | null> {
  resetScan();
  let found: Awaited<ReturnType<typeof readScan>> = null;
  const pages = await openScanner({ ...(current ? { workerId: current.id } : {}), read: async (list, progress) => {
    found = await readScan(list.map(p => ({ b64: p.b64, mediaType: p.mediaType, kind: p.kind || null, upright: p.turn >= 0 || !!p.kind,
      ...(p.mrz ? { mrz: p.mrz } : {}), ...(p.he ? { he: p.he } : {}) })), progress);
    return found ? null : tr('No ID card, passport or visa was found in the pages — add a photo of one');
  } });
  if (!pages || !found) { resetScan(); return null; }   // closed without Done: a read still in work stores nothing
  const read = found as NonNullable<Awaited<ReturnType<typeof readScan>>>;
  const base: Record<string, unknown> = {};
  if (read.record) {
    const snapped = await snapAddress(workerFields(read.record, read.reads));   // the city and street in the official list's spelling
    Object.assign(base, snapped.fields, { __scanCheck: [...new Set([...(Array.isArray(snapped.fields.__scanCheck) ? snapped.fields.__scanCheck : []), ...snapped.check])] });
  }
  // the visa's names, birth date, sex and passport number where the scan gave none (its expiry too on a visa alone);
  // its number checked against the passport's
  const before: Record<string, unknown> = { ...(current || {}), ...base };
  const v = visaWorkerFields(before, read.visa, !read.record);
  const f: Record<string, unknown> = { ...before, ...v.fields };
  const notes: string[] = [];
  if (v.mismatch) notes.push(tr("The visa's passport number ({0}) replaced the worker's ({1}) — check it", { 0: v.mismatch.visa, 1: v.mismatch.worker }));
  if (v.notWorkPermit) notes.push(tr('This document is not a work permit'));
  if (notes.length) toast.warning(notes.join(' · '), { duration: 6000 });
  const front = window.__aiScanImage;
  const all = (window.__aiPacketOtherPages || []) as { b64: string; mediaType: string; kind?: string | null; visa?: unknown }[];
  const others = all.filter(p => !p.visa && p.kind !== 'visa');
  const visaPages = all.filter(p => p.visa || p.kind === 'visa').map(p => ({ b64: p.b64, mediaType: p.mediaType || 'image/jpeg' }));
  return {
    fields: f, check: Array.isArray(f.__scanCheck) ? (f.__scanCheck as string[]) : [],
    pages: [front, ...others].filter(Boolean).map(p => ({ b64: p!.b64, mediaType: p!.mediaType || 'image/jpeg', kind: p!.kind || null })),
    visa: read.visa && visaPages.length ? { read: read.visa, pages: visaPages } : null,
    primary: !!read.record, before, mismatch: !!v.mismatch,
  };
}

/** The scan's pages kept with the worker, all at once; false when any did not get up. A rescan (`rescan`) sends only
 * the files, then supplierScanCommit makes them the worker's scan in place of the stored one (none did: it stays). */
async function savePages(workerId: string, scan: Scan, rescan = false): Promise<boolean> {
  const batch = Date.now();
  const docType = String(scan.fields.docType || '');
  const res = await Promise.allSettled(scan.pages.map(async (p, index) => {
    const img = await pageForStorage(p.b64, p.mediaType);
    const first = index === 0 && (scan.primary || !rescan);
    const r = await supplierCall({ action: 'supplierScanPage', workerId, batch, index, primary: first, kind: pageKind(p.kind, first, docType), b64: img.b64,
      ...(rescan ? { rescan: true } : {}) });
    if (!r || r.error) throw new Error(String((r && r.error) || 'upload failed'));
  }));
  if (!res.every(r => r.status === 'fulfilled')) return false;
  if (!rescan) return true;
  const r = await supplierCall({ action: 'supplierScanCommit', workerId, batch, count: scan.pages.length, primary: scan.primary }).catch(() => null);
  return !!r && !r.error;
}

/** The scan with what was saved, for the scanner's training (as the manager's save: src/manager/page/bridge.ts
 * sendScanDocument) — sent in the background under the supplier's own login; the server keeps it when the firm
 * collects documents and only for its own worker (functions/main.py own_worker). */
function sendTraining(workerId: string, saved: Record<string, unknown>): void {
  const d = scanDocument(saved);
  if (!d) return;
  void snapAddress(d.scanned).then(r => r.listed, () => ({})).then(listed => sendScanDocument({ workerId, ...d, listed }));
}

/** A rescan into the open window: the scan's values (over the stored worker's) fill it, but a value typed in the window
 * (`typed`: its changed fields) stays, as the manager's draft (applyWorkerDraft) — except the passport number the visa
 * replaced, when it was the one the visa was checked against. A field kept from the window loses its "check it". */
function applyRescan(vals: WorkerFields, typed: string[], scan: Scan): { fields: WorkerFields; check: string[] } {
  const draft: Partial<WorkerFields> = Object.fromEntries(Object.entries(vals).filter(([k, x]) => typed.includes(k) && String(x ?? '').trim()));
  if (scan.mismatch && passKey(draft.docId) === passKey(scan.before.docId)) delete draft.docId;
  const fields = Object.fromEntries((Object.keys(vals) as (keyof WorkerFields)[]).map(k =>
    [k, draft[k] ?? (typeof scan.fields[k] === 'string' ? (scan.fields[k] as string) : vals[k])])) as WorkerFields;
  return { fields, check: scan.check.filter(k => !(k in draft)) };
}

/** The scan's visa as the worker's document (supplierScanVisa): its pages as one PDF, its expiry the valid-until date,
 *  workAllowed false when it says it is no work permit — the server writes the file and the document; the supplier
 *  gets no link back. One retry; a failure is a toast and an Admin → Errors entry. */
async function saveVisa(workerId: string, name: string, visa: NonNullable<Scan['visa']>): Promise<void> {
  try {
    const imgs = await Promise.all(visa.pages.map(p => pageForStorage(p.b64, p.mediaType)));
    const pdf = await imagesToPdf(imgs.map(i => ({ b64: i.b64, mediaType: 'image/jpeg' })));
    const expiry = visaDateIso(visa.read.validUntil);
    const body = { action: 'supplierScanVisa', workerId, b64: pdf, expiry, ...(visa.read.workAllowed === false ? { workAllowed: false } : {}) };
    let r = await supplierCall(body).catch(() => null);
    if (!r || r.error) r = await supplierCall(body).catch(() => null);
    if (!r || r.error) throw new Error(String((r && r.error) || 'network error'));
    toast.success(expiry ? tr('The visa (valid until {0}) was added to the documents of {1}', { 0: String(visa.read.validUntil), 1: name })
      : tr('The visa was added to the documents of {0} — its end date was not read, set it by hand', { 0: name }));
  } catch (e) {
    const msg = (e as Error)?.message || String(e);
    toast.error(tr('The worker was saved, but the visa was not: {0}', { 0: msg }));
    reportError('supplierScanVisa: ' + msg, 'saveVisa', '');
  }
}

// ── Add / edit: drawn like the manager app's worker window: section plates,
// one open at a time, a closed one shows its summary; the given name is
// required. The fields that go into Form 101 carry its Hebrew labels.
const workerSchema = z.object({
  docGiven: z.string().trim().min(1, 'Name required'),
  docSurname: z.string().trim(),
  phone: z.string().trim(),
  docId: z.string().trim(),
  docDob: z.string().trim(),
  docSex: z.string(),
  healthFund: z.string(),
  address: z.string().trim(),
  houseNumber: z.string().trim(),
  city: z.string().trim(),
});
type WorkerFields = z.infer<typeof workerSchema>;

function fieldsOf(w: SWorker | null, scan: Scan | null): WorkerFields {
  // A record older than the given name / surname split only has `name`.
  const name = (w && w.name) || '';
  const sc = (k: string) => (scan && typeof scan.fields[k] === 'string' ? (scan.fields[k] as string) : '');
  const str = (k: keyof SWorker) => (w && typeof w[k] === 'string' ? (w[k] as string) : '');
  return {
    docGiven: w ? (w.docGiven != null ? w.docGiven : name.split(' ')[0] || '') : sc('docGiven'),
    docSurname: w ? (w.docSurname != null ? w.docSurname : name.split(' ').slice(1).join(' ')) : sc('docSurname'),
    phone: str('phone'), docId: str('docId') || sc('docId'), docDob: str('docDob') || sc('docDob'), docSex: str('docSex') || sc('docSex'),
    // a new foreign worker from a scan (a passport, or a visa alone): Maccabi unless set (owner, 2026-12-17)
    healthFund: w ? str('healthFund') : sc('healthFund') || (scan && scan.fields.docType === 'passport' ? 'Maccabi' : ''),
    address: str('address') || sc('address'), houseNumber: str('houseNumber') || sc('houseNumber'), city: str('city') || sc('city'),
  };
}

/** A rescan's state for the reopened window: the scan (none when closed without Done), the window's values and the
 * fields typed in it before. */
type Again = { scan: Scan | null; vals: WorkerFields; typed: string[] };

function WorkerWindow({ worker, scan, again, onRescan, onClose }: { worker: SWorker | 'new' | null; scan: Scan | null; again: Again | null;
  onRescan: (w: SWorker, vals: WorkerFields, typed: string[]) => void; onClose: () => void }) {
  const w = worker === 'new' ? null : worker;
  return (
    <Window open={!!worker} onOpenChange={o => { if (!o) onClose(); }} title={w ? tr('Edit Worker') : tr('Add Worker')} description={w ? w.name : undefined}>
      {worker && <WorkerForm key={w ? w.id : scan ? 'scan' : 'new'} worker={w} scan={scan} again={again} onRescan={onRescan} onDone={onClose} />}
    </Window>
  );
}

const summary = (vals: string[]) => vals.filter(Boolean).join(' · ') || tr('Not filled in');

function WorkerForm({ worker, scan, again: back, onRescan, onDone }: { worker: SWorker | null; scan: Scan | null; again: Again | null;
  onRescan: (w: SWorker, vals: WorkerFields, typed: string[]) => void; onDone: () => void }) {
  // reopened after a rescan: the scan's fields over the window's values, what was typed kept (applyRescan)
  const [start] = React.useState(() => back ? (back.scan ? applyRescan(back.vals, back.typed, back.scan) : { fields: back.vals, check: [] })
    : { fields: fieldsOf(worker, scan), check: scan ? scan.check : [] });
  const form = useForm<WorkerFields>({ resolver: zodResolver(workerSchema), defaultValues: start.fields });
  // the fields the scan's two reads disagreed on, framed until they are changed
  const [check, setCheck] = React.useState<string[]>(start.check);
  // the fields typed in this window (a rescan keeps them); a typed field loses its "check it"
  const typed = React.useRef(new Set<string>(back ? back.typed : []));
  const edited = (name: string) => { typed.current.add(name); setCheck(c => c.filter(k => k !== name)); };
  // this worker's rescan (Rescan), saved with the form
  const again = back ? back.scan : null;
  const rescan = () => { if (worker) onRescan(worker, form.getValues(), [...typed.current]); };
  const v = useWatch({ control: form.control }) as WorkerFields;
  const [open, setOpen] = React.useState('person');
  const [busy, setBusy] = React.useState(false);
  const save = async (fields: WorkerFields) => {
    setBusy(true);
    try {
      // a new worker's scan, or this worker's rescan
      const sc = worker ? again : scan;
      // what the scan read and the form does not show (the document's type and expiry) goes with it
      const extra = sc ? Object.fromEntries(['docType', 'docExpiry'].filter(k => typeof sc.fields[k] === 'string' && sc.fields[k]).map(k => [k, sc.fields[k]])) : {};
      // a foreign passport: single unless the scan said otherwise (owner, 2026-12-06); an Israeli ID: its ספח's — a
      // rescan only what it read
      if (sc && (sc.fields.maritalStatus || (!worker && sc.fields.docType === 'passport'))) extra.maritalStatus = sc.fields.maritalStatus || 'marital_single';
      const saved = { ...extra, ...fields };
      const body = worker ? { action: 'supplierUpdateWorker', workerId: worker.id, worker: saved } : { action: 'supplierAddWorker', worker: saved };
      const r = await supplierCall(body);
      if (r.error) { toast.error(r.error); return; }
      const id = (r.worker as { id?: string } | undefined)?.id || '';
      // the scan's pages: a new worker's, or a rescan's in place of the stored scan (the older one replaced)
      if (sc && sc.pages.length && id && !(await savePages(id, sc, !!worker))) toast.warning(tr('The worker was saved, but the scanned pages were not'));
      else toast.success(tr('Saved'));
      // the scan's visa: the worker's visa document (its expiry the bell's), an older visa replaced
      if (sc && sc.visa && id) await saveVisa(id, [fields.docGiven, fields.docSurname].filter(Boolean).join(' '), sc.visa);
      // the scan with what was saved, for the scanner's training (as a manager's scan)
      if (sc && id) sendTraining(id, saved);
      // the reply's worker (as loadSchedule gives it) patched into the list; a scanned visa adds a document (the
      // bell's expiry) the reply does not carry, so then both loads are read again
      const sw = r.worker as SWorker | undefined;
      if (sw && sw.id && !(sc && sc.visa)) patchWorker(sw); else await refreshData();
      onDone();
    } catch (e) { toast.error(tr('Failed: {0}', { 0: (e as Error).message })); }
    finally { setBusy(false); }
  };
  const missing = !String(v.docGiven || '').trim();
  const unsure = (name: string) => check.includes(name);
  const hint = (name: string) => unsure(name) && (
    <p data-testid="scan-hint" data-for={name} className="flex items-center gap-1 text-xs text-warn"><IconAlertTriangle className="size-3.5" />{tr('check it')}</p>
  );
  const text = (name: keyof WorkerFields, label: string, opts: { type?: string; date?: boolean; dir?: 'rtl' | 'ltr'; suggest?: (q: string) => Promise<string[]> } = {}) => (
    <FormField control={form.control} name={name} render={({ field }) => {
      const input = (
        <Input type={opts.type || 'text'} data-field={name} dir={opts.dir} placeholder={opts.date ? tr('DD/MM/YYYY') : undefined}
          className={cn(unsure(name) && 'border-warn')} {...field}
          onChange={e => { field.onChange(e); edited(name); }} />
      );
      return (
        <FormItem>
          <FormLabel>{label}</FormLabel>
          <FormControl>{opts.date
            ? <DateInput value={String(field.value || '')} onPick={val => { form.setValue(name, val, { shouldDirty: true }); edited(name); }}>{input}</DateInput>
            : opts.suggest
              ? <Suggest testId={'suggest-' + name} get={opts.suggest} onPick={val => { form.setValue(name, val, { shouldDirty: true }); edited(name); }}>{input}</Suggest>
              : input}</FormControl>
          {hint(name)}
          <FormMessage />
        </FormItem>
      );
    }} />
  );
  return (
    <Form {...form}>
      <form noValidate data-testid="worker-form" className="grid gap-3" onSubmit={form.handleSubmit(save, () => setOpen('person'))}>
        <Accordion type="single" collapsible value={open} onValueChange={setOpen}>
          <AccordionItem value="person" color={missing ? 'var(--amber)' : 'var(--green)'}>
            <AccordionTrigger icon={<IconUser />} summary={open === 'person' ? undefined : summary([[v.docGiven, v.docSurname].filter(Boolean).join(' '), v.docId, f101(SEX_LABELS[v.docSex || '']), v.docDob, v.phone])}>{tr('Person')}</AccordionTrigger>
            <AccordionContent className="grid gap-2.5">
              <FieldRow>{text('docGiven', tr('שם פרטי'))}{text('docSurname', tr('שם משפחה'))}</FieldRow>
              <FieldRow>{text('docId', tr('מספר ת.ז./דרכון'))}{text('docDob', tr('תאריך לידה'), { date: true })}</FieldRow>
              <FormField control={form.control} name="docSex" render={({ field }) => (
                <FormItem>
                  <FormLabel>{tr('מין')}</FormLabel>
                  <ToggleGroup type="single" value={field.value} data-field="docSex" onValueChange={val => { if (val) { field.onChange(val); edited('docSex'); } }}
                    className={cn(unsure('docSex') && 'border-warn')}>
                    {Object.entries(SEX_LABELS).map(([k, l]) => <ToggleGroupItem key={k} value={k} data-v={k} dir={f101Dir()}>{tr(l)}</ToggleGroupItem>)}
                  </ToggleGroup>
                  {hint('docSex')}
                </FormItem>
              )} />
              <FormField control={form.control} name="healthFund" render={({ field }) => (
                <FormItem>
                  <FormLabel>{tr('קופת חולים')}</FormLabel>
                  <ToggleGroup type="single" value={field.value} data-field="healthFund" data-value={field.value} onValueChange={val => { if (val) { field.onChange(val); edited('healthFund'); } }}>
                    {Object.entries(HEALTH_FUND_LABELS).map(([k, l]) => <ToggleGroupItem key={k} value={k} data-v={k} dir={f101Dir()}>{tr(l)}</ToggleGroupItem>)}
                  </ToggleGroup>
                </FormItem>
              )} />
              <FieldRow>{text('phone', tr('טלפון'), { type: 'tel' })}</FieldRow>
            </AccordionContent>
          </AccordionItem>
          <AccordionItem value="address" color={v.address || v.city ? 'var(--green)' : 'var(--neutral)'}>
            <AccordionTrigger icon={<IconHome />} summary={open === 'address' ? undefined : summary([[v.address, v.houseNumber].filter(Boolean).join(' '), v.city])}>{tr('Address')}</AccordionTrigger>
            <AccordionContent className="grid gap-2.5">
              {text('address', tr('רחוב'), { dir: 'rtl', suggest: q => suggestStreets(String(form.getValues('city') || ''), q) })}
              <FieldRow>{text('houseNumber', tr('מספר בית'))}{text('city', tr('ישוב'), { dir: 'rtl', suggest: suggestCities })}</FieldRow>
            </AccordionContent>
          </AccordionItem>
        </Accordion>
        {worker && <Button type="button" disabled={busy} data-testid="worker-rescan" onClick={rescan}><IconScan className="size-[18px]" />{tr('Rescan')}</Button>}
        <Button type="submit" variant="primary" disabled={busy} data-testid="worker-save"><IconCheck className="size-[18px]" />{tr('Save')}</Button>
      </form>
    </Form>
  );
}
