// The client window's Contract section (docs/clients.md → Client window; docs/contracts.md → Client contracts):
// the client's contract template (its own first, then the firm's client templates; empty = the firm's default
// client template), "A contract for this client only" (the upload window with the client), the status of its
// latest send (Sent to sign / Link expired — send again / Signed <date> / Needs sending again) and, for a login that may send client contracts
// (canFirmSign): Send to sign — the link with Send on WhatsApp (to the client's contact phone) and Copy — and Sign
// here (the client signs in this window: ClientSignFlow), and the firm's signature and stamp. The values come from
// the window's live form (clientContractValues): what the client pays only for a login that sees client billing.
// The signed contracts are the client's documents (clientDocs: an entry the server adds once per signed contract), with a
// signed request not among them yet as a fallback (signedLines); a tap opens the PDF; a signing's details fill the client's EMPTY contact fields
// (never what the firm typed), then the request is marked taken on (clientApplied).
import * as React from 'react';
import { IconBrandWhatsapp, IconClipboardText, IconFileCheck, IconFileDownload, IconLoader2, IconRubberStamp, IconSend, IconSignature, IconUpload } from '@tabler/icons-react';
import { tr, uiLocale } from '@/lib/i18n';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Window } from '@/components/shared/window';
import { Plate } from '@/components/shared/plate';
import { PagedList } from '@/components/shared/paged-list';
import { ClientSignFlow, type ClientSignCall } from '@/client-sign/ClientSignFlow';
import type { ClientRecord, ManagerBridge } from './bridge';
import { TEMPLATE_ACCEPT, defaultFor, listTemplates, savePdfBlob, templateFile, type ContractTemplate } from './contracts';
import { UploadWindow } from './ContractTemplates';
import { FirmSealWindow } from './FirmSeal';
import { canFirmSign, canSeeBilling, isFirmAdminSession } from './logic/access';
import { clientContractValues } from './logic/contract-values';
import {
  clientCall, clientWhatsapp, detailsOf, latestRequest, signedLines, takeOnPatch, toTakeOn, type ClientDetails, type ClientDoc, type ClientSignRequest,
  type SignedLine,
} from './logic/client-contract';
import { loadFirestoreBackend } from './data/api';
import { isStuck } from './logic/signing';

const DEFAULT = '-';

/** What the client has as its contract (owner, 2026-12-09): its newest signed contract, else the contract uploaded for this
 * client only (its own template), else none — the Contract section's colour and Download contract both go by it. */
export type ClientContractFile = { kind: 'signed'; line: SignedLine } | { kind: 'own'; template: ContractTemplate } | null;
/** A client's contract data: its documents, its signing requests and its contract templates (the client's own and the firm's). */
export type ClientContractData = { docs: ClientDoc[]; reqs: ClientSignRequest[]; templates: ContractTemplate[] };
/** How long the client window shares one read of the three (the window's Contract colour, the section opened, the colour
 * checked again when the section finds a signed contract): one read per open instead of three. */
export const CLIENT_CONTRACT_REUSE_MS = 30000;
const contractReads = new Map<string, { at: number; p: Promise<ClientContractData> }>();
/** The three calls (clientDocs, clientList, the client templates) at once — sent once and shared by every caller for
 * CLIENT_CONTRACT_REUSE_MS (a call under way too); `fresh` sends them again. A read that failed in part is not kept
 * (each part that failed reads as empty, as before). */
