"""The worker's documents built on request (functions/workerdocs.py, the `worker_docs` function; docs/workers.md →
Download data; docs/documents-plan.md → S2): who may ask (the rights matrix), every subset of the picker in its order,
one A4 ID sheet with the photos once, the worker's newest visa attached after the scans and never repeated, a legacy signed Form 101 served whole, no pay without the right, a preview with
no mark and never a signing's signature, no file outside the worker's folder, the size cap — and the old device's
`signing.bundle`, put together by the same code. On the in-memory stand-ins for Firestore and Storage."""

import base64
import io
import itertools
import os
import sys

sys.path.append(os.path.join(os.path.dirname(__file__), "..", "..", "functions"))  # after functions-auth: its main stays `main`
sys.path.insert(0, os.path.dirname(__file__))

import pymupdf  # noqa: E402
import gate  # noqa: E402
import idsheet  # noqa: E402
import signing  # noqa: E402
import workerdocs  # noqa: E402
from test_contracts import Bucket, Db  # noqa: E402

OWNER = {"uid": "u1", "role": "tenant_admin", "tenantId": "t1"}
SUPER = {"uid": "su", "role": "superadmin", "tenantId": None}
STAFF_RO = {"uid": "u4", "role": "staff", "tenantId": "t1", "rt": ["workers"]}
STAFF_NONE = {"uid": "u5", "role": "staff", "tenantId": "t1", "rt": ["today"]}
STAFF_PAY = {"uid": "u6", "role": "staff", "tenantId": "t1", "rt": ["workers", "accounting"]}
HR_OWN = {"uid": "u-hr", "role": "hr", "tenantId": "t1", "own": True, "rt": ["workers"]}
HR_ALL = {"uid": "u-hr2", "role": "hr", "tenantId": "t1", "own": False, "rt": ["workers"]}
OTHER_FIRM = {"uid": "u9", "role": "tenant_admin", "tenantId": "t2"}
PNG = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==")
F101 = {"given": "Avi", "surname": "Cohen", "employer": {"companyName": "Firm One"}, "signDate": "01/01/2020",
        "signaturePngBase64": "should-not-pass", "extraPages": [{"b64": "x"}]}
P = "tenants/t1/workers/w1/"


def build101(p, strict=False, report=None):
    """A stand-in for Form 101's build: two pages; the first says what it was given."""
    doc = pymupdf.open()
    doc.new_page().insert_text((50, 80), "F101 " + str(p.get("given")) + " date=" + str(p.get("signDate"))
                               + (" SIGNED" if p.get("signaturePngBase64") else "") + " extra=" + str(len(p.get("extraPages") or [])), fontsize=12)
    doc.new_page().insert_text((50, 80), "F101 page 2", fontsize=12)
    return doc.tobytes(), "f101.pdf"


def jpeg(w, h, colour="white"):
    from PIL import Image
    out = io.BytesIO()
    Image.new("RGB", (w, h), colour).save(out, "JPEG")
    return out.getvalue()


def one_page(text):
    d = pymupdf.open()
    d.new_page().insert_text((50, 50), text)
    return d.tobytes()


CARD, SEFACH, PASSPORT, OTHER = jpeg(856, 540), jpeg(600, 900, "gray"), jpeg(1250, 880, "blue"), jpeg(800, 1100, "green")


def setup(**over):
    db, bucket = Db(), Bucket()
    t = db.collection("tenants").document("t1")
    t.collection("clients").document("c1").set({"name": "Site A"})
    w = {"name": "Avi Cohen", "hrId": "u-hr", "docGiven": "אבי", "docSurname": "כהן", "docId": "123456782", "clientIds": ["c1"],
         "hourlyRate": 55, "phone": "0501234567",
         "scanPages": [{"fileId": P + "pages/1-2-sefach.jpg", "kind": "sefach"},
                       {"fileId": P + "pages/1-0-id_front.jpg", "kind": "id_front", "primary": True},
                       {"fileId": P + "pages/1-1-id_back.jpg", "kind": "id_back"},
                       {"fileId": P + "pages/1-3-other.jpg", "kind": "other"}],
         "docs": [{"id": "d1", "type": "work_permit", "fileId": P + "docs/1-permit.pdf"},
                  {"id": "d2", "type": "contract", "fileId": P + "docs/2-c.pdf"}]}
    w.update(over)
    t.collection("workers").document("w1").set(w)
    t.collection("workers").document("w2").set({"name": "Dana", "hrId": "other"})
    bucket.store.update({P + "pages/1-0-id_front.jpg": CARD, P + "pages/1-1-id_back.jpg": jpeg(856, 540, "yellow"),
                         P + "pages/1-2-sefach.jpg": SEFACH, P + "pages/1-3-other.jpg": OTHER,
                         P + "docs/1-permit.pdf": one_page("PERMIT"), P + "docs/1-visa.pdf": one_page("VISA"), P + "docs/2-c.pdf": one_page("CONTRACT"),
                         "tenants/t1/workers/w2/docs/x.pdf": one_page("OTHER WORKER"), "tenants/t2/workers/w1/docs/x.pdf": one_page("OTHER FIRM")})
    return db, bucket


def call(db, bucket, claims, include=None, action="bundle", **body):
    b = {"action": action, "workerId": "w1", "form101": F101, "lang": "he"}
    if include is not None:
        b["include"] = include
    b.update(body)
    return workerdocs.run(db, bucket, claims, b, build101)


def text(out):
    d = pymupdf.open(stream=out["pdf"], filetype="pdf")
    return [pg.get_text() for pg in d], d


ALL = {"form101": True, "contract": True, "scans": True, "docs": True}


def test_who_may_ask():
    db, bucket = setup()
    assert call(db, bucket, OWNER, ALL)["pages"]
    assert call(db, bucket, dict(SUPER), ALL, asTenantId="t1")["pages"]
    assert call(db, bucket, SUPER, ALL)["status"] == 400  # a super-admin only in the firm it views
    assert call(db, bucket, STAFF_RO, ALL)["pages"]
    assert call(db, bucket, STAFF_NONE, ALL) == {"error": workerdocs.E_NO_RIGHT, "status": 403}
    assert call(db, bucket, HR_OWN, ALL)["pages"]
    assert call(db, bucket, HR_OWN, ALL, workerId="w2") == {"error": workerdocs.E_NO_WORKER, "status": 404}
    assert call(db, bucket, HR_ALL, ALL, workerId="w2")["pages"]
    assert call(db, bucket, OTHER_FIRM, ALL)["status"] == 404  # another firm never finds this firm's worker
    for role in ("supplier", "client", "worker"):
        assert call(db, bucket, {"uid": "x", "role": role, "tenantId": "t1", "rt": ["workers"]}, ALL)["status"] == 403
    # the gate in front of the function: a supplier, a client, a punch link's token (no ID token) never get in
    assert gate.claims_of({"Authorization": "Bearer t"}, lambda _t: {"role": "supplier"})[0] == 403
    assert gate.claims_of({"Authorization": "Bearer t"}, lambda _t: {"role": "client"})[0] == 403
    assert gate.claims_of({}, lambda _t: {"role": "tenant_admin"})[0] == 401
    assert call(db, bucket, OWNER, ALL, action="nope")["status"] == 400


