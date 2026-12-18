"""One signature for Form 101 and the contract (functions/signing.py, docs/contracts.md →
Signing): the send and what it may carry (the signing date only with its right, pay marks only
for a login that sees pay — else the whole send is refused), the worker's own page by the
punch link's token, the signature kept once, the two PDFs built by two calls, never again."""

import base64
import os
import sys

import pytest

sys.path.append(os.path.join(os.path.dirname(__file__), "..", "..", "functions"))  # after functions-auth: its main stays `main`
sys.path.insert(0, os.path.dirname(__file__))

import pymupdf  # noqa: E402
import contracts  # noqa: E402
from builders import BUILDER_VERSION as NOW  # noqa: E402  (the current builder: a new version needs no edit here)
import signing  # noqa: E402
from test_contracts import Bucket, Db, _pdf, _b64  # noqa: E402

OWNER = {"uid": "u1", "role": "tenant_admin", "tenantId": "t1"}
STAFF_NO_PAY = {"uid": "u2", "role": "staff", "tenantId": "t1", "rt": ["workers", "editWorkers"]}
STAFF_DATE = {"uid": "u3", "role": "staff", "tenantId": "t1", "rt": ["workers", "editWorkers", "setSignDate", "accounting"]}
HR_OWN = {"uid": "u-hr", "role": "hr", "tenantId": "t1", "own": True, "rt": ["workers", "editWorkers", "seePay"]}
STAFF_RO = {"uid": "u4", "role": "staff", "tenantId": "t1", "rt": ["workers"]}
PNG = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==")


def build101(p, strict=False, report=None):
    """A stand-in for Form 101's build: a page with the date, the name and whether it is signed."""
    doc = pymupdf.open()
    page = doc.new_page()
    page.insert_text((50, 80), "F101 " + str(p.get("given")) + " " + str(p.get("signDate")) + (" SIGNED" if p.get("signaturePngBase64") else "")
                     + " pages=" + str(len(p.get("extraPages") or [])), fontsize=12)
    return doc.tobytes(), "f101 " + str(p.get("given")) + ".pdf"


def _setup():
    db, bucket = Db(), Bucket()
    w = db.collection("tenants").document("t1").collection("workers")
    w.document("w1").set({"name": "Avi Cohen", "token": "tok-avi", "hrId": "u-hr",
                          "scanPages": [{"fileId": "tenants/t1/workers/w1/pages/1-0-id_front.jpg", "kind": "id_front", "primary": True}]})
    w.document("w2").set({"name": "Dana", "token": "tok-dana", "hrId": "other"})
    bucket.store["tenants/t1/workers/w1/pages/1-0-id_front.jpg"] = b"\xff\xd8jpeg"
    p = contracts.run(db, bucket, OWNER, {"action": "prepare", "pdfBase64": _b64(_pdf()), "name": "Hourly"})
    t = contracts.run(db, bucket, OWNER, {"action": "save", "pdfBase64": p["lightBase64"], "name": "Hourly", "category": "hourly"})["template"]
    return db, bucket, t


def finder(db):
    def f(_db, token):
        for p, d in db.data.items():
            if len(p) == 4 and p[2] == "workers" and d.get("token") == token:
                return p[1], p[3], d
        return None, None, None
    return f


def _send(db, bucket, claims, t, **kw):
    body = {"action": "send", "workerId": "w1", "templateId": t["id"], "values": {"given": "Avi", "id": "123456782"},
            "form101": {"given": "Avi", "signaturePngBase64": "x"}}
    body.update(kw)
    return signing.run(db, bucket, claims, body, build101)


def test_send_refused_as_a_whole_without_the_rights():
    db, bucket, t = _setup()
    assert _send(db, bucket, STAFF_NO_PAY, t, signDate="05/10/2026") == {"error": signing.E_DATE}
    assert _send(db, bucket, STAFF_NO_PAY, t, values={"given": "Avi", "rate": "40"}) == {"error": signing.E_PAY}
    assert _send(db, bucket, STAFF_RO, t) == {"error": signing.E_NO_RIGHT}
    # nothing reached the worker
    assert not [p for p in db.data if "signRequests" in p]
    assert signing.run_worker(db, bucket, {"action": "mine", "token": "tok-avi"}, build101, finder=finder(db))["request"] is None
    # with the rights it goes; an empty pay mark is no pay mark
    assert _send(db, bucket, STAFF_NO_PAY, t, values={"given": "Avi", "rate": ""})["ok"]
    assert _send(db, bucket, STAFF_DATE, t, signDate="5/10/2026", values={"rate": "40"})["request"]["signDate"] == "05/10/2026"
    assert _send(db, bucket, OWNER, t, signDate="31/02/2026")["error"].startswith("Not a date")


def test_hr_own_only_its_workers():
    db, bucket, t = _setup()
    assert _send(db, bucket, HR_OWN, t)["ok"]
    assert _send(db, bucket, HR_OWN, t, workerId="w2") == {"error": signing.E_NO_WORKER}
    assert [r["workerId"] for r in signing.run(db, bucket, HR_OWN, {"action": "list"}, build101)["requests"]] == ["w1"]


def test_the_worker_signs_once_in_their_own_page_and_both_pdfs_are_built():
    db, bucket, t = _setup()
    sent = _send(db, bucket, OWNER, t, signDate="01/09/2026")
    rid = sent["id"]
    f = finder(db)
    mine = signing.run_worker(db, bucket, {"action": "mine", "token": "tok-avi"}, build101, finder=f)["request"]
    assert mine["status"] == "sent" and mine["signDate"] == "01/09/2026" and mine["templateName"] == "Hourly"
    # another worker's link sees nothing of it; an unknown link nothing at all
    assert signing.run_worker(db, bucket, {"action": "mine", "token": "tok-dana"}, build101, finder=f)["request"] is None
    assert signing.run_worker(db, bucket, {"action": "view", "token": "nope", "which": "form101"}, build101, finder=f) == {"error": signing.E_LINK}
    v = signing.run_worker(db, bucket, {"action": "view", "token": "tok-avi", "which": "contract"}, build101, finder=f)
    text = pymupdf.open(stream=base64.b64decode(v["pdfBase64"]))[0].get_text()
    assert "123456782" in text and "01/09/2026" in text and not v["signed"] and v["dateFixed"]
    v = signing.run_worker(db, bucket, {"action": "view", "token": "tok-avi", "which": "form101"}, build101, finder=f)
    assert "F101 Avi 01/09/2026 pages=1" in pymupdf.open(stream=base64.b64decode(v["pdfBase64"]))[0].get_text()
    # the template replaced after the send: the worker still signs the one sent
    contracts.run(db, bucket, OWNER, {"action": "save", "pdfBase64": _b64(_pdf(picture=True)), "replaceId": t["id"]})
    assert signing.run_worker(db, bucket, {"action": "sign", "token": "tok-avi", "signaturePng": "data:image/png;base64,AAAA"}, build101, finder=f) == {"error": signing.E_SIG}
    s = signing.run_worker(db, bucket, {"action": "sign", "token": "tok-avi", "signaturePng": "data:image/png;base64," + base64.b64encode(PNG).decode()},
                           build101, server_time="SERVER", finder=f)
    assert s["ok"] and s["signDate"] == "01/09/2026"
    assert signing.run_worker(db, bucket, {"action": "sign", "token": "tok-avi", "signaturePng": base64.b64encode(PNG).decode()}, build101, finder=f) == {"error": signing.E_SIGNED}
    req = db.data[("tenants", "t1", "signRequests", rid)]
    assert req["status"] == "signing" and req["signedAt"] == "SERVER" and bucket.store[req["sigPath"]] == PNG
    # two calls, one per document
    a = signing.run_worker(db, bucket, {"action": "build", "token": "tok-avi", "which": "form101"}, build101, finder=f)
    assert a["status"] == "signing"
    b = signing.run_worker(db, bucket, {"action": "build", "token": "tok-avi", "which": "contract"}, build101, finder=f)
    assert b["status"] == "signed"
    req = db.data[("tenants", "t1", "signRequests", rid)]
    f101 = pymupdf.open(stream=bucket.store[req["parts"]["form101"]["path"]])[0].get_text()
    contract = pymupdf.open(stream=bucket.store[req["parts"]["contract"]["path"]])
    assert "SIGNED" in f101 and "01/09/2026" in f101
    assert len(contract[0].get_images()) == 1 and "01/09/2026" in contract[0].get_text() and contract.page_count == 1
    assert req["parts"]["form101"]["path"].startswith("tenants/t1/workers/w1/form101/") and req["parts"]["contract"]["path"].startswith("tenants/t1/workers/w1/docs/")
    # never built again: a second build answers what is stored
    again = signing.run_worker(db, bucket, {"action": "build", "token": "tok-avi", "which": "contract"}, build101, finder=f)
    assert again["part"] == req["parts"]["contract"]
    # the worker reads what they signed
    v = signing.run_worker(db, bucket, {"action": "view", "token": "tok-avi", "which": "contract"}, build101, finder=f)
    assert v["signed"] and base64.b64decode(v["pdfBase64"]) == bucket.store[req["parts"]["contract"]["path"]]
    # the manager app takes it once
    lst = signing.run(db, bucket, OWNER, {"action": "list"}, build101)["requests"]
    assert lst[0]["status"] == "signed" and lst[0]["parts"]["form101"]["path"] and "values" not in lst[0]
    # the server has put it on the worker (documents plan N2): the signed Form 101, the contract, the signature, the date
    w = db.data[("tenants", "t1", "workers", "w1")]
    assert w["signedRequestId"] == rid and w["docFileId"] == req["parts"]["form101"]["path"] and w["sigFileId"] == req["sigPath"]
    assert w["signDate"] == "01/09/2026" and w["docHasSignature"] and w["signedAt"]
    assert [d["fileId"] for d in w["docs"] if d.get("signed")] == [req["parts"]["contract"]["path"]]
    assert db.data[("tenants", "t1", "signRequests", rid)]["appliedAt"]
    # no token link written (documents plan N6): the field is not there at all
    assert "docUrl" not in w and "docUploadFailed" not in w
    # the browser's `applied` call and the old `bundle` are gone (N6)
    assert signing.run(db, bucket, OWNER, {"action": "applied", "id": rid}, build101) == {"error": "Unknown action"}
    assert signing.run(db, bucket, OWNER, {"action": "bundle", "workerId": "w1"}, build101) == {"error": signing.E_NO_REQUEST}
    assert signing.run(db, bucket, OWNER, {"action": "bundle", "workerId": "w1", "id": rid}, build101) == {"error": "Unknown action"}


