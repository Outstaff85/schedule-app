"""The worker's documents built on request (docs/documents-plan.md → S2; docs/workers.md → Download data):
the `worker_docs` function's actions (the old `signing.bundle` of a device that had not reloaded is gone, documents plan N6).

  bundle  {workerId, include: {form101, contract, scans, docs}, form101}  — one PDF, put together now, never stored:
          1. the summary page, always first (no pay);
          2. Form 101: a legacy signed worker's stored signed copy, whole; else a preview built from the values the
             app sends (`form101Payload`, src/manager/logic/form101.ts), the stored pages and the firm's block in
             those values — without its own pages when `scans` is picked too, so the photos appear once;
          3. the contract, the signed one first (pay rule below);
          4. the scans: one A4 sheet with the ID card (front and back) or the passport and the ספח, then each other
             page, then the worker's current visa (its document's pages, captioned Visa; idsheet.py) — left out when
             the stored signed Form 101 is in the bundle (it holds them already);
          5. the other documents (`docs[]`: each type's latest upload — visa, work permit, insurance — and every other) — but a visa file already
             attached above (to the preview, the scans, or the stored signed Form 101 that froze it) is not repeated.
  form101 {workerId, form101}  — the preview alone, with its pages and the worker's current visa.
  file    {workerId, fileId}  — one stored file of the worker, as it is (N2b, docs/documents-plan.md → N2): its Form 101
          (`docFileId`) or one of its documents (`docs[].fileId`) — never a path the record does not name.
  signed  {workerId, requestId, which}  — a signed request's stored part (which = form101 / contract), as it is.
A contract (a `docs[]` contract entry, a request's contract part) follows the pay rule below. Every Open / Download
of a worker's file goes through these: the app keeps no token link (`url`, `docUrl`) any more.
The pages attached to a preview: the ID sheet, each other scanned page, then the worker's current visa — of its `docs[]`
entries of type visa only the latest upload (signing.current_visa, as the app's currentDocs), each page of the
document on an A4 of its own captioned Visa in the sheet's language; none when the worker has no visa.
Both take `lang`, the language picked in the app: it sets the words of the attached sheet (idsheet.py) and nothing else;
the summary page, the two form pages and the other documents' captions stay Hebrew. None sent: English.

Who: a manager-side login (functions/gate.py) of the firm with the Workers right (the owner always; a super-admin
in the firm it views, `asTenantId`); an own-workers HR only its own workers. A supplier, a client or a worker's
punch link never (the gate refuses them). Every Storage path read must lie under tenants/<t>/workers/<w>/; another
is not read (counted as dropped). Each file is read once per call (Reader); one Storage answers with a lasting 4xx for
(NotFound, Forbidden, BadRequest) is dropped; a passing error (5xx, 408, 429, the connection) is tried once more and
then refuses the call (503, E_STORAGE). A contract may hold pay unless shown otherwise: the sign request whose contract
part is that file says whether it printed pay (`printPay`); none found (a legacy entry, an uploaded or scanned
contract) counts as holding pay — either way it needs a login that sees pay (`signing.may_see_pay`), else it is
left out (`withheld`).

A preview never carries a signing's signature: only a signature captured from a scan, for a worker with no signed
set, and only when no sign request kept it. A preview carries no mark on its pages (owner, 2026-12-07), and no
signing date is filled in."""

import base64
import concurrent.futures
import re
import time
from urllib.parse import quote

import pathlib

import idsheet

FONT = pathlib.Path(__file__).parent / "assets" / "heebo-hebrew.ttf"

MAX_BYTES = 25 * 1024 * 1024
INCLUDE = ("form101", "contract", "scans", "docs")
MANAGER_ROLES = ("superadmin", "tenant_admin", "staff", "hr")
HE_DOC_TYPES = {"contract": "חוזה", "visa": "ויזה", "work_permit": "היתר עבודה", "insurance": "ביטוח", "other": "מסמך"}
HE_KINDS = idsheet.HE_KINDS

E_NO_FIRM = "No firm"
E_NO_RIGHT = "No rights to workers"
E_NO_WORKER = "Worker not found"
E_NO_FORM101 = "Form 101's values are missing — reload the app"
E_TOO_BIG = "Too large to put together (over 25 MB) — pick fewer parts"
E_ACTION = "Unknown action"
E_NO_FILE = "File not found"
E_PAY = "This document holds pay — a login that sees pay opens it"
E_STORAGE = "Storage did not answer — try again in a minute"
# a Storage error other than "not there" is tried once more after this pause (seconds), then the call is refused (503)
RETRY_PAUSE = 0.5
# the headers a browser may read from the answer (CORS)
EXPOSE = "X-Pages, X-Parts, X-Dropped, X-Withheld, X-Name"


class Refused(Exception):
    def __init__(self, status, error):
        super().__init__(error)
        self.status, self.error = status, error