def test_every_subset_in_order_with_its_pages():
    db, bucket = setup()
    pages_of = {"form101": 2, "contract": 1, "scans": 2, "docs": 1}  # Form 101's two; the ID sheet and the other page
    keys_of = {"form101": ["form101-preview"], "contract": ["contract"], "scans": ["id-sheet,scan"], "docs": ["doc"]}
    for n in range(5):
        for picked in itertools.combinations(workerdocs.INCLUDE, n):
            out = call(db, bucket, OWNER, {k: True for k in picked})
            want = 1 + sum(pages_of[k] for k in picked)
            if "form101" in picked and "scans" not in picked:
                want += 2  # the preview keeps its own pages when the scans are not picked
            assert out["pages"] == want, (picked, out["pages"])
            assert out["parts"] == ["summary"] + [x for k in workerdocs.INCLUDE if k in picked for x in keys_of[k]], picked
            assert out["dropped"] == 0 and out["withheld"] == []
            texts, _ = text(out)
            assert "Avi Cohen" in texts[0] and "55" not in texts[0]  # the summary first, never pay
    texts, _ = text(call(db, bucket, OWNER, ALL))
    assert "F101 Avi" in texts[1] and "CONTRACT" in texts[3] and "PERMIT" in texts[6]


def _placements(doc):
    """[(page number, image bbox)] of every picture in the document."""
    out = []
    for pg in doc:
        for img in pg.get_images(full=True):
            for r in pg.get_image_rects(img[0]):
                out.append((pg.number, r))
    return out


def test_one_id_sheet_and_the_photos_once():
    db, bucket = setup()
    out = call(db, bucket, OWNER, {"form101": True, "scans": True})
    _, doc = text(out)
    places = _placements(doc)
    assert len(places) == 4  # front, back, ספח, the other page — each once
    sheet = [r for n, r in places if n == 3]
    assert len(sheet) == 3  # one A4: the front, the back and the ספח
    for a, b in itertools.combinations(sheet, 2):
        assert (a & b).is_empty or (a & b).get_area() < 1  # none over another
    assert all(r in doc[3].rect for r in sheet)
    assert doc[3].rect.width == 595 and doc[3].rect.height == 842
    # the photos are not inside the preview when the scans are picked too
    assert "extra=0" in doc[1].get_text()
    # with only Form 101, the preview carries them (once)
    _, doc2 = text(call(db, bucket, OWNER, {"form101": True}))
    assert len(_placements(doc2)) == 4 and doc2.page_count == 5


def test_a_missing_sefach_leaves_its_box_empty_and_a_passport_takes_the_sheet():
    db, bucket = setup(scanPages=[{"fileId": P + "pages/1-0-id_front.jpg", "kind": "id_front", "primary": True}])
    _, doc = text(call(db, bucket, OWNER, {"scans": True}))
    assert doc.page_count == 2 and len(_placements(doc)) == 1
    t = doc[1].get_text()
    assert "חסר" in t or "רסח" in t  # the Hebrew caption says the ספח is missing
    assert len(doc[1].get_drawings()) >= 2  # the picture's frame and the empty box
    db, bucket = setup(docType="passport", scanPages=[{"fileId": P + "pages/p.jpg", "kind": "passport", "primary": True},
                                                      {"fileId": P + "pages/1-3-other.jpg", "kind": "other"}])
    bucket.store[P + "pages/p.jpg"] = PASSPORT
    out = call(db, bucket, OWNER, {"scans": True})
    _, doc = text(out)
    assert out["parts"] == ["summary", "id-sheet,scan"] and doc.page_count == 3
    t = doc[1].get_text()
    assert not ("חסר" in t or "רסח" in t)  # a passport worker has no ספח box


def test_the_layout_follows_the_pictures_shapes():
    W, H = 539, 756
    # the card's two sides one above the other, a tall ספח beside them
    side = idsheet.layout([1.58, 1.58, 0.66], [True, True, True], W, H)
    assert side[0][1] == side[1][1] and side[1][2] > side[0][2] and side[2][1] >= side[0][1] + side[0][3]
    # a wide ספח: all three down the page, each wider than half the sheet
    wide = idsheet.layout([1.58, 1.58, 1.4], [True, True, True], W, H)
    assert all(b[3] > W / 2 for b in wide) and wide[0][2] < wide[1][2] < wide[2][2]
    tall = idsheet.layout([0.7, 0.66], [True, True], W, H)
    assert abs(tall[0][2] - tall[1][2]) < 1  # two tall pages side by side, not stacked
    # an empty box does not decide: the real pictures as large as without it
    alone = idsheet.layout([1.58], [True], W, H)[0]
    assert alone[3] == W
    for boxes in (side, wide, tall):
        for _i, x, y, w, h in boxes:
            assert x >= -0.01 and y >= 0 and x + w <= W + 0.01 and y + h <= H + 0.01


def test_a_legacy_signed_worker_gets_the_stored_form101_whole():
    stored = pymupdf.open()
    for i in range(3):
        stored.new_page().insert_text((50, 50), f"STORED101 page {i}")
    db, bucket = setup(signedAt="2026-09-01T10:00:00Z", signDate="01/09/2026", docFileId=P + "form101/1-signed.pdf")
    bucket.store[P + "form101/1-signed.pdf"] = stored.tobytes()
    out = call(db, bucket, OWNER, {"form101": True, "scans": True})
    texts, doc = text(out)
    assert out["parts"] == ["summary", "form101-signed"] and doc.page_count == 4  # whole; its photos are already inside
    assert all(f"STORED101 page {i}" in texts[i + 1] for i in range(3)) and not _placements(doc)
    assert "01/09/2026" in texts[0]
    out = call(db, bucket, OWNER, {"scans": True})  # only the scans: the ID sheet
    assert out["parts"] == ["summary", "id-sheet,scan"]
    # signed on the worker's page, not taken onto the worker yet: the signed request's Form 101 part, whole, not a preview
    db, bucket = setup()
    bucket.store[P + "form101/2-signed.pdf"] = stored.tobytes()
    db.collection("tenants").document("t1").collection("signRequests").document("r1").set(
        {"workerId": "w1", "status": "signed", "signedAtIso": "2026-09-02", "parts": {"form101": {"path": P + "form101/2-signed.pdf"}}})
    out = call(db, bucket, OWNER, {"form101": True, "scans": True})
    texts, doc = text(out)
    assert out["parts"] == ["summary", "form101-stored"] and doc.page_count == 4 and "STORED101 page 0" in texts[1]
    # another worker's signed request is never taken for this one
    db, bucket = setup()
    bucket.store["tenants/t1/workers/w2/form101/x.pdf"] = stored.tobytes()
    db.collection("tenants").document("t1").collection("signRequests").document("r2").set(
        {"workerId": "w2", "status": "signed", "parts": {"form101": {"path": "tenants/t1/workers/w2/form101/x.pdf"}}})
    assert call(db, bucket, OWNER, {"form101": True})["parts"] == ["summary", "form101-preview"]
    # signed, but its copy is not found: never a preview in its place
    db, bucket = setup(signedAt="2026-09-01T10:00:00Z")
    out = call(db, bucket, OWNER, {"form101": True})
    assert out["parts"] == ["summary"] and out["dropped"] == 1


