"""One signature for Form 101 and the contract (docs/contracts.md → Signing, D3).

A manager sends a worker the documents to sign (`send`): the contract template is frozen
for this send (its current version's own file and that file's sha256 — no copy, documents plan N3), with the values of its marks, Form 101's
values and the signing date — the day of signing unless a login with the right "Set the
signing date" fixed it. The worker signs in their own page (the punch link's token) or on
the manager's phone: both documents are shown filled (`view`), one signature is kept with
the server's time (`sign`), and the two signed PDFs are built at once, one call each
(`build`, which = form101 / contract) — the function keeps no state per request. They are
stored under the worker and never built again; the server puts them on the worker record (`apply_signed`, at the build
that completes the signing; one whose apply failed is put on by the next `list`, `apply_pending`), and the manager app
reads the record back (`readBackSigned`).

Nothing reaches a signature that cannot become a document: `send` builds both documents strictly and throws the result
away (not_ready), `view` shows only a strict build, and `sign` builds them once more with the signature before keeping
it. `sign` freezes what was signed (`frozen`: today, the page list with each page's hash, the signer's language and the
builder version), and every later build uses only that: the pages never change under a signature, a rescan included. If a build still fails after the signature, the request
stays `signing` with `buildErrors`; `build` can be tried again from what was frozen, and when that cannot be built the way
out is the manager's Withdraw and a new send, which the worker views and signs again. Withdraw deletes nothing: the
signature and any part already built stay stored and on the request. Every status moves through moves.move, so a
Withdraw, a replacing send or a second signature at the same moment cannot be overwritten.

tenants/<t>/signRequests/<id>: workerId, hrId, status (sent → signing → signed; replaced,
withdrawn), frozen {today, pages, visa (from b5: the worker's current visa document, each file with its hash), workerName, lang, builder}, buildErrors {form101, contract: text | None}, way, templateId / templateName / templateVersion / templatePath (the template version's own
file, tenants/<t>/contracts/<id>/v<n>.pdf — documents plan N3; a send made before it has its own copy,
workers/<w>/sign/<id>/contract-template.pdf, read as stored) / templateSha256 (that file's hash, checked at every
build; none on an older send) / templateDocxPath / templateDocxSha256 (a Word template's version: its .docx, filled in
Word at every build, its hash checked; absent for a PDF template and an older send) / placed, values, form101, signDate (fixed, or None = the day of signing), seal
{signature, stamp: the firm's pictures frozen at the send (seal.py) | None, everyPage: the
template's tick} (a send made before it has none and draws no seal), sentAt, sentBy,
signedAt (server time), sigPath, parts {form101, contract: {path, name, size}}.
No client reads or writes it (firestore.rules grant nothing); a firm sees only its own.
"""

import base64
import datetime
import hashlib
import io
import json
import logging
import re
import time
import uuid

try:
    from google.cloud.firestore import DELETE_FIELD
except Exception:  # pragma: no cover - the functions' image always has it
    DELETE_FIELD = None

import builders
import contracts
from moves import move, create
import seal as seal_mod

_log = logging.getLogger(__name__)

PAY_MARKS = contracts.PAY_MARKS
MANAGER_ROLES = ("superadmin", "tenant_admin", "staff", "hr")
ADMIN_ROLES = ("superadmin", "tenant_admin")
WHICH = ("form101", "contract")
MAX_SIG = 400 * 1024
STUCK_AFTER_S = 10 * 60  # a `signing` with no error recorded counts as stuck after this: a build still running is over by then

E_NO_FIRM = "No firm"
E_NO_RIGHT = "No rights to workers"
E_DATE = "Only a login with the right \"Set the signing date\" sets the signing date — send it again without a date"
E_PAY = "This login may not see pay — the contract has pay marks; send it from a login that sees pay"
E_PAY_VIEW = "This login may not see pay — the contract has pay in it"
E_NO_WORKER = "Worker not found"
E_NO_TEMPLATE = "Template not found"
E_NO_REQUEST = "Nothing to sign"
E_SIGNED = "Already signed"
E_SIG = "No signature"
E_LINK = "Unknown worker link"
E_CLIENT_TEMPLATE = "This template is for clients"
E_PAGE_DAMAGED = "A scanned page is damaged: it must be scanned again, then the documents sent again"
E_CONTRACT_BROKEN = "The contract could not be filled: check its template, then send the documents again"
E_NOT_BUILT = "The signed documents could not be built: withdraw them and send the documents again"
E_STILL_SAVING = "The documents are still being saved: try again in a few minutes"
E_CONVERT_BUSY = contracts.E_CONVERT_BUSY


def today_il():
    """Today in Israel, DD/MM/YYYY."""
    try:
        from zoneinfo import ZoneInfo
        now = datetime.datetime.now(ZoneInfo("Asia/Jerusalem"))
    except Exception:
        now = datetime.datetime.utcnow() + datetime.timedelta(hours=3)
    return now.strftime("%d/%m/%Y")


def _now_iso():
    return time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime())


def _date(s):
    """A DD/MM/YYYY date, or '' when it is not one."""
    m = re.match(r"^\s*(\d{1,2})/(\d{1,2})/(\d{4})\s*$", str(s or ""))
    if not m:
        return ""
    d, mo, y = int(m.group(1)), int(m.group(2)), int(m.group(3))
    try:
        datetime.date(y, mo, d)
    except ValueError:
        return ""
    return f"{d:02d}/{mo:02d}/{y}"


def rights_of(claims):
    rt = claims.get("rt")
    return set(rt) if isinstance(rt, list) else set()


def _drop_frozen_seal(bucket, seal):
    """A send refused after the firm's signature and stamp were frozen for it: those copies go (best effort)."""
    for k in ("signature", "stamp"):
        p = (seal or {}).get(k)
        if p:
            try:
                b = bucket.blob(p)
                if b.exists():
                    b.delete()
            except Exception:
                pass


def may_see_pay(claims):
    """The owner and the super-admin; a staff login with Accounting or Edit pay; an HR with See workers' pay."""
    role, rt = claims.get("role"), rights_of(claims)
    if role in ADMIN_ROLES:
        return True
    if role == "staff":
        return "accounting" in rt or "editPay" in rt
    return role == "hr" and "seePay" in rt