def _rights(claims):
    rt = claims.get("rt")
    return set(rt) if isinstance(rt, list) else set()


def tenant_of(claims, body):
    """The firm the caller works in, or Refused: the owner and staff / HR with the Workers right in their own firm,
    a super-admin in the firm it views."""
    role = claims.get("role")
    if role not in MANAGER_ROLES:
        raise Refused(403, E_NO_RIGHT)
    tenant = body.get("asTenantId") if role == "superadmin" else claims.get("tenantId")
    if not tenant or not isinstance(tenant, str) or "/" in tenant:
        raise Refused(400, E_NO_FIRM)
    if role in ("staff", "hr") and "workers" not in _rights(claims):
        raise Refused(403, E_NO_RIGHT)
    return tenant


def worker_of(db, tenant, claims, wid):
    """The worker record, or Refused: not found, or not an own-workers HR's own worker."""
    wid = str(wid or "")
    if not wid or "/" in wid:
        raise Refused(404, E_NO_WORKER)
    s = db.collection("tenants").document(tenant).collection("workers").document(wid).get()
    w = (s.to_dict() or {}) if s.exists else None
    if w is None or (claims.get("role") == "hr" and claims.get("own") is True and w.get("hrId") != claims.get("uid")):
        raise Refused(404, E_NO_WORKER)
    return w


def _requests(db, tenant, wid):
    """The worker's sign requests (tenants/<t>/signRequests; no client reads them): only this worker's are read (a
    query on workerId), never the whole firm's."""
    from google.cloud.firestore_v1.base_query import FieldFilter
    out = []
    col = db.collection("tenants").document(tenant).collection("signRequests")
    for d in col.where(filter=FieldFilter("workerId", "==", wid)).stream():
        x = d.to_dict() or {}
        if x.get("workerId") == wid:
            out.append(x)
    return out


def _signed(w):
    return bool(w.get("signedAt") or w.get("signedRequestId") or w.get("signed"))


class Reader:
    """Reads the worker's files: only paths under tenants/<t>/workers/<w>/, several at once, within MAX_BYTES.
    Each path is read once per call (one Reader per request): a second read of it (the old sidecar, read by the
    preview's signature and by the pages) comes from memory, and neither downloads nor counts towards the size cap
    or the dropped files again. A file Storage answers with a lasting 4xx for (NotFound, Forbidden, BadRequest) is
    None, counted dropped; a passing error (5xx, 408, 429, a broken connection, a timeout) is tried once more, and
    failing again the call is refused (503, E_STORAGE) — never a PDF with pages silently missing."""

    def __init__(self, bucket, tenant, wid):
        self.bucket, self.prefix = bucket, f"tenants/{tenant}/workers/{wid}/"
        self.total, self.dropped = 0, 0
        self.seen = {}  # path → bytes or None, already read (and counted) in this call

    def ok(self, path):
        p = str(path or "")
        return p.startswith(self.prefix) and ".." not in p.split("/") and "//" not in p and "\\" not in p

    def _try(self, path):
        from google.api_core.exceptions import ClientError
        try:
            # one round trip: no exists() first — an object not there is NotFound, a 404 ClientError (below)
            return self.bucket.blob(path).download_as_bytes()
        except ClientError as e:
            # a lasting 4xx (NotFound, Forbidden, BadRequest on a bad file id): the file is missing, retrying will not help;
            # 408 / 429 pass, as a 5xx does
            if getattr(e, "code", None) in (408, 429):
                raise
            return None

    def _one(self, path):
        try:
            return self._try(path)
        except Exception:
            time.sleep(RETRY_PAUSE)
        try:
            return self._try(path)
        except Exception:
            raise Refused(503, E_STORAGE)

    def read(self, paths):
        """{path: bytes or None}; a path outside the worker's folder is not read (None, counted as dropped)."""
        want = [p for p in dict.fromkeys(str(x or "") for x in paths) if p]
        out = {p: self.seen[p] for p in want if p in self.seen}
        fresh = [p for p in want if p not in self.seen]
        good = []
        for p in fresh:
            if self.ok(p):
                good.append(p)
            else:
                out[p] = None
                self.dropped += 1
        if good:
            with concurrent.futures.ThreadPoolExecutor(max_workers=min(8, len(good))) as pool:
                for p, data in zip(good, pool.map(self._one, good)):
                    out[p] = data
        for p in good:
            if out[p] is None:
                self.dropped += 1
            else:
                self.total += len(out[p])
        self.seen.update({p: out[p] for p in fresh})
        if self.total > MAX_BYTES:
            raise Refused(413, E_TOO_BIG)
        return {p: out[p] for p in want}


