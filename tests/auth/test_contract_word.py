"""A Word contract template filled in Word (docs/contracts.md → Word templates): the version keeps its .docx; a worker's
send, a client's send and a move freeze it with its hash; every build fills the marks in the .docx and turns it into a
PDF (here a stand-in for the docx2pdf service, contracts.set_converter), then draws the pictures on it; a .docx changed,
gone or another firm's is a broken contract; the service not answering keeps nothing and says "try again"; an old
request and a PDF template build exactly as before; the server's own call to the service (retries, its identity).
LibreOffice itself is not needed here — the real conversion is checked by test_docx2pdf.py (CI)."""

import base64
import hashlib
import io
import os
import sys
import threading
import xml.etree.ElementTree as ET
import zipfile

import pytest

sys.path.append(os.path.join(os.path.dirname(__file__), "..", "..", "functions"))  # after functions-auth: its main stays `main`
sys.path.append(os.path.join(os.path.dirname(__file__), "..", "..", "functions-auth"))
sys.path.insert(0, os.path.dirname(__file__))

import pymupdf  # noqa: E402
import client_signing  # noqa: E402
import contracts  # noqa: E402
import signing  # noqa: E402
import transfer  # noqa: E402
from test_contracts import Bucket, Db, _b64, _pdf  # noqa: E402
from test_signing import OWNER, STAFF_NO_PAY, PNG, build101, finder  # noqa: E402

WNS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
STAFF = {"uid": "u7", "role": "staff", "tenantId": "t1", "rt": ["workers"]}


def word(lines):
    """A small .docx: one paragraph per line, each split into runs at the braces (as Word often does)."""
    def runs(line):
        out = ""
        for piece in line.replace("{{", "\x00{{").replace("}}", "}}\x00").split("\x00"):
            if piece:
                out += '<w:r><w:t xml:space="preserve">' + piece.replace("&", "&amp;").replace("<", "&lt;") + "</w:t></w:r>"
        return out
    doc = ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="' + WNS + '"><w:body>'
           + "".join("<w:p>" + runs(x) + "</w:p>" for x in lines) + "</w:body></w:document>")
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr(zipfile.ZipInfo("[Content_Types].xml", (2026, 1, 1, 0, 0, 0)), "<Types/>")
        z.writestr(zipfile.ZipInfo("word/document.xml", (2026, 1, 1, 0, 0, 0)), doc)
    return out.getvalue()


def lines_of(docx):
    root = ET.fromstring(zipfile.ZipFile(io.BytesIO(docx)).read("word/document.xml"))
    return ["".join(t.text or "" for t in p.iter("{%s}t" % WNS)) for p in root.iter("{%s}p" % WNS)]


class Converter:
    """A stand-in for the docx2pdf service: each paragraph's text on its own line of a PDF (as LibreOffice lays it out,
    Latin text only here). Remembers what it was given; `fail` makes it the service not answering."""
    def __init__(self):
        self.got, self.fail, self.lock = [], False, threading.Lock()

    def __call__(self, docx):
        with self.lock:
            self.got.append(docx)
        if self.fail:
            raise contracts.ConvertUnavailable("HTTP 503")
        doc = pymupdf.open()
        page = doc.new_page()
        for i, line in enumerate(lines_of(docx)):
            page.insert_text((50, 80 + 30 * i), line, fontsize=12)
        return doc.tobytes()


LINES = ["Name: {{given}}   ID: {{id}}", "Rate: {{rate}} per hour", "Firm: {{company}}",
         "Signature: {{signature}}     Date: {{sign_date}}", "Client: {{client_name}} {{client_rate}}  Sign: {{client_signature}}"]


@pytest.fixture
def conv():
    c = Converter()
    contracts.set_converter(c)
    contracts._pdf_cache.clear()
    yield c
    contracts.set_converter(None)
    contracts._pdf_cache.clear()