def test_signing_date_is_the_day_of_signing_by_default_and_a_new_send_replaces_the_old():
    db, bucket, t = _setup()
    first = _send(db, bucket, OWNER, t)["id"]
    second = _send(db, bucket, OWNER, t)["id"]
    assert db.data[("tenants", "t1", "signRequests", first)]["status"] == "replaced"
    f = finder(db)
    s = signing.run_worker(db, bucket, {"action": "sign", "token": "tok-avi", "signaturePng": base64.b64encode(PNG).decode()}, build101, finder=f)
    assert s["id"] == second and s["signDate"] == signing.today_il()


def test_deleting_the_template_withdraws_a_waiting_send():
    db, bucket, t = _setup()
    rid = _send(db, bucket, OWNER, t)["id"]
    contracts.run(db, bucket, OWNER, {"action": "delete", "id": t["id"]})
    assert db.data[("tenants", "t1", "signRequests", rid)]["status"] == "withdrawn"
    assert signing.run_worker(db, bucket, {"action": "mine", "token": "tok-avi"}, build101, finder=finder(db))["request"] is None


def test_a_deleted_template_cannot_be_sent_and_a_signing_counts_on_its_template():
    db, bucket, t = _setup()
    f = _signing(db, bucket, t)
    for which in ("form101", "contract"):
        signing.run_worker(db, bucket, {"action": "build", "token": "tok-avi", "which": which}, build101, finder=f)
    signing.run_worker(db, bucket, {"action": "build", "token": "tok-avi", "which": "contract"}, build101, finder=f)  # again: no second count
    assert db.data[("tenants", "t1", "contractTemplates", t["id"])]["signedCount"] == 1
    contracts.run(db, bucket, OWNER, {"action": "delete", "id": t["id"]})
    assert _send(db, bucket, OWNER, t)["error"]


def test_rights_rules():
    assert signing.may_see_pay(OWNER) and not signing.may_see_pay(STAFF_NO_PAY) and signing.may_see_pay(STAFF_DATE) and signing.may_see_pay(HR_OWN)
    assert signing.may_set_date(OWNER) and signing.may_set_date(STAFF_DATE) and not signing.may_set_date(HR_OWN)
    assert signing.run(Db(), Bucket(), {"role": "supplier", "tenantId": "t1"}, {"action": "list"}, build101) == {"error": signing.E_NO_RIGHT}


def test_a_contract_with_pay_is_never_shown_to_a_login_that_does_not_see_pay():
    db, bucket, t = _setup()
    # each signed by its id (the sends share a second, so "the worker's latest" is not told apart)
    sign = lambda rid: signing.run(db, bucket, OWNER, {"action": "sign", "id": rid, "signaturePng": base64.b64encode(PNG).decode()}, build101)
    view = lambda claims, rid, which: signing.run(db, bucket, claims, {"action": "view", "id": rid, "which": which}, build101)
    # sent by the owner with pay marks: the staff login without pay gets neither its view nor (below) its signed copy
    rid = _send(db, bucket, OWNER, t, values={"given": "Avi", "rate": "45", "bank": "Leumi 123"}, printPay=True)["id"]
    assert view(STAFF_NO_PAY, rid, "contract") == {"error": signing.E_PAY_VIEW}
    assert view(STAFF_NO_PAY, rid, "form101")["ok"] and view(OWNER, rid, "contract")["ok"]
    # printPay sent False does not hide the pay marks in the values
    db.data[("tenants", "t1", "signRequests", rid)]["printPay"] = False
    assert view(STAFF_NO_PAY, rid, "contract") == {"error": signing.E_PAY_VIEW}
    f = finder(db)
    assert sign(rid)["ok"]
    b = signing.run(db, bucket, STAFF_NO_PAY, {"action": "build", "id": rid, "which": "contract"}, build101)
    assert b["ok"] and "path" not in b["part"]
    signing.run(db, bucket, OWNER, {"action": "build", "id": rid, "which": "form101"}, build101)
    assert db.data[("tenants", "t1", "signRequests", rid)]["status"] == "signed"
    assert view(STAFF_NO_PAY, rid, "contract") == {"error": signing.E_PAY_VIEW}
    assert view(STAFF_NO_PAY, rid, "form101")["signed"] and view(OWNER, rid, "contract")["signed"]
    assert "path" in signing.run(db, bucket, OWNER, {"action": "build", "id": rid, "which": "contract"}, build101)["part"]
    # a signed contract that printed pay (printPay), with no pay mark in the values, the same
    rid2 = _send(db, bucket, OWNER, t, printPay=True)["id"]
    assert view(STAFF_NO_PAY, rid2, "contract")["ok"]  # unsigned and no pay mark: shown
    assert sign(rid2)["ok"]
    for which in ("form101", "contract"):
        signing.run(db, bucket, OWNER, {"action": "build", "id": rid2, "which": which}, build101)
    assert view(STAFF_NO_PAY, rid2, "contract") == {"error": signing.E_PAY_VIEW}
    # a contract sent by a login without pay (no pay marks, printPay False): shown to it, before and after the signature
    rid3 = _send(db, bucket, STAFF_NO_PAY, t, printPay=True)["id"]
    assert view(STAFF_NO_PAY, rid3, "contract")["ok"]
    assert sign(rid3)["ok"]
    for which in ("form101", "contract"):
        assert "path" in signing.run(db, bucket, STAFF_NO_PAY, {"action": "build", "id": rid3, "which": which}, build101)["part"]
    assert view(STAFF_NO_PAY, rid3, "contract")["signed"]
    # the worker's own page is not touched by the rule
    assert signing.run_worker(db, bucket, {"action": "view", "token": "tok-avi", "which": "contract"}, build101, finder=f)["signed"]


def test_the_print_hash_is_kept_with_the_send():
    db, bucket, t = _setup()
    r = _send(db, bucket, STAFF_NO_PAY, t, printHash="abc123", printPay=True)
    req = db.data[("tenants", "t1", "signRequests", r["id"])]
    # a login that doesn't see pay never marks the hash as with pay
    assert req["printHash"] == "abc123" and req["printPay"] is False and "full_name" in req["printMarks"]
    lst = signing.run(db, bucket, OWNER, {"action": "list"}, build101)["requests"]
    assert lst[0]["printHash"] == "abc123" and lst[0]["printMarks"] == req["printMarks"]



# ---- the firm's signature and stamp, frozen at the send (seal.py) ----------------------------

def _seal_firm(db, bucket, n):
    """The firm's signature and stamp, the stamp n px wide (a later change is another width)."""
    from PIL import Image, ImageDraw
    import io
    paths = {}
    for kind, size in (("signature", (300, 120)), ("stamp", (n, n))):
        im = Image.new("RGBA", size, (0, 0, 0, 0))
        ImageDraw.Draw(im).ellipse((4, 4, size[0] - 4, size[1] - 4), outline=(30, 60, 170, 255), width=6)
        b = io.BytesIO()
        im.save(b, "PNG")
        paths[kind] = {"path": f"tenants/t1/firmSeal/{kind}-{n}.png"}
        bucket.store[paths[kind]["path"]] = b.getvalue()
    db.collection("tenants").document("t1").collection("firmSeal").document("current").set(paths)


def _widths(b64):
    doc = pymupdf.open(stream=base64.b64decode(b64))
    return [sorted(i[2] for i in p.get_images()) for p in doc]