def _pages_of(w, reader):
    """The worker's scanned pages [{kind, data}], the ID card or passport first: scanPages, or the old sidecar."""
    pages = _page_files(w)
    pages = [p for p in pages if p.get("primary")] + [p for p in pages if not p.get("primary")]
    if pages:
        got = reader.read([p["fileId"] for p in pages])
        return [{"kind": p.get("kind") or "other", "data": got[p["fileId"]]} for p in pages if got.get(p["fileId"])]
    if w.get("assetsFileId"):
        d = _sidecar(w, reader)
        out = []
        if d.get("scanB64"):
            out.append({"kind": "passport" if w.get("docType") == "passport" else "id_front", "data": base64.b64decode(d["scanB64"])})
        for x in d.get("extraPages") or []:
            if x and x.get("b64"):
                out.append({"kind": "other", "data": base64.b64decode(x["b64"])})
        return out
    return []


def _visa_of(w, reader, seen=None):
    """The worker's current visa (signing.current_visa) as attached pages [{kind: visa, data, fileId}]: only a file under
    the worker's folder (the reader's rule) that is there. `seen` (a set, when given) gets every file asked for."""
    files = [str(d.get("fileId")) for d in _current_visa(w)]
    if seen is not None:
        seen.update(files)
    got = reader.read(files) if files else {}
    return [{"kind": "visa", "data": got[f], "fileId": f} for f in files if got.get(f)]


def _clean_form101(p):
    """The values the app sent, without what the server decides itself: no signature, no pages, no signing date, no builder."""
    if not isinstance(p, dict):
        return None
    out = {k: v for k, v in p.items() if k not in ("signaturePngBase64", "extraPages", "signDate", "taxYear", "sheetLang", "builder")}
    import json
    return out if len(json.dumps(out, default=str)) < 30000 else None


def _sidecar(w, reader):
    """The old sidecar's JSON (`assetsFileId`: scanB64, extraPages, sigPng), {} when none or unreadable."""
    import json
    if not w.get("assetsFileId"):
        return {}
    raw = reader.read([w["assetsFileId"]]).get(w["assetsFileId"])
    try:
        d = json.loads(raw.decode("utf-8")) if raw else {}
    except Exception:
        d = {}
    return d if isinstance(d, dict) else {}


def _page_files(w):
    pages = w.get("scanPages") if isinstance(w.get("scanPages"), list) else []
    return [p for p in pages if isinstance(p, dict) and p.get("fileId")]


def kept_in_file(w):
    """Whether a worker's unsigned Form 101 stored before N4 holds what is stored nowhere else — no scanned pages and
    no sidecar, or (no sidecar) a signature with no `sigFileId`, or more extra pages than its stored non-primary
    pages: the migration keeps such a file (scripts/migrate/unsigned_docs.py `kept_in_file`) and it is shown as it is
    (`form101KeptInFile` in src/manager/logic/workers.ts — the same rule, kept equal by hand)."""
    if _signed(w) or not w.get("docFileId") or w.get("assetsFileId"):
        return False
    pages = _page_files(w)
    if not pages:
        return True
    if w.get("docHasSignature") is True and not w.get("sigFileId"):
        return True
    n = w.get("docExtraPages")
    return isinstance(n, int) and not isinstance(n, bool) and n > len([p for p in pages if not p.get("primary")])


def preview_signature(w, requests, reader):
    """The signature a preview may carry: one captured from a scan (`sigFileId`, else the old sidecar's `sigPng`) of
    a worker with no signed set, and that no sign request kept — never a signing's own. → PNG bytes or None."""
    if _signed(w):
        return None
    sig = str(w.get("sigFileId") or "")
    if not sig:
        if _page_files(w):
            return None
        png = str(_sidecar(w, reader).get("sigPng") or "")
        try:
            return base64.b64decode(png.split(",")[-1]) if png else None
        except Exception:
            return None
    if any(str(r.get("sigPath") or "") == sig for r in requests):
        return None
    return reader.read([sig]).get(sig)


def _preview_paths(w, requests, with_pages, sig=True):
    """Every file the Form 101 preview reads (preview_signature, then _pages_of and _visa_of when with_pages), so a
    caller reads them in one parallel round before the build (the reader keeps them: nothing is read or counted twice).
    Only what the preview certainly reads — a file read ahead and then not used would count toward MAX_BYTES."""
    out = []
    files = _page_files(w)
    if sig and not _signed(w):
        s = str(w.get("sigFileId") or "")
        if s and not any(str(r.get("sigPath") or "") == s for r in requests):
            out.append(s)
        elif not s and not files and w.get("assetsFileId"):
            out.append(w["assetsFileId"])
    if with_pages:
        if files:
            out += [p["fileId"] for p in files]
        elif w.get("assetsFileId"):
            out.append(w["assetsFileId"])
        out += [str(d.get("fileId")) for d in _current_visa(w)]
    return out


def _mark_preview(pdf_bytes):
    """The preview as a pymupdf document. No mark is printed on its pages (owner, 2026-12-07: the red "preview, not
    signed" at the top right is gone); it stays a preview by carrying no signing date and no signing's signature."""
    import pymupdf
    return pymupdf.open(stream=pdf_bytes, filetype="pdf")