export function clientContractData(clientId: string, fresh = false): Promise<ClientContractData> {
  const hit = contractReads.get(clientId);
  if (hit && !fresh && Date.now() - hit.at < CLIENT_CONTRACT_REUSE_MS) return hit.p;
  let bad = false;
  const fail = <T,>(v: T) => () => { bad = true; return v; };
  const p = Promise.all([
    clientCall<{ docs: ClientDoc[] }>({ action: 'clientDocs', clientId }).then(x => x.docs || [], fail([] as ClientDoc[])),
    clientCall<{ requests: ClientSignRequest[] }>({ action: 'clientList', clientId }).then(x => x.requests || [], fail([] as ClientSignRequest[])),
    listTemplates(undefined, { clientId, kind: 'client' }).then(x => x.templates || [], fail([] as ContractTemplate[])),
  ]).then(([docs, reqs, templates]) => {
    if (bad && contractReads.get(clientId)?.p === p) contractReads.delete(clientId);
    return { docs, reqs, templates };
  });
  contractReads.set(clientId, { at: Date.now(), p });
  return p;
}
/** A change made here (a contract uploaded, signed, sent): the next read goes to the server. */
export function forgetClientContract(clientId: string): void { contractReads.delete(clientId); }
/** `fresh` (default): read now; false: the window's shared read when it is recent (clientContractData). */
export async function clientContractFile(clientId: string, fresh = true): Promise<ClientContractFile> {
  const { docs: d, reqs: r, templates: t } = await clientContractData(clientId, fresh);
  const line = signedLines(d, r)[0];
  if (line) return { kind: 'signed', line };
  const own = t.filter(x => x.clientId === clientId).sort((a, b) => String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || '')))[0];
  return own ? { kind: 'own', template: own } : null;
}
const pdfName = (name: string) => (/\.pdf$/i.test(name) ? name : name + '.pdf');
/** Download contract: the client's contract saved as a file under its name; a toast when there is none. */
export async function downloadClientContract(clientId: string, toast: (t: string) => void, file?: ClientContractFile): Promise<void> {
  try {
    const f = file === undefined ? await clientContractFile(clientId) : file;
    if (!f) { toast(tr('This client has no contract yet')); return; }
    if (f.kind === 'own') {
      const r = await templateFile(f.template.id);
      savePdfBlob(new Blob([Uint8Array.from(atob(r.pdfBase64), c => c.charCodeAt(0))], { type: 'application/pdf' }), pdfName(r.name || f.template.name));
      return;
    }
    const url = await (await loadFirestoreBackend()).storageUrl(f.line.path);
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error(String(res.status));
      savePdfBlob(await res.blob(), pdfName(f.line.name || 'contract'));
    } catch { window.open(url, '_blank', 'noopener'); }
  } catch (e: any) { toast(tr(String(e?.message || e))); }
}
const dateText = (iso?: string | null) => (iso ? new Date(iso).toLocaleDateString(uiLocale()) : '');

/** The status line of the client's latest send. */
export function clientContractStatus(r: ClientSignRequest | null, failed = false): { text: string; state: string } {
  if (!r) return { text: '', state: 'none' };
  if (r.status === 'signing' && !r.part && (failed || isStuck(r))) return { text: tr('Not saved'), state: 'stuck' };
  if (r.status === 'signing') return { text: tr('Being saved'), state: 'signing' };
  if (r.status === 'signed') return { text: tr('Signed {0}', { 0: r.signDate || dateText(r.signedAtIso) }), state: 'signed' };
  // a link sent to the client stops working at expiresAt (the server's _by_token); signing here (way 'person') has no term
  if (r.status === 'sent' && r.way !== 'person' && r.expiresAt && Date.parse(r.expiresAt) < Date.now())
    return { text: tr('Link expired — send again'), state: 'expired' };
  if (r.status === 'sent') return { text: tr('Sent to sign {0}', { 0: dateText(r.sentAt) }), state: 'sent' };
  return { text: tr('Needs sending again'), state: 'withdrawn' };
}