def test_the_send_freezes_the_firms_seal():
    db, bucket, t = _setup()  # a template saved now: the every-page tick on
    _seal_firm(db, bucket, 200)
    rid = _send(db, bucket, OWNER, t)["id"]
    req = db.data[("tenants", "t1", "signRequests", rid)]
    assert req["seal"] == {"signature": f"tenants/t1/firmSeal/frozen/workers/w1/sign/{rid}/company-signature.png",
                           "stamp": f"tenants/t1/firmSeal/frozen/workers/w1/sign/{rid}/stamp.png", "everyPage": True}
    f = finder(db)
    view = lambda: signing.run_worker(db, bucket, {"action": "view", "token": "tok-avi", "which": "contract"}, build101, finder=f)
    assert _widths(view()["pdfBase64"]) == [[200, 300]]
    # the firm changes its stamp after the send: this send still shows the one it was sent with
    _seal_firm(db, bucket, 180)
    assert _widths(view()["pdfBase64"]) == [[200, 300]]
    signing.run_worker(db, bucket, {"action": "sign", "token": "tok-avi", "signaturePng": base64.b64encode(PNG).decode()}, build101, finder=f)
    b = signing.run_worker(db, bucket, {"action": "build", "token": "tok-avi", "which": "contract"}, build101, finder=f)
    signed = bucket.store[b["part"]["path"]]
    assert [x for x in _widths(base64.b64encode(signed))[0] if x != 1] == [200, 300]  # the worker's 1 px signature too
    # never built again, whatever the firm changes
    _seal_firm(db, bucket, 150)
    again = signing.run_worker(db, bucket, {"action": "build", "token": "tok-avi", "which": "contract"}, build101, finder=f)
    assert again["part"] == b["part"] and bucket.store[b["part"]["path"]] == signed
    # Form 101 never gets the seal
    a = signing.run_worker(db, bucket, {"action": "build", "token": "tok-avi", "which": "form101"}, build101, finder=f)
    assert _widths(base64.b64encode(bucket.store[a["part"]["path"]])) == [[]]


def test_a_send_made_before_the_seal_draws_none():
    db, bucket, t = _setup()
    _seal_firm(db, bucket, 200)
    rid = _send(db, bucket, OWNER, t)["id"]
    db.data[("tenants", "t1", "signRequests", rid)].pop("seal")  # as an old send
    v = signing.run_worker(db, bucket, {"action": "view", "token": "tok-avi", "which": "contract"}, build101, finder=finder(db))
    assert _widths(v["pdfBase64"]) == [[]]


def test_a_template_saved_before_the_tick_freezes_every_page_on():
    """No sealEveryPage field (a template saved before the tick) reads as on; a send already made keeps what it froze."""
    db, bucket, t = _setup()
    db.data[("tenants", "t1", "contractTemplates", t["id"])].pop("sealEveryPage", None)
    _seal_firm(db, bucket, 200)
    rid = _send(db, bucket, OWNER, t)["id"]
    assert db.data[("tenants", "t1", "signRequests", rid)]["seal"]["everyPage"] is True
    v = signing.run_worker(db, bucket, {"action": "view", "token": "tok-avi", "which": "contract"}, build101, finder=finder(db))
    assert _widths(v["pdfBase64"]) == [[200, 300]]
    # the template turned off later: the send keeps its frozen tick
    db.data[("tenants", "t1", "contractTemplates", t["id"])]["sealEveryPage"] = False
    v = signing.run_worker(db, bucket, {"action": "view", "token": "tok-avi", "which": "contract"}, build101, finder=finder(db))
    assert _widths(v["pdfBase64"]) == [[200, 300]]


def test_a_template_without_the_tick_draws_no_seal_and_values_never_carry_it():
    db, bucket, t = _setup()
    db.data[("tenants", "t1", "contractTemplates", t["id"])]["sealEveryPage"] = False
    _seal_firm(db, bucket, 200)
    rid = _send(db, bucket, OWNER, t, values={"given": "Avi", "stamp": "x", "company_signature": "y"})["id"]
    req = db.data[("tenants", "t1", "signRequests", rid)]
    assert req["seal"]["everyPage"] is False and "stamp" not in req["values"] and "company_signature" not in req["values"]
    v = signing.run_worker(db, bucket, {"action": "view", "token": "tok-avi", "which": "contract"}, build101, finder=finder(db))
    assert _widths(v["pdfBase64"]) == [[]]


def test_the_form_is_built_with_each_page_s_kind_and_the_signing_date_s_year():
    db, bucket, t = _setup()
    seen = []

    def build(p, strict=False):
        seen.append((p, strict))
        return build101(p, strict)

    assert "taxYear" not in signing._clean_form101({"given": "Avi", "taxYear": "2001"})
    _send(db, bucket, OWNER, t, form101={"given": "Avi", "taxYear": "2001"})
    f = finder(db)
    assert signing.run_worker(db, bucket, {"action": "view", "token": "tok-avi", "which": "form101"}, build, finder=f)["ok"]
    p, strict = seen[-1]
    assert strict and "taxYear" not in p and [x.get("kind") for x in p["extraPages"]] == ["id_front"]  # what is shown can be signed
    signing.run_worker(db, bucket, {"action": "sign", "token": "tok-avi", "signaturePng": base64.b64encode(PNG).decode()}, build, finder=f)
    assert signing.run_worker(db, bucket, {"action": "build", "token": "tok-avi", "which": "form101"}, build, finder=f)["ok"]
    assert seen[-1][1] is True  # the signed form: strict


def _broken(p, strict=False):
    raise ValueError("The signature or a page could not be placed on Form 101")


SIG = base64.b64encode(PNG).decode()


def _status(db):
    return [r["status"] for r in signing.run(db, None, OWNER, {"action": "list"}, build101)["requests"]]


def test_a_damaged_page_stops_the_send_and_nothing_reaches_the_worker():
    db, bucket, t = _setup()
    before = set(bucket.store)
    r = signing.run(db, bucket, OWNER, {"action": "send", "workerId": "w1", "templateId": t["id"], "form101": {"given": "Avi"}}, _broken)
    assert r == {"error": signing.E_PAGE_DAMAGED}
    assert set(bucket.store) == before and _status(db) == []


def test_a_listed_page_missing_from_storage_stops_the_send():
    db, bucket, t = _setup()
    del bucket.store["tenants/t1/workers/w1/pages/1-0-id_front.jpg"]
    assert _send(db, bucket, OWNER, t) == {"error": signing.E_PAGE_DAMAGED}


def test_a_broken_template_stops_the_send():
    db, bucket, t = _setup()
    file_id = db.data[("tenants", "t1", "contractTemplates", t["id"])]["fileId"]
    bucket.store[file_id] = b"not a pdf"
    assert _send(db, bucket, OWNER, t) == {"error": signing.E_CONTRACT_BROKEN}


def test_the_send_sees_the_real_page_and_form_refusal_only():
    # Storage not answering is no judgment on the documents: the error stays what it is
    db, bucket, t = _setup()

    def down(p, strict=False):
        raise ConnectionError("no storage")

    try:
        _send_with(db, bucket, t, down)
    except ConnectionError:
        return
    raise AssertionError("expected the failure to pass through")


def _send_with(db, bucket, t, build):
    return signing.run(db, bucket, OWNER, {"action": "send", "workerId": "w1", "templateId": t["id"], "form101": {"given": "Avi"}}, build)


def test_view_and_sign_are_the_last_gates_and_nothing_is_kept():
    db, bucket, t = _setup()
    _send(db, bucket, OWNER, t)
    f = finder(db)
    assert signing.run_worker(db, bucket, {"action": "view", "token": "tok-avi", "which": "form101"}, _broken, finder=f) == {"error": signing.E_PAGE_DAMAGED}
    before = set(bucket.store)
    assert signing.run_worker(db, bucket, {"action": "sign", "token": "tok-avi", "signaturePng": SIG}, _broken, finder=f) == {"error": signing.E_PAGE_DAMAGED}
    assert set(bucket.store) == before and _status(db) == ["sent"]


def test_a_png_that_does_not_decode_is_no_signature():
    db, bucket, t = _setup()
    _send(db, bucket, OWNER, t)
    cut = base64.b64encode(PNG[:30]).decode()
    assert signing.run_worker(db, bucket, {"action": "sign", "token": "tok-avi", "signaturePng": cut}, build101, finder=finder(db)) == {"error": signing.E_SIG}


def _signing(db, bucket, t):
    _send(db, bucket, OWNER, t)
    f = finder(db)
    assert signing.run_worker(db, bucket, {"action": "sign", "token": "tok-avi", "signaturePng": SIG}, build101, finder=f)["ok"]
    return f