def test_no_pay_without_the_right():
    # an uploaded contract, no sign request behind it: it may hold pay
    db, bucket = setup()
    for claims, shown in ((STAFF_RO, False), (HR_OWN, False), (STAFF_PAY, True), (OWNER, True)):
        out = call(db, bucket, claims, {"contract": True, "docs": True})
        assert ("contract" in out["parts"]) is shown and (out["withheld"] == ([] if shown else ["contract"])), claims
        assert any("CONTRACT" in t for t in text(out)[0]) is shown
    # a signed contract whose request printed pay / did not
    db, bucket = setup(docs=[{"id": "d2", "type": "contract", "signed": True, "fileId": P + "docs/2-c.pdf"}])
    req = db.collection("tenants").document("t1").collection("signRequests").document("r1")
    req.set({"workerId": "w1", "status": "signed", "printPay": True, "parts": {"contract": {"path": P + "docs/2-c.pdf"}}})
    assert call(db, bucket, STAFF_RO, {"contract": True})["withheld"] == ["contract"]
    req.update({"printPay": False})
    out = call(db, bucket, STAFF_RO, {"contract": True})
    assert out["parts"] == ["summary", "contract"] and out["withheld"] == []


def test_a_preview_has_no_mark_and_never_a_signings_signature():
    # a signature captured from a scan, a worker with no signed set: the preview may carry it
    db, bucket = setup(sigFileId=P + "signature/1-signature.png")
    bucket.store[P + "signature/1-signature.png"] = PNG
    out = call(db, bucket, OWNER, action="form101")
    texts, doc = text(out)
    assert out["parts"] == ["form101-preview"] and "SIGNED" in texts[0] and "date=None" in texts[0]  # no signing date
    assert not any(("לא נחתם" in t or "םתחנ אל" in t) for t in texts[:2])  # no red "not signed" mark (owner, 2026-12-07)
    assert doc.page_count == 4  # the two form pages, the ID sheet, the other page
    # the same signature kept by a sign request: never
    db.collection("tenants").document("t1").collection("signRequests").document("r1").set(
        {"workerId": "w1", "status": "signing", "sigPath": P + "signature/1-signature.png"})
    assert "SIGNED" not in text(call(db, bucket, OWNER, action="form101"))[0][0]
    # a signed worker's signature: never, even in a preview
    db, bucket = setup(sigFileId=P + "signature/1-signature.png", signedAt="2026-09-01T10:00:00Z")
    bucket.store[P + "signature/1-signature.png"] = PNG
    assert "SIGNED" not in text(call(db, bucket, OWNER, action="form101"))[0][0]
    # no values sent: refused, not a guess
    db, bucket = setup()
    assert call(db, bucket, OWNER, action="form101", form101=None)["status"] == 400
    assert call(db, bucket, OWNER, {"form101": True}, form101=None)["status"] == 400


def test_a_path_outside_the_worker_is_not_read():
    db, bucket = setup(docs=[{"id": "a", "type": "visa", "fileId": "tenants/t1/workers/w2/docs/x.pdf"},
                             {"id": "b", "type": "other", "fileId": "tenants/t2/workers/w1/docs/x.pdf"},
                             {"id": "c", "type": "other", "fileId": P + "../w2/docs/x.pdf"},
                             {"id": "d", "type": "work_permit", "fileId": P + "docs/1-permit.pdf"}],
                       scanPages=[{"fileId": "tenants/t1/workers/w2/pages/x.jpg", "kind": "id_front", "primary": True}])
    bucket.store["tenants/t1/workers/w2/pages/x.jpg"] = CARD
    out = call(db, bucket, OWNER, {"docs": True, "scans": True})
    texts, doc = text(out)
    assert not any("OTHER WORKER" in t or "OTHER FIRM" in t for t in texts) and not _placements(doc)
    assert out["parts"] == ["summary", "doc"] and out["dropped"] == 4


def test_the_size_cap(monkeypatch):
    db, bucket = setup()
    monkeypatch.setattr(workerdocs, "MAX_BYTES", 2000)
    out = call(db, bucket, OWNER, ALL)
    assert out == {"error": workerdocs.E_TOO_BIG, "status": 413}


def test_the_answer_headers():
    db, bucket = setup()
    out = call(db, bucket, OWNER, ALL)
    h = workerdocs.headers(out)
    assert h["Content-Type"] == "application/pdf" and h["X-Pages"] == str(out["pages"]) and h["X-Parts"].startswith("summary,")
    assert all(x in h["Access-Control-Expose-Headers"] for x in ("X-Pages", "X-Parts", "X-Dropped"))
    h["X-Name"].encode("latin-1")  # a header stays ASCII, a Hebrew name included


def test_the_old_devices_bundle_is_gone():
    """signing.bundle (a device that had not reloaded since worker_docs came) is removed (documents plan N6)."""
    db, bucket = setup(docFileId=P + "form101/1-f.pdf")
    bucket.store[P + "form101/1-f.pdf"] = one_page("FORM101")
    r = signing.run(db, bucket, OWNER, {"action": "bundle", "workerId": "w1"}, build101)
    assert "error" in r and "pdfBase64" not in r
    assert not hasattr(signing, "bundle")
    import inspect
    assert "old_device" not in inspect.signature(workerdocs.build_bundle).parameters


def test_the_functions_settings(functions_main):
    ep = functions_main.worker_docs.__firebase_endpoint__
    assert ep.concurrency == 4 and ep.availableMemoryMb == 1024 and ep.timeoutSeconds == 120 and ep.cpu == 1
    assert ep.region == ["europe-west3"]


def test_a_signature_the_preview_could_not_place_is_counted():
    db, bucket = setup()

    def build(p, report=None):
        report["dropped"] = 1
        return build101(p)

    out = workerdocs.run(db, bucket, OWNER, {"action": "form101", "workerId": "w1", "form101": F101}, build)
    assert out["dropped"] == 1 and out["pdf"]