def _save_word(db, bucket, claims=OWNER, kind="worker", lines=LINES, **kw):
    """A Word template uploaded: prepare (the .docx converted with the admin's token — here the stand-in) and save it."""
    dx = word(lines)
    c = Converter()
    p = contracts.run(db, bucket, claims, {"action": "prepare", "docxBase64": _b64(dx), "name": "Word", "kind": kind}, docx=c)
    assert p["ok"] and p["word"], p
    t = contracts.run(db, bucket, claims, dict({"action": "save", "pdfBase64": p["lightBase64"], "docxBase64": _b64(dx), "name": "Word",
                                                "kind": kind}, **kw))
    assert t.get("ok"), t
    return t["template"], dx


def same_pdf(a, b):
    """The same document: every page's text with its places, and its pictures (a PDF's own ids differ between saves)."""
    da, db_ = pymupdf.open(stream=a), pymupdf.open(stream=b)
    return da.page_count == db_.page_count and all(
        pa.get_text("words") == pb.get_text("words") and [i[1:] for i in pa.get_images()] == [i[1:] for i in pb.get_images()]
        and [tuple(round(x, 1) for x in r["bbox"]) for r in pa.get_image_info()] == [tuple(round(x, 1) for x in r["bbox"]) for r in pb.get_image_info()]
        for pa, pb in zip(da, db_))


def _tpl(db, tid, tenant="t1"):
    return db.data[("tenants", tenant, "contractTemplates", tid)]


# ---- the template keeps its .docx ---------------------------------------------------------------------------------

def test_prepare_fills_the_sample_in_word_and_save_keeps_the_docx_with_its_hash(conv):
    db, bucket = Db(), Bucket()
    dx = word(LINES)
    c = Converter()
    p = contracts.run(db, bucket, OWNER, {"action": "prepare", "docxBase64": _b64(dx), "name": "Word"}, docx=c)
    # converted twice, side by side (in either order): the file as it came (marks, preview) and the sample filled in Word
    sample = [g for g in c.got if g != dx]
    assert p["word"] and len(c.got) == 2 and dx in c.got and len(sample) == 1 and "Name: ישראל   ID: 123456782" in lines_of(sample[0])
    assert "{{signature}}" in lines_of(sample[0])[3]  # the picture mark left for the PDF stage
    t = contracts.run(db, bucket, OWNER, {"action": "save", "pdfBase64": p["lightBase64"], "docxBase64": _b64(dx), "name": "Word"})["template"]
    rec, v1 = _tpl(db, t["id"]), db.data[("tenants", "t1", "contractTemplates", t["id"], "versions", "1")]
    path = "tenants/t1/contracts/" + t["id"] + "/v1.docx"
    assert v1["docxFileId"] == path and v1["docxSha256"] == hashlib.sha256(dx).hexdigest() and bucket.store[path] == dx
    assert rec["docxFileId"] == path and rec["docxSha256"] == v1["docxSha256"] and rec["source"] == "word" and v1["fileId"].endswith("/v1.pdf")
    assert t["hasDocx"] and t["fromWord"]
    # a sample again with the .docx (the upload window's resample, a mark placed by hand) goes through Word too: the same
    # filled file, converted once in this process (the cache), the placed mark drawn on it
    s = contracts.run(db, bucket, OWNER, {"action": "sample", "pdfBase64": p["lightBase64"], "docxBase64": _b64(dx),
                                          "placed": [{"mark": "phone", "page": 0, "x": 300, "y": 400, "w": 120, "h": 14}]}, docx=c)
    assert s["ok"] and len(c.got) == 2 and "050-1234567" in pymupdf.open(stream=base64.b64decode(s["sampleBase64"]))[0].get_text()


def test_a_new_version_has_new_files_and_a_pdf_replace_clears_the_docx(conv):
    db, bucket = Db(), Bucket()
    t, dx = _save_word(db, bucket)
    dx2 = word(["Second {{given}}"])
    p = contracts.run(db, bucket, OWNER, {"action": "prepare", "docxBase64": _b64(dx2), "name": "W2"}, docx=Converter())
    contracts.run(db, bucket, OWNER, {"action": "save", "pdfBase64": p["lightBase64"], "docxBase64": _b64(dx2), "replaceId": t["id"]})
    base = "tenants/t1/contracts/" + t["id"]
    assert bucket.store[base + "/v1.docx"] == dx and bucket.store[base + "/v2.docx"] == dx2 and _tpl(db, t["id"])["docxFileId"] == base + "/v2.docx"
    # a PDF in its place: the template is a PDF one again; the .docx files of the old versions stay
    r = contracts.run(db, bucket, OWNER, {"action": "save", "pdfBase64": _b64(_pdf()), "replaceId": t["id"]})["template"]
    rec = _tpl(db, t["id"])
    assert rec["docxFileId"] is None and rec["docxSha256"] is None and rec["source"] == "pdf" and not r["hasDocx"] and not r["fromWord"]
    assert "docxFileId" not in db.data[("tenants", "t1", "contractTemplates", t["id"], "versions", "3")]
    assert base + "/v1.docx" in bucket.store and base + "/v2.docx" in bucket.store