def test_a_build_that_fails_after_the_signature_says_so_and_a_retry_finishes_it():
    db, bucket, t = _setup()
    f = _signing(db, bucket, t)
    assert signing.run_worker(db, bucket, {"action": "build", "token": "tok-avi", "which": "form101"}, _broken, finder=f) == {"error": signing.E_NOT_BUILT}
    mine = signing.run_worker(db, bucket, {"action": "mine", "token": "tok-avi"}, build101, finder=f)["request"]
    assert mine["status"] == "signing" and mine["buildError"] == signing.E_NOT_BUILT and mine["stuck"] and mine["signedAtIso"]
    row = signing.run(db, bucket, OWNER, {"action": "list"}, build101)["requests"][0]
    assert row["buildError"] == signing.E_NOT_BUILT and not row.get("parts")
    assert any("could not be built" in d.get("message", "") for k, d in db.data.items() if k and k[0] == "errors")  # Admin → Errors
    # what failed was passing (the frozen pages are still there): the same request goes on, the error gone
    for which in signing.WHICH:
        assert signing.run_worker(db, bucket, {"action": "build", "token": "tok-avi", "which": which}, build101, finder=f)["part"]
    mine = signing.run_worker(db, bucket, {"action": "mine", "token": "tok-avi"}, build101, finder=f)["request"]
    assert mine["status"] == "signed" and not mine["buildError"]


def test_one_document_s_success_does_not_hide_the_other_s_failure():
    db, bucket, t = _setup()
    f = _signing(db, bucket, t)
    signing.run_worker(db, bucket, {"action": "build", "token": "tok-avi", "which": "form101"}, _broken, finder=f)
    assert signing.run_worker(db, bucket, {"action": "build", "token": "tok-avi", "which": "contract"}, build101, finder=f)["part"]
    assert signing.run_worker(db, bucket, {"action": "mine", "token": "tok-avi"}, build101, finder=f)["request"]["buildError"] == signing.E_NOT_BUILT


def test_a_stuck_signing_can_be_withdrawn_and_nothing_built_is_lost():
    db, bucket, t = _setup()
    f = _signing(db, bucket, t)
    rid = signing.run(db, bucket, OWNER, {"action": "list"}, build101)["requests"][0]["id"]
    # still being built: not yet
    assert signing.run(db, bucket, OWNER, {"action": "withdraw", "id": rid}, build101) == {"error": signing.E_STILL_SAVING}
    contract = signing.run_worker(db, bucket, {"action": "build", "token": "tok-avi", "which": "contract"}, build101, finder=f)["part"]
    signing.run_worker(db, bucket, {"action": "build", "token": "tok-avi", "which": "form101"}, _broken, finder=f)
    r = next(v for k, v in db.data.items() if k[:3] == ("tenants", "t1", "signRequests"))
    sig = r["sigPath"]
    assert signing.run(db, bucket, STAFF_RO, {"action": "withdraw", "id": rid}, build101) == {"error": signing.E_NO_RIGHT}
    assert signing.run(db, bucket, OWNER, {"action": "withdraw", "id": rid}, build101) == {"ok": True}
    r = next(v for k, v in db.data.items() if k[:3] == ("tenants", "t1", "signRequests"))
    assert r["status"] == "withdrawn" and r["withdrawnWhy"] == "not built" and r["sigPath"] == sig and r["parts"]["contract"] == contract
    assert sig in bucket.store and contract["path"] in bucket.store  # the signature and the part built stay
    assert signing.run_worker(db, bucket, {"action": "mine", "token": "tok-avi"}, build101, finder=f)["request"] is None
    assert signing.run_worker(db, bucket, {"action": "build", "token": "tok-avi", "which": "form101"}, build101, finder=f) == {"error": signing.E_NO_REQUEST}


def test_a_signing_with_no_error_counts_as_stuck_only_after_its_time():
    import datetime
    now = datetime.datetime(2026, 10, 31, 12, tzinfo=datetime.timezone.utc)
    at = lambda m: (now - datetime.timedelta(minutes=m)).strftime("%Y-%m-%dT%H:%M:%S.000Z")
    assert not signing.stuck({"status": "signing", "signedAtIso": at(5)}, now)
    assert signing.stuck({"status": "signing", "signedAtIso": at(11)}, now)
    assert signing.stuck({"status": "signing", "signedAtIso": at(1), "buildErrors": {"form101": "x"}}, now)
    assert not signing.stuck({"status": "signing", "signedAtIso": at(1), "buildErrors": {"form101": None}}, now)
    assert not signing.stuck({"status": "signed", "signedAtIso": at(60)}, now)


# ---- nothing overwrites a status, and a signature has only what it was given on ----

def _other_first(db, bucket, t, action, then=build101):
    """A stand-in build that, during sign's dry run, lets another call win the race once."""
    done = []

    def build(p, strict=False, report=None):
        if not done:
            done.append(1)
            action()
        return then(p, strict)

    return build


def _rid(db):
    return signing.run(db, None, OWNER, {"action": "list"}, build101)["requests"][0]["id"]


def _sign(db, bucket, build, token="tok-avi"):
    return signing.run_worker(db, bucket, {"action": "sign", "token": token, "signaturePng": SIG}, build, finder=finder(db))


def _sigs(bucket):
    return [p for p in bucket.store if "/signature/" in p]


def test_a_withdraw_during_the_signature_s_gate_stays_and_the_signature_is_removed():
    db, bucket, t = _setup()
    _send(db, bucket, OWNER, t)
    rid = _rid(db)
    build = _other_first(db, bucket, t, lambda: signing.run(db, bucket, OWNER, {"action": "withdraw", "id": rid}, build101))
    assert _sign(db, bucket, build) == {"error": signing.E_NO_REQUEST}
    assert _status(db) == ["withdrawn"] and _sigs(bucket) == []


def test_a_replacing_send_during_the_gate_wins():
    db, bucket, t = _setup()
    _send(db, bucket, OWNER, t)
    old = _rid(db)
    build = _other_first(db, bucket, t, lambda: _send(db, bucket, OWNER, t, sentAt="later"))
    assert "error" in _sign(db, bucket, build)
    r = db.data[("tenants", "t1", "signRequests", old)]
    assert r["status"] == "replaced" and not r.get("sigPath") and _sigs(bucket) == []


def test_two_signatures_at_once_keep_one():
    db, bucket, t = _setup()
    _send(db, bucket, OWNER, t)
    build = _other_first(db, bucket, t, lambda: _sign(db, bucket, build101))
    assert _sign(db, bucket, build) == {"error": signing.E_SIGNED}
    rid = _rid(db)
    assert _sigs(bucket) == [db.data[("tenants", "t1", "signRequests", rid)]["sigPath"]]


def test_a_rescan_after_the_signature_changes_nothing_in_what_is_built():
    db, bucket, t = _setup()
    f = _signing(db, bucket, t)
    worker = db.data[("tenants", "t1", "workers", "w1")]
    bucket.store["tenants/t1/workers/w1/pages/2-0-id_front.jpg"] = b"\xff\xd8other"
    worker["scanPages"] = [{"fileId": "tenants/t1/workers/w1/pages/2-0-id_front.jpg", "kind": "id_front", "primary": True}]
    seen = []

    def build(p, strict=False):
        seen.append(base64.b64decode(p["extraPages"][0]["b64"]))
        return build101(p, strict)

    assert signing.run_worker(db, bucket, {"action": "build", "token": "tok-avi", "which": "form101"}, build, finder=f)["part"]
    assert seen == [b"\xff\xd8jpeg"]


@pytest.mark.parametrize("change", ["deleted", "changed"])
def test_a_page_gone_or_changed_after_the_signature_is_not_built_and_withdraw_is_the_way_out(change):
    db, bucket, t = _setup()
    f = _signing(db, bucket, t)
    page = "tenants/t1/workers/w1/pages/1-0-id_front.jpg"
    if change == "deleted":
        del bucket.store[page]
    else:
        bucket.store[page] = b"\xff\xd8other"
    assert signing.run_worker(db, bucket, {"action": "build", "token": "tok-avi", "which": "form101"}, build101, finder=f) == {"error": signing.E_NOT_BUILT}
    assert signing.run(db, bucket, OWNER, {"action": "withdraw", "id": _rid(db)}, build101) == {"ok": True}
    assert _status(db) == ["withdrawn"]


def test_today_is_the_signature_s_day_on_every_build(monkeypatch):
    db, bucket, t = _setup()
    monkeypatch.setattr(signing, "today_il", lambda: "01/11/2026")
    f = _signing(db, bucket, t)
    r = next(v for k, v in db.data.items() if k[:3] == ("tenants", "t1", "signRequests"))
    assert r["frozen"]["today"] == "01/11/2026"
    filled = {}
    real = contracts.fill
    monkeypatch.setattr(contracts, "fill", lambda tpl, values, *a, **k: filled.update(values) or real(tpl, values, *a, **k))
    monkeypatch.setattr(signing, "today_il", lambda: "20/11/2026")
    assert signing.run_worker(db, bucket, {"action": "build", "token": "tok-avi", "which": "contract"}, build101, finder=f)["part"]
    assert filled["today"] == "01/11/2026"


