// The manager page's own script, part "form101": what a scan leaves on the worker — its pages and the signature
// (data/pages.ts) — and the scan's contract pages saved to the worker's documents. No Form 101 is stored (documents
// plan N4): its preview and Download data are built on request by worker_docs (logic/workerdocs.ts) from the
// worker record, the stored pages and the signature; the signed one is built and stored by the server at signing.
// Split from part "scan" (React migration 8f). Its top-level functions stay reachable under their old global names
// through the window accessors below (the other parts and the browser tests use them).
import { tr } from '../logic/i18n';
import { DOC_STORE } from '../logic/workers';
import { uploadWorkerFile } from '../data/api';
import { applySavedPages, hasPageFiles, loadStoredAssets, saveScanPages, type Keep } from '../data/pages';
import { reportError } from '../data/telemetry';
import { autoSave } from '../data/store';
import { renderWorkerUploadProgress } from './worker-window';
import { render } from './render';
import { renderWorkersPage } from './workers';
import { imagesToPdf } from '../../scan/pdf';
import { visaDateIso } from '../../scan-process/visa';
import { showToast } from '../toast';
import { bridge } from '../bridge';
Object.defineProperties(window, {
  // @ts-ignore — reassigned from outside (a wrapper or a test's stub)
  "autoUploadWithRetry": {get: () => autoUploadWithRetry, set: (v: any) => { autoUploadWithRetry = v; }, configurable: true},
  "storeWorkerSignature": {get: () => storeWorkerSignature, configurable: true},
});

// The contract pages of a scan, saved to the worker's documents as one PDF of type
// "contract" (docs/scan-plan.md → Contracts in the scan): after the worker is saved,
// with one retry; its end date is not read — set by hand when wanted. A failure
// also marks the worker (contractUploadFailed: the red "Contract not saved"
// notice on the plate and card) until a contract document is added.
async function saveScanContract(w?: any,pages?: any[]){
  try{
    const pdf=await imagesToPdf(pages!.map((p?: any)=>({b64:p.b64,mediaType:p.mediaType})));
    const fileName='Contract '+(w.name||'').trim()+'.pdf';
    const send=()=>uploadWorkerFile({action:'saveWorkerFile',workerId:w.id,fileBase64:pdf,fileName,mimeType:'application/pdf'},()=>{});
    let r=await send().catch(()=>null);
    if(!r||!r.ok) r=await send().catch(()=>null);
    if(!r||!r.ok) throw new Error((r&&r.error)||'network error');
    const doc={id:'d'+Date.now().toString(36)+Math.random().toString(36).slice(2,6),type:'contract',name:fileName,fileId:r.id,mediaType:'application/pdf',uploadedAt:new Date().toISOString(),expiry:''};
    bridge().addDocs(w.id,[doc]); // clears contractUploadFailed
    showToast(tr('The contract ({0} pages) was added to the documents of {1}',{0:pages!.length,1:w.name||''}));
  }catch(e: any){
    showToast(tr('The contract could not be saved: {0} — add it from Add document',{0:(e&&e.message)||String(e)}),5000);
    reportError('saveScanContract: '+((e&&e.message)||e),'saveScanContract','');
    const live=workers.find((x?: any)=>x.id===w.id);
    if(live){ live.contractUploadFailed=true; autoSave(); render(); renderWorkersPage(); }
  }
}