def test_a_broken_word_file_is_refused_at_save_and_nothing_is_stored():
    db, bucket = Db(), Bucket()
    r = contracts.run(db, bucket, OWNER, {"action": "save", "pdfBase64": _b64(_pdf()), "docxBase64": _b64(b"PK\x03\x04 not a zip"), "name": "x"})
    assert r == {"error": contracts.E_BAD_DOCX} and not bucket.store and not [k for k in db.data if "contractTemplates" in k]


def test_an_upload_that_fails_leaves_no_half_version():
    db, bucket = Db(), Bucket()
    real = bucket.blob

    def blob(path):
        b = real(path)
        if path.endswith(".docx"):
            def boom(*a, **k):
                raise RuntimeError("storage down")
            b.upload_from_string = boom
        return b
    bucket.blob = blob
    with pytest.raises(RuntimeError):
        contracts.run(db, bucket, OWNER, {"action": "save", "pdfBase64": _b64(_pdf()), "docxBase64": _b64(word(LINES)), "name": "x"})
    assert not bucket.store and not [k for k in db.data if "versions" in k]


def test_a_hard_delete_removes_the_docx_and_a_soft_one_keeps_it(conv):
    db, bucket = Db(), Bucket()
    t, _ = _save_word(db, bucket)
    path = _tpl(db, t["id"])["docxFileId"]
    contracts.run(db, bucket, OWNER, {"action": "delete", "id": t["id"]})
    assert path not in bucket.store
    t, _ = _save_word(db, bucket)
    path = _tpl(db, t["id"])["docxFileId"]
    _tpl(db, t["id"])["signedCount"] = 1  # someone signed on it: soft
    contracts.run(db, bucket, OWNER, {"action": "delete", "id": t["id"]})
    assert path in bucket.store and _tpl(db, t["id"])["deletedAt"]


def test_the_template_s_sample_is_filled_in_word_for_any_manager(conv):
    db, bucket = Db(), Bucket()
    t, _ = _save_word(db, bucket)
    contracts._pdf_cache.clear()
    f = contracts.run(db, bucket, STAFF, {"action": "file", "id": t["id"], "sample": True})
    text = pymupdf.open(stream=base64.b64decode(f["pdfBase64"]))[0].get_text()
    assert "123456782" in text and "{{id}}" not in text and len(conv.got) == 1  # a staff login: the functions' own conversion
    # a .docx that is not the one saved: refused
    bucket.store[_tpl(db, t["id"])["docxFileId"]] = word(["changed"])
    assert contracts.run(db, bucket, STAFF, {"action": "file", "id": t["id"], "sample": True}) == {"error": contracts.E_BAD_DOCX}
    conv.fail = True
    contracts._pdf_cache.clear()
    bucket.store[_tpl(db, t["id"])["docxFileId"]] = word(LINES)
    assert contracts.run(db, bucket, STAFF, {"action": "file", "id": t["id"], "sample": True}) == {"error": contracts.E_CONVERT_BUSY}