def may_see_billing(claims):
    """Sees what clients pay (a client contract's billing marks): the owner and the super-admin; a staff login with
    Accounting — an HR never (it never gets Accounting). canSeeBilling in src/manager/logic/access.ts is the same rule."""
    role = claims.get("role")
    return role in ADMIN_ROLES or (role == "staff" and "accounting" in rights_of(claims))


def may_set_date(claims):
    return claims.get("role") in ADMIN_ROLES or "setSignDate" in rights_of(claims)


def may_edit_workers(claims):
    role, rt = claims.get("role"), rights_of(claims)
    return role in ADMIN_ROLES or (role in ("staff", "hr") and "workers" in rt and "editWorkers" in rt)


def find_worker(db, token):
    """(tenant id, worker id, worker dict) for a punch-link token, or (None, None, None)."""
    from google.cloud.firestore_v1.base_query import FieldFilter
    token = str(token or "").strip()
    if not token or len(token) > 200:
        return None, None, None
    hits = list(db.collection_group("workers").where(filter=FieldFilter("token", "==", token)).limit(2).stream())
    if len(hits) != 1:
        return None, None, None
    s = hits[0]
    return s.reference.parent.parent.id, s.id, s.to_dict() or {}


def _clean_values(values):
    out = {}
    for k, v in (values or {}).items() if isinstance(values, dict) else []:
        if k in contracts.MARKS and k not in ("signature", "sign_date", "today") + contracts.SEAL_MARKS:
            out[k] = re.sub(r"[\u0000-\u001f]", " ", str(v if v is not None else ""))[:300]
    return out


def _clean_form101(p):
    if not isinstance(p, dict):
        return {}
    out = {k: v for k, v in p.items() if k not in ("signaturePngBase64", "extraPages", "signDate", "taxYear", "sheetLang", "builder")}
    import json
    return out if len(json.dumps(out, default=str)) < 30000 else {}


class MissingPage(ValueError):
    """Strict: a page the worker's record lists is not in Storage, or not the page that was signed."""


class TemplateBroken(ValueError):
    """The contract template itself cannot be filled (never a Storage that did not answer)."""


def _sha(data):
    return hashlib.sha256(data).hexdigest()


def _caption(i):
    return "Document scan" if i == 0 else "Document"


def _sidecar_pages(raw):
    """The pages of an old sidecar (no kinds)."""
    d = json.loads(raw.decode("utf-8"))
    out = []
    if d.get("scanB64"):
        out.append({"b64": d["scanB64"], "mediaType": d.get("scanMediaType") or "image/jpeg", "caption": _caption(0)})
    for x in d.get("extraPages") or []:
        if x and x.get("b64"):
            out.append({"b64": x["b64"], "mediaType": x.get("mediaType") or "image/jpeg", "caption": _caption(1)})
    return out


PAGE_READERS = 8  # a signing's pages read at once


def _download(bucket, path):
    """One file's bytes, or None when it is not there (NotFound): one request, no exists() first."""
    from google.api_core.exceptions import NotFound
    try:
        return bucket.blob(path).download_as_bytes()
    except NotFound:
        return None


def fetch(bucket, paths, cache=None):
    """{path: bytes or None} for these Storage paths, read in parallel (PAGE_READERS at once), each with one request.
    cache (a dict, when given): the bytes already read in this call — a path in it is not read again, and what is read
    goes into it (the signature's gate reads the pages it freezes, then builds both documents from those same files).
    Any error but a file not there goes up as it is."""
    want = [p for p in dict.fromkeys(str(x or "") for x in paths) if p]
    out = {p: cache[p] for p in want if cache is not None and p in cache}
    todo = [p for p in want if p not in out]
    if len(todo) == 1:
        out[todo[0]] = _download(bucket, todo[0])
    elif todo:
        import concurrent.futures
        with concurrent.futures.ThreadPoolExecutor(max_workers=min(PAGE_READERS, len(todo))) as pool:
            out.update(zip(todo, pool.map(lambda p: _download(bucket, p), todo)))
    if cache is not None:
        cache.update({p: d for p, d in out.items() if d is not None})
    return out


def read_pages(bucket, worker, strict=False, cache=None):
    """The worker's scanned pages for Form 101 (docs/contracts.md → Scanned pages), the ID card or passport first, each with
    its kind → (pages, what freezes them: refs). The old sidecar (no kinds) for a worker not split yet, or, strict, one
    whose listed pages are not all there; strict: a listed page with neither raises MissingPage. The pages are read at
    once (fetch; cache as there)."""
    pages = worker.get("scanPages") if isinstance(worker.get("scanPages"), list) else []
    first = [p for p in pages if p.get("primary")] + [p for p in pages if not p.get("primary")]
    out, refs, missing = [], [], False
    got = fetch(bucket, [p.get("fileId") for p in first], cache)
    for p in first:
        file_id = p.get("fileId")
        data = got.get(str(file_id or "")) if file_id else None
        if data is not None:
            page = {"b64": base64.b64encode(data).decode(), "mediaType": "image/jpeg", "caption": _caption(len(out))}
            if p.get("kind"):  # the builder lays the pages out by their kind (the A4 ID sheet)
                page["kind"] = p["kind"]
            out.append(page)
            refs.append({"fileId": file_id, "kind": p.get("kind"), "primary": bool(p.get("primary")), "sha256": _sha(data)})
        elif file_id:
            missing = True
    if worker.get("assetsFileId") and (not out or (strict and missing)):
        raw = fetch(bucket, [worker["assetsFileId"]], cache).get(str(worker["assetsFileId"]))
        if raw is not None:
            return _sidecar_pages(raw), [{"sidecar": worker["assetsFileId"], "sha256": _sha(raw)}]
    if strict and missing:
        raise MissingPage("a listed page is not in Storage")
    return out, refs


def frozen_pages(bucket, refs, cache=None):
    """The pages a signature was given on (read_pages' refs), these very files → pages; MissingPage when one is gone or
    changed. Read at once (fetch; cache as there)."""
    out = []
    got = fetch(bucket, [r.get("sidecar") or r.get("fileId") for r in refs], cache)
    for r in refs:
        path = r.get("sidecar") or r.get("fileId")
        data = got.get(str(path or "")) if path else None
        if data is None:
            raise MissingPage(str(path))
        if _sha(data) != r.get("sha256"):
            raise MissingPage(str(path))
        if r.get("sidecar"):
            out += _sidecar_pages(data)
            continue
        page = {"b64": base64.b64encode(data).decode(), "mediaType": "image/jpeg", "caption": _caption(len(out))}
        if r.get("kind"):
            page["kind"] = r["kind"]
        out.append(page)
    return out