// The visa pages of a scan (docs/scan.md → Visas), saved to the worker's documents as one PDF of type "visa"
// whose expiry is the visa's valid-until date (YYYY-MM-DD) — the documents' reminders (WORKER_DOC_WARN_DAYS) then
// warn before it ends, and a newer visa replaces the older one's warning; one that says it is not a work permit
// carries workAllowed: false. After the worker is saved, with one retry,
// like the contract. Nothing of the visa goes into the worker record. A failure is a toast and an Admin → Errors
// entry and marks the worker (visaUploadFailed: the red "Visa not saved" notice, action Add document) until a visa
// document is added.
async function saveScanVisa(w?: any,pages?: any[]){
  try{
    const visa=(pages!.find((p?: any)=>p&&p.visa&&typeof p.visa==='object')||{}).visa||{};
    const pdf=await imagesToPdf(pages!.map((p?: any)=>({b64:p.b64,mediaType:p.mediaType})));
    const fileName='Visa '+(w.name||'').trim()+'.pdf';
    const send=()=>uploadWorkerFile({action:'saveWorkerFile',workerId:w.id,fileBase64:pdf,fileName,mimeType:'application/pdf'},()=>{});
    let r=await send().catch(()=>null);
    if(!r||!r.ok) r=await send().catch(()=>null);
    if(!r||!r.ok) throw new Error((r&&r.error)||'network error');
    const expiry=visaDateIso(visa.validUntil);
    const doc: any={id:'d'+Date.now().toString(36)+Math.random().toString(36).slice(2,6),type:'visa',name:fileName,fileId:r.id,mediaType:'application/pdf',uploadedAt:new Date().toISOString(),expiry};
    // a document that says it is not a work permit (the paper temporary licence): kept on the document, not the worker
    if(visa.workAllowed===false) doc.workAllowed=false;
    bridge().addDocs(w.id,[doc]); // clears visaUploadFailed
    showToast(expiry?tr('The visa (valid until {0}) was added to the documents of {1}',{0:String(visa.validUntil),1:w.name||''})
      :tr('The visa was added to the documents of {0} — its end date was not read, set it by hand',{0:w.name||''}));
  }catch(e: any){
    showToast(tr('The visa could not be saved: {0} — add it from Add document',{0:(e&&e.message)||String(e)}),5000);
    reportError('saveScanVisa: '+((e&&e.message)||e),'saveScanVisa','');
    const live=workers.find((x?: any)=>x.id===w.id);
    if(live){ live.visaUploadFailed=true; autoSave(); render(); renderWorkersPage(); }
  }
}

// The signature for Form 101 is drawn in the worker window (the shared
// SignaturePad, src/manager/WorkerEditor.tsx); its save hands the PNG over in
// window.__wCapturedSigPng before the upload, and aiFillForm101 reads it here.
function getSignaturePng(){ return window.__wCapturedSigPng ?? null; }

// A worker still on the old sidecar (one JSON with the pictures inside): what a save keeps of it is read back first,
// so it is split into pages instead of lost (the save deletes the sidecar). null: it could not be read.
async function legacyParts(w?: any){
  if(!(w&&w.assetsFileId&&!hasPageFiles(w))) return {front:null, others:[], sigPng:null} as any;
  const old=await loadStoredAssets(w).catch(()=>null);
  if(!old) return null;
  return {front:old.scanB64?{b64:old.scanB64,mediaType:old.scanMediaType||'image/jpeg'}:null, others:old.extraPages||[], sigPng:old.sigPng||null};
}