def test_the_values_sent_cannot_fix_a_preview_s_tax_year():
    assert "taxYear" not in workerdocs._clean_form101({"given": "Avi", "taxYear": "2001"})


# ---- the sheet's words are the viewer's language; everything else stays ----

def _sheet_text(out):
    pages, _d = text(out)
    return pages


def test_the_sheet_follows_the_language_sent_and_the_summary_stays_hebrew():
    db, bucket = setup()
    en = _sheet_text(call(db, bucket, OWNER, {"scans": True}, lang="en"))
    he = _sheet_text(call(db, bucket, OWNER, {"scans": True}, lang="he"))
    assert "ID card and appendix" in en[1] and "ID card (back)" in en[1] and "Appendix" in en[1] and "Document" in en[2]
    assert not any("\u0590" <= c <= "\u05ff" for c in en[1] + en[2])
    assert "ID card" not in he[1] and any("\u0590" <= c <= "\u05ff" for c in he[1])
    assert en[0] == he[0] and any("\u0590" <= c <= "\u05ff" for c in en[0])  # the summary page, the sheet's name in its list too


def test_no_language_sent_and_russian_read_english():
    db, bucket = setup()
    for lang in (None, "ru"):
        out = workerdocs.run(db, bucket, OWNER, {"action": "bundle", "workerId": "w1", "form101": F101, "include": {"scans": True}, "lang": lang}, build101)
        assert "ID card and appendix" in _sheet_text(out)[1]


def test_the_preview_s_attached_sheet_follows_the_language():
    db, bucket = setup()
    out = call(db, bucket, OWNER, action="form101", lang="en")
    pages = _sheet_text(out)
    assert any("ID card" in t for t in pages[2:])


def test_another_document_s_caption_stays_hebrew():
    db, bucket = setup()
    bucket.store[P + "docs/1-permit.pdf"] = OTHER  # a picture among the documents: a page of its own, captioned
    pages = _sheet_text(call(db, bucket, OWNER, {"docs": True}, lang="en"))
    assert any("\u0590" <= c <= "\u05ff" for c in "".join(pages[1:]))


def test_a_caller_cannot_pick_the_builder_of_a_preview():
    assert workerdocs._clean_form101({"given": "Avi", "builder": "b9", "sheetLang": "he"}) == {"given": "Avi"}
    db, bucket = setup()
    seen = []

    def build(p, report=None):
        seen.append(p)
        return build101(p)

    out = workerdocs.run(db, bucket, OWNER, {"action": "form101", "workerId": "w1", "form101": dict(F101, builder="b9", sheetLang="he")}, build)
    assert out["pdf"] and "builder" not in seen[-1] and "sheetLang" not in seen[-1]


def test_file_gives_one_stored_file_the_record_names():
    # N2b: every Open / Download through the server — the Form 101, a document, as stored; never another path
    db, bucket = setup(docFileId=P + "form101/f.pdf", docs=[{"id": "d1", "type": "visa", "name": "Visa", "fileId": P + "docs/1-visa.pdf"},
                                                             {"id": "d3", "type": "other", "name": "Photo", "fileId": P + "docs/3.jpg"},
                                                             {"id": "d2", "type": "contract", "fileId": P + "docs/2-c.pdf"}])
    bucket.store[P + "form101/f.pdf"] = one_page("SIGNED FORM")
    bucket.store[P + "docs/3.jpg"] = OTHER
    out = call(db, bucket, OWNER, action="file", fileId=P + "form101/f.pdf")
    assert out["pdf"] == bucket.store[P + "form101/f.pdf"] and out["mediaType"] == "application/pdf" and out["name"] == "Avi Cohen - Form 101.pdf"
    out = call(db, bucket, STAFF_RO, action="file", fileId=P + "docs/1-visa.pdf")
    assert out["pdf"] == bucket.store[P + "docs/1-visa.pdf"] and out["name"] == "Visa.pdf"
    out = call(db, bucket, OWNER, action="file", fileId=P + "docs/3.jpg")
    assert out["mediaType"] == "image/jpeg" and out["name"] == "Photo.jpg" and workerdocs.headers(out)["Content-Type"] == "image/jpeg"
    # a path the record does not name, another worker's, another firm's: not found
    for fid in (P + "pages/1-0-id_front.jpg", "tenants/t1/workers/w2/docs/x.pdf", "tenants/t2/workers/w1/docs/x.pdf", "", P + "docs/missing.pdf"):
        assert call(db, bucket, OWNER, action="file", fileId=fid) == {"error": workerdocs.E_NO_FILE, "status": 404}
    # a contract holds pay unless its sign request printed none
    assert call(db, bucket, STAFF_RO, action="file", fileId=P + "docs/2-c.pdf") == {"error": workerdocs.E_PAY, "status": 403}
    assert call(db, bucket, STAFF_PAY, action="file", fileId=P + "docs/2-c.pdf")["pdf"] == bucket.store[P + "docs/2-c.pdf"]
    db.collection("tenants").document("t1").collection("signRequests").document("r1").set(
        {"workerId": "w1", "status": "signed", "printPay": False, "parts": {"contract": {"path": P + "docs/2-c.pdf"}}})
    assert call(db, bucket, STAFF_RO, action="file", fileId=P + "docs/2-c.pdf")["pdf"] == bucket.store[P + "docs/2-c.pdf"]
    # who may not: no Workers right, an own-workers HR on another's worker, another firm
    assert call(db, bucket, STAFF_NONE, action="file", fileId=P + "docs/1-visa.pdf")["status"] == 403
    assert call(db, bucket, HR_OWN, action="file", fileId=P + "docs/1-visa.pdf")["pdf"]
    assert call(db, bucket, HR_OWN, action="file", workerId="w2", fileId="tenants/t1/workers/w2/docs/x.pdf")["status"] == 404
    assert call(db, bucket, OTHER_FIRM, action="file", fileId=P + "docs/1-visa.pdf")["status"] == 404


def test_signed_gives_a_signed_request_s_part():
    db, bucket = setup()
    req = db.collection("tenants").document("t1").collection("signRequests")
    req.document("r1").set({"workerId": "w1", "status": "signed", "printPay": True,
                            "parts": {"form101": {"path": P + "form101/s.pdf"}, "contract": {"path": P + "docs/s-c.pdf", "name": "Contract.pdf"}}})
    req.document("r2").set({"workerId": "w1", "status": "signing", "parts": {"form101": {"path": P + "form101/u.pdf"}}})
    req.document("r3").set({"workerId": "w2", "status": "signed", "parts": {"form101": {"path": "tenants/t1/workers/w2/form101/s.pdf"}}})
    bucket.store.update({P + "form101/s.pdf": one_page("F"), P + "docs/s-c.pdf": one_page("C"), P + "form101/u.pdf": one_page("U"),
                         "tenants/t1/workers/w2/form101/s.pdf": one_page("W2")})
    assert call(db, bucket, STAFF_RO, action="signed", requestId="r1", which="form101")["pdf"] == bucket.store[P + "form101/s.pdf"]
    assert call(db, bucket, STAFF_RO, action="signed", requestId="r1", which="contract") == {"error": workerdocs.E_PAY, "status": 403}
    out = call(db, bucket, STAFF_PAY, action="signed", requestId="r1", which="contract")
    assert out["pdf"] == bucket.store[P + "docs/s-c.pdf"] and out["name"] == "Contract.pdf"
    for rid, which in (("r2", "form101"), ("r3", "form101"), ("r1", "scans"), ("nope", "form101"), ("a/b", "form101")):
        assert call(db, bucket, OWNER, action="signed", requestId=rid, which=which) == {"error": workerdocs.E_NO_FILE, "status": 404}


