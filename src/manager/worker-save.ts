// saveWorker() (docs/workers.md → Saving), moved from the page with the worker
// window (stage 6c-2). The window saves itself when it is closed by a tap
// outside (auto): an edit with nothing changed just closes; an empty name
// closes without saving (an edit says so, a new worker is not created). It
// reads the form, guards against a second record for the same document
// number, then updates the worker or adds the new one, and stores what a scan
// of this session or the signature pad gave it (the pages and the signature)
// while the window shows the progress. No Form 101 is stored: it is built on
// request from the record and those files (documents plan N4). The page's data
// and uploads come through the bridge.
import { tr } from '@/lib/i18n';
import type { Child, DayShift, ManagerBridge, WorkerRecord } from './bridge';
import { commonFields, docIdKey, keepStoredDocId, mergeIntoDuplicate, sameFields, workerDocId, type WorkerForm } from './worker';

export type EditorState = { values: WorkerForm; clientIds: string[]; children: Child[]; roster: DayShift[] | null; sig: string | null };

export async function saveWorker(api: ManagerBridge, o: {
  w: WorkerRecord; editId: string | null; docType: string; state: EditorState; auto: boolean;
  focusName: () => void; progress: (label: string, pct: number) => void;
}): Promise<void> {
  const { values, sig } = o.state;
  let editId = o.editId;
  // Every way out of the window also drops the rescan marker: a marker left behind would make a later
  // plain edit of that worker store whatever scan is then in memory (another worker's) on it.
  const close = () => { api.setRescanned(null); api.closeModal('workerOverlay'); };
  const name = (String(values.docGiven || '').trim() + ' ' + String(values.docSurname || '').trim()).trim();
  if (!name) {
    if (o.auto) {
      if (editId !== null) api.toast(tr('The name is empty — the changes were not saved'));
      close();
      return;
    }
    o.focusName();
    return;
  }
  const prev0 = editId !== null ? api.record(editId) : null;
  let fields = commonFields(values, {
    // Status is set on the worker card, not in this form; a new worker keeps the colour the page picked for it.
    status: prev0 ? prev0.status || 'active' : 'active',
    colorIdx: prev0 ? prev0.colorIdx || 0 : o.w.colorIdx || 0,
    children: o.state.children, clientIds: o.state.clientIds, docType: o.docType,
    roster: o.state.roster, prevSchedule: prev0 ? prev0.schedule || null : null,
  });
  const docId = String(fields.docId || '');
  // The HR field (owner / super-admin only): undefined keeps the worker's HR.
  let hrPicked = document.getElementById('wHrId') ? values.hrId || null : undefined;
  const hr = api.isHr();

  if (editId === null && docId) {
    const dup = api.findByDocId(docId);
    // An own-workers HR has only its own workers here: the server checks the whole firm (yes / no only).
    if (!dup && hr) {
      try { if (await api.docExistsInFirm(docId)) { alert(tr('A worker with this document number already exists in the firm.')); return; } } catch { /* offline: go on */ }
    }
    if (dup) {
      if (!confirm(tr('A worker with this document number already exists: {0}.\nOK — update that worker with the data entered here.\nCancel — go back and edit.', { 0: dup.name || '?' }))) return;
      fields = mergeIntoDuplicate(fields, dup.clientIds, { scanned: api.liveScan() });
      editId = dup.id;
      // No HR picked in the form: the existing worker keeps its HR.
      if (!values.hrId) hrPicked = undefined;
      // A live scan in this session → its pages are stored on that worker.
      if (api.liveScan()) api.setRescanned(dup.id);
    }
  }
  // An edited number is checked for every login: another worker of the firm with it → not saved.
  if (editId !== null && docId) {
    const cur = api.record(editId);
    if (cur && docIdKey(docId) !== docIdKey(workerDocId(cur))) {
      if (api.findByDocId(docId, editId)) { alert(tr('A worker with this document number already exists in the firm.')); return; }
      // An own-workers HR has only its own workers here: the server checks the whole firm (yes / no only).
      if (hr) {
        try { if (await api.docExistsInFirm(docId, editId)) { alert(tr('A worker with this document number already exists in the firm.')); return; } } catch { /* offline: go on */ }
      }
    }
  }

  if (editId !== null) {
    const prev = api.record(editId);
    if (!prev) { close(); return; }
    // A number only re-formatted by the save (an older 8-digit ID) is written as it was stored.
    fields = keepStoredDocId(fields, prev);
    // The type being saved (a rescan may have found a passport for a worker added as an Israeli ID).
    const isId = (fields.docType || prev.docType || 'israeli_id') !== 'passport';
    // Closed with nothing changed: nothing to save.
    if (o.auto && sameFields(fields, prev) && !sig && (hrPicked === undefined || (prev.hrId || null) === hrPicked) && api.rescannedId() !== prev.id) { close(); return; }
    api.commitEdit(editId, fields, hrPicked);
    api.toast(tr('{0} updated!', { 0: name }));
    // A fresh rescan of this worker in this session: its new pages (and a signature drawn) are stored.
    const justRescanned = api.rescannedId() === editId;
    api.setRescanned(null);
    if (justRescanned) {
      api.sendScanDocument(editId, fields); // the scan with what the user saved, for the field reader model (H8a)
      await api.uploadForm101(isId, editId, sig ?? undefined);
      close();
      return;
    }
    close();
    // Otherwise only a signature drawn is stored (never the scan in memory: it could be another worker's). A worker
    // with signed documents keeps its signing's signature — a change waits for a new signing (docs/contracts.md).
    if (sig && !prev.signedAt) {
      api.saveSignature(editId, sig).then(ok => { if (!ok) api.toast(tr("Saving {0}'s signature failed", { 0: name })); });
    }
    return;
  }

  // A new worker: its token and createdAt (the Form 101 signature date), saved at once; the window
  // stays open with the progress until its scan's pages and the signature are stored.
  const rec: WorkerRecord = { id: api.newId(), ...fields, token: api.genToken(), createdAt: new Date().toISOString() } as WorkerRecord;
  api.addRecord(rec, hrPicked);
  if (api.liveScan()) api.sendScanDocument(rec.id, fields); // the scan with what the user saved, for the field reader model (H8a)
  api.toast(tr('{0} added!', { 0: name }));
  await api.uploadForm101(rec.docType !== 'passport', rec.id, sig);
  close();
}