def test_an_old_word_made_template_is_told_once_and_light_keeps_the_producer():
    db, bucket = Db(), Bucket()
    doc = pymupdf.open(stream=_pdf())
    doc.set_metadata({"producer": "LibreOffice 7.5", "creator": "Writer"})
    lit, _ = contracts.light(doc.tobytes())
    assert "LibreOffice" in (pymupdf.open(stream=lit).metadata or {}).get("producer", "")
    col = db.collection("tenants").document("t1").collection("contractTemplates")
    for tid, data in (("old-word", lit), ("old-pdf", _pdf())):
        bucket.store["tenants/t1/contracts/" + tid + "/v1.pdf"] = data
        col.document(tid).set({"name": tid, "fileId": "tenants/t1/contracts/" + tid + "/v1.pdf", "version": 1})
    rows = {r["id"]: r for r in contracts.run(db, bucket, OWNER, {"action": "list", "kind": "all"})["templates"]}
    assert rows["old-word"]["fromWord"] and not rows["old-word"]["hasDocx"] and not rows["old-pdf"]["fromWord"]
    assert _tpl(db, "old-word")["source"] == "word" and _tpl(db, "old-pdf")["source"] == "pdf"  # learned once, written back
    # a staff login's list never writes
    col.document("old-x").set({"name": "x", "fileId": "tenants/t1/contracts/old-word/v1.pdf"})
    contracts.run(db, bucket, STAFF, {"action": "list", "kind": "all"})
    assert "source" not in _tpl(db, "old-x")


def test_without_a_docx_the_fill_is_exactly_the_pdf_way():
    out, _ = contracts.light(_pdf())
    v = dict(contracts.SAMPLE_VALUES)
    assert same_pdf(contracts.fill_template(out, v, None, PNG), contracts.fill(out, v, None, PNG))


# ---- a worker's signing -----------------------------------------------------------------------------------------

def _worker_setup(conv):
    db, bucket = Db(), Bucket()
    w = db.collection("tenants").document("t1").collection("workers")
    w.document("w1").set({"name": "Avi Cohen", "token": "tok-avi",
                          "scanPages": [{"fileId": "tenants/t1/workers/w1/pages/1-0-id_front.jpg", "kind": "id_front", "primary": True}]})
    bucket.store["tenants/t1/workers/w1/pages/1-0-id_front.jpg"] = b"\xff\xd8jpeg"
    t, dx = _save_word(db, bucket)
    conv.got.clear()
    return db, bucket, t, dx


def _send(db, bucket, t, claims=OWNER, values=None, date="01/09/2026"):
    return signing.run(db, bucket, claims, {"action": "send", "workerId": "w1", "templateId": t["id"],
                                            "values": values or {"given": "Avi", "id": "123456782", "rate": "40 ₪", "company": "Firm Ltd"},
                                            "form101": {"given": "Avi"}, "signDate": date}, build101)


def _w(db, bucket, **body):
    return signing.run_worker(db, bucket, dict(body, token="tok-avi"), build101, finder=finder(db))


def _req(db, coll="signRequests"):
    return next(d for p, d in db.data.items() if len(p) == 4 and p[2] == coll)


def test_the_send_freezes_the_docx_and_every_build_fills_it_in_word(conv):
    db, bucket, t, dx = _worker_setup(conv)
    assert _send(db, bucket, t)["ok"]
    req = _req(db)
    assert req["templateDocxPath"] == "tenants/t1/contracts/" + t["id"] + "/v1.docx" and req["templateDocxSha256"] == hashlib.sha256(dx).hexdigest()
    # the send's dry run converted the filled .docx: the values are in the text, the signature mark kept
    filled = lines_of(conv.got[-1])
    assert filled[0] == "Name: Avi   ID: 123456782" and filled[1] == "Rate: 40 ₪ per hour" and filled[3].startswith("Signature: {{signature}}")
    assert "{{client_name}}" not in filled[4] and "{{client_signature}}" not in filled[4]  # the other signer's marks emptied
    v = _w(db, bucket, action="view", which="contract")
    text = pymupdf.open(stream=base64.b64decode(v["pdfBase64"]))[0].get_text()
    assert "Name: Avi   ID: 123456782" in text and "01/09/2026" in text and "{{" not in text
    assert _w(db, bucket, action="sign", signaturePng=base64.b64encode(PNG).decode())["ok"]
    assert _w(db, bucket, action="build", which="contract")["ok"]
    built = pymupdf.open(stream=bucket.store[_req(db)["parts"]["contract"]["path"]])
    assert "123456782" in built[0].get_text() and "{{" not in built[0].get_text() and len(built[0].get_images()) == 1  # the signature