def current_visa(worker):
    """The worker's current visa: of its `docs[]` entries of type visa, the latest upload — the files uploaded together
    share their time, and an older one counts as replaced (`currentDocs` in src/manager/logic/workers.ts, the same rule,
    kept equal by hand). → the entries, in the record's order."""
    docs = [d for d in (worker.get("docs") if isinstance(worker.get("docs"), list) else [])
            if isinstance(d, dict) and d.get("type") == "visa"]
    if not docs:
        return []
    latest = max(str(d.get("uploadedAt") or "") for d in docs)
    return [d for d in docs if str(d.get("uploadedAt") or "") == latest and d.get("fileId")]  # one with no file: nothing to attach


def visa_ok(data):
    """A visa file the builder can attach: a PDF with a page, or a picture that decodes whole."""
    if data[:4] == b"%PDF":
        try:
            import pymupdf
            return pymupdf.open(stream=data, filetype="pdf").page_count > 0
        except Exception:
            return False
    from PIL import Image
    try:
        with Image.open(io.BytesIO(data)) as im:
            im.load()
        return True
    except Exception:
        return False


def _visa_page(data):
    return {"b64": base64.b64encode(data).decode(), "mediaType": "application/pdf" if data[:4] == b"%PDF" else "image/jpeg",
            "caption": "Visa", "kind": "visa"}


def read_visa(bucket, worker, prefix, cache=None):
    """The worker's current visa for Form 101 (current_visa) → (pages of kind `visa`, what freezes them: refs). Only a file
    under the worker's own folder (prefix), there and readable (visa_ok); any other is left out, never a refusal: the
    visa is attached when it is there, and a signing never waits for it. Read at once (fetch; cache as there)."""
    out, refs = [], []
    paths = [str(d.get("fileId") or "") for d in current_visa(worker)]
    paths = [p for p in paths if p.startswith(prefix) and ".." not in p.split("/")]
    got = fetch(bucket, paths, cache)
    for path in paths:
        data = got.get(path)
        if data is None:
            continue
        if not visa_ok(data):
            continue
        out.append(_visa_page(data))
        refs.append({"fileId": path, "sha256": _sha(data)})
    return out, refs


def frozen_visa(bucket, refs, cache=None):
    """The visa a signature was given on (read_visa's refs), these very files → pages; MissingPage when one is gone or
    changed. Read at once (fetch; cache as there)."""
    out = []
    got = fetch(bucket, [r.get("fileId") for r in refs], cache)
    for r in refs:
        path = str(r.get("fileId") or "")
        data = got.get(path) if path else None
        if data is None:
            raise MissingPage(path)
        if _sha(data) != r.get("sha256"):
            raise MissingPage(path)
        out.append(_visa_page(data))
    return out


def worker_prefix(tenant, worker_id):
    return f"tenants/{tenant}/workers/{worker_id}/"


def _stored_pages(bucket, worker, strict=False, cache=None):
    """The worker's scanned pages as they are now (read_pages)."""
    return read_pages(bucket, worker, strict, cache)[0]


def sheet_fields(lang, builder=None):
    """What a Form 101 payload carries for the attached sheet: its language and the builder. A page that sent no language
    (open since before b2), or a signature frozen without one, stays on b1's Hebrew."""
    return {"sheetLang": lang, "builder": builder or builders.BUILDER_VERSION} if lang else {"builder": "b1"}


def template_bytes(bucket, path, sha256=None):
    """A contract template's file → bytes. A file gone, or not the one a send signs on (its sha256, kept on the request
    since documents plan N3 — an older request has none), is TemplateBroken: never a contract filled on another text."""
    tpl = _download(bucket, str(path)) if path else None   # one request: a file not there is NotFound (None)
    if tpl is None:
        raise TemplateBroken("the template's file is gone")
    if sha256 and _sha(tpl) != sha256:
        raise TemplateBroken("the template's file is not the one sent: its sha256 changed")
    return tpl


def template_files(bucket, path, sha256=None, docx_path=None, docx_sha256=None, tenant=None):
    """The files a contract is built from → (the PDF's bytes or None, the .docx's bytes or None). A request frozen on a
    Word template's .docx (templateDocxPath / templateDocxSha256) is built from the .docx alone: it must lie in its own
    firm's templates (tenants/<tenant>/contracts/ — a request never reads another firm's file), be there and be the one
    sent (its sha256); otherwise TemplateBroken. Without one: the PDF, as template_bytes."""
    if docx_path:
        if not tenant or not str(docx_path).startswith(f"tenants/{tenant}/contracts/"):
            raise TemplateBroken("the template's Word file is not the firm's")
        data = _download(bucket, str(docx_path))
        if data is None:
            raise TemplateBroken("the template's Word file is gone")
        if not docx_sha256 or _sha(data) != docx_sha256:
            raise TemplateBroken("the template's Word file is not the one sent: its sha256 changed")
        return None, data
    return template_bytes(bucket, path, sha256), None


def fill_contract(bucket, path, values, placed, signature, seal, sha256=None, docx_path=None, docx_sha256=None,
                  sign_mark="signature", tenant=None, db=None):
    """The contract filled from a template file → bytes; a Word template's from its .docx, its marks filled in Word and
    the result turned into a PDF by the docx2pdf service (contracts.fill_template; docs/contracts.md → Word templates).
    What cannot be filled is TemplateBroken (also a file whose sha256 is not the one given — template_files); the
    file's own read and a Storage that does not answer are not: they stay what they are (problem); nor is a docx2pdf
    service that did not answer now (contracts.ConvertUnavailable → E_CONVERT_BUSY: try again)."""
    tpl, docx = template_files(bucket, path, sha256, docx_path, docx_sha256, tenant)
    try:
        return contracts.fill_template(tpl, values, placed, signature, seal=seal, sign_mark=sign_mark, docx=docx,
                                       convert=lambda d: contracts.server_convert(db, d))
    except contracts.ConvertUnavailable:
        raise
    except Exception as e:
        raise TemplateBroken(str(e)) from e


def _req_ref(db, tenant, rid):
    return db.collection("tenants").document(tenant).collection("signRequests").document(rid)