def _form101_preview(w, payload, requests, reader, build101, with_pages, lang=None, visas=None, seen=None, bytes_too=None):
    """→ (pymupdf document of the preview, dropped count): the sent values, the stored pages and the current visa (with_pages) and a scan's
    signature when allowed, built by build101 (builders/form101_b1.py build_form101_pdf, not strict: a signature it
    could not place is counted) and marked as a preview. `visas` (a dict, when given) gets each visa file's
    (placed, dropped) — idsheet.add_scans; `seen` every visa file asked for (_visa_of); `bytes_too` (a list, when
    given) gets the builder's own bytes when no page was appended (they are the document: no second save), else None."""
    import pymupdf
    p = dict(payload, extraPages=[])
    sig = preview_signature(w, requests, reader)
    if sig:
        p["signaturePngBase64"] = base64.b64encode(sig).decode()
    report = {}
    data, _name = build101(p, report=report)
    doc = _mark_preview(data)
    dropped = report.get("dropped", 0)
    built = data  # the builder's own bytes (saved with garbage=4): given as they are while nothing is appended
    if with_pages:
        pages = _pages_of(w, reader) + _visa_of(w, reader, seen)
        if pages:
            tail = pymupdf.open()
            _l, _k, lost = idsheet.add_scans(tail, pages, w.get("docType") == "passport", FONT, lang, visa_out=visas)
            dropped += lost
            if tail.page_count:
                doc.insert_pdf(tail)
                built = None
    if bytes_too is not None:
        bytes_too.append(built)
    return doc, dropped


def _current_docs(docs):
    """Of each type's entries only the latest upload (those uploaded together share its time); every "other" one —
    `currentDocs` in src/manager/logic/workers.ts, kept equal by hand."""
    latest = {}
    for d in docs:
        if d.get("type") != "other":
            at = str(d.get("uploadedAt") or "")
            if d.get("type") not in latest or at > latest[d.get("type")]:
                latest[d.get("type")] = at
    return [d for d in docs if d.get("type") == "other" or str(d.get("uploadedAt") or "") == latest.get(d.get("type"))]


def _current_visa(w):
    """The worker's current visa entries (signing.current_visa)."""
    from signing import current_visa
    return current_visa(w)


def _drop_visa_pages(doc):
    """Takes off a signed Form 101's trailing visa pages: those whose caption is a visa's in any language (builder b5
    puts the frozen visa after every other page, each page captioned). The form's own two pages always stay."""
    words = {c["visa"] for c in idsheet.CAPTIONS.values()}
    words |= {w[::-1] for w in words}
    while doc.page_count > 2 and any(w in doc[doc.page_count - 1].get_text() for w in words):
        doc.delete_page(doc.page_count - 1)


def _visa_frozen_with(path, requests):
    """The visa files a stored signed Form 101 holds: those its signing froze (`frozen.visa`, builder b5 on)."""
    for r in requests:
        if ((r.get("parts") or {}).get("form101") or {}).get("path") == path:
            return {str(x.get("fileId")) for x in ((r.get("frozen") or {}).get("visa") or []) if isinstance(x, dict)}
    return set()


def _signed_form101_path(w, requests):
    """A legacy signed worker's stored signed Form 101: the worker's `docFileId`, else the latest signed request's
    Form 101 part not taken onto the worker yet. None for a worker not signed."""
    if w.get("signedAt") and w.get("docFileId"):
        return w["docFileId"]
    done = [r for r in requests if r.get("status") == "signed" and ((r.get("parts") or {}).get("form101") or {}).get("path")]
    done.sort(key=lambda r: str(r.get("signedAtIso") or r.get("sentAt") or ""), reverse=True)
    if done:
        return done[0]["parts"]["form101"]["path"]
    return None


def contract_needs_pay(file_id, requests):
    """Whether a contract file may hold pay: its sign request's `printPay`; with no request behind it, yes."""
    for r in requests:
        if ((r.get("parts") or {}).get("contract") or {}).get("path") == file_id:
            return bool(r.get("printPay"))
    return True


def _dmy(s):
    m = re.match(r"^(\d{4})-(\d{2})-(\d{2})", str(s or ""))
    return f"{m.group(3)}/{m.group(2)}/{m.group(1)}" if m else str(s or "")