def test_a_changed_gone_or_other_firm_s_docx_is_a_broken_contract(conv):
    db, bucket, t, dx = _worker_setup(conv)
    path = _tpl(db, t["id"])["docxFileId"]
    bucket.store[path] = word(["another text {{given}}"])
    assert _send(db, bucket, t) == {"error": signing.E_CONTRACT_BROKEN}
    bucket.store[path] = dx
    assert _send(db, bucket, t)["ok"]
    rid = next(p[3] for p in db.data if len(p) == 4 and p[2] == "signRequests")
    ref = db.collection("tenants").document("t1").collection("signRequests").document(rid)
    del bucket.store[path]
    assert _w(db, bucket, action="view", which="contract") == {"error": signing.E_CONTRACT_BROKEN}
    bucket.store[path] = dx
    # a request naming another firm's file is never read, whatever its hash
    bucket.store["tenants/t2/contracts/x/v1.docx"] = dx
    ref.update({"templateDocxPath": "tenants/t2/contracts/x/v1.docx"})
    assert _w(db, bucket, action="view", which="contract") == {"error": signing.E_CONTRACT_BROKEN}
    with pytest.raises(signing.TemplateBroken):
        signing.template_files(bucket, "", None, "tenants/t2/contracts/x/v1.docx", hashlib.sha256(dx).hexdigest(), "t1")


def test_an_old_request_and_a_pdf_template_build_exactly_as_before(conv):
    db, bucket, t, dx = _worker_setup(conv)
    p = contracts.run(db, bucket, OWNER, {"action": "prepare", "pdfBase64": _b64(_pdf()), "name": "PDF"})
    pt = contracts.run(db, bucket, OWNER, {"action": "save", "pdfBase64": p["lightBase64"], "name": "PDF"})["template"]
    assert _send(db, bucket, pt)["ok"]
    req = _req(db)
    assert "templateDocxPath" not in req and not conv.got
    v = _w(db, bucket, action="view", which="contract")
    values = dict(req["values"], sign_date="01/09/2026", today=signing.today_il())
    want = contracts.fill(bucket.store[req["templatePath"]], values, req["placed"], None, seal=None)
    assert same_pdf(base64.b64decode(v["pdfBase64"]), want) and not conv.got  # never the service


def test_pay_stays_empty_for_a_login_that_does_not_see_it(conv):
    db, bucket, t, dx = _worker_setup(conv)
    assert _send(db, bucket, t, claims=STAFF_NO_PAY, values={"given": "Avi", "id": "1", "rate": ""}, date="")["ok"]
    assert lines_of(conv.got[-1])[1] == "Rate:  per hour"


def test_the_service_not_answering_keeps_nothing_and_a_retry_finishes(conv):
    db, bucket, t, dx = _worker_setup(conv)
    conv.fail = True
    assert _send(db, bucket, t) == {"error": signing.E_CONVERT_BUSY} and not [p for p in db.data if "signRequests" in p]
    conv.fail = False
    assert _send(db, bucket, t)["ok"]
    contracts._pdf_cache.clear()
    conv.fail = True
    assert _w(db, bucket, action="view", which="contract") == {"error": signing.E_CONVERT_BUSY}
    assert _w(db, bucket, action="sign", signaturePng=base64.b64encode(PNG).decode()) == {"error": signing.E_CONVERT_BUSY}
    assert _req(db)["status"] == "sent" and not [k for k in bucket.store if "/signature/" in k]
    conv.fail = False
    assert _w(db, bucket, action="sign", signaturePng=base64.b64encode(PNG).decode())["ok"]
    contracts._pdf_cache.clear()
    conv.fail = True
    assert _w(db, bucket, action="build", which="contract") == {"error": signing.E_CONVERT_BUSY}
    req = _req(db)
    assert not (req.get("buildErrors") or {}).get("contract") and "contract" not in (req.get("parts") or {})
    conv.fail = False
    assert _w(db, bucket, action="build", which="contract")["ok"] and "contract" in _req(db)["parts"]