def _worker(db, tenant, wid):
    s = db.collection("tenants").document(tenant).collection("workers").document(str(wid or "")).get()
    return (s.to_dict() or {}) if s.exists else None


def _current(db, tenant, wid):
    """The worker's latest request that is not replaced or withdrawn: (id, dict) or (None, None). Only this worker's
    requests are read (a query on workerId, its automatic single-field index), never the whole firm's."""
    from google.cloud.firestore_v1.base_query import FieldFilter
    best = (None, None)
    col = db.collection("tenants").document(tenant).collection("signRequests")
    for d in col.where(filter=FieldFilter("workerId", "==", wid)).stream():
        x = d.to_dict() or {}
        if x.get("workerId") != wid or x.get("status") in ("replaced", "withdrawn"):
            continue
        if best[1] is None or str(x.get("sentAt") or "") > str(best[1].get("sentAt") or ""):
            best = (d.id, x)
    return best


def created_il(worker):
    """The day the worker was added (its `createdAt`, an ISO time), in Israel, DD/MM/YYYY; "" when it has none."""
    raw = str((worker or {}).get("createdAt") or "").strip()
    if not raw:
        return ""
    try:
        t = datetime.datetime.fromisoformat(raw.replace("Z", "+00:00"))
        if t.tzinfo is None:
            t = t.replace(tzinfo=datetime.timezone.utc)
        try:
            from zoneinfo import ZoneInfo
            t = t.astimezone(ZoneInfo("Asia/Jerusalem"))
        except Exception:
            t = t.astimezone(datetime.timezone(datetime.timedelta(hours=3)))
        return t.strftime("%d/%m/%Y")
    except (TypeError, ValueError):
        return ""


def form101_date(req, worker, date):
    """The signing date printed in Form 101 (owner, 2026-12-08): the day the worker was added in the Workers tab
    (`createdAt`, as the preview prints it), unless a login with the right fixed the date at the send; a worker
    with no createdAt keeps the signing day."""
    if req.get("dateFixed") and req.get("signDate"):
        return req["signDate"]
    return created_il(worker) or date


def _pdf(req, which, worker, bucket, build101, signature=None, date=None, strict=False, lang=None, tenant=None, db=None, cache=None):
    """One of the two documents filled for this request → (bytes, file name). A document with the signature (or strict)
    is built strictly: a signature or a page that cannot be placed stops it (a ValueError), never a signed form without it.
    cache: the pages and visa already read in this call (fetch)."""
    date = date or req.get("signDate") or today_il()
    frozen = req.get("frozen") or {}
    if which == "contract":
        values = dict(req.get("values") or {}, sign_date=date, today=frozen.get("today") or today_il())
        data = fill_contract(bucket, req["templatePath"], values, req.get("placed"), signature, seal_mod.read_frozen(bucket, req.get("seal")),
                             sha256=req.get("templateSha256"), docx_path=req.get("templateDocxPath"),
                             docx_sha256=req.get("templateDocxSha256"), tenant=tenant, db=db)
        name = (req.get("templateName") or "Contract") + " - " + (frozen.get("workerName") or worker.get("name") or "").strip()
        return data, re.sub(r"[\\/:*?\"<>|]", " ", name).strip() + ".pdf"
    strict = strict or bool(signature)
    # after the signature only what it was given on: a rescan never changes it (an older request has no `frozen`)
    pages = frozen_pages(bucket, frozen["pages"], cache) if "pages" in frozen else _stored_pages(bucket, worker, strict, cache)
    # the sheet's language: the signer's, frozen; before the signature the language it is being viewed in
    sheet = sheet_fields(frozen.get("lang"), frozen.get("builder")) if frozen else sheet_fields(builders.sheet_lang(lang))
    # the visa, after every page (builder b5 on): the one frozen at the signature; none for a signature frozen without
    # it; before the signature the worker's current one
    if builders.takes_visa(sheet["builder"]):
        if "visa" in frozen:
            pages = pages + frozen_visa(bucket, frozen["visa"], cache)
        elif not frozen:
            pages = pages + read_visa(bucket, worker, worker_prefix(tenant, req.get("workerId")), cache)[0]
    p = dict(req.get("form101") or {}, signDate=form101_date(req, worker, date), extraPages=pages, **sheet)
    if signature:
        p["signaturePngBase64"] = base64.b64encode(signature).decode()
    return build101(p, strict=True) if strict else build101(p)


def problem(which, e):
    """What a failed strict build of a document means, for the people who can act on it. A refusal is a ValueError (Form
    101's pages, signature or date; a template that cannot be filled); the docx2pdf service not answering now is
    E_CONVERT_BUSY (nothing changed: try again); anything else is no judgment on the documents (Storage not answering):
    raised again, so the caller's own error says what happened."""
    if isinstance(e, contracts.ConvertUnavailable):
        return E_CONVERT_BUSY
    if not isinstance(e, ValueError):
        raise e
    return E_PAGE_DAMAGED if which == "form101" else E_CONTRACT_BROKEN


def not_ready(req, worker, bucket, build101, signature=None, tenant=None, db=None, cache=None, lang=None, keep=None):
    """A dry run of both documents, strict → None, or the error that stops the send or the signature (Form 101's first,
    as when they were built one after the other). The two are built at once (the contract often waits for the docx2pdf
    service). cache: the pages already read in this call (fetch); lang: the language they are viewed in (_pdf); keep (a
    dict, when given) gets each built document, {which: (bytes, name)} — else they are thrown away."""
    import concurrent.futures

    def one(which):
        try:
            return _pdf(req, which, worker, bucket, build101, signature=signature, strict=True, lang=lang, tenant=tenant, db=db, cache=cache), None
        except Exception as e:
            return None, e
    with concurrent.futures.ThreadPoolExecutor(max_workers=len(WHICH)) as pool:
        done = dict(zip(WHICH, pool.map(one, WHICH)))
    for which in WHICH:
        built, e = done[which]
        if e is not None:
            return problem(which, e)
        if keep is not None:
            keep[which] = built
    return None


def picture_ok(data):
    """A PNG that decodes whole (`_sig_bytes` reads only its first bytes)."""
    from PIL import Image
    try:
        with Image.open(io.BytesIO(data)) as im:
            im.load()
        return True
    except Exception:
        return False