def summary_page(doc, rows, listing, title):
    """The first page: the worker's data and the list of the documents that follow — Hebrew labels, right to left."""
    import pymupdf
    from bidi.algorithm import get_display
    page = doc.new_page(width=595, height=842)
    page.insert_font(fontfile=str(FONT), fontname="Heebo")
    font = pymupdf.Font(fontfile=str(FONT))
    right, y = 555, 70

    def line(text, size=11, x_right=right):
        nonlocal y
        disp = get_display(str(text))
        page.insert_text((x_right - font.text_length(disp, fontsize=size), y), disp, fontname="Heebo", fontsize=size)
        y += size + 9

    line(title, 16)
    y += 6
    for label, value in rows:
        if value:
            line(label + ": " + str(value))
    y += 8
    line("המסמכים בקובץ:", 12)
    for i, name in enumerate(listing, 1):
        line(f"{i}. {name}", 11, right - 12)


def _fn_part(s):
    """Latin and Hebrew letters, digits and single spaces only; a quote inside a Hebrew word (בע"מ) becomes the
    gershayim (בע״מ) — a plain quote is not allowed in a Windows file name. Form 101's own rule (form101_b3 fn_part)."""
    s = re.sub(r'(?<=[֐-׿])"(?=[֐-׿])', "״", str(s or ""))
    s = re.sub(r"(?<=[֐-׿])'", "׳", s)
    return re.sub(r"\s+", " ", re.sub(r"[^A-Za-z0-9֐-׿ ]", " ", s)).strip()


def file_name(w, company):
    """Download data's file name, as Form 101's (docs/form101-field-map.md → File name; owner, 2026-12-09):
    "<given> <surname> - <ID or passport number> - <company>.pdf" — an empty part left out, the number's letters and
    digits upper case, the card's name when the document's names are not there, "worker" when there is none."""
    full = " ".join(x for x in (_fn_part(w.get("docGiven")), _fn_part(w.get("docSurname"))) if x) or _fn_part(w.get("name")) or "worker"
    no = re.sub(r"[^A-Za-z0-9]", "", str(w.get("docId") or w.get("passportNo") or w.get("israeliId") or "")).upper()
    return " - ".join(x for x in (full, no, _fn_part(company)) if x) + ".pdf"


def _name_refs(db, tenant, w, firm=False):
    """The documents the summary page and the file name read: the worker's clients and supplier (and, firm, the firm)."""
    t = db.collection("tenants").document(tenant)
    refs = [t.collection("clients").document(str(i)) for i in (w.get("clientIds") or []) if i and "/" not in str(i)]
    if w.get("supplierId") and "/" not in str(w["supplierId"]):
        refs.append(t.collection("suppliers").document(str(w["supplierId"])))
    return refs + ([t] if firm else [])


def _path(ref):
    p = ref.path
    return p if isinstance(p, str) else "/".join(p)


def read_names(db, tenant, w, firm=False):
    """{document path: its data} of _name_refs, read in one get_all (its answers come in any order: matched by path);
    a document not there is left out."""
    refs = _name_refs(db, tenant, w, firm)
    if not refs:
        return {}
    return {_path(s.reference): (s.to_dict() or {}) for s in db.get_all(refs) if s.exists}


def summary_rows(db, tenant, w, found=None):
    """The summary page's facts (never pay or rates). found: read_names' answer when already read."""
    t = db.collection("tenants").document(tenant)
    if found is None:
        found = read_names(db, tenant, w)

    def names(coll, ids):
        out = []
        for i in ids:
            if not i or "/" in str(i):
                continue
            d = found.get(_path(t.collection(coll).document(str(i))))
            if d is not None:
                out.append(d.get("name") or "")
        return ", ".join(x for x in out if x)

    passport = w.get("docType") == "passport"
    return [
        ("שם פרטי", w.get("docGiven")), ("שם משפחה", w.get("docSurname")),
        ("מספר דרכון" if passport else "מספר זהות", w.get("docId") or w.get("passportNo") or w.get("israeliId")),
        ("תוקף", w.get("docExpiry")), ("תאריך לידה", w.get("docDob")), ("טלפון", w.get("phone")),
        ("כתובת", ", ".join(x for x in [" ".join(x for x in [w.get("address"), w.get("houseNumber")] if x), w.get("city")] if x)),
        ("תאריך תחילת עבודה", _dmy(w.get("startDate") or w.get("workStartDate"))),
        ("לקוח / אתר", names("clients", w.get("clientIds") or [])),
        ("ספק", names("suppliers", [w["supplierId"]]) if w.get("supplierId") else ""),
        ("ויזה בתוקף עד", _visa_until(w)),
        ("תאריך החתימה", w.get("signDate") or ""),
    ]


def _visa_until(w):
    """The current visa's valid-until date (its document's expiry), DD/MM/YYYY; '' when the worker has no visa."""
    ends = [str(d.get("expiry") or "") for d in _current_visa(w) if d.get("expiry")]
    return _dmy(max(ends)) if ends else ""


def _pdf_or_page(out, data, writer, caption):
    """A stored document into the bundle: a PDF as it is, a picture on a page of its own. → 1 when it failed."""
    import pymupdf
    if data[:4] == b"%PDF":
        try:
            out.insert_pdf(pymupdf.open(stream=data, filetype="pdf"))
            return 0
        except Exception:
            return 1
    return idsheet.add_page(out, data, writer, caption)


