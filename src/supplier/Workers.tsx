// My Workers: a plate per own worker (name and NEW, phone · clients, the
// commission ₪/h or ₪/day; green while on site); a tap, a double click or a
// long press opens the edit form; ⋮ and a swipe: Edit, Delete. A new worker
// comes from the manager's one create button: its main part scans a passport /
// ID (the same scanner and scan process — the phone's camera or a computer's
// photos and PDFs), its ▾ menu enters one by hand. Delete never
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
import { readScan, resetScan } from '@/scan-process/session';
import { snapAddress, workerFields } from '@/scan-process/worker';
import { visaDateIso, visaWorkerFields } from '@/scan-process/visa';
import { imagesToPdf } from '@/scan/pdf';
import { pageForStorage } from '@/manager/logic/uploads';
import { reportError } from '@/manager/data/telemetry';
import { pageKind } from '@/manager/data/pages';
import { HEALTH_FUND_LABELS, SEX_LABELS } from '@/manager/worker';
import { cn } from '@/lib/utils';
import { Input } from '@/components/ui/input';
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from '@/components/ui/accordion';
import { FieldRow, Form, FormControl, FormField, FormItem, FormLabel, FormMessage } from '@/components/ui/form';
import { clientName, lastEntryFor, refreshData, supplierCall, useSupplierData, type SWorker } from './api';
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
  const list = d.workers.filter(w => !hidden.has(w.id));
  const sel = useSelection(React.useMemo(() => list.map(w => w.id), [list]));

  const hide = (ids: string[], on: boolean) => setHidden(h => { const n = new Set(h); ids.forEach(id => (on ? n.add(id) : n.delete(id))); return n; });
  const remove = (ids: string[]) => {
    const one = d.workers.find(w => w.id === ids[0]);
    hide(ids, true);
    undoDelete(
      ids.length === 1 && one ? tr('{name} deleted', { name: one.name }) : tr('{n} workers deleted', { n: ids.length }),
      async () => {
        let ok = 0;
        for (const id of ids) if (await deleteNow(id)) ok++;
        if (ok) toast.success(tr('Removed'));
        await refreshData();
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
      <WorkerWindow worker={edit} scan={edit === 'new' ? scan : null} onClose={() => { setEdit(null); setScan(null); }} />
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
type Scan = { fields: Record<string, unknown>; check: string[]; pages: { b64: string; mediaType: string; kind: string | null }[];
  visa: { read: Record<string, unknown>; pages: { b64: string; mediaType: string }[] } | null };

async function scanWorker(): Promise<Scan | null> {
  resetScan();
  let found: Awaited<ReturnType<typeof readScan>> = null;
  const pages = await openScanner({ read: async (list, progress) => {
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
  const v = visaWorkerFields(base, read.visa, !read.record);
  const f: Record<string, unknown> = { ...base, ...v.fields };
  const notes: string[] = [];
  if (v.mismatch) notes.push(tr("The visa's passport number ({0}) is not the worker's passport ({1}) — check it", { 0: v.mismatch.visa, 1: v.mismatch.worker }));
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
  };
}

/** The scan's pages kept with the worker, all at once; false when any did not get up. */
async function savePages(workerId: string, scan: Scan): Promise<boolean> {
  const batch = Date.now();
  const docType = String(scan.fields.docType || '');
  const res = await Promise.allSettled(scan.pages.map(async (p, index) => {
    const img = await pageForStorage(p.b64, p.mediaType);
    const r = await supplierCall({ action: 'supplierScanPage', workerId, batch, index, primary: index === 0, kind: pageKind(p.kind, index === 0, docType), b64: img.b64 });
    if (!r || r.error) throw new Error(String((r && r.error) || 'upload failed'));
  }));
  return res.every(r => r.status === 'fulfilled');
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

function WorkerWindow({ worker, scan, onClose }: { worker: SWorker | 'new' | null; scan: Scan | null; onClose: () => void }) {
  const w = worker === 'new' ? null : worker;
  return (
    <Window open={!!worker} onOpenChange={o => { if (!o) onClose(); }} title={w ? tr('Edit Worker') : tr('Add Worker')} description={w ? w.name : undefined}>
      {worker && <WorkerForm key={w ? w.id : scan ? 'scan' : 'new'} worker={w} scan={scan} onDone={onClose} />}
    </Window>
  );
}

const summary = (vals: string[]) => vals.filter(Boolean).join(' · ') || tr('Not filled in');

function WorkerForm({ worker, scan, onDone }: { worker: SWorker | null; scan: Scan | null; onDone: () => void }) {
  const form = useForm<WorkerFields>({ resolver: zodResolver(workerSchema), defaultValues: fieldsOf(worker, scan) });
  // the fields the scan's two reads disagreed on, framed until they are changed
  const [check, setCheck] = React.useState<string[]>(scan ? scan.check : []);
  const v = useWatch({ control: form.control }) as WorkerFields;
  const [open, setOpen] = React.useState('person');
  const [busy, setBusy] = React.useState(false);
  const save = async (fields: WorkerFields) => {
    setBusy(true);
    try {
      // what the scan read and the form does not show (the document's type and expiry) goes with it
      const extra = scan ? Object.fromEntries(['docType', 'docExpiry'].filter(k => typeof scan.fields[k] === 'string' && scan.fields[k]).map(k => [k, scan.fields[k]])) : {};
      // a foreign passport: single unless the scan said otherwise (owner, 2026-12-06); an Israeli ID: its ספח's
      if (scan && (scan.fields.maritalStatus || scan.fields.docType === 'passport')) extra.maritalStatus = scan.fields.maritalStatus || 'marital_single';
      const body = worker ? { action: 'supplierUpdateWorker', workerId: worker.id, worker: fields } : { action: 'supplierAddWorker', worker: { ...extra, ...fields } };
      const r = await supplierCall(body);
      if (r.error) { toast.error(r.error); return; }
      const id = (r.worker as { id?: string } | undefined)?.id || '';
      if (!worker && scan && scan.pages.length && id && !(await savePages(id, scan))) toast.warning(tr('The worker was saved, but the scanned pages were not'));
      else toast.success(tr('Saved'));
      // the scan's visa: the worker's visa document (its expiry the bell's)
      if (!worker && scan && scan.visa && id) await saveVisa(id, [fields.docGiven, fields.docSurname].filter(Boolean).join(' '), scan.visa);
      await refreshData();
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
          onChange={e => { field.onChange(e); setCheck(c => c.filter(k => k !== name)); }} />
      );
      return (
        <FormItem>
          <FormLabel>{label}</FormLabel>
          <FormControl>{opts.date
            ? <DateInput value={String(field.value || '')} onPick={val => { form.setValue(name, val, { shouldDirty: true }); setCheck(c => c.filter(k => k !== name)); }}>{input}</DateInput>
            : opts.suggest
              ? <Suggest testId={'suggest-' + name} get={opts.suggest} onPick={val => { form.setValue(name, val, { shouldDirty: true }); setCheck(c => c.filter(k => k !== name)); }}>{input}</Suggest>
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
                  <ToggleGroup type="single" value={field.value} data-field="docSex" onValueChange={val => { if (val) { field.onChange(val); setCheck(c => c.filter(k => k !== 'docSex')); } }}
                    className={cn(unsure('docSex') && 'border-warn')}>
                    {Object.entries(SEX_LABELS).map(([k, l]) => <ToggleGroupItem key={k} value={k} data-v={k} dir={f101Dir()}>{tr(l)}</ToggleGroupItem>)}
                  </ToggleGroup>
                  {hint('docSex')}
                </FormItem>
              )} />
              <FormField control={form.control} name="healthFund" render={({ field }) => (
                <FormItem>
                  <FormLabel>{tr('קופת חולים')}</FormLabel>
                  <ToggleGroup type="single" value={field.value} data-field="healthFund" data-value={field.value} onValueChange={val => { if (val) field.onChange(val); }}>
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
        <Button type="submit" variant="primary" disabled={busy} data-testid="worker-save"><IconCheck className="size-[18px]" />{tr('Save')}</Button>
      </form>
    </Form>
  );
}