def _sig_bytes(s):
    raw = str(s or "")
    raw = raw.split(",", 1)[1] if raw.startswith("data:") else raw
    try:
        b = base64.b64decode(raw)
    except Exception:
        return None
    if not b.startswith(b"\x89PNG") or len(b) > MAX_SIG:
        return None
    return b


def _summary(rid, x):
    keys = ("workerId", "hrId", "status", "way", "templateId", "templateName", "templateVersion", "signDate", "sentAt", "sentBy",
            "signedAt", "signedAtIso", "sigPath", "parts", "appliedAt", "dateFixed", "printHash", "printPay", "printMarks")
    out = {k: x.get(k) for k in keys if k in x}
    out["buildError"] = build_error(x)
    out["stuck"] = stuck(x)
    if out.get("signedAt") is not None and not isinstance(out["signedAt"], str):
        try:
            out["signedAt"] = out["signedAt"].isoformat()
        except Exception:
            out["signedAt"] = str(out["signedAt"])
    out["id"] = rid
    return out


def build_error(x):
    """The first error of a document not built yet (`buildErrors`), or None."""
    return next((v for v in (x.get("buildErrors") or {}).values() if v), None)


def stuck(x, now=None):
    """A `signing` nobody is finishing: a build failed, or it has been going for longer than any build takes."""
    if x.get("status") != "signing":
        return False
    if build_error(x):
        return True
    try:
        at = datetime.datetime.fromisoformat(str(x.get("signedAtIso")).replace("Z", "+00:00"))
    except ValueError:
        return True
    return ((now or datetime.datetime.now(datetime.timezone.utc)) - at).total_seconds() > STUCK_AFTER_S


# the manager's `list`: its newest LIST_MAX requests by sentAt; at most DEFAULTS_MAX default templates read for its flag
LIST_MAX = 300
DEFAULTS_MAX = 50


def _list_rows(col, hr_uid=None):
    """The manager list's requests: the firm's newest LIST_MAX by sentAt (one field's order: an automatic index), or an
    own-workers HR's own (hrId == its uid) — that one needs the composite index signRequests (hrId, sentAt desc); while
    it is not built (FailedPrecondition) the HR's requests are read by the equality alone and sorted here."""
    from google.api_core.exceptions import FailedPrecondition
    from google.cloud.firestore_v1.base_query import FieldFilter
    if hr_uid is None:
        return list(col.order_by("sentAt", direction="DESCENDING").limit(LIST_MAX).stream())
    mine = col.where(filter=FieldFilter("hrId", "==", hr_uid))
    try:
        return list(mine.order_by("sentAt", direction="DESCENDING").limit(LIST_MAX).stream())
    except FailedPrecondition:
        _log.warning("sign_documents list: the signRequests (hrId, sentAt desc) index is missing; sorting in Python")
        return sorted(mine.stream(), key=lambda d: str((d.to_dict() or {}).get("sentAt") or ""), reverse=True)[:LIST_MAX]


def _both(x):
    """Both documents are built."""
    return all(k in (x.get("parts") or {}) for k in WHICH)