def build_bundle(db, bucket, tenant, claims, wid, w, include, payload, build101, lang=None):
    """The bundle (see the module's text). lang: the sheet's language, the viewer's (English when none is sent). → {pdf, name, pages, parts (keys), labels (Hebrew), dropped, withheld}."""
    import pymupdf
    from signing import may_see_pay
    reader = Reader(bucket, tenant, wid)
    # the summary's names and the firm's (one get_all) read beside the files
    names_pool = concurrent.futures.ThreadPoolExecutor(max_workers=1)
    names = names_pool.submit(read_names, db, tenant, w, True)
    names_pool.shutdown(wait=False)
    requests = _requests(db, tenant, wid)
    writer = idsheet.Writer(FONT)
    sections = []  # (Hebrew label, key, pymupdf document) in order
    withheld = []
    dropped = 0
    stored_101 = False
    attached = set()  # the visa files already in the bundle: never repeated among the other documents
    # each visa file the form or the scans tried to place → (placed, pages dropped): only a placed one counts as attached;
    # one that could not be drawn goes on to the other documents (and its drop is not counted twice)
    visa_tried = {}
    visa_seen = set()  # every visa file the form or the scans asked for: one not there is already counted dropped by the reader

    docs = [d for d in (w.get("docs") if isinstance(w.get("docs"), list) else []) if isinstance(d, dict)]
    contracts_ = sorted([d for d in docs if d.get("type") == "contract"], key=lambda d: (not d.get("signed"), str(d.get("uploadedAt") or "")))
    sees_pay = may_see_pay(claims)

    def allowed(d):
        if contract_needs_pay(d.get("fileId"), requests) and not sees_pay:
            withheld.append("contract")
            return False
        return True

    stored = (_signed_form101_path(w, requests) or (w.get("docFileId") if kept_in_file(w) else None)) if include.get("form101") else None
    preview = bool(include.get("form101")) and not stored and not _signed(w)
    if preview and payload is None:
        raise Refused(400, E_NO_FORM101)
    contract = next((d for d in contracts_[:1] if allowed(d)), None) if include.get("contract") else None
    # Every file the bundle will certainly read, in one parallel round (the reader keeps them for the parts below). Not
    # what may stay unread — a visa a signed Form 101 already holds, a withheld contract: read ahead, it would count
    # toward MAX_BYTES (a false 413); those are read, if at all, where they are needed.
    plan = [stored] if stored else []
    if preview:
        plan += _preview_paths(w, requests, with_pages=not include.get("scans"))
    if contract:
        plan.append(contract.get("fileId"))
    if include.get("scans") and not stored:
        plan += _preview_paths(w, requests, with_pages=True, sig=False)
    if include.get("docs"):
        visa_files = {str(d.get("fileId")) for d in _current_visa(w)}
        plan += [d.get("fileId") for d in _current_docs(docs) if d.get("type") != "contract" and str(d.get("fileId") or "") not in visa_files]
    reader.read(plan)

    if include.get("form101"):
        if stored:
            data = reader.read([stored]).get(stored)
            if data:
                try:
                    held = _visa_frozen_with(stored, requests)
                    signed_doc = pymupdf.open(stream=data, filetype="pdf")
                    current = {str(x.get("fileId")) for x in _current_visa(w)}
                    if held and current and not current <= held:
                        # a newer visa replaces the one the signing froze, everywhere (owner, 2026-12-17): the frozen
                        # visa's pages (the last ones, captioned Visa) are left out of the copy given; the newer visa
                        # is attached after it below. With no visa left on the worker, the signed copy stays whole.
                        _drop_visa_pages(signed_doc)
                        held = set()
                    sections.append(("טופס 101" + (" (חתום)" if _signed(w) else ""), "form101-signed" if _signed(w) else "form101-stored",
                                     signed_doc))
                    if held:
                        # a signing that froze the visa holds its pages after the form's: the summary's list names it
                        # on a line of its own (owner, 2026-12-17); nothing more goes into the PDF
                        sections.append(("ויזה", None, None))
                    stored_101 = True
                    attached |= held
                except Exception:
                    dropped += 1
            if stored_101:
                # A Form 101 signed before its signing froze the visa (or a newer visa since): the worker's current visa
                # is attached right after it, its own pages captioned Visa — the signed file itself never changes
                # (owner, 2026-12-17: the downloaded Form 101 carries the visa, no new signature needed).
                visa = [p for p in _visa_of(w, reader, visa_seen) if p["fileId"] not in attached]
                if visa:
                    one = pymupdf.open()
                    for p in visa:
                        before = one.page_count
                        lost = idsheet.add_visa(one, p["data"], writer, idsheet.lang_of(lang))
                        dropped += lost
                        visa_tried[p["fileId"]] = (one.page_count > before, lost)
                    if one.page_count:
                        sections.append(("ויזה", "visa", one))
        elif _signed(w):
            dropped += 1  # signed, but its signed copy is not found: never a preview in its place
        else:
            doc, d = _form101_preview(w, payload, requests, reader, build101, with_pages=not include.get("scans"), lang=lang, visas=visa_tried, seen=visa_seen)
            dropped += d
            sections.append(("טופס 101 (טיוטה)", "form101-preview", doc))

    if contract:
        for d in (contract,):
            data = reader.read([d.get("fileId")]).get(str(d.get("fileId") or ""))
            if data:
                one = pymupdf.open()
                dropped += _pdf_or_page(one, data, writer, "חוזה")
                if one.page_count:
                    sections.append(("חוזה" + (" (חתום)" if d.get("signed") else ""), "contract", one))

    if include.get("scans") and not stored_101:
        pages = _pages_of(w, reader) + _visa_of(w, reader, visa_seen)
        if pages:
            one = pymupdf.open()
            labels, keys, d = idsheet.add_scans(one, pages, w.get("docType") == "passport", FONT, lang, visa_out=visa_tried)
            dropped += d
            if one.page_count:
                sections.append((" · ".join(labels), ",".join(keys), one))

    # attached: a visa whose pages were placed, and one asked for but not there (the reader counted it; the documents
    # would only read it again); one there but not drawn goes on to the documents
    attached |= {f for f, (placed, _lost) in visa_tried.items() if placed} | (visa_seen - set(visa_tried))

    if include.get("docs"):
        # only each type's latest upload (an older one is replaced — owner, 2026-12-17: no duplicates; currentDocs in
        # src/manager/logic/workers.ts, the same rule); every "other" document; no older contract
        cur = _current_docs(docs)
        rest = [d for d in cur if d.get("type") != "contract" and str(d.get("fileId") or "") not in attached]
        got = reader.read([d.get("fileId") for d in rest])
        for d in rest:
            data = got.get(str(d.get("fileId") or ""))
            if not data:
                continue
            one = pymupdf.open()
            label = HE_DOC_TYPES.get(d.get("type"), "מסמך")
            lost = _pdf_or_page(one, data, writer, label)
            tried = visa_tried.get(str(d.get("fileId") or ""))
            if tried:
                # a visa the form or the scans could not draw: its drop is already counted — once; drawn here after all,
                # that drop is taken back
                lost = lost if one.page_count else 0
                if one.page_count:
                    dropped -= tried[1]
            dropped += lost
            if one.page_count:
                sections.append((label, "doc", one))

    found = names.result()
    out = pymupdf.open()
    summary_page(out, summary_rows(db, tenant, w, found), [s[0] for s in sections], (w.get("name") or "").strip() or "עובד")
    for _label, _key, doc in sections:
        if doc is not None:
            out.insert_pdf(doc)
    data = out.tobytes(garbage=4, deflate=True)
    if len(data) > MAX_BYTES:
        raise Refused(413, E_TOO_BIG)
    firm = found.get(_path(db.collection("tenants").document(tenant)))
    name = file_name(w, ((firm or {}).get("companyName") or ""))
    return {"pdf": data, "name": name, "pages": out.page_count, "parts": ["summary"] + [s[1] for s in sections if s[1]],
            "labels": [s[0] for s in sections], "dropped": dropped + reader.dropped, "withheld": sorted(set(withheld))}