def test_a_signed_request_cannot_be_withdrawn_and_a_withdrawn_one_cannot_become_signed():
    db, bucket, t = _setup()
    f = _signing(db, bucket, t)
    rid = _rid(db)
    for which in signing.WHICH:
        signing.run_worker(db, bucket, {"action": "build", "token": "tok-avi", "which": which}, build101, finder=f)
    assert signing.run(db, bucket, OWNER, {"action": "withdraw", "id": rid}, build101) == {"ok": True}  # signed: nothing to withdraw
    assert _status(db) == ["signed"]

    db, bucket, t = _setup()
    f = _signing(db, bucket, t)
    rid = _rid(db)
    signing.run_worker(db, bucket, {"action": "build", "token": "tok-avi", "which": "form101"}, _broken, finder=f)
    built = []

    def withdrawn_during_the_build(p, strict=False):
        built.append(signing.run(db, bucket, OWNER, {"action": "withdraw", "id": rid}, build101))
        return build101(p, strict)

    before = set(bucket.store)
    assert signing.run_worker(db, bucket, {"action": "build", "token": "tok-avi", "which": "form101"}, withdrawn_during_the_build, finder=f) == {"error": signing.E_NO_REQUEST}
    assert built == [{"ok": True}] and _status(db) == ["withdrawn"] and set(bucket.store) == before  # the late part is not kept


def test_try_again_finishes_a_request_whose_two_parts_are_stored():
    db, bucket, t = _setup()
    f = _signing(db, bucket, t)
    for which in signing.WHICH:
        signing.run_worker(db, bucket, {"action": "build", "token": "tok-avi", "which": which}, build101, finder=f)
    r = next(v for k, v in db.data.items() if k[:3] == ("tenants", "t1", "signRequests"))
    r["status"] = "signing"  # a call that died between the second part and its status
    assert signing.run(db, bucket, OWNER, {"action": "withdraw", "id": _rid(db)}, build101) == {"error": signing.E_SIGNED}
    assert signing.run_worker(db, bucket, {"action": "build", "token": "tok-avi", "which": "form101"}, build101, finder=f)["status"] == "signed"
    assert _status(db) == ["signed"]


class Blip(ConnectionError):
    pass


def test_a_storage_blip_on_the_template_is_no_judgment_on_it():
    db, bucket, t = _setup()
    file_id = db.data[("tenants", "t1", "contractTemplates", t["id"])]["fileId"]
    real = bucket.blob

    def blob(path):
        b = real(path)
        if path == file_id:
            def down():
                raise Blip("no storage")
            b.download_as_bytes = down
        return b

    bucket.blob = blob
    with pytest.raises(Blip):
        _send(db, bucket, OWNER, t)
    assert _status(db) == []


def test_a_storage_blip_after_the_signature_records_nothing_and_try_again_finishes():
    db, bucket, t = _setup()
    f = _signing(db, bucket, t)
    r = next(v for k, v in db.data.items() if k[:3] == ("tenants", "t1", "signRequests"))
    real = bucket.blob

    def blob(path):
        b = real(path)
        if path == r["templatePath"]:
            def down():
                raise Blip("no storage")
            b.download_as_bytes = down
        return b

    bucket.blob = blob
    with pytest.raises(Blip):
        signing.run_worker(db, bucket, {"action": "build", "token": "tok-avi", "which": "contract"}, build101, finder=f)
    assert not signing.build_error(r)
    bucket.blob = real
    assert signing.run_worker(db, bucket, {"action": "build", "token": "tok-avi", "which": "contract"}, build101, finder=f)["part"]


def test_a_worker_on_an_old_sidecar_is_not_refused_for_a_page_listed_and_gone():
    import json
    db, bucket, t = _setup()
    w = db.data[("tenants", "t1", "workers", "w1")]
    del bucket.store["tenants/t1/workers/w1/pages/1-0-id_front.jpg"]
    w["assetsFileId"] = "tenants/t1/workers/w1/assets/1.json"
    bucket.store[w["assetsFileId"]] = json.dumps({"scanB64": "AAAA", "scanMediaType": "image/jpeg"}).encode()
    assert _send(db, bucket, OWNER, t)["ok"]
    f = finder(db)
    assert _sign(db, bucket, build101)["ok"]
    r = next(v for k, v in db.data.items() if k[:3] == ("tenants", "t1", "signRequests"))
    assert r["frozen"]["pages"][0]["sidecar"] == w["assetsFileId"]
    assert signing.run_worker(db, bucket, {"action": "build", "token": "tok-avi", "which": "form101"}, build101, finder=f)["part"]


# ---- the attached sheet's language is the signer's ----

def _seen(out):
    def build(p, strict=False):
        out.append(p)
        return build101(p, strict)
    return build


def _view(db, bucket, build, lang=None):
    body = {"action": "view", "token": "tok-avi", "which": "form101"}
    return signing.run_worker(db, bucket, dict(body, lang=lang) if lang else body, build, finder=finder(db))


def test_view_sign_and_a_retry_after_the_language_changed_all_use_the_signer_s():
    db, bucket, t = _setup()
    _send(db, bucket, OWNER, t)
    seen = []
    build = _seen(seen)
    assert _view(db, bucket, build, "he")["ok"]
    assert (seen[-1]["sheetLang"], seen[-1]["builder"]) == ("he", NOW)
    assert signing.run_worker(db, bucket, {"action": "sign", "token": "tok-avi", "signaturePng": SIG, "lang": "he"}, build, finder=finder(db))["ok"]
    r = next(v for k, v in db.data.items() if k[:3] == ("tenants", "t1", "signRequests"))
    assert (r["frozen"]["lang"], r["frozen"]["builder"]) == ("he", NOW)
    # the worker's page is now in English: nothing a later call sends reaches what was signed
    for which in signing.WHICH:
        b = signing.run_worker(db, bucket, {"action": "build", "token": "tok-avi", "which": which, "lang": "en"}, build, finder=finder(db))
    assert (seen[-1]["sheetLang"], seen[-1]["builder"]) == ("he", NOW)
    assert r["parts"]["form101"]["builder"] == NOW and "builder" not in r["parts"]["contract"]  # the contract is contracts.fill until S4


def test_russian_at_the_signature_freezes_english():
    db, bucket, t = _setup()
    _send(db, bucket, OWNER, t)
    assert signing.run_worker(db, bucket, {"action": "sign", "token": "tok-avi", "signaturePng": SIG, "lang": "ru"}, build101, finder=finder(db))["ok"]
    r = next(v for k, v in db.data.items() if k[:3] == ("tenants", "t1", "signRequests"))
    assert r["frozen"]["lang"] == "en"


def test_a_page_with_no_language_stays_on_b1_s_hebrew():
    db, bucket, t = _setup()
    _send(db, bucket, OWNER, t)
    seen = []
    build = _seen(seen)
    assert _view(db, bucket, build)["ok"]
    assert seen[-1]["builder"] == "b1" and "sheetLang" not in seen[-1]
    f = finder(db)
    assert _sign(db, bucket, build)["ok"]
    r = next(v for k, v in db.data.items() if k[:3] == ("tenants", "t1", "signRequests"))
    assert not r["frozen"]["lang"] and r["frozen"]["builder"] == "b1"
    signing.run_worker(db, bucket, {"action": "build", "token": "tok-avi", "which": "form101"}, build, finder=f)
    assert seen[-1]["builder"] == "b1" and r["parts"]["form101"]["builder"] == "b1"


def test_a_signature_kept_before_the_language_stays_on_b1():
    db, bucket, t = _setup()
    f = _signing(db, bucket, t)
    r = next(v for k, v in db.data.items() if k[:3] == ("tenants", "t1", "signRequests"))
    r["frozen"].pop("lang"), r["frozen"].pop("builder")
    seen = []
    assert signing.run_worker(db, bucket, {"action": "build", "token": "tok-avi", "which": "form101"}, _seen(seen), finder=f)["part"]
    assert seen[-1]["builder"] == "b1"


# ---- the worker's visa, attached to Form 101 (builder b5 on; docs/contracts.md → Signing) ----

VISA_OLD, VISA_NEW = "tenants/t1/workers/w1/docs/1-visa.pdf", "tenants/t1/workers/w1/docs/2-visa.pdf"


def _visa_pdf(text):
    d = pymupdf.open()
    d.new_page().insert_text((50, 50), text)
    return d.tobytes()


def _with_visa(db, bucket):
    w = db.data[("tenants", "t1", "workers", "w1")]
    w["docs"] = [{"id": "v1", "type": "visa", "fileId": VISA_OLD, "uploadedAt": "2026-01-01T00:00:00Z"},
                 {"id": "v2", "type": "visa", "fileId": VISA_NEW, "uploadedAt": "2026-06-01T00:00:00Z"},
                 {"id": "x", "type": "visa", "fileId": "tenants/t1/workers/w2/docs/9-visa.pdf", "uploadedAt": "2026-06-01T00:00:00Z"},
                 {"id": "p", "type": "work_permit", "fileId": "tenants/t1/workers/w1/docs/3-permit.pdf", "uploadedAt": "2026-07-01T00:00:00Z"}]
    bucket.store.update({VISA_OLD: _visa_pdf("OLD VISA"), VISA_NEW: _visa_pdf("NEW VISA"),
                         "tenants/t1/workers/w2/docs/9-visa.pdf": _visa_pdf("ANOTHER WORKER"),
                         "tenants/t1/workers/w1/docs/3-permit.pdf": _visa_pdf("PERMIT")})
    return w