def run(db, bucket, claims, body, build101, server_time=None):
    """A manager's action. claims: the verified token's (functions/gate.py: a manager-side login)."""
    action = str(body.get("action") or "")
    role = claims.get("role")
    if role not in MANAGER_ROLES:
        return {"error": E_NO_RIGHT}
    tenant = body.get("asTenantId") if role == "superadmin" else claims.get("tenantId")
    if not tenant or "/" in str(tenant):
        return {"error": E_NO_FIRM}
    own = role == "hr" and claims.get("own") is True
    col = db.collection("tenants").document(tenant).collection("signRequests")

    if action == "list":
        from google.cloud.firestore_v1.base_query import FieldFilter
        rows = [_summary(d.id, d.to_dict() or {}) for d in _list_rows(col, claims.get("uid") if own else None)]
        latest = {}  # worker id -> (signed at, id, request): only a worker's latest signing is ever put on it
        # the firm's signed requests, only the fields this needs (never their values, seal or frozen data)
        signed = col.where(filter=FieldFilter("status", "==", "signed")).select(["workerId", "status", "parts", "signedAtIso", "sentAt", "appliedAt"])
        for d in signed.stream():
            x = d.to_dict() or {}
            if x.get("status") == "signed" and _both(x):
                key = (str(x.get("signedAtIso") or ""), str(x.get("sentAt") or ""), d.id)
                wid = str(x.get("workerId") or "")
                if wid not in latest or key > latest[wid][0]:
                    latest[wid] = (key, d.id, x)
        # a worker's latest signed request the server has not put on it yet (an apply at its build that failed, or one
        # signed before N2): put on now, by whoever reads the list (documents plan N6: the browser's `applied` call is
        # gone). An older signing of the same worker is never put on (it would replace the newer documents) — as the
        # browser's `adoptSigned` did, which took only each worker's latest.
        todo = [rid for _, rid, x in latest.values() if not x.get("appliedAt")]
        applied = apply_pending(db, bucket, tenant, todo)
        if applied:
            rows = [_summary(r["id"], dict(col.document(r["id"]).get().to_dict() or {})) if r["id"] in applied else r for r in rows]
        rows.sort(key=lambda r: str(r.get("sentAt") or ""), reverse=True)
        # whether a worker with no contract counts as missing one (workerDocStatus): a yes or no, nothing of the templates
        # — only the defaults are read (one per category and kind: a few)
        templates = (db.collection("tenants").document(tenant).collection("contractTemplates")
                     .where(filter=FieldFilter("isDefault", "==", True)).limit(DEFAULTS_MAX).stream())
        default = any((d.to_dict() or {}).get("isDefault") and contracts._firm_of_kind(d.to_dict(), "worker") for d in templates)
        return {"ok": True, "requests": rows[:LIST_MAX], "defaultContract": default}

    if action.startswith("client"):  # a client's contract (client_signing.py)
        import client_signing
        return client_signing.run(db, bucket, claims, body, tenant, server_time)

    if action == "transferAsk":  # D6: add a worker from another firm (transfer.py)
        import transfer
        return transfer.ask(db, claims, tenant, body, bucket)

    if not may_edit_workers(claims):
        return {"error": E_NO_RIGHT}

    if action == "send":
        wid = str(body.get("workerId") or "")
        worker = _worker(db, tenant, wid)
        if worker is None or (own and worker.get("hrId") != claims.get("uid")):
            return {"error": E_NO_WORKER}
        sign_date = _date(body.get("signDate"))
        if body.get("signDate") and not sign_date:
            return {"error": "Not a date: " + str(body.get("signDate"))[:20]}
        values = _clean_values(body.get("values"))
        # The whole send is refused: nothing reaches the worker.
        if sign_date and not may_set_date(claims):
            return {"error": E_DATE}
        if any(values.get(m) for m in PAY_MARKS) and not may_see_pay(claims):
            return {"error": E_PAY}
        tsnap = db.collection("tenants").document(tenant).collection("contractTemplates").document(str(body.get("templateId") or "")).get()
        tpl = tsnap.to_dict() if tsnap.exists else None
        if not tpl or tpl.get("deletedAt") or (tpl.get("workerId") and tpl.get("workerId") != wid):
            return {"error": E_NO_TEMPLATE}
        if contracts.kind_of(tpl) == "client":
            return {"error": E_CLIENT_TEMPLATE}
        # The send signs on the template version's own file (documents plan N3), with its sha256: no copy per send; a
        # Word template's version also its .docx with its sha256 (the build fills the marks in Word).
        vf = contracts.version_files(db, tenant, tsnap.id, tpl)
        tpath, tsha = vf["path"], vf["sha256"]
        word = {"templateDocxPath": vf["docxPath"], "templateDocxSha256": vf["docxSha256"]} if vf["docxPath"] else {}
        if not tsha:  # a template saved before the versions: its file as it is now
            try:
                tsha = _sha(template_bytes(bucket, tpath))
            except TemplateBroken:
                return {"error": E_CONTRACT_BROKEN}
        # Both documents built now: a damaged page is the manager's to put right, before the worker signs. Signed here
        # (way person) they are what the window shows next — built in the language it is viewed in and answered with the
        # send (`views`), as `view` would build them; a send to the worker's page throws them away.
        rec = seal_mod.record(db, tenant)
        person = body.get("way") == "person"
        built = {} if person else None
        view_lang = body.get("lang") if person else None
        error = not_ready(dict({"workerId": wid, "templatePath": tpath, "templateSha256": tsha, "templateName": tpl.get("name") or "", "values": values, "placed": tpl.get("placed") or [],
                                "form101": _clean_form101(body.get("form101")), "signDate": sign_date or None,
                                "seal": {"signature": (rec.get("signature") or {}).get("path"), "stamp": (rec.get("stamp") or {}).get("path"),
                                         "everyPage": contracts.seal_every_page(tpl)}}, **word), worker, bucket, build101, tenant=tenant, db=db,
                          lang=view_lang, keep=built)
        if error:
            return {"error": error}
        rid = uuid.uuid4().hex[:20]
        # the firm's signature and stamp as they are now: a later change never changes this send
        seal = dict(seal_mod.freeze(db, bucket, tenant, f"tenants/{tenant}/workers/{wid}/sign/{rid}/"),
                    everyPage=contracts.seal_every_page(tpl))
        prev_id, prev = _current(db, tenant, wid)
        req = {"workerId": wid, "hrId": worker.get("hrId") or None, "status": "sent",
               "way": "person" if body.get("way") == "person" else "remote",
               "templateId": tsnap.id, "templateName": tpl.get("name") or "", "templateVersion": int(tpl.get("version") or 1),
               "templatePath": tpath, "templateSha256": tsha, **word, "placed": tpl.get("placed") or [], "values": values, "seal": seal,
               "form101": _clean_form101(body.get("form101")), "signDate": sign_date or None, "dateFixed": bool(sign_date),
               # what the documents print about the worker (the app's printHash): a later change asks for a new signature (D4)
               "printHash": str(body.get("printHash") or "")[:40], "printPay": bool(body.get("printPay")) and may_see_pay(claims),
               "printMarks": [m for m in (tpl.get("marks") or []) if m in contracts.MARKS],
               "sentAt": _now_iso(), "sentBy": claims.get("uid", "")}
        # written only while the template is not being deleted (contracts.live_guard): a delete at this moment either
        # finds this send waiting and withdraws it, or refuses it here — never a send on a file it removes (N3)
        if not create(db, col.document(rid), req, contracts.live_guard(db, tenant, tsnap.id, tpath)):
            _drop_frozen_seal(bucket, seal)
            return {"error": E_NO_TEMPLATE}
        if prev_id and prev.get("status") == "sent":
            move(db, col.document(prev_id), lambda x: x.get("status") == "sent", {"status": "replaced"})
        out = {"ok": True, "id": rid, "request": _summary(rid, req)}
        if person and view_lang:
            sd = req.get("signDate") or today_il()
            out["views"] = [{"which": w_, "pdfBase64": base64.b64encode(built[w_][0]).decode(), "name": built[w_][1], "signDate": sd,
                             "dateFixed": bool(req.get("dateFixed")), "signed": False} for w_ in WHICH]
        return out

    rid = str(body.get("id") or "")
    snap = col.document(rid).get()
    req = snap.to_dict() if snap.exists else None
    if not req or (own and req.get("hrId") != claims.get("uid")):
        return {"error": E_NO_REQUEST}

    if action == "withdraw":
        if req.get("status") == "sent":
            if move(db, col.document(rid), lambda x: x.get("status") == "sent", {"status": "withdrawn"}):
                return {"ok": True}
            req = col.document(rid).get().to_dict() or {}  # signed in the meantime: as below
        if req.get("status") == "signing":
            # Nothing is deleted: the signature and any part built stay stored and on this request, kept as it is.
            if move(db, col.document(rid), lambda x: stuck(x) and not _both(x),
                    {"status": "withdrawn", "withdrawnWhy": "not built", "withdrawnAt": _now_iso(), "withdrawnBy": claims.get("uid", "")}):
                return {"ok": True}
            cur = col.document(rid).get().to_dict() or {}
            if cur.get("status") == "signing" and not _both(cur):
                return {"error": E_STILL_SAVING}
            return {"error": E_SIGNED}
        return {"ok": True}

    # the contract with pay in it only for a login that sees pay (as worker_docs' get_signed / get_file): the view's PDF,
    # and the build's answer without the file's path
    hide_pay = str(body.get("which") or "") == "contract" and holds_pay(req) and not may_see_pay(claims)
    if hide_pay and action == "view":
        return {"error": E_PAY_VIEW}
    worker = _worker(db, tenant, req["workerId"]) or {}
    out = _documents(db, bucket, tenant, rid, req, worker, body, build101, server_time)
    if hide_pay and action == "build" and isinstance(out.get("part"), dict):
        out = dict(out, part={k: v for k, v in out["part"].items() if k != "path"})
    return out