def build_preview(db, bucket, tenant, wid, w, payload, build101, lang=None):
    """The Form 101 preview alone, with its pages. → as build_bundle."""
    if payload is None:
        raise Refused(400, E_NO_FORM101)
    reader = Reader(bucket, tenant, wid)
    requests = _requests(db, tenant, wid)
    reader.read(_preview_paths(w, requests, with_pages=True))  # every file the preview reads, in one parallel round
    built = []
    doc, dropped = _form101_preview(w, payload, requests, reader, build101, with_pages=True, lang=lang, bytes_too=built)
    # nothing appended: the builder's bytes are the PDF (already saved with garbage=4) — not serialized a second time
    data = built[0] if built and built[0] is not None else doc.tobytes(garbage=4, deflate=True)
    if len(data) > MAX_BYTES:
        raise Refused(413, E_TOO_BIG)
    name = re.sub(r"[\\/:*?\"<>|]", " ", (w.get("name") or "worker").strip()) + " - Form 101.pdf"
    return {"pdf": data, "name": name, "pages": doc.page_count, "parts": ["form101-preview"], "labels": ["טופס 101 (טיוטה)"],
            "dropped": dropped + reader.dropped, "withheld": []}


def media_type(data):
    """A stored file's type from its first bytes (the app shows it as it is)."""
    if data[:4] == b"%PDF":
        return "application/pdf"
    if data[:3] == bytes((0xFF, 0xD8, 0xFF)):
        return "image/jpeg"
    if data[:8] == bytes((0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A)):
        return "image/png"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    return "application/octet-stream"