def test_form_101_and_the_word_contract_build_at_once(conv):
    db, bucket, t, dx = _worker_setup(conv)
    _send(db, bucket, t)
    assert _w(db, bucket, action="sign", signaturePng=base64.b64encode(PNG).decode())["ok"]
    contracts._pdf_cache.clear()
    out = {}
    threads = [threading.Thread(target=lambda wh=wh: out.__setitem__(wh, _w(db, bucket, action="build", which=wh))) for wh in signing.WHICH]
    [x.start() for x in threads]
    [x.join() for x in threads]
    assert out["form101"]["ok"] and out["contract"]["ok"] and _req(db)["status"] == "signed"


# ---- a client's contract ----------------------------------------------------------------------------------------

def test_a_client_s_word_contract_is_frozen_filled_in_word_and_billing_stays_empty_without_its_right(conv):
    db, bucket = Db(), Bucket()
    db.collection("tenants").document("t1").collection("clients").document("c1").set({"name": "Site A"})
    t, dx = _save_word(db, bucket, kind="client")
    conv.got.clear()
    staff = {"uid": "u2", "role": "staff", "tenantId": "t1", "rt": ["clients", "firmSign"]}  # no client billing
    r = signing.run(db, bucket, staff, {"action": "clientSend", "clientId": "c1", "templateId": t["id"], "values": {"company": "Firm"},
                                        "way": "person"}, build101)
    assert r["ok"]
    req = _req(db, "clientSignRequests")
    assert req["templateDocxPath"].endswith("/v1.docx") and req["templateDocxSha256"] == hashlib.sha256(dx).hexdigest()
    v = signing.run(db, bucket, staff, {"action": "clientView", "id": r["id"]}, build101)
    assert v["ok"], v
    filled = lines_of(conv.got[-1])
    assert filled[4].startswith("Client: Site A ") and "Sign: {{client_signature}}" in filled[4] and "{{client_rate}}" not in filled[4]
    assert "{{signature}}" not in filled[3]  # the worker's signature mark: emptied in a client's contract
    assert signing.run(db, bucket, staff, {"action": "clientSign", "id": r["id"], "signaturePng": base64.b64encode(PNG).decode()}, build101)["ok"]
    b = signing.run(db, bucket, staff, {"action": "clientBuild", "id": r["id"]}, build101)
    assert b["ok"], b
    built = pymupdf.open(stream=bucket.store[b["part"]["path"]])
    assert "Site A" in built[0].get_text() and len(built[0].get_images()) == 1
    # its .docx changed after the send: refused at the next view of another send
    bucket.store[req["templateDocxPath"]] = word(["x"])
    r2 = signing.run(db, bucket, staff, {"action": "clientSend", "clientId": "c1", "templateId": t["id"], "values": {}, "way": "person"}, build101)
    assert r2 == {"error": signing.E_CONTRACT_BROKEN}


# ---- a move to another firm -------------------------------------------------------------------------------------

def test_a_move_freezes_the_new_firm_s_docx_and_reads_only_its_files(conv):
    from test_transfer import ADMIN2, GDb
    db, bucket = GDb(), Bucket()
    db.collection("tenants").document("t2").set({"companyName": "New Firm"})
    db.collection("tenants").document("t1").collection("workers").document("w1").set({
        "name": "Avi Cohen", "token": "tok-avi", "docGiven": "אבי", "docSurname": "כהן", "docId": "123456782", "docKeys": ["123456782"],
        "scanPages": [{"fileId": "tenants/t1/workers/w1/pages/1-0-id_front.jpg", "kind": "id_front", "primary": True}]})
    bucket.store["tenants/t1/workers/w1/pages/1-0-id_front.jpg"] = b"\xff\xd8jpeg"
    t, dx = _save_word(db, bucket, claims=ADMIN2)
    signing.run(db, bucket, ADMIN2, {"action": "transferAsk", "docNumber": "123456782"}, build101)
    tw = lambda **b: signing.run_worker(db, bucket, dict(b, token="tok-avi", transfer=True), build101, finder=finder(db))
    v = tw(action="view", which="contract")
    assert v["ok"] and "123456782" in pymupdf.open(stream=base64.b64decode(v["pdfBase64"]))[0].get_text()
    assert tw(action="sign", signaturePng=base64.b64encode(PNG).decode())["ok"]
    fz = next(d for p, d in db.data.items() if p[0] == "transferRequests")["frozen"]
    assert fz["templateDocxPath"] == "tenants/t2/contracts/" + t["id"] + "/v1.docx" and fz["templateDocxSha256"] == hashlib.sha256(dx).hexdigest()
    assert transfer._frozen_pdf(bucket, {"frozen": fz, "toTenant": "t2"}, "contract", build101, PNG)[0][:4] == b"%PDF"
    with pytest.raises(signing.TemplateBroken):  # never a file of another firm, though the request names it
        transfer._frozen_pdf(bucket, {"frozen": fz, "toTenant": "t1"}, "contract", build101, PNG)
    assert tw(action="build", which="contract")["ok"]