def holds_pay(req):
    """Whether a request's contract prints pay: a pay mark with a value (what `send` checks), or a signed one whose
    `printPay` is not False (an older request without it counts as holding pay — worker_docs' rule)."""
    if any((req.get("values") or {}).get(m) for m in PAY_MARKS):
        return True
    return req.get("status") in ("signing", "signed") and req.get("printPay") is not False


def run_worker(db, bucket, body, build101, server_time=None, finder=None):
    """The worker's own page: every call carries the punch link's token; only this worker's latest request."""
    tenant, wid, worker = (finder or find_worker)(db, body.get("token"))
    if not tenant:
        return {"error": E_LINK}
    if body.get("transfer"):  # another firm asks to take the worker's details (D6, transfer.py)
        import transfer
        return transfer.run_worker(db, bucket, tenant, wid, worker, body, build101, server_time)
    rid, req = _current(db, tenant, wid)
    action = str(body.get("action") or "")
    if action == "mine":
        # the page's one call on open (C27): this firm's documents to sign and another firm's request for the worker
        out = {"ok": True, "request": None}
        if rid:
            s = _summary(rid, req)
            out["request"] = {k: s.get(k) for k in ("id", "status", "templateName", "signDate", "dateFixed", "signedAt", "signedAtIso", "buildError", "stuck")}
        try:
            import transfer
            out["transfer"] = transfer.mine_summary(*transfer.current(db, tenant, wid, bucket))
        except Exception:  # the move's state not read: the page keeps what it had (no `transfer` key), the documents still answered
            _log.exception("sign_documents mine: the transfer state was not read")
        return out
    if not rid:
        return {"error": E_NO_REQUEST}
    return _documents(db, bucket, tenant, rid, req, worker, body, build101, server_time)


def _finish(db, ref, bucket=None, tenant=None):
    """Whoever sees both parts marks it signed, never a request withdrawn or replaced meanwhile → its status now. Signed,
    its documents are put on the worker by the server (apply_signed; documents plan N2)."""
    move(db, ref, lambda x: x.get("status") == "signing" and _both(x), {"status": "signed"})
    status = (ref.get().to_dict() or {}).get("status")
    if status == "signed" and bucket is not None and tenant:
        try:
            apply_signed(db, bucket, tenant, ref.id)
        except Exception as e:  # never undoes the signing: the next `list` (apply_pending) puts it on
            contracts.log_error(db, tenant, f"A signing could not be put on the worker (request {ref.id}): {e}", "signing.apply")
    return status


# The worker's signed fields: written only by the server (apply_signed, transfer._copy); firestore.rules refuse a browser
# change of them and saveSchedule writes the stored values (documents plan N2).
SIGNED_FIELDS = ("signedAt", "signDate", "signedRequestId", "signedPrint", "signedPrintPay", "signedPrintMarks")


APPLY_PER_LIST = 10  # at most this many signings put on their workers by one `list` (the rest by the next)


def apply_pending(db, bucket, tenant, rids):
    """Signed requests not put on their workers yet (no `appliedAt`), put on now (documents plan N6; what the browser's
    `applied` call did): at most APPLY_PER_LIST, each failure logged and left for the next `list`. → the ids applied."""
    done = set()
    for rid in list(rids)[:APPLY_PER_LIST]:
        try:
            apply_signed(db, bucket, tenant, rid)
            done.add(rid)
        except Exception as e:
            contracts.log_error(db, tenant, f"A signing could not be put on the worker (request {rid}): {e}", "signing.apply")
    return done


def apply_signed(db, bucket, tenant, rid):
    """A signed request's documents put on its worker, once (documents plan N2; done at the build that completes it, or by
    the next `list` — apply_pending): the signed
    Form 101 as the worker's Form 101, the signed contract in place of an earlier signed one in docs[], the signature, the
    signing's date and what it printed. A field update of the worker, never the whole record; the replaced documents'
    files are kept. → True when the worker was changed. Marks the request applied (appliedAt)."""
    ref = _req_ref(db, tenant, rid)
    snap = ref.get()
    r = snap.to_dict() if snap.exists else None
    if not r or r.get("status") != "signed" or not _both(r):
        return False
    wref = db.collection("tenants").document(tenant).collection("workers").document(str(r.get("workerId") or ""))
    wsnap = wref.get()
    changed = False
    if wsnap.exists:
        w = wsnap.to_dict() or {}
        if w.get("signedRequestId") != rid:
            now = _now_iso()
            f101, ctr = r["parts"]["form101"], r["parts"]["contract"]
            signed_at = r.get("signedAtIso") or now
            entry = {"id": "d" + hashlib.sha256(rid.encode()).hexdigest()[:10], "type": "contract", "name": ctr.get("name") or "",
                     "fileId": ctr["path"],
                     "mediaType": "application/pdf", "uploadedAt": now, "expiry": "", "signed": True,
                     "templateId": r.get("templateId") or "", "templateVersion": r.get("templateVersion"), "signRequestId": rid}
            # no token links (N2b, N6): the app opens the files through worker_docs `file`; an older link field goes
            upd = {"docUrl": DELETE_FIELD, "docUploadFailed": DELETE_FIELD, "docFileId": f101["path"],
                   "docSavedAt": now, "docHasSignature": True,
                   "docs": [d for d in (w.get("docs") or []) if not (isinstance(d, dict) and d.get("signed"))] + [entry],
                   "signedAt": signed_at, "signDate": r.get("signDate") or "", "signedRequestId": rid,
                   "signedPrint": r.get("printHash") or "", "signedPrintPay": bool(r.get("printPay")),
                   "signedPrintMarks": r.get("printMarks") or []}
            if r.get("sigPath"):
                upd.update(sigFileId=r["sigPath"], sigSavedAt=signed_at)
            wref.update(upd)
            changed = True
    if not r.get("appliedAt"):
        ref.update({"appliedAt": _now_iso()})
    return changed