def _safe_name(name, fallback):
    n = re.sub(r"[\\/:*?\"<>|]", " ", str(name or "").strip())
    return n or fallback


def _one_file(bucket, tenant, wid, path, name):
    """The file at path, read only under the worker's folder. → the answer, or Refused(404)."""
    reader = Reader(bucket, tenant, wid)
    data = reader.read([path]).get(path) if path else None
    if not data:
        raise Refused(404, E_NO_FILE)
    mt = media_type(data)
    ext = {"application/pdf": ".pdf", "image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp"}.get(mt, "")
    name = _safe_name(name, "document")
    if ext and not name.lower().endswith(ext) and not re.search(r"\.[a-z0-9]{2,4}$", name.lower()):
        name += ext
    return {"pdf": data, "name": name, "pages": 0, "parts": ["file"], "dropped": 0, "withheld": [], "mediaType": mt}


def get_file(db, bucket, tenant, claims, wid, w, file_id):
    """One stored file the worker's record names: its Form 101 (`docFileId`) or a `docs[]` entry's file. A contract
    entry needs a login that sees pay unless its sign request printed none."""
    from signing import may_see_pay
    fid = str(file_id or "")
    if not fid:
        raise Refused(404, E_NO_FILE)
    if fid == str(w.get("docFileId") or ""):
        return _one_file(bucket, tenant, wid, fid, (w.get("name") or "worker").strip() + " - Form 101.pdf")
    for d in w.get("docs") or []:
        if isinstance(d, dict) and str(d.get("fileId") or "") == fid:
            if d.get("type") == "contract" and contract_needs_pay(fid, _requests(db, tenant, wid)) and not may_see_pay(claims):
                raise Refused(403, E_PAY)
            return _one_file(bucket, tenant, wid, fid, d.get("name") or d.get("type") or "document")
    raise Refused(404, E_NO_FILE)


def get_signed(db, bucket, tenant, claims, wid, w, rid, which):
    """A signed request's stored part (form101 / contract) of this worker; the contract by the pay rule."""
    from signing import may_see_pay
    rid, which = str(rid or ""), str(which or "")
    if not rid or "/" in rid or which not in ("form101", "contract"):
        raise Refused(404, E_NO_FILE)
    s = db.collection("tenants").document(tenant).collection("signRequests").document(rid).get()
    r = (s.to_dict() or {}) if s.exists else {}
    part = ((r.get("parts") or {}).get(which) or {}) if r.get("workerId") == wid and r.get("status") == "signed" else {}
    if not part.get("path"):
        raise Refused(404, E_NO_FILE)
    if which == "contract" and r.get("printPay") is not False and not may_see_pay(claims):
        raise Refused(403, E_PAY)
    fallback = (w.get("name") or "worker").strip() + (" - Form 101.pdf" if which == "form101" else " - contract.pdf")
    return _one_file(bucket, tenant, wid, part["path"], part.get("name") or fallback)


def run(db, bucket, claims, body, build101):
    """One call of `worker_docs` → {pdf, name, pages, parts, dropped, withheld}, or {error, status}."""
    try:
        tenant = tenant_of(claims, body)
        action = str(body.get("action") or "")
        if action not in ("bundle", "form101", "file", "signed"):
            raise Refused(400, E_ACTION)
        wid = str(body.get("workerId") or "")
        w = worker_of(db, tenant, claims, wid)
        if action == "file":
            return get_file(db, bucket, tenant, claims, wid, w, body.get("fileId"))
        if action == "signed":
            return get_signed(db, bucket, tenant, claims, wid, w, body.get("requestId"), body.get("which"))
        payload = _clean_form101(body.get("form101"))
        if action == "form101":
            return build_preview(db, bucket, tenant, wid, w, payload, build101, body.get("lang"))
        raw = body.get("include") if isinstance(body.get("include"), dict) else {}
        include = {k: raw.get(k) is True for k in INCLUDE}
        return build_bundle(db, bucket, tenant, claims, wid, w, include, payload, build101, lang=body.get("lang"))
    except Refused as e:
        return {"error": e.error, "status": e.status}


def headers(out):
    """The answer's headers for a built PDF (raw application/pdf, read by the app through CORS)."""
    return {
        "Content-Type": out.get("mediaType") or "application/pdf",
        "Content-Disposition": "inline; filename=\"data\"; filename*=UTF-8''" + quote(out["name"]),
        "X-Pages": str(out["pages"]), "X-Parts": ",".join(out["parts"]), "X-Dropped": str(out["dropped"]),
        "X-Withheld": ",".join(out["withheld"]), "X-Name": quote(out["name"]),
        "Access-Control-Expose-Headers": EXPOSE, "Cache-Control": "no-store",
    }