# ---- the signed archive -----------------------------------------------------------------------------------------

def test_the_archive_keeps_the_docx_beside_the_template():
    import signed_archive
    from test_signed_archive import BASE, CTR, REQ, T, WORKER, _world
    db, b = _world()
    path = "tenants/t1/contracts/tp/v2.docx"
    b.store[path] = b"PK docx bytes"
    assert signed_archive.put(db, b, T, CTR, WORKER, [dict(REQ, templateDocxPath=path)])
    got = sorted(k for k in b.store if k.startswith(BASE) and k.endswith(".docx"))
    assert got == [BASE + "Contracts/2026-11-03 Hourly - template v2 r1abcd.docx"] and b.store[got[0]] == b"PK docx bytes"
    note = [k for k in b.store if k.startswith(BASE + "Contracts/") and k.endswith(".json")]
    assert any(f["from"] == path for f in __import__("json").loads(b.store[note[0]])["files"])


# ---- the server's own call of the docx2pdf service --------------------------------------------------------------

class UrlDb(Db):
    def __init__(self, url="https://docx2pdf-x.run.app"):
        super().__init__()
        if url:
            self.collection("appConfig").document("docx2pdf").set({"url": url})


def test_a_build_s_conversion_uses_the_functions_identity_and_retries():
    calls, sleeps = [], []
    answers = [(503, None), (200, {"ok": True, "pdfBase64": base64.b64encode(b"%PDF-x").decode()})]

    def post(url, data, auth, timeout):
        calls.append((url, auth, timeout))
        return answers.pop(0)
    out = contracts.convert_docx(UrlDb(), b"PK", post=post, sleep=sleeps.append, token=lambda aud: "tok-for-" + aud)
    assert out == b"%PDF-x" and sleeps == [1] and calls[0][1] == "Bearer tok-for-https://docx2pdf-x.run.app" and calls[0][2] <= 60
    # three failures: the service is busy, not the template
    with pytest.raises(contracts.ConvertUnavailable):
        contracts.convert_docx(UrlDb(), b"PK", post=lambda *a: (503, None), sleep=lambda s: None, token=lambda a: "t")
    with pytest.raises(contracts.ConvertUnavailable):  # not reached at all
        contracts.convert_docx(UrlDb(), b"PK", post=lambda *a: (_ for _ in ()).throw(OSError("down")), sleep=lambda s: None, token=lambda a: "t")
    with pytest.raises(contracts.ConvertUnavailable):  # no address written
        contracts.convert_docx(UrlDb(url=""), b"PK", token=lambda a: "t")
    # the service refusing the file itself: the template is broken
    with pytest.raises(ValueError):
        contracts.convert_docx(UrlDb(), b"PK", post=lambda *a: (400, {"error": "LibreOffice could not convert it"}), sleep=lambda s: None, token=lambda a: "t")
    # an admin's upload still forwards the admin's own token, one call
    seen = []
    contracts.convert_docx(UrlDb(), b"PK", "Bearer admin", post=lambda u, d, a, t: (seen.append(a), (200, {"ok": True, "pdfBase64": ""}))[1])
    assert seen == ["Bearer admin"]


def _jwt(exp):
    import json
    enc = lambda o: base64.urlsafe_b64encode(json.dumps(o).encode()).decode().rstrip("=")
    return enc({"alg": "RS256"}) + "." + enc({"exp": exp}) + ".sig"