def _visas(p):
    return [base64.b64decode(e["b64"]) for e in p.get("extraPages") or [] if e.get("kind") == "visa"]


def test_only_the_latest_visa_upload_is_the_current_one():
    w = {"docs": [{"type": "visa", "fileId": "a", "uploadedAt": "2026-01-01"}, {"type": "visa", "fileId": "b", "uploadedAt": "2026-02-01"},
                  {"type": "visa", "fileId": "c", "uploadedAt": "2026-02-01"}, {"type": "work_permit", "fileId": "d", "uploadedAt": "2026-03-01"},
                  {"type": "visa", "fileId": "e", "uploadedAt": ""}, "junk"]}
    assert [d["fileId"] for d in signing.current_visa(w)] == ["b", "c"]  # uploaded together: both; the older ones replaced
    w["docs"].append({"type": "visa", "uploadedAt": "2026-04-01"})  # the newest with no file (as currentDocs): nothing current to attach
    assert signing.current_visa(w) == []
    assert signing.current_visa({}) == [] and signing.current_visa({"docs": [{"type": "other", "fileId": "x"}]}) == []


def test_the_visa_is_shown_frozen_at_the_signature_and_built_after_the_pages():
    db, bucket, t = _setup()
    _with_visa(db, bucket)
    _send(db, bucket, OWNER, t)
    seen = []
    build = _seen(seen)
    assert _view(db, bucket, build, "en")["ok"]
    # the current visa (the newest upload, the worker's own folder only), after the scanned pages
    assert [e.get("kind") for e in seen[-1]["extraPages"]] == ["id_front", "visa"] and _visas(seen[-1]) == [bucket.store[VISA_NEW]]
    assert signing.run_worker(db, bucket, {"action": "sign", "token": "tok-avi", "signaturePng": SIG, "lang": "en"}, build, finder=finder(db))["ok"]
    r = next(v for k, v in db.data.items() if k[:3] == ("tenants", "t1", "signRequests"))
    assert r["frozen"]["visa"] == [{"fileId": VISA_NEW, "sha256": signing._sha(bucket.store[VISA_NEW])}] and r["frozen"]["builder"] == NOW
    # a newer visa uploaded after the signature changes nothing of what is built
    w = db.data[("tenants", "t1", "workers", "w1")]
    bucket.store["tenants/t1/workers/w1/docs/4-visa.pdf"] = _visa_pdf("NEWER")
    w["docs"].append({"id": "v3", "type": "visa", "fileId": "tenants/t1/workers/w1/docs/4-visa.pdf", "uploadedAt": "2026-09-01"})
    assert signing.run_worker(db, bucket, {"action": "build", "token": "tok-avi", "which": "form101"}, build, finder=finder(db))["part"]
    assert _visas(seen[-1]) == [bucket.store[VISA_NEW]] and r["parts"]["form101"]["builder"] == NOW


def test_a_frozen_visa_changed_after_the_signature_is_not_built():
    db, bucket, t = _setup()
    _with_visa(db, bucket)
    _send(db, bucket, OWNER, t)
    assert signing.run_worker(db, bucket, {"action": "sign", "token": "tok-avi", "signaturePng": SIG, "lang": "he"}, build101, finder=finder(db))["ok"]
    bucket.store[VISA_NEW] = _visa_pdf("CHANGED")
    assert signing.run_worker(db, bucket, {"action": "build", "token": "tok-avi", "which": "form101"}, build101, finder=finder(db)) == {"error": signing.E_NOT_BUILT}


def test_no_visa_no_visa_page_and_a_damaged_one_never_stops_the_signing():
    db, bucket, t = _setup()
    _send(db, bucket, OWNER, t)
    seen = []
    assert _view(db, bucket, _seen(seen), "en")["ok"] and _visas(seen[-1]) == []
    w = _with_visa(db, bucket)
    bucket.store[VISA_NEW] = b"%PDF-1.4 broken"
    assert _view(db, bucket, _seen(seen), "en")["ok"] and _visas(seen[-1]) == []  # left out, not a refusal
    assert signing.run_worker(db, bucket, {"action": "sign", "token": "tok-avi", "signaturePng": SIG, "lang": "en"}, _seen(seen), finder=finder(db))["ok"]
    r = next(v for k, v in db.data.items() if k[:3] == ("tenants", "t1", "signRequests"))
    assert r["frozen"]["visa"] == [] and w["docs"]


def test_a_signature_frozen_before_the_visa_is_built_without_it():
    # a request signed on b4 (no `visa` in what it froze), or on b1 (no language): its Form 101 never takes the visa
    for builder, lang in (("b4", "he"), ("b1", None)):
        db, bucket, t = _setup()
        _with_visa(db, bucket)
        _send(db, bucket, OWNER, t)
        assert signing.run_worker(db, bucket, dict({"action": "sign", "token": "tok-avi", "signaturePng": SIG}, **({"lang": lang} if lang else {})),
                                  build101, finder=finder(db))["ok"]
        r = next(v for k, v in db.data.items() if k[:3] == ("tenants", "t1", "signRequests"))
        r["frozen"].pop("visa", None)
        r["frozen"]["builder"] = builder
        seen = []
        assert signing.run_worker(db, bucket, {"action": "build", "token": "tok-avi", "which": "form101"}, _seen(seen), finder=finder(db))["part"]
        assert _visas(seen[-1]) == [] and seen[-1]["builder"] == builder


def test_the_values_sent_cannot_choose_a_builder():
    assert signing._clean_form101({"given": "Avi", "sheetLang": "he", "builder": "b1"}) == {"given": "Avi"}


# ---- whether the firm expects a contract ----

def _templates(db):
    return {k: v for k, v in db.data.items() if k[:3] == ("tenants", "t1", "contractTemplates")}


def test_the_list_says_whether_the_firm_has_a_default_worker_contract_and_nothing_more():
    db, bucket, t = _setup()
    out = signing.run(db, bucket, HR_OWN, {"action": "list"}, build101)
    assert out["defaultContract"] is True and set(out) == {"ok", "requests", "defaultContract"}
    for v in _templates(db).values():
        v["isDefault"] = False
    assert signing.run(db, bucket, OWNER, {"action": "list"}, build101)["defaultContract"] is False


@pytest.mark.parametrize("other", [{"kind": "client"}, {"workerId": "w1"}, {"deletedAt": "x"}])
def test_a_client_s_own_or_deleted_template_is_no_default_for_workers(other):
    db, bucket, t = _setup()
    for v in _templates(db).values():
        v.update(other, isDefault=True)
    assert signing.run(db, bucket, OWNER, {"action": "list"}, build101)["defaultContract"] is False


def test_a_supplier_or_client_gets_no_answer_on_it():
    db, bucket, t = _setup()
    for role in ("supplier", "client"):
        assert signing.run(db, bucket, {"role": role, "tenantId": "t1"}, {"action": "list"}, build101) == {"error": signing.E_NO_RIGHT}



def test_a_signing_not_put_on_its_worker_is_put_on_by_the_next_list_once_and_keeps_the_other_documents():
    db, bucket, t = _setup()
    f = _signing(db, bucket, t)
    real = signing.apply_signed
    signing.apply_signed = lambda *a, **k: (_ for _ in ()).throw(ConnectionError("no firestore"))  # the apply at build fails
    try:
        for which in ("form101", "contract"):
            signing.run_worker(db, bucket, {"action": "build", "token": "tok-avi", "which": which}, build101, finder=f)
    finally:
        signing.apply_signed = real
    rid, req = next((k[3], v) for k, v in db.data.items() if k[:3] == ("tenants", "t1", "signRequests"))
    assert req["status"] == "signed" and not req.get("appliedAt")
    assert any("could not be put on the worker" in d.get("message", "") for p, d in db.data.items() if p[0] == "errors")
    w = db.data[("tenants", "t1", "workers", "w1")]
    w["docs"] = [{"id": "v", "type": "visa", "fileId": "x/visa.pdf"}, {"id": "old", "signed": True, "fileId": "x/old.pdf"}]
    w["docUrl"] = "https://old-link"
    # any manager-side login's list puts it on (documents plan N6: no browser `applied` call), and answers it applied
    lst = signing.run(db, bucket, STAFF_RO, {"action": "list"}, build101)["requests"]
    assert lst[0]["id"] == rid and lst[0]["appliedAt"]
    w = db.data[("tenants", "t1", "workers", "w1")]
    assert [d["id"] for d in w["docs"]][0] == "v" and len(w["docs"]) == 2 and w["docs"][1]["signRequestId"] == rid
    assert w["signedRequestId"] == rid and "docUrl" not in w
    # once: the next list changes nothing more
    calls = []
    signing.apply_signed = lambda *a, **k: calls.append(a)
    try:
        signing.run(db, bucket, OWNER, {"action": "list"}, build101)
    finally:
        signing.apply_signed = real
    assert calls == []