def test_a_file_kept_from_before_n4_is_shown_as_it_is():
    """An unsigned Form 101 stored before N4 that holds what is stored nowhere else (workerdocs.kept_in_file):
    Download data takes it whole, not a preview without its photos or signature."""
    kept = workerdocs.kept_in_file
    assert kept({"docFileId": "x"}) and not kept({"docFileId": "x", "assetsFileId": "a"})
    assert not kept({"docFileId": "x", "signedAt": "2026-01-01"}) and not kept({})
    pages = [{"fileId": P + "pages/1-0-id_front.jpg", "kind": "id_front", "primary": True}]
    assert kept({"docFileId": "x", "scanPages": pages, "docHasSignature": True})
    assert not kept({"docFileId": "x", "scanPages": pages, "docHasSignature": True, "sigFileId": "s"})
    assert kept({"docFileId": "x", "scanPages": pages, "docExtraPages": 1})
    assert not kept({"docFileId": "x", "scanPages": pages, "docExtraPages": 0, "docHasSignature": False})
    # no pages, no sidecar: the stored file, whole
    db, bucket = setup(scanPages=[], docFileId=P + "form101/1-f.pdf", docHasSignature=True)
    bucket.store[P + "form101/1-f.pdf"] = one_page("STORED UNSIGNED")
    out = call(db, bucket, OWNER, {"form101": True})
    assert out["parts"] == ["summary", "form101-stored"] and "STORED UNSIGNED" in text(out)[0][1]
    # its pages and signature stored on their own: the preview (the old file is not shown any more)
    db, bucket = setup(docFileId=P + "form101/1-f.pdf", docHasSignature=False, docExtraPages=3)
    bucket.store[P + "form101/1-f.pdf"] = one_page("STORED UNSIGNED")
    assert call(db, bucket, OWNER, {"form101": True})["parts"] == ["summary", "form101-preview"]


def test_the_old_sidecar_s_signature_reaches_the_preview():
    import json
    side = P + "assets/1-x.json"
    db, bucket = setup(scanPages=[], assetsFileId=side)
    bucket.store[side] = json.dumps({"scanB64": base64.b64encode(CARD).decode(), "scanMediaType": "image/jpeg",
                                     "sigPng": "data:image/png;base64," + base64.b64encode(PNG).decode(),
                                     "extraPages": []}).encode()
    texts, doc = text(call(db, bucket, OWNER, action="form101"))
    assert "SIGNED" in texts[0] and doc.page_count == 3  # the two form pages and the ID sheet
    # a signed worker: never
    db, bucket = setup(scanPages=[], assetsFileId=side, signedAt="2026-09-01T10:00:00Z")
    bucket.store[side] = json.dumps({"sigPng": "data:image/png;base64," + base64.b64encode(PNG).decode()}).encode()
    assert "SIGNED" not in text(call(db, bucket, OWNER, action="form101"))[0][0]


def test_download_data_is_named_as_form_101():
    # "<given> <surname> - <ID or passport number> - <company>.pdf" (docs/form101-field-map.md → File name; owner, 2026-12-09)
    w = {"name": "Tornike", "docGiven": "TORNIKE", "docSurname": "BUZALADZE", "passportNo": "ab 123-45"}
    assert workerdocs.file_name(w, 'אודינסון בע"מ') == "TORNIKE BUZALADZE - AB12345 - אודינסון בע״מ.pdf"
    assert workerdocs.file_name({"name": "Avi / Cohen"}, "") == "Avi Cohen.pdf"   # an empty part left out
    assert workerdocs.file_name({}, "Firm") == "worker - Firm.pdf"


# ---- the worker's visa among Form 101's attached pages (owner, 2026-12-17) ----

VISAS = [{"id": "v1", "type": "visa", "fileId": P + "docs/1-visa.pdf", "uploadedAt": "2026-01-01T00:00:00Z"},
         {"id": "v2", "type": "visa", "fileId": P + "docs/5-visa.pdf", "uploadedAt": "2026-06-01T00:00:00Z"}]


def _with_visa(**over):
    db, bucket = setup(docs=VISAS + [{"id": "d2", "type": "contract", "fileId": P + "docs/2-c.pdf"}], **over)
    bucket.store[P + "docs/5-visa.pdf"] = one_page("NEW VISA")
    return db, bucket


def _visa_pages(texts):
    return [i for i, t in enumerate(texts) if "Visa" in t or "ויזה" in t or "הזיו" in t]


def test_the_preview_attaches_the_newest_visa_after_the_scans_with_its_caption():
    for lang, word in (("en", "Visa"), ("he", "ויזה"), ("ru", "Visa")):
        db, bucket = _with_visa()
        out = call(db, bucket, OWNER, action="form101", lang=lang)
        texts, doc = text(out)
        # the two form pages, the ID sheet, the other page, then the visa — the newest upload only, drawn as a picture
        assert doc.page_count == 5 and out["parts"] == ["form101-preview"] and out["dropped"] == 0
        assert _visa_pages(texts) == [4] and (word in texts[4] or word[::-1] in texts[4]) and len(doc[4].get_images()) == 1
        assert not any("OLD" in t or "VISA" in t for t in texts)  # a picture of the page, not its text; the old one not at all
    # the same Form 101 without a visa: as before
    db, bucket = setup(docs=[])
    texts, doc = text(call(db, bucket, OWNER, action="form101", lang="en"))
    assert doc.page_count == 4 and _visa_pages(texts) == []


def test_only_the_newest_visa_upload_is_attached():
    db, bucket = _with_visa()
    seen = []
    real = idsheet.add_visa

    def spy(doc, data, writer, lang="en"):
        seen.append(data)
        return real(doc, data, writer, lang)

    idsheet.add_visa, before = spy, idsheet.add_visa
    try:
        call(db, bucket, OWNER, action="form101")
    finally:
        idsheet.add_visa = before
    assert seen == [bucket.store[P + "docs/5-visa.pdf"]]