def _documents(db, bucket, tenant, rid, req, worker, body, build101, server_time):
    """view / sign / build — the same for the worker's page and the manager's phone."""
    action = str(body.get("action") or "")
    ref = _req_ref(db, tenant, rid)
    which = str(body.get("which") or "")

    if action == "view":
        if which not in WHICH:
            return {"error": "Which document?"}
        part = (req.get("parts") or {}).get(which)
        if req.get("status") == "signed" and part:
            data = bucket.blob(part["path"]).download_as_bytes()
            return {"ok": True, "pdfBase64": base64.b64encode(data).decode(), "name": part.get("name"), "signed": True}
        if req.get("status") != "sent":
            return {"error": E_NO_REQUEST}
        try:
            data, name = _pdf(req, which, worker, bucket, build101, strict=True, lang=body.get("lang"), tenant=tenant, db=db)
        except Exception as e:
            return {"error": problem(which, e)}
        return {"ok": True, "pdfBase64": base64.b64encode(data).decode(), "name": name, "signDate": req.get("signDate") or today_il(),
                "dateFixed": bool(req.get("dateFixed")), "signed": False}

    if action == "sign":
        if req.get("status") in ("signing", "signed"):
            return {"error": E_SIGNED}
        if req.get("status") != "sent":
            return {"error": E_NO_REQUEST}
        sig = _sig_bytes(body.get("signaturePng"))
        if not sig or not picture_ok(sig):
            return {"error": E_SIG}
        # The last gate: nothing changes until both documents are built with this signature, from what it freezes.
        date = req.get("signDate") or today_il()
        cache = {}  # the files read for the freeze are the files the gate builds from: read once
        try:
            refs = read_pages(bucket, worker, strict=True, cache=cache)[1]
        except ValueError:
            return {"error": E_PAGE_DAMAGED}
        lang = builders.sheet_lang(body.get("lang"))
        frozen = {"today": today_il(), "pages": refs, "workerName": (worker.get("name") or "").strip(), "lang": lang,
                  "builder": builders.BUILDER_VERSION if lang else "b1"}
        if builders.takes_visa(frozen["builder"]):  # the visa it is signed with, frozen like the pages
            frozen["visa"] = read_visa(bucket, worker, worker_prefix(tenant, req["workerId"]), cache)[1]
        error = not_ready(dict(req, frozen=frozen, signDate=date), worker, bucket, build101, signature=sig, tenant=tenant, db=db, cache=cache)
        if error:
            return {"error": error}
        # two at once never share a file: the one that loses below removes its own
        path = f"tenants/{tenant}/workers/{req['workerId']}/signature/{int(time.time() * 1000)}-{uuid.uuid4().hex[:8]}-signature.png"
        b = bucket.blob(path)
        if req.get("hrId"):
            b.metadata = {"hrId": req["hrId"], "workerId": req["workerId"], "kind": "signature"}
        b.upload_from_string(sig, content_type="image/png")
        # sent → signing only while it is still sent: a Withdraw, a replacing send or a second signature in the gate's seconds wins
        # … and only while its template is not being deleted (contracts.live_guard, N3)
        if not move(db, ref, lambda x: x.get("status") == "sent",
                    {"status": "signing", "signedAt": server_time if server_time is not None else _now_iso(),
                     "signedAtIso": _now_iso(), "signDate": date, "sigPath": path, "frozen": frozen},
                    guard=contracts.live_guard(db, tenant, req.get("templateId"), req.get("templatePath"))):
            b.delete()
            now = ref.get()
            cur = (now.to_dict() or {}) if now.exists else {}
            return {"error": E_SIGNED if cur.get("status") in ("signing", "signed") else E_NO_REQUEST}
        return {"ok": True, "id": rid, "signDate": date}

    if action == "build":
        if which not in WHICH:
            return {"error": "Which document?"}
        if req.get("status") not in ("signing", "signed"):
            return {"error": E_NO_REQUEST}
        part = (req.get("parts") or {}).get(which)
        if part:
            return {"ok": True, "part": part, "status": _finish(db, ref, bucket, tenant)}
        sig = bucket.blob(req["sigPath"]).download_as_bytes()
        try:
            data, name = _pdf(req, which, worker, bucket, build101, signature=sig, date=req.get("signDate"), tenant=tenant, db=db)
        except Exception as e:
            if isinstance(e, contracts.ConvertUnavailable):  # the docx2pdf service did not answer: nothing kept, the next build finishes it
                contracts.log_error(db, tenant, f"A signed contract waits for the Word conversion (request {rid}): {e}", "signing.build")
                return {"error": E_CONVERT_BUSY}
            problem(which, e)  # a Storage that did not answer goes up as it is, with no error kept: Try again finishes it
            ref.update({"buildErrors." + which: E_NOT_BUILT})
            contracts.log_error(db, tenant, f"A signed document could not be built ({which}, request {rid}): {e}", "signing.build")
            return {"error": E_NOT_BUILT}
        folder = "form101" if which == "form101" else "docs"
        path = f"tenants/{tenant}/workers/{req['workerId']}/{folder}/{int(time.time() * 1000)}-{re.sub(r'[/#?]', '_', name)}"
        b = bucket.blob(path)
        if req.get("hrId"):
            b.metadata = {"hrId": req["hrId"], "workerId": req["workerId"], "kind": folder}
        b.upload_from_string(data, content_type="application/pdf")
        part = {"path": path, "name": name, "size": len(data)}
        if which == "form101":  # the version that made it; the contract stays on contracts.fill until S4
            part["builder"] = (req.get("frozen") or {}).get("builder") or "b1"
        # kept only while this request is still signing and has no such part: a Withdraw or another build won removes this file
        if not move(db, ref, lambda x: x.get("status") in ("signing", "signed") and which not in (x.get("parts") or {}),
                    {"parts." + which: part, "buildErrors." + which: None}):
            kept = ref.get().to_dict() or {}
            have = (kept.get("parts") or {}).get(which)
            if not have or have.get("path") != path:
                b.delete()
            if not have or kept.get("status") not in ("signing", "signed"):
                return {"error": E_NO_REQUEST}
            part = have
        elif which == "contract":
            contracts.count_signed(db, tenant, req.get("templateId"))  # kept by this build: one more signed on it
        return {"ok": True, "part": part, "status": _finish(db, ref, bucket, tenant)}

    return {"error": "Unknown action"}