def test_a_list_puts_on_at_most_a_few_signings_and_logs_a_failure():
    db, bucket, t = _setup()
    col = db.collection("tenants").document("t1").collection("signRequests")
    for i in range(signing.APPLY_PER_LIST + 3):
        col.document(f"r{i:02}").set({"workerId": f"w{i}", "status": "signed", "sentAt": str(i),
                                     "parts": {"form101": {"path": "a"}, "contract": {"path": "b"}}})
    seen = []
    real = signing.apply_signed

    def fake(db_, bucket_, tenant, rid):
        seen.append(rid)
        if rid == "r00":
            raise ConnectionError("no firestore")
        col.document(rid).update({"appliedAt": "now"})
        return True
    signing.apply_signed = fake
    try:
        signing.run(db, bucket, OWNER, {"action": "list"}, build101)
        assert len(seen) == signing.APPLY_PER_LIST
        assert any("could not be put on the worker (request r00)" in d.get("message", "") for p, d in db.data.items() if p[0] == "errors")
        seen.clear()
        signing.run(db, bucket, OWNER, {"action": "list"}, build101)  # the rest, and the failed one again
        assert "r00" in seen and len(seen) == 4
    finally:
        signing.apply_signed = real


def test_a_list_never_puts_an_older_signing_over_a_newer_one():
    db, bucket, t = _setup()
    col = db.collection("tenants").document("t1").collection("signRequests")
    both = {"form101": {"path": "a"}, "contract": {"path": "b"}}
    # signed before N2, never applied (the browser applied only each worker's latest), and the newer one applied
    col.document("old").set({"workerId": "w1", "status": "signed", "signedAtIso": "2026-01-01T00:00:00Z", "parts": both})
    col.document("new").set({"workerId": "w1", "status": "signed", "signedAtIso": "2026-06-01T00:00:00Z", "parts": both,
                             "appliedAt": "2026-06-01T00:00:01Z"})
    col.document("late").set({"workerId": "w2", "status": "signed", "signedAtIso": "2026-06-01T00:00:00Z", "parts": both})
    seen = []
    real = signing.apply_signed
    signing.apply_signed = lambda db_, bucket_, tenant, rid: seen.append(rid)
    try:
        signing.run(db, bucket, OWNER, {"action": "list"}, build101)
    finally:
        signing.apply_signed = real
    assert seen == ["late"]


# ---- documents plan N3: a send uses the template version, no copy per send ----

def _version(db, t, n=1):
    return db.data[("tenants", "t1", "contractTemplates", t["id"], "versions", str(n))]


def test_a_send_points_at_the_template_version_s_own_file_and_copies_nothing():
    db, bucket, t = _setup()
    before = set(bucket.store)
    rid = _send(db, bucket, OWNER, t)["id"]
    req = db.data[("tenants", "t1", "signRequests", rid)]
    assert req["templatePath"] == _version(db, t)["fileId"] == f"tenants/t1/contracts/{t['id']}/v1.pdf"
    assert req["templateSha256"] == _version(db, t)["sha256"] and req["templateVersion"] == 1
    # only the frozen seal is new: no sign/<rid>/contract-template.pdf
    assert not [p for p in set(bucket.store) - before if not p.startswith("tenants/t1/firmSeal/")]
    assert not [p for p in bucket.store if "/sign/" in p and p.endswith("contract-template.pdf")]
    # a new version afterwards: the send keeps its own, the next send the new one
    contracts.run(db, bucket, OWNER, {"action": "save", "pdfBase64": _b64(_pdf(picture=True)), "replaceId": t["id"]})
    assert db.data[("tenants", "t1", "signRequests", rid)]["templatePath"].endswith("/v1.pdf")
    rid2 = _send(db, bucket, OWNER, t)["id"]
    assert db.data[("tenants", "t1", "signRequests", rid2)]["templatePath"] == _version(db, t, 2)["fileId"]


def test_a_template_saved_before_the_versions_is_sent_from_its_file_with_its_hash():
    import hashlib
    db, bucket, t = _setup()
    del db.data[("tenants", "t1", "contractTemplates", t["id"], "versions", "1")]
    rid = _send(db, bucket, OWNER, t)["id"]
    req = db.data[("tenants", "t1", "signRequests", rid)]
    file_id = db.data[("tenants", "t1", "contractTemplates", t["id"])]["fileId"]
    assert req["templatePath"] == file_id and req["templateSha256"] == hashlib.sha256(bucket.store[file_id]).hexdigest()


def test_an_old_request_with_its_own_template_copy_still_builds():
    db, bucket, t = _setup()
    f = _signing(db, bucket, t)
    rid, req = next((k[3], v) for k, v in db.data.items() if k[:3] == ("tenants", "t1", "signRequests"))
    # as a send before N3 stored it: its own copy under the worker, no hash
    old = f"tenants/t1/workers/w1/sign/{rid}/contract-template.pdf"
    bucket.store[old] = bucket.store[req["templatePath"]]
    req["templatePath"] = old
    del req["templateSha256"]
    del bucket.store[_version(db, t)["fileId"]]  # read as stored: the version's file is not needed
    for which in signing.WHICH:
        assert signing.run_worker(db, bucket, {"action": "build", "token": "tok-avi", "which": which}, build101, finder=f)["part"]
    assert db.data[("tenants", "t1", "signRequests", rid)]["status"] == "signed"


def test_a_template_file_that_is_not_the_one_sent_is_refused():
    db, bucket, t = _setup()
    path = _version(db, t)["fileId"]
    # at the send: the file no longer matches its version's hash
    good = bucket.store[path]
    bucket.store[path] = _pdf(picture=True)
    assert _send(db, bucket, OWNER, t) == {"error": signing.E_CONTRACT_BROKEN} and _status(db) == []
    bucket.store[path] = good
    # after the signature: never a contract filled on another text, the request says so
    f = _signing(db, bucket, t)
    bucket.store[path] = _pdf(picture=True)
    assert signing.run_worker(db, bucket, {"action": "build", "token": "tok-avi", "which": "contract"}, build101, finder=f) == {"error": signing.E_NOT_BUILT}
    rid, req = next((k[3], v) for k, v in db.data.items() if k[:3] == ("tenants", "t1", "signRequests"))
    assert req["status"] == "signing" and not req.get("parts", {}).get("contract")
    with pytest.raises(signing.TemplateBroken):
        signing.fill_contract(bucket, path, {}, [], None, None, sha256=req["templateSha256"])
    bucket.store[path] = good
    assert signing.run_worker(db, bucket, {"action": "build", "token": "tok-avi", "which": "contract"}, build101, finder=f)["part"]


def test_a_template_signed_on_keeps_its_version_file_on_delete():
    db, bucket, t = _setup()
    _signing(db, bucket, t)
    path = _version(db, t)["fileId"]
    assert contracts.run(db, bucket, OWNER, {"action": "delete", "id": t["id"]}) == {"ok": True}
    assert db.data[("tenants", "t1", "contractTemplates", t["id"])]["deletedAt"] and path in bucket.store


def test_a_template_only_sent_on_is_withdrawn_then_deleted_for_real():
    db, bucket, t = _setup()
    rid = _send(db, bucket, OWNER, t)["id"]
    path = _version(db, t)["fileId"]
    assert contracts.run(db, bucket, OWNER, {"action": "delete", "id": t["id"]}) == {"ok": True}
    assert db.data[("tenants", "t1", "signRequests", rid)]["status"] == "withdrawn" and path not in bucket.store
    assert ("tenants", "t1", "contractTemplates", t["id"]) not in db.data


def test_a_send_racing_the_template_s_delete_is_refused_and_leaves_nothing(monkeypatch):
    """The template deleted for real while the send builds its check: the send is written only while the template is not
    being deleted (contracts.live_guard, one transaction), so no request points at the file the delete removed (N3)."""
    db, bucket, t = _setup()
    path = _version(db, t)["fileId"]
    real = signing.not_ready

    def ready_then_delete(*a, **kw):
        out = real(*a, **kw)
        assert contracts.run(db, bucket, OWNER, {"action": "delete", "id": t["id"]}) == {"ok": True}
        return out
    monkeypatch.setattr(signing, "not_ready", ready_then_delete)
    assert _send(db, bucket, OWNER, t) == {"error": signing.E_NO_TEMPLATE}
    assert _status(db) == [] and path not in bucket.store
    assert not [p for p in bucket.store if "/firmSeal/frozen/" in p]  # its frozen seal copies removed


def test_a_signature_while_the_template_is_being_deleted_is_refused():
    """The delete marks the template first: a signature after that is refused and keeps nothing, so signed_on never misses
    it and the file is never removed under a signing (N3)."""
    db, bucket, t = _setup()
    _send(db, bucket, OWNER, t)
    db.data[("tenants", "t1", "contractTemplates", t["id"])]["deletedAt"] = "2026-12-07T10:00:00Z"
    r = signing.run_worker(db, bucket, {"action": "sign", "token": "tok-avi", "signaturePng": SIG}, build101, finder=finder(db))
    assert r == {"error": signing.E_NO_REQUEST} and _status(db) == ["sent"]
    assert not [p for p in bucket.store if "/signature/" in p and p.startswith("tenants/t1/workers/")]