def test_a_visa_picture_and_a_visa_alone_are_attached_too():
    db, bucket = setup(scanPages=[], docs=[{"id": "v", "type": "visa", "fileId": P + "docs/v.jpg", "uploadedAt": "2026-02-01"}])
    bucket.store[P + "docs/v.jpg"] = PASSPORT
    texts, doc = text(call(db, bucket, OWNER, action="form101", lang="en"))
    assert doc.page_count == 3 and _visa_pages(texts) == [2] and len(_placements(doc)) == 1


def test_download_data_carries_the_visa_once():
    db, bucket = _with_visa()
    # the scans and the documents: the visa after the ID sheet, never again among the documents
    out = call(db, bucket, OWNER, {"form101": True, "scans": True, "docs": True})
    texts, _ = text(out)
    assert out["parts"] == ["summary", "form101-preview", "id-sheet,scan,visa"] and len(_visa_pages(texts[1:])) == 1  # the older visa replaced
    assert "ויזה" in texts[0] or "הזיו" in texts[0]  # the summary's list names it
    # Form 101 alone with the documents: in the preview, not repeated
    out = call(db, bucket, OWNER, {"form101": True, "docs": True})
    texts, _ = text(out)
    assert out["parts"] == ["summary", "form101-preview"] and len(_visa_pages(texts[1:])) == 1
    # the documents alone: the visa there, as a document — the newest only, the older one replaced
    out = call(db, bucket, OWNER, {"docs": True})
    texts, _ = text(out)
    assert out["parts"] == ["summary", "doc"] and any("NEW VISA" in t for t in texts)


def test_a_visa_that_cannot_be_drawn_goes_among_the_documents_and_is_dropped_once():
    # perf review form101-builders-9: a visa counts as attached only when its pages were placed. One the form or the
    # scans could not draw (its pages not made into pictures) is not lost: the documents part takes it as it is,
    # and its drop is taken back; one that cannot be added anywhere is counted dropped once.
    stored = pymupdf.open()
    stored.new_page().insert_text((50, 50), "STORED101")
    real = idsheet.visa_pictures
    idsheet.visa_pictures = lambda data: None  # the visa's pages cannot be drawn as pictures
    try:
        for picked, part in (({"form101": True, "docs": True}, "form101-preview"), ({"scans": True, "docs": True}, "id-sheet,scan"),
                             ({"form101": True, "docs": True}, "form101-signed")):
            over = {"signedAt": "2026-09-01T10:00:00Z", "docFileId": P + "form101/1-signed.pdf"} if part == "form101-signed" else {}
            db, bucket = _with_visa(**over)
            bucket.store[P + "form101/1-signed.pdf"] = stored.tobytes()
            out = call(db, bucket, OWNER, picked)
            texts, _ = text(out)
            assert out["parts"] == ["summary", part, "doc"] and any("NEW VISA" in t for t in texts) and out["dropped"] == 0, (part, out["parts"], out["dropped"])
        # a visa that cannot be added at all: dropped once, not once per part that tried it
        db, bucket = _with_visa()
        bucket.store[P + "docs/5-visa.pdf"] = b"%PDF broken"
        out = call(db, bucket, OWNER, {"scans": True, "docs": True})
        assert out["parts"] == ["summary", "id-sheet,scan"] and out["dropped"] == 1, (out["parts"], out["dropped"])
    finally:
        idsheet.visa_pictures = real


def test_a_form101_signed_before_is_served_as_it_was_and_one_that_froze_the_visa_is_not_repeated():
    stored = pymupdf.open()
    stored.new_page().insert_text((50, 50), "STORED101")
    # signed before the visa was attached: the stored copy whole, unchanged, then the current visa attached right after
    # it, captioned (owner, 2026-12-17); the documents do not repeat it, the older visa stays among them
    db, bucket = _with_visa(signedAt="2026-09-01T10:00:00Z", docFileId=P + "form101/1-signed.pdf")
    bucket.store[P + "form101/1-signed.pdf"] = stored.tobytes()
    out = call(db, bucket, OWNER, {"form101": True, "scans": True, "docs": True})
    texts, doc = text(out)
    assert out["parts"] == ["summary", "form101-signed", "visa"] and "STORED101" in texts[1]  # the older visa replaced
    assert _visa_pages(texts[2:3]) == [0] and len(doc[2].get_images()) == 1 and not any("NEW VISA" in t for t in texts)
    assert "ויזה" in texts[0] or "הזיו" in texts[0]  # the summary's list names it
    # Form 101 alone: the signed copy and the visa
    out = call(db, bucket, OWNER, {"form101": True})
    assert out["parts"] == ["summary", "form101-signed", "visa"]
    # a signing that froze the visa (b5): its Form 101 holds it, so the documents do not repeat it
    db, bucket = _with_visa()
    bucket.store[P + "form101/2-signed.pdf"] = stored.tobytes()
    db.collection("tenants").document("t1").collection("signRequests").document("r1").set(
        {"workerId": "w1", "status": "signed", "signedAtIso": "2026-09-02", "parts": {"form101": {"path": P + "form101/2-signed.pdf"}},
         "frozen": {"visa": [{"fileId": P + "docs/5-visa.pdf", "sha256": "x"}]}})
    out = call(db, bucket, OWNER, {"form101": True, "docs": True})
    texts, _ = text(out)
    assert out["parts"] == ["summary", "form101-stored"] and not any("NEW VISA" in t for t in texts) and "STORED101" in texts[1]
    # the summary's list: the signed Form 101, then the visa it holds on a line of its own
    lines = [t.strip() for t in texts[0].splitlines()]
    item = lines.index(next(t for t in lines if "101" in t and ("טופס" in t or "ספוט" in t)))
    assert "ויזה" in lines[item + 1] or "הזיו" in lines[item + 1], lines  # the next item: the visa inside it