// Saves what a scan gives a worker — a new worker or a worker rescanned in this session: the scan image
// (window.__aiScanImage), the extra pages (window.__aiPacketOtherPages) and the signature drawn in the worker window
// (window.__wCapturedSigPng), read into locals before the first await and cleared at the end; the worker window shows
// the upload progress. A part the scan did not bring (no extra pages, no signature) is kept as stored. Nothing is
// built: the Form 101 is built on request from the worker record and these files (documents plan N4). The scan's
// contract pages go to the worker's documents (saveScanContract), its visa pages as the worker's visa (saveScanVisa).
// → true when saved (or nothing new to save).
async function aiFillForm101(isId?: any,workerId?: any){
  const liveSig=getSignaturePng();
  const liveOthers: any[]=Array.isArray(window.__aiPacketOtherPages)?window.__aiPacketOtherPages:[];
  const liveScan=window.__aiScanImage;
  const rescanId=window.__aiRescanWorkerId;
  const targetWorker=(workerId||rescanId)?workers.find((x?: any)=>x.id===(workerId||rescanId)):null;
  // The worker as the list holds it now: a merged save (or an HR's live list) may replace every
  // worker object while this awaits the server, so each write after an await goes to the live one.
  const liveWorker=()=>targetWorker?(workers.find((x?: any)=>x.id===targetWorker.id)||targetWorker):null;
  try{
    if(!targetWorker) return true;
    // The document type of the scan (the worker window's save passes the type it saved).
    liveWorker().docType=isId?'israeli_id':'passport';
    // The contract pages of this scan go to the worker's documents as one PDF (saveScanContract), not to its pages.
    const contractPages=liveOthers.filter((p?: any)=>p&&p.contract);
    // The visa pages of this scan: the worker's visa document (saveScanVisa), not their pages.
    const visaPages=liveOthers.filter((p?: any)=>p&&p.visa);
    let others=liveOthers.filter((p?: any)=>p&&!p.contract&&!p.visa);
    let front=liveScan?{b64:liveScan.b64,mediaType:liveScan.mediaType,kind:(liveScan as any).kind}:null;
    let sigPng=liveSig;
    let w=liveWorker();
    if(front||others.length||sigPng){
      // A rescan that recaptured only the main page keeps the extra pages (ספח…) and the signature already stored.
      const keep: Keep={front:!front, others:!others.length, sig:!sigPng};
      const old=await legacyParts(w);
      if(!old) throw new Error('The stored pages could not be read');
      if(!front) front=old.front;
      if(!others.length) others=old.others;
      if(!sigPng) sigPng=old.sigPng;
      const label=tr('Uploading to {0}, please do not close…',{0:DOC_STORE});
      renderWorkerUploadProgress(label,20);
      const saved=await saveScanPages(w,{front,others,sigPng:sigPng||null},keep,
        (loaded?: any,total?: any)=>renderWorkerUploadProgress(label,20+Math.round((total>0?loaded/total:0)*70)));
      if(!saved) throw new Error('upload failed');
      renderWorkerUploadProgress(tr('Uploaded successfully'),100);
      w=liveWorker();
      applySavedPages(w,saved);
      render(); if(typeof renderWorkersPage==='function') renderWorkersPage(); autoSave();
      showToast(tr('Documents of {0} saved to {1}',{0:(w.name||''),1:(DOC_STORE)}));
    }
    // The rescan target is cleared only by the save it was for.
    if(window.__aiRescanWorkerId===rescanId) window.__aiRescanWorkerId=null;
    if(contractPages.length) void saveScanContract(w,contractPages);
    if(visaPages.length) void saveScanVisa(w||liveWorker(),visaPages);
    return true;
  }catch(err: any){
    console.error(err);
    showToast(tr('Failed: {0}',{0:(err&&err.message||'')}));
    return false;
  }
  finally{
    window.__aiPacketOtherPages=[]; window.__wCapturedSigPng=undefined;
  }
}

// Saving right after a worker is created from a scan runs unattended — nobody is watching for the failure toast — so
// it gets one retry on failure (a transient network hiccup on a mobile connection) before leaving the worker without
// its pages, which its notices then show as missing ("document scan" — Upload rescans it).
async function autoUploadWithRetry(isId?: any,workerId?: any){
  // aiFillForm101's finally clears the extra pages and the captured
  // signature — the retry gets them back so it saves the same parts.
  const keep={pages:window.__aiPacketOtherPages, sig:window.__wCapturedSigPng};
  let ok=await aiFillForm101(isId,workerId);
  if(!ok){
    await new Promise((r?: any)=>setTimeout(r,1500));
    window.__aiPacketOtherPages=keep.pages; window.__wCapturedSigPng=keep.sig;
    ok=await aiFillForm101(isId,workerId);
  }
  return ok;
}

// A signature drawn in the worker window of a worker not rescanned now: stored alone (signature/), its pages kept as
// they are — never the live scan's globals, which may belong to another worker being scanned. A worker still on the
// old sidecar has its pictures split into pages then. A worker with signed documents keeps its signing's signature:
// a change waits for a new signing. → true when saved.
async function storeWorkerSignature(workerId?: any, sigPng?: any){
  const w0=workers.find((x?: any)=>x.id===workerId);
  if(!w0||!sigPng) return false;
  if(w0.signedAt) return true;
  try{
    const old=await legacyParts(w0);
    if(!old) return false;
    const saved=await saveScanPages(w0,{front:old.front,others:old.others,sigPng},{front:true,others:true});
    if(!saved) return false;
    const w=workers.find((x?: any)=>x.id===workerId)||w0;
    applySavedPages(w,saved);
    render(); if(typeof renderWorkersPage==='function') renderWorkersPage(); autoSave();
    return true;
  }catch(e: any){ return false; }
}