def test_a_withdrawn_signing_with_its_contract_built_keeps_the_template_file():
    """A stuck signing withdrawn with its contract part built: the contract was signed on that file, so the template's
    delete stays soft even when `signedCount` was never raised (N3)."""
    db, bucket, t = _setup()
    f = _signing(db, bucket, t)
    assert signing.run_worker(db, bucket, {"action": "build", "token": "tok-avi", "which": "contract"}, build101, finder=f)["part"]
    rid, req = next((k[3], v) for k, v in db.data.items() if k[:3] == ("tenants", "t1", "signRequests"))
    req["status"] = "withdrawn"
    db.data[("tenants", "t1", "contractTemplates", t["id"])]["signedCount"] = 0
    path = _version(db, t)["fileId"]
    assert contracts.run(db, bucket, OWNER, {"action": "delete", "id": t["id"]}) == {"ok": True}
    assert db.data[("tenants", "t1", "contractTemplates", t["id"])]["deletedAt"] and path in bucket.store


def test_form101_is_dated_the_day_the_worker_was_added():
    # owner, 2026-12-08: Form 101's signing date is the day the worker was added in the Workers tab (createdAt, in Israel)
    w = {"createdAt": "2026-03-04T22:30:00.000Z"}   # 5 March in Israel
    assert signing.created_il(w) == "05/03/2026"
    assert signing.form101_date({}, w, "08/12/2026") == "05/03/2026"
    # a date fixed at the send by a login with the right wins; a worker with no createdAt keeps the signing day
    assert signing.form101_date({"dateFixed": True, "signDate": "01/02/2026"}, w, "01/02/2026") == "01/02/2026"
    assert signing.form101_date({}, {}, "08/12/2026") == "08/12/2026"
    assert signing.created_il({"createdAt": "not a time"}) == ""


def test_the_current_request_is_read_by_the_worker_alone_and_picked_as_before():
    """perf review C18a: _current queries workerId, never the whole firm's signRequests; the same request wins."""
    db = Db()
    col = db.collection("tenants").document("t1").collection("signRequests")
    for rid, x in {"r1": {"workerId": "w1", "status": "signed", "sentAt": "2026-01-01"},
                   "r2": {"workerId": "w1", "status": "sent", "sentAt": "2026-03-01"},
                   "r3": {"workerId": "w1", "status": "replaced", "sentAt": "2026-09-01"},
                   "r4": {"workerId": "w2", "status": "sent", "sentAt": "2026-12-01"},
                   "r5": {"workerId": "w1", "status": "withdrawn", "sentAt": "2026-10-01"}}.items():
        col.document(rid).set(x)
    db.collection("tenants").document("t2").collection("signRequests").document("r9").set({"workerId": "w1", "status": "sent", "sentAt": "2027-01-01"})
    rid, req = signing._current(db, "t1", "w1")
    assert rid == "r2" and req["sentAt"] == "2026-03-01"
    assert signing._current(db, "t1", "w3") == (None, None)
    assert db.streams[0] == ("tenants/t1/signRequests", (("workerId", "==", "w1"),), 4)


def test_the_manager_list_reads_its_newest_rows_the_signed_fields_and_the_defaults_only(monkeypatch):
    """perf review signing-contracts-3: `list` reads the firm's newest LIST_MAX requests by sentAt (an own-workers HR its
    own, by hrId — the composite index, else sorted here while it builds), the signed requests' few fields for the
    pending apply (never their values), and only the default templates."""
    import test_contracts
    db, bucket, t = _setup()
    assert _send(db, bucket, OWNER, t)["ok"] and _send(db, bucket, OWNER, t, workerId="w2")["ok"]
    assert _send(db, bucket, OWNER, t)["ok"]   # replaces w1's first send
    for i, k in enumerate(sorted(k for k in db.data if "signRequests" in k)):
        db.data[k]["sentAt"] = f"2026-11-0{i + 1}T10:00:00Z"
    newest = sorted((k for k in db.data if "signRequests" in k), key=lambda k: db.data[k]["sentAt"], reverse=True)
    db.streams.clear()
    monkeypatch.setattr(signing, "LIST_MAX", 2)
    out = signing.run(db, bucket, OWNER, {"action": "list"}, build101)
    assert [r["id"] for r in out["requests"]] == [k[-1] for k in newest[:2]]
    assert ("tenants/t1/signRequests", (), 2, (("sentAt", "DESCENDING"), 2)) in db.streams
    assert not any(s[0] == "tenants/t1/signRequests" and s[1] == () and len(s) == 3 for s in db.streams)  # never the whole firm
    assert any(s[0] == "tenants/t1/signRequests" and s[1] == (("status", "==", "signed"),) for s in db.streams)
    assert any(s[0] == "tenants/t1/contractTemplates" and s[1] == (("isDefault", "==", True),) for s in db.streams)
    assert out["defaultContract"] is True
    # an own-workers HR: its own by hrId and sentAt; while the index builds, the same rows sorted here
    hr_rows = [r["id"] for r in signing.run(db, bucket, HR_OWN, {"action": "list"}, build101)["requests"]]
    assert hr_rows and all(db.data[("tenants", "t1", "signRequests", r)]["hrId"] == HR_OWN["uid"] for r in hr_rows)
    db.missing_index = test_contracts.MissingIndex
    assert [r["id"] for r in signing.run(db, bucket, HR_OWN, {"action": "list"}, build101)["requests"]] == hr_rows


def test_the_signature_s_gate_reads_each_page_once_and_never_asks_exists(monkeypatch):
    """perf review signing-contracts-4: `sign` reads the pages it freezes once (no exists() first) and builds both
    documents from those same bytes; the pages are read at once."""
    import test_contracts
    db, bucket, t = _setup()
    rid = _send(db, bucket, OWNER, t)["id"]
    downloads = {}
    real = test_contracts.Blob.download_as_bytes

    def counted(self):
        downloads[self.path] = downloads.get(self.path, 0) + 1
        return real(self)
    monkeypatch.setattr(test_contracts.Blob, "download_as_bytes", counted)
    asked = []
    real_exists = test_contracts.Blob.exists
    monkeypatch.setattr(test_contracts.Blob, "exists", lambda self: asked.append(self.path) or real_exists(self))
    assert signing.run_worker(db, bucket, {"action": "sign", "token": "tok-avi", "signaturePng": base64.b64encode(PNG).decode()},
                              build101, finder=finder(db))["ok"]
    pages = [p["fileId"] for p in db.data[("tenants", "t1", "workers", "w1")].get("scanPages") or []]
    assert pages and all(downloads.get(p) == 1 for p in pages), downloads
    assert not [p for p in asked if p in pages or "/contracts/" in p], asked   # the pages and the template: no exists()
    assert db.data[("tenants", "t1", "signRequests", rid)]["status"] == "signing"


def test_the_gate_builds_both_documents_at_once_and_reports_form_101_first(monkeypatch):
    """perf review signing-contracts-5: not_ready builds Form 101 and the contract at once; a refusal of both is told
    as Form 101's, as when they were built one after the other."""
    import threading
    both = threading.Barrier(2, timeout=5)

    def at_once(req, which, *a, **k):
        both.wait()   # only passes when the other document is being built at the same time
        return b"%PDF", which
    monkeypatch.setattr(signing, "_pdf", at_once)
    keep = {}
    assert signing.not_ready({}, {}, None, build101, keep=keep) is None and keep == {"form101": (b"%PDF", "form101"), "contract": (b"%PDF", "contract")}

    def refuse(req, which, *a, **k):
        raise ValueError(which)
    monkeypatch.setattr(signing, "_pdf", refuse)
    assert signing.not_ready({}, {}, None, build101) == signing.E_PAGE_DAMAGED


def test_an_in_person_send_answers_both_documents(monkeypatch):
    """perf review signing-contracts-6: a send signed here (way person, with the language it is viewed in) answers both
    documents as `view` builds them; a send to the worker's page answers none."""
    db, bucket, t = _setup()
    remote = _send(db, bucket, OWNER, t, lang="he")
    assert remote["ok"] and "views" not in remote
    sent = _send(db, bucket, OWNER, t, way="person", lang="he", signDate="01/09/2026")
    assert [v["which"] for v in sent["views"]] == ["form101", "contract"]
    for v in sent["views"]:
        seen = signing.run(db, bucket, OWNER, {"action": "view", "id": sent["id"], "which": v["which"], "lang": "he"}, build101)
        got = lambda b64: "".join(pg.get_text() for pg in pymupdf.open(stream=base64.b64decode(b64)))
        assert got(v["pdfBase64"]) == got(seen["pdfBase64"]) and v["name"] == seen["name"]
        assert v["signDate"] == seen["signDate"] == "01/09/2026" and v["dateFixed"] is True and v["signed"] is False
