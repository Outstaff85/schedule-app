// The manager page's own script, part "scan": the scan's entry points (the scanner, its reading into the worker window); Form 101's build and upload are part "form101".
// One of the modules of src/manager/page/ (React migration stage 8c-3; the
// former inline script of schedule-manager.html, split by section, the same
// code in the same order — page/entry.ts imports them in that order), typed
// (strict TypeScript; loose records are `any`). Its top-level functions and variables stay
// reachable under their old global names through the window accessors below
// (the markup's onclick handlers, the React bridge, the
// other parts and the browser tests use them).
import { SCAN_WARM_URLS, warmCloudFunctions } from '../logic/functions';
import { tr } from '../logic/i18n';
import { workerDocId } from '../logic/workers';
import { openScanner } from '../../scan/open';
import type { ScannedPage } from '../../scan/Scanner';
import { cancelRead, readScan, resetScan, sessionPages } from '../../scan-process/session';
import { workerFields } from '../../scan-process/worker';
import { passKey, visaWorkerFields } from '../../scan-process/visa';
import { showToast } from '../toast';
Object.defineProperties(window, {
  "openWorkerModalFromScan": {get: () => openWorkerModalFromScan, configurable: true},
  "startNewScan": {get: () => startNewScan, configurable: true},
});

// --- Upload preparation (shared by every file upload) -------------------------
// downscaleForUpload(), fileToUploadPages(), filesToUploadPages(),
// fileForStorage(), _loadPdfJs() are src/manager/logic/uploads.ts (CLAUDE.md →
// Uploads).

// New-scan entry point (the "Scan passport" button).
// The Cloud Function warm-up (warmCloudFunctions, SCAN_WARM_URLS, __fnWarm) and
// the functions' URLs are src/manager/logic/functions.ts.
async function startNewScan(){
  warmCloudFunctions(SCAN_WARM_URLS());
  window.__aiRescanWorkerId=null;
  window.__wDraft=null;
  await openNewScan();
}
// The scanner (src/scan/, docs/scan.md → The scan window): the camera with the
// live frame and the device's photos / PDFs; the server cuts every document
// flat and upright. On Done the scan process (src/scan-process/, docs/scan.md →
// Reading) reads its pages in the same window, then the worker window opens
// with what was read. sameSession ("Scan again" from the worker window): the
// scanner starts with this session's pages, and only the changed ones are read.
export async function openNewScan(sameSession?: boolean){
  const initial: ScannedPage[]=sameSession?sessionPages().map(p=>({b64:p.b64,mediaType:p.mediaType,turn:0,blurry:false,kind:(p.kind||undefined) as any})):[];
  if(!sameSession) resetScan();
  let found: any=null;
  const pages=await openScanner({initial,workerId:window.__aiRescanWorkerId||undefined,read:async(list,progress)=>{
    // a page whose kind came from the scanner was also turned by it: only a page with no face and no kind is turned here
    found=await readScan(list.map(p=>({b64:p.b64,mediaType:p.mediaType,kind:p.kind||null,upright:p.turn>=0||!!p.kind,...(p.mrz?{mrz:p.mrz}:{}),...(p.he?{he:p.he}:{})})),progress);
    // a visa alone is enough too (docs/scan.md → Visas): a rescan of a worker adds it to their documents
    return found?null:tr('No ID card, passport or visa was found in the pages — add a photo of one');
  }});
  // closed without Done: a read still in work must not leave its pages for the next worker (a Scan again keeps
  // the scan already in the worker window; a new scan has nothing of its own to keep)
  if(!pages||!found){ if(sameSession) cancelRead(); else resetScan(); return; }
  openWorkerModalFromScan(found.record,found.reads,found.visa);
}
// The scan's record into the worker window (scan-process/worker.ts gives the
// fields). A rescan of an existing worker (window.__aiRescanWorkerId, set by
// the worker window) reopens THAT worker with the scan's
// values over their record; a new scan whose document number matches an
// existing worker is that worker scanned again (no duplicate record, their
// stored Form 101 replaced); otherwise a new worker. The pages stay in
// window.__aiScanImage / __aiPacketOtherPages for the save's Form 101.
// visa: the scan's visa (docs/scan.md → Visas) — with no ID card or passport (p null) the scan is the visa alone:
// a rescan opens that worker unchanged but for the visa's names, birth date, sex and expiry where theirs are empty; a
// new scan finds the worker by the visa's passport number (letters and digits), else opens a new one from the visa
// (a visa is an identity document too — owner, 2026-12-17). Its passport number is checked against the
// worker's (visaWorkerFields): a different one frames the document number "check", with a toast; a document that
// says it is not a work permit (workAllowed false) is said in the toast too. The visa itself
// is saved as the worker's document on the save (form101.ts saveScanVisa).
export function openWorkerModalFromScan(p?: any,reads?: any[],visa?: any){
  if(!p&&!visa){ showToast(tr('The scan could not be read')); return; }
  const ocrFields: any=p?workerFields(p,reads||[]):{};
  let rescanId=window.__aiRescanWorkerId;
  window.__aiRescanWorkerId=null;
  const vKey=visa?passKey(visa.passportNo):'';
  // a passport's number is matched as letters and digits (a worker made from a visa keeps it as the visa prints it,
  // "4628/90479"; the passport's zone gives "462890479")
  const pKey=ocrFields.docType==='passport'?passKey(ocrFields.docId):'';
  if(!rescanId&&(ocrFields.docId||vKey)){
    const dup=ocrFields.docId?workers.find((w?: any)=>workerDocId(w)===ocrFields.docId||(!!pKey&&w.docType==='passport'&&passKey(workerDocId(w))===pKey))
      :workers.find((w?: any)=>w.docType==='passport'&&passKey(workerDocId(w))===vKey);
    if(dup){ rescanId=dup.id; showToast(tr('Existing worker found ({0}) — updating their record',{0:dup.name||ocrFields.docId||vKey}),4000); }
  }
  const open=(base: any)=>{
    const cur={...base,...ocrFields};
    // a visa alone (no ID card or passport): its valid-until date is the document's expiry where the worker has none
    const v=visaWorkerFields(cur,visa||null,!p);
    // the window's own number (the draft of a rescan started from it) is the one the visa is checked against: kept
    // out of the draft, so its "check" frame stays (a draft value drops a field's frame)
    const draft: any=window.__wDraft;
    if(v.mismatch&&draft&&draft.vals&&passKey(draft.vals.docId)===passKey(cur.docId)) delete draft.vals.docId;
    showWorkerModal({...cur,...v.fields});
    applyWorkerDraft(); // a rescan started from the open window
    // the mismatch first (it asks for a check), then a document that is no work permit — each its own toast
    const notes: string[]=[];
    if(v.mismatch) notes.push(tr("The visa's passport number ({0}) is not the worker's passport ({1}) — check it",{0:v.mismatch.visa,1:v.mismatch.worker}));
    if(v.notWorkPermit) notes.push(tr('This document is not a work permit'));
    if(notes.length) showToast(notes.join(' · '),6000);
    void autoFindMissingScanFields();
  };
  if(rescanId){
    const idx=workers.findIndex((w?: any)=>w.id===rescanId);
    if(idx>=0){
      editingWorkerId=rescanId;
      // read by saveWorker(): this edit started from a fresh scan (upload its pages), not a plain edit
      window.__aiRescannedWorkerId=rescanId;
      open(workers[idx]);
      return;
    }
  }
  editingWorkerId=null;
  open(blankWorkerDefaults());
}