def test_the_functions_token_is_dropped_when_refused_and_never_reused_past_its_expiry(monkeypatch):
    """A token the metadata server made earlier may be near its expiry: it is reused only until exp less 5 minutes, and
    a 401/403 drops it, so the next try fetches a new one (not the same refused token for 50 minutes)."""
    import time as _time
    import urllib.request
    aud = "https://docx2pdf-x.run.app"
    fetched = []

    class Resp:
        def __init__(self, t): self.t = t
        def read(self): return self.t.encode()
        def __enter__(self): return self
        def __exit__(self, *a): return False

    def urlopen(req, timeout=None):
        t = _jwt(_time.time() + 3600) + str(len(fetched))
        fetched.append(t)
        return Resp(t)
    monkeypatch.setattr(urllib.request, "urlopen", urlopen)
    monkeypatch.setattr(contracts, "_tokens", {})
    # a cached token the service now refuses: dropped, the next try has a new one
    contracts._tokens[aud] = ("old-token", _time.time() + 3000)
    auths = []
    answers = [(401, None), (200, {"ok": True, "pdfBase64": base64.b64encode(b"%PDF-y").decode()})]

    def post(url, data, auth, timeout):
        auths.append(auth)
        return answers.pop(0)
    assert contracts.convert_docx(UrlDb(), b"PK", post=post, sleep=lambda s: None) == b"%PDF-y"
    assert auths[0] == "Bearer old-token" and auths[1] == "Bearer " + fetched[0] and len(fetched) == 1
    # a token with 10 minutes left is cached only 5 more minutes; one already within the margin is not cached at all
    assert contracts._tokens[aud][1] <= _time.time() + contracts.TOKEN_TTL_S
    monkeypatch.setattr(urllib.request, "urlopen", lambda req, timeout=None: Resp(_jwt(_time.time() + 600)))
    contracts._tokens.clear()
    contracts._server_id_token(aud)
    assert contracts._tokens[aud][1] <= _time.time() + 5 * 60 + 1
    monkeypatch.setattr(urllib.request, "urlopen", lambda req, timeout=None: Resp(_jwt(_time.time() + 120)))
    contracts._tokens.clear()
    contracts._server_id_token(aud)
    assert aud not in contracts._tokens


def test_the_docx2pdf_address_is_read_once_and_kept_for_a_while(monkeypatch):
    """C32: the service's address (appConfig/docx2pdf) is kept in the process for URL_TTL_S once found — one Firestore
    read for many conversions; '' (not deployed yet) is never kept; past the TTL it is read again."""
    reads = []

    class CountingDb(UrlDb):
        def collection(self, name):
            if name == "appConfig":
                reads.append(name)
            return super().collection(name)
    monkeypatch.setattr(contracts, "_url_hit", None)
    empty = CountingDb(url="")
    reads.clear()
    assert contracts.docx_service_url(empty) == "" and contracts.docx_service_url(empty) == "" and len(reads) == 2
    db = CountingDb()
    reads.clear()
    assert [contracts.docx_service_url(db) for _ in range(3)] == ["https://docx2pdf-x.run.app"] * 3 and len(reads) == 1
    now = __import__("time").time()
    monkeypatch.setattr(contracts.time, "time", lambda: now + contracts.URL_TTL_S + 1)
    contracts.docx_service_url(db)
    assert len(reads) == 2


def test_a_word_upload_converts_the_file_and_its_sample_at_once(conv):
    """perf review signing-contracts-9: prepare converts the Word file and its sample (filled in Word) side by side —
    each conversion waits here until the other has started — and each once."""
    both = threading.Barrier(2, timeout=10)

    class Slow(Converter):
        def __call__(self, docx):
            both.wait()
            return super().__call__(docx)
    db, bucket = Db(), Bucket()
    c = Slow()
    contracts._pdf_cache.clear()
    p = contracts.run(db, bucket, OWNER, {"action": "prepare", "docxBase64": _b64(word(LINES)), "name": "Word"}, docx=c)
    assert p["ok"] and p["word"] and p["sampleBase64"] and len(c.got) == 2
    texts = ["".join(lines_of(d)) for d in c.got]
    assert any("{{given}}" in t for t in texts) and any("123456782" in t for t in texts)   # the file and its sample