export function ClientContractSection({ clientId, record, contractTemplateId, setTemplate, takeOn, api, opened, onChanged }: {
  clientId: string | null;
  /** the client as the window has it now (the live form and billing) */
  record: () => ClientRecord;
  contractTemplateId: string;
  setTemplate: (id: string) => void;
  /** a signing's details onto the client's empty contact fields */
  takeOn: (patch: Partial<ClientDetails>) => void;
  api: ManagerBridge;
  opened: boolean;
  /** a contract uploaded or signed here: the window's Contract colour checked again */
  onChanged?: () => void;
}) {
  const [list, setList] = React.useState<ContractTemplate[] | null>(null);
  const [reqs, setReqs] = React.useState<ClientSignRequest[] | null>(null);
  const [docs, setDocs] = React.useState<ClientDoc[] | null>(null);
  const [busy, setBusy] = React.useState(false);
  const [err, setErr] = React.useState('');
  const [sent, setSent] = React.useState<{ link: string; wa: string } | null>(null);
  const [here, setHere] = React.useState<{ id: string; details: Required<ClientDetails>; title: string } | null>(null);
  const [upload, setUpload] = React.useState<File | null>(null);
  const [seal, setSeal] = React.useState(false);
  const pick = React.useRef<HTMLInputElement>(null);
  const may = canFirmSign();

  // after a change made here (a template uploaded, a contract signed): read again from the server
  const loadTemplates = React.useCallback(() => {
    if (!clientId) return;
    forgetClientContract(clientId);
    listTemplates(undefined, { clientId, kind: 'client' }).then(r => setList(r.templates), () => setList([]));
  }, [clientId]);
  const loadReqs = React.useCallback(() => {
    if (!clientId) return;
    forgetClientContract(clientId);
    clientCall<{ requests: ClientSignRequest[] }>({ action: 'clientList', clientId }).then(r => setReqs(r.requests || []), () => setReqs([]));
    clientCall<{ docs: ClientDoc[] }>({ action: 'clientDocs', clientId }).then(r => setDocs(r.docs || []), () => setDocs([]));
  }, [clientId]);
  // the section opened: the window's own read of the three when it is recent (clientContractData), else a new one
  const first = React.useRef(false);
  React.useEffect(() => {
    if (!opened || !clientId || first.current || (list !== null && reqs !== null)) return;
    first.current = true;
    void clientContractData(clientId).then(d => {
      setList(cur => cur ?? d.templates); setReqs(cur => cur ?? d.reqs); setDocs(cur => cur ?? d.docs);
    });
  }, [opened, clientId, list, reqs]);
  // signed but its PDF not built (the build failed after the signature): built now, once per opening — the server keeps one
  const building = React.useRef(new Set<string>());
  const [failed, setFailed] = React.useState<string[]>([]);
  React.useEffect(() => {
    if (!may) return;
    for (const r of reqs || []) {
      if (r.status !== 'signing' || r.part || building.current.has(r.id)) continue;
      building.current.add(r.id);
      clientCall<{ part: ClientSignRequest['part']; status: ClientSignRequest['status'] }>({ action: 'clientBuild', id: r.id })
        .then(b => {
          setReqs(cur => (cur || []).map(x => (x.id === r.id ? { ...x, part: b.part, status: b.status } : x)));
          setFailed(cur => cur.filter(x => x !== r.id));
          forgetClientContract(clientId!);
          clientCall<{ docs: ClientDoc[] }>({ action: 'clientDocs', clientId }).then(d => setDocs(d.docs || []), () => {});
        }, () => setFailed(cur => [...cur, r.id]));
    }
  }, [reqs, may]); // eslint-disable-line react-hooks/exhaustive-deps
  // a signing's details: the client's empty contact fields filled from them, once
  React.useEffect(() => {
    for (const r of toTakeOn(reqs || [])) {
      const patch = takeOnPatch(record() as Record<string, unknown>, r.clientDetails);
      if (Object.keys(patch).length) takeOn(patch);
      r.appliedAt = new Date().toISOString();
      void clientCall({ action: 'clientApplied', id: r.id }).catch(() => {});
    }
  }, [reqs]); // eslint-disable-line react-hooks/exhaustive-deps

  // a signed contract found here (a link signed meanwhile): the window's Contract colour checked again
  const signedCount = signedLines(docs, reqs).length;
  React.useEffect(() => { if (signedCount) onChanged?.(); }, [signedCount]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!clientId) return <p className="text-sm text-ink-2" data-testid="client-contract" data-state="new">{tr('Save the client first')}</p>;

  const own = (list || []).filter(t => t.clientId === clientId);
  const firm = (list || []).filter(t => !t.clientId);
  const def = defaultFor(list || [], '', 'client') || firm.find(t => t.isDefault) || firm[0] || null;
  const chosen = (list || []).find(t => t.id === contractTemplateId);
  const tpl = chosen || def;
  const latest = latestRequest(reqs || []);
  const status = clientContractStatus(latest, !!latest && failed.includes(latest.id));
  // Try again: the build above once more
  const buildAgain = (id: string) => { building.current.delete(id); setFailed(cur => cur.filter(x => x !== id)); setReqs(cur => (cur ? [...cur] : cur)); };
  const signed = signedLines(docs, reqs);

  const send = async (way: 'remote' | 'person') => {
    if (!tpl || busy) return;
    setBusy(true); setErr('');
    try {
      const rec = record();
      const values = clientContractValues(rec, { profile: await api.firmProfile(), seeBilling: canSeeBilling() });
      const details = detailsOf(rec);
      const r = await clientCall<{ id: string; request: ClientSignRequest; link?: string }>({ action: 'clientSend', clientId, templateId: tpl.id, way,
        values, details, origin: location.origin });
      forgetClientContract(clientId);
      setReqs(cur => [r.request, ...(cur || []).map(x => (x.status === 'sent' ? { ...x, status: 'replaced' as const } : x))]);
      if (way === 'remote' && r.link) {
        setSent({ link: r.link, wa: clientWhatsapp(rec.contactPhone, String(rec.name || ''), r.link,
          tr('You have a contract to sign. Open the link, check your details, read the contract and sign at the bottom.')) });
      } else setHere({ id: r.id, details, title: tpl.name });
    } catch (e: any) { setErr(String(e?.message || e)); }
    finally { setBusy(false); }
  };
  const call = (id: string): ClientSignCall => (action, body) =>
    clientCall({ action: 'client' + action[0].toUpperCase() + action.slice(1), id, ...body }) as any;
  const copy = () => { if (sent) navigator.clipboard?.writeText(sent.link).then(() => api.toast(tr('Link copied!')), () => {}); };
  const openSigned = async (l: SignedLine) => {
    try { window.open(await (await loadFirestoreBackend()).storageUrl(l.path), '_blank', 'noopener'); }
    catch (e: any) { api.toast(tr(String(e?.message || e))); }
  };
  const label = (t: ContractTemplate) => t.name + (t.clientId ? ' · ' + tr('this client only') : '');

  return (
    <div className="grid gap-2.5" data-testid="client-contract" data-state={status.state}>
      <div className="grid min-w-0 gap-1.5">
        <Label>{tr('Contract template')}</Label>
        <Select value={contractTemplateId || DEFAULT} onValueChange={v => setTemplate(v === DEFAULT ? '' : v)}>
          <SelectTrigger id="cContractTemplate" data-testid="client-contract-template"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value={DEFAULT}>{def ? tr('The default: {0}', { 0: def.name }) : tr('The default client template')}</SelectItem>
            {[...own, ...firm].map(t => <SelectItem key={t.id} value={t.id}>{label(t)}</SelectItem>)}
            {contractTemplateId && !chosen && list && <SelectItem value={contractTemplateId}>{tr('A deleted template')}</SelectItem>}
          </SelectContent>
        </Select>
      </div>
      {list && !tpl && <p className="text-[11px] text-warn" data-testid="client-contract-none">{tr('No client contract template yet — add one in Admin → Contract templates (For clients), or a contract for this client only.')}</p>}
      {status.text && <p className="text-sm" data-testid="client-contract-status" data-state={status.state}>{status.text}</p>}
      {status.state === 'stuck' && may && latest && <Button size="sm" className="justify-self-start" data-testid="client-contract-retry" onClick={() => buildAgain(latest.id)}>{tr('Try again')}</Button>}
      {err && <p className="text-sm text-bad" data-testid="client-contract-error">{tr(err)}</p>}
      {may && <>
        {!canSeeBilling() && <p className="text-[11px] text-ink-3" data-testid="client-contract-nobill">{tr('Billing is not filled in: this login does not see client billing.')}</p>}
        <div className="flex flex-wrap gap-2">
          <Button variant="primary" size="sm" data-testid="client-contract-send" disabled={!tpl || busy} onClick={() => send('remote')}>
            {busy ? <IconLoader2 className="size-4 animate-spin" /> : <IconSend className="size-4" />}{tr('Send to sign')}</Button>
          <Button size="sm" data-testid="client-contract-here" disabled={!tpl || busy} onClick={() => send('person')}><IconSignature className="size-4" />{tr('Sign here')}</Button>
        </div>
        {sent && <div className="grid gap-2" data-testid="client-contract-sent">
          <p className="text-sm">{tr('Sent to sign. Send the client this link:')}</p>
          <code className="break-all rounded-[12px] bg-white/[.05] px-3 py-2 text-[11px] text-[var(--blue-text)]" data-testid="client-contract-link">{sent.link}</code>
          <div className="flex flex-wrap gap-2">
            {sent.wa ? <Button asChild variant="primary" size="sm"><a href={sent.wa} target="_blank" rel="noopener noreferrer" data-testid="client-contract-whatsapp"><IconBrandWhatsapp className="size-4" />{tr('Send on WhatsApp')}</a></Button>
              : <span className="text-[11px] text-warn">{tr('No contact phone — add it above to send on WhatsApp.')}</span>}
            <Button size="sm" data-testid="client-contract-copy" onClick={copy}><IconClipboardText className="size-4" />{tr('Copy')}</Button>
          </div>
        </div>}
      </>}
      {signed.length > 0 && <>
        <p className="text-[11px] font-semibold uppercase tracking-wider text-ink-2">{tr('Signed contracts')}</p>
        <PagedList items={signed} render={l => (
          <Plate key={l.id} data-testid="client-contract-signed" data-id={l.id} data-from={l.from} className="mb-1.5" color="var(--ok)" icon={<IconFileCheck />}
            title={l.name} sub={tr('Signed {0}', { 0: l.signDate || dateText(l.signedAt) })} onOpen={() => void openSigned(l)} />
        )} />
      </>}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" data-testid="client-contract-download" onClick={() => void downloadClientContract(clientId, api.toast)}><IconFileDownload className="size-4" />{tr('Download contract')}</Button>
        {/* a template is uploaded only by the firm's admin or the super-admin (contracts.run → save) */}
        {isFirmAdminSession() && <>
          <input ref={pick} type="file" accept={TEMPLATE_ACCEPT} className="hidden" data-testid="client-contract-file"
            onChange={e => { const f = e.target.files?.[0]; e.target.value = ''; if (f) setUpload(f); }} />
          <Button size="sm" data-testid="client-contract-upload" onClick={() => pick.current?.click()}><IconUpload className="size-4" />{tr('A contract for this client only')}</Button>
        </>}
        {may && <Button size="sm" data-testid="client-contract-seal" onClick={() => setSeal(true)}><IconRubberStamp className="size-4" />{tr("Firm's signature and stamp")}</Button>}
      </div>
      {seal && <FirmSealWindow toast={api.toast} onClose={() => setSeal(false)} />}
      {upload && <UploadWindow file={upload} categories={[]} api={{ toast: api.toast }} clientId={clientId} kind="client"
        onClose={() => setUpload(null)} onSaved={t => { setUpload(null); setTemplate(t.id); loadTemplates(); onChanged?.(); }} />}
      {here && <Window open wide onOpenChange={o => { if (!o) { setHere(null); loadReqs(); } }} title={tr('Contract to sign')} description={String(record().name || '')}>
        <div className="px-1 pb-2" data-testid="client-contract-here-window">
          <ClientSignFlow call={call(here.id)} details={here.details} title={here.title}
            onSigned={() => { api.toast(tr('Signed — the contract is saved on the client')); setHere(null); loadReqs(); onChanged?.(); }} />
        </div>
      </Window>}
    </div>
  );
}