def test_a_newer_visa_replaces_the_one_a_signing_froze():
    # signed (b5) with the older visa frozen: its copy carries that visa as its last page, captioned; a newer visa
    # uploaded since replaces it everywhere (owner, 2026-12-17) — the frozen visa's page is left out, the newer one after
    stored = pymupdf.open()
    for t in ("FORM PAGE 1", "FORM PAGE 2", "Visa"):
        stored.new_page().insert_text((50, 50), t)
    db, bucket = _with_visa()
    bucket.store[P + "form101/2-signed.pdf"] = stored.tobytes()
    db.collection("tenants").document("t1").collection("signRequests").document("r1").set(
        {"workerId": "w1", "status": "signed", "signedAtIso": "2026-09-02", "parts": {"form101": {"path": P + "form101/2-signed.pdf"}},
         "frozen": {"visa": [{"fileId": P + "docs/1-visa.pdf", "sha256": "x"}]}})
    out = call(db, bucket, OWNER, {"form101": True})
    texts, doc = text(out)
    assert out["parts"] == ["summary", "form101-stored", "visa"] and doc.page_count == 4, (out["parts"], doc.page_count)
    assert "FORM PAGE 1" in texts[1] and "FORM PAGE 2" in texts[2] and _visa_pages(texts[1:3]) == [] and len(doc[3].get_images()) == 1
    # the summary lists the visa once
    assert sum(1 for t in texts[0].splitlines() if "ויזה" in t or "הזיו" in t) == 1, texts[0]
    # the frozen visa still the current one: the signed copy whole, its visa named once
    db.collection("tenants").document("t1").collection("signRequests").document("r1").set(
        {"workerId": "w1", "status": "signed", "signedAtIso": "2026-09-02", "parts": {"form101": {"path": P + "form101/2-signed.pdf"}},
         "frozen": {"visa": [{"fileId": P + "docs/5-visa.pdf", "sha256": "x"}]}})
    out = call(db, bucket, OWNER, {"form101": True})
    texts, doc = text(out)
    assert out["parts"] == ["summary", "form101-stored"] and doc.page_count == 4 and "Visa" in texts[3]


def test_other_documents_give_each_type_its_latest_upload_only():
    # a newer upload of a type replaces the older (owner, 2026-12-17: no duplicates); files sent together stay
    # together; every "other" document counts; no older contract among the documents
    docs = [{"id": "p1", "type": "work_permit", "fileId": P + "docs/p1.pdf", "uploadedAt": "2026-01-01"},
            {"id": "p2", "type": "work_permit", "fileId": P + "docs/p2.pdf", "uploadedAt": "2026-05-01"},
            {"id": "p3", "type": "work_permit", "fileId": P + "docs/p3.pdf", "uploadedAt": "2026-05-01"},
            {"id": "i1", "type": "insurance", "fileId": P + "docs/i1.pdf", "uploadedAt": "2026-01-01"},
            {"id": "i2", "type": "insurance", "fileId": P + "docs/i2.pdf", "uploadedAt": "2026-03-01"},
            {"id": "o1", "type": "other", "fileId": P + "docs/o1.pdf", "uploadedAt": "2026-01-01"},
            {"id": "o2", "type": "other", "fileId": P + "docs/o2.pdf", "uploadedAt": "2026-02-01"},
            {"id": "c1", "type": "contract", "fileId": P + "docs/c1.pdf", "uploadedAt": "2026-01-01"},
            {"id": "c2", "type": "contract", "fileId": P + "docs/c2.pdf", "uploadedAt": "2026-04-01"}]
    db, bucket = setup(docs=docs)
    for d in docs:
        bucket.store[d["fileId"]] = one_page(d["id"].upper())
    texts, _ = text(call(db, bucket, OWNER, {"docs": True}))
    got = sorted(d["id"].upper() for d in docs if any(d["id"].upper() in t for t in texts[1:]))
    assert got == ["I2", "O1", "O2", "P2", "P3"], got
    assert [d["id"] for d in workerdocs._current_docs(docs)] == ["p2", "p3", "i2", "o1", "o2", "c2"]


def test_who_sees_the_visa_is_who_sees_the_worker():
    db, bucket = _with_visa()
    assert call(db, bucket, HR_OWN, action="form101")["pages"] == 5
    db, bucket = _with_visa(hrId="someone-else")
    assert call(db, bucket, HR_OWN, action="form101")["status"] == 404
    assert call(db, bucket, OTHER_FIRM, action="form101")["status"] == 404
    assert call(db, bucket, STAFF_NONE, action="form101")["status"] == 403


def test_the_summary_names_the_current_visa_until():
    rows = dict(workerdocs.summary_rows(FakeSummaryDb(), "t1", {"docs": [
        {"type": "visa", "fileId": "a", "uploadedAt": "2026-01-01", "expiry": "2026-06-30"},
        {"type": "visa", "fileId": "b", "uploadedAt": "2026-06-01", "expiry": "2027-05-02"}]}))
    assert rows["ויזה בתוקף עד"] == "02/05/2027"  # the newest upload's end date
    assert dict(workerdocs.summary_rows(FakeSummaryDb(), "t1", {}))["ויזה בתוקף עד"] == ""


class FakeSummaryDb:
    """Just enough of Firestore for summary_rows: no client or supplier names."""

    def collection(self, _name):
        return self

    def document(self, _id):
        return self



def test_the_worker_s_requests_are_read_by_a_query_on_the_worker():
    """perf review C18a: workerdocs._requests reads this worker's sign requests alone, never the whole firm's."""
    db = Db()
    col = db.collection("tenants").document("t1").collection("signRequests")
    col.document("a").set({"workerId": "w1", "status": "signed"})
    col.document("b").set({"workerId": "w2", "status": "signed"})
    col.document("c").set({"workerId": "w1", "status": "sent"})
    db.collection("tenants").document("t2").collection("signRequests").document("d").set({"workerId": "w1"})
    assert [x["status"] for x in workerdocs._requests(db, "t1", "w1")] == ["signed", "sent"]
    assert db.streams == [("tenants/t1/signRequests", (("workerId", "==", "w1"),), 2)]


class CountingBucket(Bucket):
    """The in-memory bucket that counts each path's downloads and can fail a path's reads: `fail[path]` is how many
    reads of it raise `error` before it answers."""

    def __init__(self):
        super().__init__()
        self.downloads, self.fail, self.error = {}, {}, None

    def blob(self, path):
        b, bucket = super().blob(path), self
        real = b.download_as_bytes

        def download():
            if bucket.fail.get(path):
                bucket.fail[path] -= 1
                raise bucket.error
            bucket.downloads[path] = bucket.downloads.get(path, 0) + 1
            return real()
        b.download_as_bytes = download
        return b


def _sidecar_worker(bucket_cls=CountingBucket):
    import json
    side = P + "assets/1-x.json"
    db, plain = setup(scanPages=[], assetsFileId=side)
    bucket = bucket_cls()
    bucket.store.update(plain.store)
    bucket.store[side] = json.dumps({"scanB64": base64.b64encode(CARD).decode(), "scanMediaType": "image/jpeg",
                                     "sigPng": "data:image/png;base64," + base64.b64encode(PNG).decode(),
                                     "extraPages": []}).encode()
    return db, bucket, side


def test_the_old_sidecar_is_downloaded_once_and_counted_once(monkeypatch):
    """perf review form101-builders-4: the preview's signature and its pages both read the old sidecar — one download,
    counted once towards the size cap."""
    db, bucket, side = _sidecar_worker()
    texts, doc = text(call(db, bucket, OWNER, action="form101"))
    assert "SIGNED" in texts[0] and doc.page_count == 3
    assert bucket.downloads[side] == 1
    # the size cap counts the sidecar once: the call's reader totals its bytes once
    readers = []
    real = workerdocs.Reader

    class Spy(real):
        def __init__(self, *a):
            super().__init__(*a)
            readers.append(self)
    monkeypatch.setattr(workerdocs, "Reader", Spy)
    call(db, bucket, OWNER, action="form101")
    assert [r.total for r in readers] == [len(bucket.store[side])]
    # the reader itself: a second read of a path neither downloads nor counts again; a missing one is dropped once
    r = workerdocs.Reader(bucket, "t1", "w1")
    r.read([side, P + "nothing.jpg"])
    total, dropped, before = r.total, r.dropped, bucket.downloads[side]
    assert r.read([side, P + "nothing.jpg"]) == {side: bucket.store[side], P + "nothing.jpg": None}
    assert (r.total, r.dropped, bucket.downloads[side]) == (total, dropped, before) and dropped == 1


def test_storage_errors_are_never_silently_missing_pages(monkeypatch):
    """perf review form101-builders-10: a file Storage answers with a lasting 4xx for (NotFound, Forbidden, BadRequest)
    is left out and counted in X-Dropped, never retried; a passing error (5xx, 408, 429, the connection) is tried once
    more — answered then, the PDF is whole; failing again, the call is refused (503)."""
    from google.api_core.exceptions import BadRequest, Forbidden, NotFound, ServiceUnavailable, TooManyRequests, from_http_status
    monkeypatch.setattr(workerdocs, "RETRY_PAUSE", 0)
    front = P + "pages/1-0-id_front.jpg"

    def bucket_of():
        db, plain = setup()
        b = CountingBucket()
        b.store.update(plain.store)
        return db, b

    # a lasting 4xx (NotFound gone between the check and the download, Forbidden, BadRequest on a bad id): left out,
    # counted dropped, not retried, the PDF given — even when it would fail again every time
    for err in (NotFound("gone"), Forbidden("no"), BadRequest("bad id")):
        db, bucket = bucket_of()
        bucket.fail[front], bucket.error = 99, err
        out = call(db, bucket, OWNER, {"scans": True})
        assert out["pdf"] and out["dropped"] == 1 and workerdocs.headers(out)["X-Dropped"] == "1", err
        assert bucket.fail[front] == 98, err  # read once, no retry
    # a passing error: tried again, the page is there
    for err in (ServiceUnavailable("busy"), TooManyRequests("slow down"), ConnectionError("reset")):
        db, bucket = bucket_of()
        bucket.fail[front], bucket.error = 1, err
        out = call(db, bucket, OWNER, {"scans": True})
        assert out["pdf"] and out["dropped"] == 0 and bucket.downloads[front] == 1, err
    # failing twice: refused with a clear error, no PDF with the page missing
    for err in (ServiceUnavailable("busy"), TooManyRequests("slow down"), from_http_status(408, "late"),
                ConnectionError("reset"), TimeoutError("timed out")):
        db, bucket = bucket_of()
        bucket.fail[front], bucket.error = 2, err
        assert call(db, bucket, OWNER, {"scans": True}) == {"error": workerdocs.E_STORAGE, "status": 503}
        db, bucket = bucket_of()
        bucket.fail[front], bucket.error = 2, err
        assert call(db, bucket, OWNER, action="form101") == {"error": workerdocs.E_STORAGE, "status": 503}


class RoundsReader(workerdocs.Reader):
    """The reader, counting the rounds that went to Storage (a read with a path not read before)."""
    made = []

    def __init__(self, *a):
        super().__init__(*a)
        self.rounds = []
        RoundsReader.made.append(self)

    def read(self, paths):
        fresh = [p for p in dict.fromkeys(str(x or "") for x in paths) if p and p not in self.seen]
        if fresh:
            self.rounds.append(fresh)
        return super().read(paths)


def test_a_bundle_reads_its_files_in_one_round_without_exists(monkeypatch):
    """perf review form101-builders-2 / -3: each file is one download (no exists() first: a missing one is NotFound),
    and every file the bundle certainly reads goes out in one parallel round; a withheld contract is never read
    (it would count toward the size cap)."""
    import test_contracts
    monkeypatch.setattr(test_contracts.Blob, "exists", lambda self: (_ for _ in ()).throw(AssertionError("exists() called")))
    monkeypatch.setattr(workerdocs, "Reader", RoundsReader)
    db, plain = setup()
    bucket = CountingBucket()
    bucket.store.update(plain.store)
    del bucket.store[P + "pages/1-3-other.jpg"]   # one page not there: dropped, as before
    RoundsReader.made.clear()
    out = call(db, bucket, OWNER, {"form101": True, "contract": True, "docs": True})
    assert out["pdf"] and out["dropped"] == 1
    assert len(RoundsReader.made) == 1 and len(RoundsReader.made[0].rounds) == 1, RoundsReader.made[0].rounds
    RoundsReader.made.clear()
    assert call(db, bucket, OWNER, ALL)["pdf"] and len(RoundsReader.made[0].rounds) == 1
    # a login that does not see pay: the contract (no request behind it: it may hold pay) is withheld and never read
    bucket.downloads.clear()
    out = call(db, bucket, STAFF_RO, {"contract": True, "docs": True})
    assert out["withheld"] == ["contract"] and P + "docs/2-c.pdf" not in bucket.downloads and bucket.downloads[P + "docs/1-permit.pdf"] == 1


def test_the_summary_names_are_read_at_once():
    """perf review form101-builders-7: the summary's client and supplier names and the firm's name in one get_all."""
    db, bucket = setup(supplierId="s1")
    t = db.collection("tenants").document("t1")
    t.set({"companyName": "Firm One"})
    t.collection("suppliers").document("s1").set({"name": "Supplier X"})
    out = call(db, bucket, OWNER, {"docs": True})
    assert db.gets == [["tenants/t1/clients/c1", "tenants/t1/suppliers/s1", "tenants/t1"]]
    first = text(out)[0][0]
    assert "Site A" in first and "Supplier X" in first and out["name"].endswith("Firm One.pdf")


def test_a_preview_with_nothing_appended_is_the_builders_own_bytes():
    """perf review form101-builders-8: the preview with no page to append is the builder's bytes as they are (already
    saved with garbage=4), not opened and saved a second time."""
    made = []

    def spy(p, **kw):
        made.append(build101(p, **kw)[0])
        return made[-1], "f101.pdf"
    db, bucket = setup(scanPages=[], docs=[])
    body = {"action": "form101", "workerId": "w1", "form101": F101, "lang": "he"}
    out = workerdocs.run(db, bucket, OWNER, body, spy)
    assert out["pdf"] == made[-1] and out["pages"] == 2
    # with pages appended the document is saved once, whole
    db, bucket = setup()
    out = workerdocs.run(db, bucket, OWNER, body, spy)
    assert out["pages"] > 2 and out["pdf"] != made[-1]
