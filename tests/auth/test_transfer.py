"""A worker moves to another firm, with the worker's signed consent (functions/transfer.py, docs/contracts.md →
Moving to another firm): the new firm learns nothing until the worker approves; the copy carries only
the personal and family fields, the scanned pages, the signature and the newly signed documents; the old
firm keeps the worker, set Inactive; a declined or expired request copies nothing."""

import base64
import os
import sys

sys.path.append(os.path.join(os.path.dirname(__file__), "..", "..", "functions"))
sys.path.insert(0, os.path.dirname(__file__))

import pymupdf  # noqa: E402
import contracts  # noqa: E402
from builders import BUILDER_VERSION as NOW  # noqa: E402  (the current builder: a new version needs no edit here)
import signing  # noqa: E402
import transfer  # noqa: E402
from test_contracts import Bucket, Db, _pdf, _b64  # noqa: E402
from test_signing import PNG, build101  # noqa: E402

ADMIN2 = {"uid": "u-a2", "role": "tenant_admin", "tenantId": "t2"}


class Hit:
    def __init__(self, tenant, wid, data):
        self.id, self._d = wid, data
        self.reference = type("R", (), {"parent": type("P", (), {"parent": type("T", (), {"id": tenant})()})()})()

    def to_dict(self):
        return dict(self._d)


class GDb(Db):
    """Db with the collection-group query on workers.docKeys that ask() runs."""
    def collection_group(self, name):
        db = self

        class Q:
            def where(self, filter=None):
                # array_contains (one key) or array_contains_any (a list of keys), as Firestore runs them
                self.keys = list(filter.value) if filter.op_string == "array_contains_any" else [filter.value]
                return self

            def limit(self, n):
                return self

            def stream(self):
                return [Hit(p[1], p[3], d) for p, d in db.data.items()
                        if len(p) == 4 and p[2] == name and any(k in (d.get("docKeys") or []) for k in self.keys)]
        return Q()


def _setup():
    db, bucket = GDb(), Bucket()
    t1 = db.collection("tenants").document("t1")
    t2 = db.collection("tenants").document("t2")
    t1.set({"companyName": "Old Firm"})
    t2.set({"companyName": "New Firm", "street": "הנמל", "streetNumber": "5", "city": "חיפה", "phone": "04-1111111", "deductionsFileNumber": "912345678"})
    t1.collection("workers").document("w1").set({
        "name": "Avi Cohen", "token": "tok-avi", "docGiven": "אבי", "docSurname": "כהן", "docId": "123456782", "docKeys": ["123456782"],
        "phone": "0501234567", "maritalStatus": "marital_married", "spouseGiven": "דנה", "hourlyRate": 55, "clientIds": ["c1"],
        "supplierId": "s1", "hrId": "u-hr", "notes": "secret", "status": "active",
        "scanPages": [{"fileId": "tenants/t1/workers/w1/pages/1-0-id_front.jpg", "kind": "id_front", "primary": True}]})
    bucket.store["tenants/t1/workers/w1/pages/1-0-id_front.jpg"] = b"\xff\xd8jpeg"
    p = contracts.run(db, bucket, ADMIN2, {"action": "prepare", "pdfBase64": _b64(_pdf()), "name": "New contract"})
    contracts.run(db, bucket, ADMIN2, {"action": "save", "pdfBase64": p["lightBase64"], "name": "New contract"})
    return db, bucket


def finder(db):
    def f(_db, token):
        for p, d in db.data.items():
            if len(p) == 4 and p[2] == "workers" and d.get("token") == token:
                return p[1], p[3], d
        return None, None, None
    return f


def w(db, bucket, body):
    return signing.run_worker(db, bucket, dict(body, token="tok-avi", transfer=True), build101, finder=finder(db))


def test_the_new_firm_learns_nothing_and_only_its_admin_asks():
    db, bucket = _setup()
    assert signing.run(db, bucket, ADMIN2, {"action": "transferAsk", "docNumber": "123456782"}, build101) == {"ok": True, "message": transfer.E_SENT}
    assert signing.run(db, bucket, ADMIN2, {"action": "transferAsk", "docNumber": "999999998"}, build101) == {"ok": True, "message": transfer.E_SENT}
    assert "error" in signing.run(db, bucket, {"uid": "s", "role": "staff", "tenantId": "t2", "rt": ["workers", "editWorkers"]},
                                  {"action": "transferAsk", "docNumber": "123456782"}, build101)
    reqs = [d for p, d in db.data.items() if p[0] == "transferRequests"]
    assert len(reqs) == 1 and reqs[0]["fromTenant"] == "t1" and reqs[0]["toName"] == "New Firm"
    # the firm can't ask for its own worker
    signing.run(db, bucket, {"uid": "a1", "role": "tenant_admin", "tenantId": "t1"}, {"action": "transferAsk", "docNumber": "123456782"}, build101)
    assert len([p for p in db.data if p[0] == "transferRequests"]) == 1


def _reqs(db):
    return [d for p, d in db.data.items() if p[0] == "transferRequests" and d.get("status") == "asked"]


def test_an_israeli_id_is_found_with_or_without_its_leading_zero():
    # stored padded to 9 (the worker window's normDocId), asked with the 8 digits typed
    db, bucket = _setup()
    db.collection("tenants").document("t1").collection("workers").document("w1").update({"docId": "012345674", "docKeys": ["012345674"]})
    assert signing.run(db, bucket, ADMIN2, {"action": "transferAsk", "docNumber": "12345674"}, build101) == {"ok": True, "message": transfer.E_SENT}
    assert len(_reqs(db)) == 1 and _reqs(db)[0]["fromWorker"] == "w1"
    # an older record stored without the 0, asked with the 9 digits
    db, bucket = _setup()
    db.collection("tenants").document("t1").collection("workers").document("w1").update({"docId": "12345674", "docKeys": ["12345674"]})
    signing.run(db, bucket, ADMIN2, {"action": "transferAsk", "docNumber": "012345674"}, build101)
    assert len(_reqs(db)) == 1 and _reqs(db)[0]["fromWorker"] == "w1"
    assert transfer.doc_key_forms("012345674") == ["012345674", "12345674"]
    assert transfer.doc_key_forms("12345674") == ["12345674", "012345674"]
    assert transfer.doc_key_forms("AB12345") == ["AB12345"]


def test_the_form_101_payload_sends_the_street_and_house_number_apart():
    # as form101Payload does: a house number such as "12א" must print whole, not be re-split from `address`
    p = transfer.form101_payload({"address": "הרצל", "houseNumber": "12א", "city": "חיפה"}, {}, "2026-10-01", "2026-10-01")
    assert p["street"] == "הרצל" and p["houseNumber"] == "12א" and p["address"] == "הרצל 12א"
    assert transfer.form101_payload({}, {}, "", "")["street"] == "" and transfer.form101_payload({}, {}, "", "")["houseNumber"] == ""


def test_the_worker_signs_and_only_the_personal_data_is_copied():
    db, bucket = _setup()
    signing.run(db, bucket, ADMIN2, {"action": "transferAsk", "docNumber": "1234-5678-2"}, build101)
    mine = w(db, bucket, {"action": "mine"})
    assert mine["transfer"]["firm"] == "New Firm" and mine["transfer"]["status"] == "asked"
    v = w(db, bucket, {"action": "view", "which": "contract"})
    text = pymupdf.open(stream=base64.b64decode(v["pdfBase64"]))[0].get_text()
    assert "123456782" in text
    f = w(db, bucket, {"action": "view", "which": "form101"})
    assert "pages=1" in pymupdf.open(stream=base64.b64decode(f["pdfBase64"]))[0].get_text()
    assert w(db, bucket, {"action": "sign", "signaturePng": base64.b64encode(PNG).decode()})["ok"]
    assert w(db, bucket, {"action": "build", "which": "form101"})["status"] == "signing"
    assert w(db, bucket, {"action": "build", "which": "contract"})["status"] == "done"
    new = [(p, d) for p, d in db.data.items() if len(p) == 4 and p[1] == "t2" and p[2] == "workers"]
    assert len(new) == 1
    rec = new[0][1]
    assert rec["docGiven"] == "אבי" and rec["docId"] == "123456782" and rec["spouseGiven"] == "דנה" and rec["maritalStatus"] == "marital_married"
    for k in ("hourlyRate", "clientIds", "supplierId", "hrId", "notes"):
        assert not rec.get(k), k
    assert rec["token"] != "tok-avi" and rec["status"] == "active" and rec["signedAt"] and rec["docs"][0]["signed"]
    assert rec["scanPages"][0]["fileId"].startswith("tenants/t2/workers/" + rec["id"] + "/pages/")
    assert bucket.store[rec["scanPages"][0]["fileId"]] == b"\xff\xd8jpeg" and rec["docFileId"].startswith("tenants/t2/")
    old = db.data[("tenants", "t1", "workers", "w1")]
    assert old["status"] == "fired" and old["movedToOtherFirm"] and old["hourlyRate"] == 55 and "New Firm" not in str(old)
    log = [d for p, d in db.data.items() if p[0] == "transferLog"]
    assert len(log) == 1 and log[0]["fromTenant"] == "t1" and log[0]["toTenant"] == "t2"
    assert w(db, bucket, {"action": "mine"})["transfer"] is None


def test_two_builds_finishing_together_copy_once():
    db, bucket = _setup()
    signing.run(db, bucket, ADMIN2, {"action": "transferAsk", "docNumber": "123456782"}, build101)
    w(db, bucket, {"action": "sign", "signaturePng": base64.b64encode(PNG).decode()})
    rid = next(p[1] for p, d in db.data.items() if p[0] == "transferRequests")
    req = db.data[("transferRequests", rid)]
    # both parts already there (the other build wrote its part a moment ago) and still "signing"
    w(db, bucket, {"action": "build", "which": "form101"})
    req["parts"]["contract"] = dict(req["parts"]["form101"])
    req["status"] = "signing"
    copies = []
    orig = transfer._copy
    transfer._copy = lambda *a: copies.append(1) or orig(*a)
    try:
        w(db, bucket, {"action": "build", "which": "contract"})
        req["status"] = "signing"  # the other call read "signing" too
        w(db, bucket, {"action": "build", "which": "form101"})
    finally:
        transfer._copy = orig
    assert len(copies) == 1 and len([p for p in db.data if p[0] == "transferLog"]) == 1


def test_declined_or_expired_copies_nothing():
    db, bucket = _setup()
    signing.run(db, bucket, ADMIN2, {"action": "transferAsk", "docNumber": "123456782"}, build101)
    assert w(db, bucket, {"action": "decline"}) == {"ok": True}
    assert w(db, bucket, {"action": "mine"})["transfer"] is None
    signing.run(db, bucket, ADMIN2, {"action": "transferAsk", "docNumber": "123456782"}, build101)
    for p, d in db.data.items():
        if p[0] == "transferRequests" and d["status"] == "asked":
            d["expiresAt"] = "2000-01-01T00:00:00.000Z"
    assert w(db, bucket, {"action": "mine"})["transfer"] is None
    assert not [p for p in db.data if len(p) == 4 and p[1] == "t2" and p[2] == "workers"]
    assert db.data[("tenants", "t1", "workers", "w1")]["status"] == "active"


def test_the_new_firms_seal_is_frozen_when_it_asks():
    import io
    from PIL import Image
    db, bucket = _setup()
    b = io.BytesIO()
    Image.new("RGBA", (120, 120), (30, 60, 170, 255)).save(b, "PNG")
    bucket.store["tenants/t2/firmSeal/stamp-1.png"] = b.getvalue()
    db.collection("tenants").document("t2").collection("firmSeal").document("current").set({"stamp": {"path": "tenants/t2/firmSeal/stamp-1.png"}, "signature": None})
    signing.run(db, bucket, ADMIN2, {"action": "transferAsk", "docNumber": "123456782"}, build101)
    (rid, req), = [(p[1], d) for p, d in db.data.items() if p[0] == "transferRequests"]
    assert req["seal"] == {"signature": None, "stamp": f"tenants/t2/firmSeal/frozen/transfers/{rid}/stamp.png"}
    del bucket.store["tenants/t2/firmSeal/stamp-1.png"]  # the firm deletes its stamp: the request keeps its copy
    v = w(db, bucket, {"action": "view", "which": "contract"})
    widths = [i[2] for i in pymupdf.open(stream=base64.b64decode(v["pdfBase64"]))[0].get_images()]
    assert widths == [120]
    # a template saved before the every-page tick (no field) draws it too; only an explicit false leaves it out — the tick
    # is frozen with the template at the ask (documents plan N5), so the new firm asks again after each change
    (tkey,) = [p for p in db.data if p[:3] == ("tenants", "t2", "contractTemplates") and len(p) == 4]
    bucket.store["tenants/t2/firmSeal/stamp-1.png"] = b.getvalue()
    db.data[tkey].pop("sealEveryPage", None)
    signing.run(db, bucket, ADMIN2, {"action": "transferAsk", "docNumber": "123456782"}, build101)
    v = w(db, bucket, {"action": "view", "which": "contract"})
    assert [i[2] for i in pymupdf.open(stream=base64.b64decode(v["pdfBase64"]))[0].get_images()] == [120]
    db.data[tkey]["sealEveryPage"] = False
    v = w(db, bucket, {"action": "view", "which": "contract"})
    assert [i[2] for i in pymupdf.open(stream=base64.b64decode(v["pdfBase64"]))[0].get_images()] == [120]  # asked with it
    signing.run(db, bucket, ADMIN2, {"action": "transferAsk", "docNumber": "123456782"}, build101)
    v = w(db, bucket, {"action": "view", "which": "contract"})
    assert [i[2] for i in pymupdf.open(stream=base64.b64decode(v["pdfBase64"]))[0].get_images()] == []


# ---- what cannot become a document never takes a signature, and a signing has a way out ----

def _broken(p, strict=False):
    raise ValueError("The signature or a page could not be placed on Form 101")


def _asked():
    db, bucket = _setup()
    signing.run(db, bucket, ADMIN2, {"action": "transferAsk", "docNumber": "123456782"}, build101)
    return db, bucket


def _call(db, bucket, build=build101, **body):
    return signing.run_worker(db, bucket, dict(body, token="tok-avi", transfer=True), build, finder=finder(db))


SIG = base64.b64encode(PNG).decode()


def _req(db):
    return next(v for k, v in db.data.items() if k[0] == "transferRequests")


def test_view_and_sign_refuse_a_damaged_page_and_keep_nothing():
    db, bucket = _asked()
    assert _call(db, bucket, _broken, action="view", which="form101") == {"error": signing.E_PAGE_DAMAGED}
    before = set(bucket.store)
    assert _call(db, bucket, _broken, action="sign", signaturePng=SIG) == {"error": signing.E_PAGE_DAMAGED}
    assert set(bucket.store) == before and _req(db)["status"] == "asked"


def test_a_failed_build_is_told_and_a_retry_finishes_the_move():
    db, bucket = _asked()
    assert _call(db, bucket, action="sign", signaturePng=SIG)["ok"]
    assert _call(db, bucket, _broken, action="build", which="form101") == {"error": signing.E_NOT_BUILT}
    t = _call(db, bucket, action="mine")["transfer"]
    assert t["buildError"] == signing.E_NOT_BUILT and t["stuck"]
    for which in signing.WHICH:
        assert _call(db, bucket, action="build", which=which)["part"]
    assert _req(db)["status"] == "done" and _call(db, bucket, action="mine")["transfer"] is None


def test_decline_after_the_signature_leaves_nothing_under_the_worker_never_created():
    db, bucket = _asked()
    _call(db, bucket, action="sign", signaturePng=SIG)
    part = _call(db, bucket, action="build", which="contract")["part"]
    sig = _req(db)["sigPath"]
    assert sig in bucket.store and part["path"] in bucket.store
    assert _call(db, bucket, action="decline") == {"ok": True}
    r = _req(db)
    assert r["status"] == "declined" and not r["sigPath"] and sig not in bucket.store and part["path"] not in bucket.store


def test_decline_cannot_undo_a_move_being_copied():
    db, bucket = _asked()
    _call(db, bucket, action="sign", signaturePng=SIG)
    _req(db)["copyClaimedAt"] = transfer._iso(transfer._now())
    assert _call(db, bucket, action="decline") == {"error": signing.E_SIGNED}
    _req(db).update(copyClaimedAt=None, copyCreated=True)  # the new record is made: only finishing is left
    assert _call(db, bucket, action="decline") == {"error": signing.E_SIGNED}
    _req(db)["signedAtIso"] = "2020-01-01T00:00:00.000Z"
    assert _call(db, bucket, action="mine")["transfer"]["status"] == "signing"  # and it does not expire either


def test_a_signing_nobody_finishes_expires_after_its_days_with_its_signature():
    db, bucket = _asked()
    _call(db, bucket, action="sign", signaturePng=SIG)
    sig = _req(db)["sigPath"]
    assert _call(db, bucket, action="mine")["transfer"]["status"] == "signing"
    _req(db)["signedAtIso"] = "2020-01-01T00:00:00.000Z"
    assert _call(db, bucket, action="mine")["transfer"] is None
    assert _req(db)["status"] == "expired" and sig not in bucket.store


def test_a_signing_kept_before_its_date_was_written_expires_by_the_request_s_date():
    db, bucket = _asked()
    _call(db, bucket, action="sign", signaturePng=SIG)
    r = _req(db)
    r.pop("signedAtIso")
    assert _call(db, bucket, action="mine")["transfer"]  # within the 14 days
    r["expiresAt"] = "2020-01-01T00:00:00.000Z"
    assert _call(db, bucket, action="mine")["transfer"] is None and _req(db)["status"] == "expired"


def _during_gate(action):
    done = []

    def build(p, strict=False, report=None):
        if not done:
            done.append(1)
            action()
        return build101(p, strict)

    return build


def _sigs(bucket):
    return [p for p in bucket.store if "/signature/" in p or "contract-template-" in p]


def test_a_decline_during_the_signature_s_gate_stays_and_nothing_is_copied():
    db, bucket = _asked()
    build = _during_gate(lambda: _call(db, bucket, action="decline"))
    assert _call(db, bucket, build, action="sign", signaturePng=SIG) == {"error": signing.E_NO_REQUEST}
    assert _req(db)["status"] == "declined" and _sigs(bucket) == [] and not _req(db).get("newWorkerId")


def test_two_devices_signing_keep_one_signature_and_one_new_worker():
    db, bucket = _asked()
    build = _during_gate(lambda: _call(db, bucket, action="sign", signaturePng=SIG))
    assert _call(db, bucket, build, action="sign", signaturePng=SIG) == {"error": signing.E_SIGNED}
    r = _req(db)
    # one signature kept; the template is the version's own file, no copy per signing (documents plan N3)
    assert _sigs(bucket) == [r["sigPath"]] and r["frozen"]["templatePath"] == _template_doc(db)["fileId"]


def test_a_late_signature_does_not_undo_a_finished_move():
    db, bucket = _asked()
    assert _call(db, bucket, action="sign", signaturePng=SIG)["ok"]
    for which in signing.WHICH:
        _call(db, bucket, action="build", which=which)
    assert _req(db)["status"] == "done"
    assert _call(db, bucket, action="sign", signaturePng=SIG) == {"error": signing.E_NO_REQUEST}
    assert _req(db)["status"] == "done"


def _template_doc(db):
    return next(v for k, v in db.data.items() if k[:3] == ("tenants", "t2", "contractTemplates"))


def test_a_retry_builds_only_what_the_worker_saw(monkeypatch):
    db, bucket = _asked()
    assert _call(db, bucket, action="sign", signaturePng=SIG)["ok"]
    r = _req(db)
    seen = {}
    real = contracts.fill
    monkeypatch.setattr(contracts, "fill", lambda tpl, values, placed=None, *a, **k: seen.update(tpl=tpl, values=dict(values), placed=placed) or real(tpl, values, placed, *a, **k))
    pages = []

    def build(p, strict=False):
        pages.append((p["given"], p["signDate"], base64.b64decode(p["extraPages"][0]["b64"])))
        return build101(p, strict)

    # everything moves afterwards: the firm's template and name, the worker, the pages, the date
    frozen_template = bucket.store[r["frozen"]["templatePath"]]
    t = _template_doc(db)
    live = bucket.store[t["fileId"]]
    tid = next(k[3] for k in db.data if k[:3] == ("tenants", "t2", "contractTemplates") and len(k) == 4)
    assert contracts.run(db, bucket, ADMIN2, {"action": "save", "pdfBase64": _b64(_pdf(picture=True)), "replaceId": tid})["ok"]
    # a new version: the one signed on stays as it was
    assert db.data[("tenants", "t2", "contractTemplates", tid)]["fileId"] != r["frozen"]["templatePath"] == t["fileId"]
    db.data[("tenants", "t2")]["companyName"] = "Renamed"
    w = db.data[("tenants", "t1", "workers", "w1")]
    w["docGiven"] = "Changed"
    bucket.store["tenants/t1/workers/w1/pages/9-0-id_front.jpg"] = b"\xff\xd8new"
    w["scanPages"] = [{"fileId": "tenants/t1/workers/w1/pages/9-0-id_front.jpg", "kind": "id_front", "primary": True}]
    monkeypatch.setattr(signing, "today_il", lambda: "30/12/2030")
    assert _call(db, bucket, build, action="build", which="form101")["part"]
    assert _call(db, bucket, build, action="build", which="contract")["part"]
    assert seen["tpl"] == frozen_template == live
    assert seen["values"]["given"] != "Changed" and seen["values"]["company"] != "Renamed" and seen["values"]["today"] != "30/12/2030"
    assert pages[0][0] != "Changed" and pages[0][1] != "30/12/2030" and pages[0][2] == b"\xff\xd8jpeg"
    moved = next(v for k, v in db.data.items() if k[:3] == ("tenants", "t2", "workers"))
    assert moved["docGiven"] != "Changed" and moved["scanPages"][0]["kind"] == "id_front" and "sha256" not in moved["scanPages"][0]


def test_a_deleted_template_after_the_signature_does_not_stop_the_build():
    db, bucket = _asked()
    assert _call(db, bucket, action="sign", signaturePng=SIG)["ok"]
    for k in [k for k in db.data if k[:3] == ("tenants", "t2", "contractTemplates")]:
        del db.data[k]
    assert _call(db, bucket, action="build", which="contract")["part"]


def test_an_older_signing_with_no_template_left_says_so_instead_of_failing():
    db, bucket = _asked()
    assert _call(db, bucket, action="sign", signaturePng=SIG)["ok"]
    _req(db).pop("frozen")
    for k in [k for k in db.data if k[:3] == ("tenants", "t2", "contractTemplates")]:
        del db.data[k]
    assert _call(db, bucket, action="build", which="contract") == {"error": signing.E_NOT_BUILT}
    assert _call(db, bucket, action="mine")["transfer"]["buildError"] == signing.E_NOT_BUILT
    # the firm whose template it is hears of it
    assert any(d.get("tenantId") == "t2" and "could not be built" in d.get("message", "") for k, d in db.data.items() if k[0] == "errors")


def test_a_failed_copy_resumes_and_is_made_once(monkeypatch):
    db, bucket = _asked()
    assert _call(db, bucket, action="sign", signaturePng=SIG)["ok"]
    _call(db, bucket, action="build", which="form101")
    real = transfer._copy_file
    fail = [1]

    def flaky(*a):
        if fail:
            fail.pop()
            raise ConnectionError("no storage")
        return real(*a)

    monkeypatch.setattr(transfer, "_copy_file", flaky)
    assert _call(db, bucket, action="build", which="contract") == {"error": signing.E_NOT_BUILT}
    r = _req(db)
    assert r["status"] == "signing" and not r.get("copyClaimedAt") and not r.get("copyDone")
    assert _call(db, bucket, action="mine")["transfer"]["buildError"] == signing.E_NOT_BUILT
    assert _call(db, bucket, action="build", which="contract")["status"] == "done"
    r = _req(db)
    assert r["copyDone"] and not signing.build_error(r) and _call(db, bucket, action="mine")["transfer"] is None
    assert len([k for k in db.data if k[:3] == ("tenants", "t2", "workers")]) == 1


def test_a_copy_that_died_is_taken_over_after_its_lease_and_a_new_record_is_not_written_over(monkeypatch):
    db, bucket = _asked()
    assert _call(db, bucket, action="sign", signaturePng=SIG)["ok"]
    _call(db, bucket, action="build", which="form101")
    r = _req(db)
    r["copyClaimedAt"] = transfer._iso(transfer._now())
    assert _call(db, bucket, action="build", which="contract")["status"] == "signing"  # another build has it
    assert _req(db)["status"] == "signing"
    r = _req(db)
    r["copyClaimedAt"] = "2020-01-01T00:00:00.000Z"
    new = ("tenants", "t2", "workers", r["newWorkerId"])
    db.data[new] = {"name": "edited since"}
    assert _call(db, bucket, action="build", which="contract")["status"] == "done"
    assert db.data[new] == {"name": "edited since"}


def test_a_late_build_after_a_decline_keeps_nothing():
    db, bucket = _asked()
    assert _call(db, bucket, action="sign", signaturePng=SIG)["ok"]

    def declined_during_the_build(p, strict=False):
        assert _call(db, bucket, action="decline") == {"ok": True}
        return build101(p, strict)

    assert _call(db, bucket, declined_during_the_build, action="build", which="form101") == {"error": signing.E_NO_REQUEST}
    r = _req(db)
    assert r["status"] == "declined" and not r.get("parts") and not [p for p in bucket.store if "/form101/" in p or "/signature/" in p]


def test_a_delete_that_fails_keeps_its_path_and_is_tried_again():
    db, bucket = _asked()
    assert _call(db, bucket, action="sign", signaturePng=SIG)["ok"]
    sig = _req(db)["sigPath"]
    real = bucket.blob

    def blob(path):
        b = real(path)
        if path == sig:
            def no():
                raise ConnectionError("no storage")
            b.delete = no
        return b

    bucket.blob = blob
    assert _call(db, bucket, action="decline") == {"ok": True}
    r = _req(db)
    assert r["status"] == "declined" and r["sigPath"] == sig and r["discardPending"] == [sig] and sig in bucket.store
    bucket.blob = real
    _call(db, bucket, action="mine")
    r = _req(db)
    assert not r["discardPending"] and not r["sigPath"] and sig not in bucket.store and not r["frozen"]


def test_a_move_is_viewed_and_signed_in_the_signer_s_language_and_a_retry_keeps_it():
    db, bucket = _asked()
    seen = []

    def build(p, strict=False):
        seen.append(p)
        return build101(p, strict)

    assert _call(db, bucket, build, action="view", which="form101", lang="he")["ok"]
    assert (seen[-1]["sheetLang"], seen[-1]["builder"]) == ("he", NOW)
    assert _call(db, bucket, build, action="sign", signaturePng=SIG, lang="he")["ok"]
    r = _req(db)
    assert (r["frozen"]["lang"], r["frozen"]["builder"]) == ("he", NOW)
    assert _call(db, bucket, build, action="build", which="form101", lang="en")["part"]["builder"] == NOW
    assert seen[-1]["sheetLang"] == "he"


def test_a_move_signed_with_no_language_stays_on_b1():
    db, bucket = _asked()
    seen = []

    def build(p, strict=False):
        seen.append(p)
        return build101(p, strict)

    assert _call(db, bucket, build, action="sign", signaturePng=SIG)["ok"]
    assert _call(db, bucket, build, action="build", which="form101")["part"]["builder"] == "b1"
    assert seen[-1]["builder"] == "b1" and "sheetLang" not in seen[-1]



# ---- documents plan N3: the move signs on the new firm's template version, no copy ----

def _tid(db):
    return next(k[3] for k in db.data if k[:3] == ("tenants", "t2", "contractTemplates") and len(k) == 4)


def test_a_move_points_at_the_template_version_s_own_file_and_a_decline_never_deletes_it():
    db, bucket = _asked()
    before = set(bucket.store)
    assert _call(db, bucket, action="sign", signaturePng=SIG)["ok"]
    fz, tid = _req(db)["frozen"], _tid(db)
    ver = db.data[("tenants", "t2", "contractTemplates", tid, "versions", "1")]
    assert fz["templatePath"] == ver["fileId"] == f"tenants/t2/contracts/{tid}/v1.pdf"
    assert fz["templateSha256"] == ver["sha256"] and fz["templateId"] == tid and fz["templateVersion"] == 1
    assert set(bucket.store) - before == {_req(db)["sigPath"]}  # the signature alone: no template copy
    # the firm deletes its template while the move is signed: soft, the file kept
    assert contracts.run(db, bucket, ADMIN2, {"action": "delete", "id": tid}) == {"ok": True}
    assert db.data[("tenants", "t2", "contractTemplates", tid)]["deletedAt"] and ver["fileId"] in bucket.store
    # a Decline deletes what the signing made, never the template's file
    assert _call(db, bucket, action="decline") == {"ok": True}
    assert ver["fileId"] in bucket.store and _req(db)["status"] == "declined"


def test_a_move_whose_template_file_changed_is_refused():
    db, bucket = _asked()
    path = db.data[("tenants", "t2", "contractTemplates", _tid(db))]["fileId"]
    good = bucket.store[path]
    bucket.store[path] = _pdf(picture=True)
    assert _call(db, bucket, action="sign", signaturePng=SIG) == {"error": signing.E_CONTRACT_BROKEN}
    assert _req(db)["status"] == "asked"
    bucket.store[path] = good
    assert _call(db, bucket, action="sign", signaturePng=SIG)["ok"]
    bucket.store[path] = _pdf(picture=True)  # changed after the signature: never built on another text
    assert _call(db, bucket, action="build", which="contract") == {"error": signing.E_NOT_BUILT}
    bucket.store[path] = good
    assert _call(db, bucket, action="build", which="form101")["part"] and _call(db, bucket, action="build", which="contract")["part"]
    assert _req(db)["status"] == "done"


def test_an_old_move_with_its_own_template_copy_still_builds_and_its_copy_is_its_own_to_discard():
    db, bucket = _asked()
    assert _call(db, bucket, action="sign", signaturePng=SIG)["ok"]
    r = _req(db)
    # as a move signed before N3 stored it: its own copy under firmSeal/frozen/transfers/, no hash, no template id
    rid = next(k[1] for k in db.data if k[0] == "transferRequests")
    old = f"tenants/t2/firmSeal/frozen/transfers/{rid}/contract-template-abcd1234.pdf"
    version = r["frozen"]["templatePath"]
    bucket.store[old] = bucket.store[version]
    r["frozen"] = {k: v for k, v in r["frozen"].items() if k not in ("templateSha256", "templateId", "templateVersion")}
    r["frozen"]["templatePath"] = old
    kept = bucket.store.pop(version)  # gone: only its own copy can be what is built
    assert _call(db, bucket, action="build", which="contract")["part"]
    bucket.store[version] = kept
    # declined before the copy: its own copy goes with it, the version's file stays
    assert _call(db, bucket, action="decline") == {"ok": True}
    assert old not in bucket.store and version in bucket.store


def test_a_signature_while_the_new_firm_s_template_is_being_deleted_is_refused(monkeypatch):
    """The template deleted in the gate's seconds (no one signed on it, so for real): the move never becomes `signing` on
    a file the delete removes — the guard reads the template in the same transaction as the move (N3)."""
    db, bucket = _asked()
    tid = _tid(db)
    path = db.data[("tenants", "t2", "contractTemplates", tid)]["fileId"]
    real, done = transfer._pdf, []

    def pdf_then_delete(*a, **kw):
        out = real(*a, **kw)
        done.append(1)
        if len(done) == len(signing.WHICH):  # after the gate's last build, before the move
            assert contracts.run(db, bucket, ADMIN2, {"action": "delete", "id": tid}) == {"ok": True}
        return out
    monkeypatch.setattr(transfer, "_pdf", pdf_then_delete)
    assert _call(db, bucket, action="sign", signaturePng=SIG) == {"error": "The new firm has no contract template yet"}
    r = _req(db)
    assert r["status"] == "asked" and not r.get("sigPath") and path not in bucket.store
    assert not [p for p in bucket.store if p.startswith("tenants/t2/workers/") and "/signature/" in p]


# ---- documents plan N5: the template version and the pages frozen when the new firm asks ----

PAGE = "tenants/t1/workers/w1/pages/1-0-id_front.jpg"


def _rid(db):
    return next(k[1] for k, v in db.data.items() if k[0] == "transferRequests" and v.get("status") == "asked")


def _staged_paths(bucket):
    return sorted(p for p in bucket.store if "/firmSeal/frozen/transfers/" in p and "/pages/" in p)


def test_the_ask_freezes_the_template_version_and_copies_the_pages_where_no_browser_reads():
    db, bucket = _asked()
    rid, r, tid = _rid(db), _req(db), _tid(db)
    ver = db.data[("tenants", "t2", "contractTemplates", tid, "versions", "1")]
    t = r["atAsk"]["template"]
    assert (t["templateId"], t["templateVersion"], t["templatePath"], t["templateSha256"]) == (tid, 1, ver["fileId"], ver["sha256"])
    assert t["templateDocxPath"] is None and t["name"] == "New contract" and r["atAsk"]["at"].endswith("Z")
    staged = f"tenants/t2/firmSeal/frozen/transfers/{rid}/pages/1-0-id_front.jpg"
    assert r["atAsk"]["pages"] == [{"fileId": staged, "kind": "id_front", "primary": True, "sha256": signing._sha(b"\xff\xd8jpeg")}]
    assert bucket.store[staged] == b"\xff\xd8jpeg" and _staged_paths(bucket) == [staged]


def test_a_rescan_or_delete_in_the_old_firm_after_the_ask_changes_nothing_of_the_move():
    db, bucket = _asked()
    seen = []

    def build(p, strict=False):
        seen.append(base64.b64decode(p["extraPages"][0]["b64"]))
        return build101(p, strict)

    # the old firm rescans: the page replaced, its old file deleted
    del bucket.store[PAGE]
    bucket.store["tenants/t1/workers/w1/pages/9-0-id_front.jpg"] = b"\xff\xd8rescan"
    db.data[("tenants", "t1", "workers", "w1")]["scanPages"] = [{"fileId": "tenants/t1/workers/w1/pages/9-0-id_front.jpg", "kind": "id_front", "primary": True}]
    assert _call(db, bucket, build, action="view", which="form101")["ok"]
    assert _call(db, bucket, build, action="sign", signaturePng=SIG)["ok"]
    for which in signing.WHICH:
        assert _call(db, bucket, build, action="build", which=which)["part"]
    assert _req(db)["status"] == "done" and seen and all(x == b"\xff\xd8jpeg" for x in seen)
    moved = next(v for k, v in db.data.items() if k[:3] == ("tenants", "t2", "workers"))
    assert [bucket.store[p["fileId"]] for p in moved["scanPages"]] == [b"\xff\xd8jpeg"]
    assert moved["scanPages"][0]["fileId"].startswith("tenants/t2/workers/" + moved["id"] + "/pages/")
    # a done move's staged pages go once the copy is made (documents plan N6); the record of what was signed stays
    assert _staged_paths(bucket) == []
    r = _req(db)
    assert r["frozen"]["pages"][0]["sha256"] == signing._sha(b"\xff\xd8jpeg") and "/pages/" in r["frozen"]["pages"][0]["fileId"]
    assert r["atAsk"]["pages"] and r["stagedPending"] is None and r["stagedDroppedAt"]


def test_a_staged_page_changed_after_the_ask_is_refused():
    db, bucket = _asked()
    (staged,) = _staged_paths(bucket)
    bucket.store[staged] = b"\xff\xd8other"
    assert _call(db, bucket, action="sign", signaturePng=SIG) == {"error": signing.E_PAGE_DAMAGED}
    assert _req(db)["status"] == "asked"


def test_a_new_template_version_after_the_ask_does_not_change_the_move():
    db, bucket = _asked()
    tid = _tid(db)
    v1 = db.data[("tenants", "t2", "contractTemplates", tid, "versions", "1")]["fileId"]
    assert contracts.run(db, bucket, ADMIN2, {"action": "save", "pdfBase64": _b64(_pdf(picture=True)), "replaceId": tid})["ok"]
    assert db.data[("tenants", "t2", "contractTemplates", tid)]["version"] == 2
    assert _call(db, bucket, action="sign", signaturePng=SIG)["ok"]
    fz = _req(db)["frozen"]
    assert fz["templatePath"] == v1 and fz["templateVersion"] == 1
    for which in signing.WHICH:
        assert _call(db, bucket, action="build", which=which)["part"]
    assert len(pymupdf.open(stream=bucket.store[_req(db)["parts"]["contract"]["path"]])) == 1  # v1: one page, v2 has two


def test_the_template_deleted_after_the_ask_refuses_the_signature_and_tells_the_new_firm():
    db, bucket = _asked()
    assert contracts.run(db, bucket, ADMIN2, {"action": "delete", "id": _tid(db)}) == {"ok": True}
    # another template now: still not the one asked on
    p = contracts.run(db, bucket, ADMIN2, {"action": "prepare", "pdfBase64": _b64(_pdf()), "name": "Another"})
    contracts.run(db, bucket, ADMIN2, {"action": "save", "pdfBase64": p["lightBase64"], "name": "Another"})
    assert _call(db, bucket, action="sign", signaturePng=SIG) == {"error": signing.E_CONTRACT_BROKEN}
    assert _req(db)["status"] == "asked" and not [k for k in bucket.store if "/signature/" in k]
    assert any(d.get("tenantId") == "t2" and "ask again" in d.get("message", "") for k, d in db.data.items() if k[0] == "errors")
    # asking again takes the template of the day
    signing.run(db, bucket, ADMIN2, {"action": "transferAsk", "docNumber": "123456782"}, build101)
    assert _call(db, bucket, action="sign", signaturePng=SIG)["ok"]


def test_staged_pages_go_with_a_request_declined_expired_or_replaced():
    db, bucket = _asked()
    assert len(_staged_paths(bucket)) == 1
    assert _call(db, bucket, action="decline") == {"ok": True} and _staged_paths(bucket) == []
    signing.run(db, bucket, ADMIN2, {"action": "transferAsk", "docNumber": "123456782"}, build101)
    first = _staged_paths(bucket)
    signing.run(db, bucket, ADMIN2, {"action": "transferAsk", "docNumber": "123456782"}, build101)  # replaces it
    assert len(_staged_paths(bucket)) == 1 and _staged_paths(bucket) != first
    _req_asked = next(v for k, v in db.data.items() if k[0] == "transferRequests" and v["status"] == "asked")
    _req_asked["expiresAt"] = "2000-01-01T00:00:00.000Z"
    assert _call(db, bucket, action="mine")["transfer"] is None and _staged_paths(bucket) == []
    # a signing declined: its staged pages too
    signing.run(db, bucket, ADMIN2, {"action": "transferAsk", "docNumber": "123456782"}, build101)
    assert _call(db, bucket, action="sign", signaturePng=SIG)["ok"]
    assert _call(db, bucket, action="decline") == {"ok": True} and _staged_paths(bucket) == []


def test_a_request_asked_before_n5_still_signs_and_copies_on_the_live_template_and_pages():
    db, bucket = _asked()
    r = _req(db)
    for p in _staged_paths(bucket):
        del bucket.store[p]
    r.pop("atAsk")
    assert _call(db, bucket, action="view", which="contract")["ok"]
    assert _call(db, bucket, action="sign", signaturePng=SIG)["ok"]
    assert _req(db)["frozen"]["pages"][0]["fileId"] == PAGE
    for which in signing.WHICH:
        assert _call(db, bucket, action="build", which=which)["part"]
    assert _req(db)["status"] == "done"


def test_the_copy_writes_no_download_token_links():
    db, bucket = _asked()
    assert _call(db, bucket, action="sign", signaturePng=SIG)["ok"]
    for which in signing.WHICH:
        _call(db, bucket, action="build", which=which)
    rid = next(k[1] for k in db.data if k[0] == "transferRequests")
    moved = next(v for k, v in db.data.items() if k[:3] == ("tenants", "t2", "workers"))
    assert "docUrl" not in moved and "url" not in moved["docs"][0] and not hasattr(signing, "download_url")
    assert moved["docs"][0]["signRequestId"] == rid and moved["docs"][0]["templateId"] == _tid(db) and moved["docs"][0]["templateVersion"] == 1
    assert "token=" not in str(moved)


def test_a_damaged_page_at_the_ask_still_sends_and_the_signature_takes_the_pages_of_its_day():
    db, bucket = _setup()
    good = bucket.store.pop(PAGE)
    assert signing.run(db, bucket, ADMIN2, {"action": "transferAsk", "docNumber": "123456782"}, build101) == {"ok": True, "message": transfer.E_SENT}
    r = _req(db)
    assert r["atAsk"]["pages"] is None and r["atAsk"]["template"] and _staged_paths(bucket) == []
    assert _call(db, bucket, action="sign", signaturePng=SIG) == {"error": signing.E_PAGE_DAMAGED}
    bucket.store[PAGE] = good  # scanned again
    assert _call(db, bucket, action="sign", signaturePng=SIG)["ok"] and _req(db)["frozen"]["pages"][0]["fileId"] == PAGE


# ---- documents plan N6: a move's staged pages and frozen seal cleaned up ----

def _stamp(db, bucket):
    import io
    from PIL import Image
    b = io.BytesIO()
    Image.new("RGBA", (40, 40), (30, 60, 170, 255)).save(b, "PNG")
    bucket.store["tenants/t2/firmSeal/stamp-1.png"] = b.getvalue()
    db.collection("tenants").document("t2").collection("firmSeal").document("current").set({"stamp": {"path": "tenants/t2/firmSeal/stamp-1.png"}, "signature": None})


def _seal_copies(bucket):
    return sorted(p for p in bucket.store if "/firmSeal/frozen/transfers/" in p and p.endswith(".png"))


def test_a_done_move_s_staged_pages_that_failed_to_go_are_dropped_by_current():
    db, bucket = _asked()
    (staged,) = _staged_paths(bucket)
    bucket.fail_delete = lambda path: path == staged
    assert _call(db, bucket, action="sign", signaturePng=SIG)["ok"]
    for which in signing.WHICH:
        assert _call(db, bucket, action="build", which=which)["part"]
    r = _req(db)
    assert r["status"] == "done" and r["stagedPending"] == [staged] and staged in bucket.store
    bucket.fail_delete = None
    _call(db, bucket, action="mine")  # the old firm's worker page: `current` tries again
    r = _req(db)
    assert staged not in bucket.store and r["stagedPending"] is None and r["stagedDroppedAt"]


def test_a_held_staged_page_is_left_alone():
    db, bucket = _asked()
    (staged,) = _staged_paths(bucket)
    bucket.holds.add(staged)
    assert _call(db, bucket, action="sign", signaturePng=SIG)["ok"]
    for which in signing.WHICH:
        assert _call(db, bucket, action="build", which=which)["part"]
    assert staged in bucket.store and _req(db)["status"] == "done"


def test_a_done_move_keeps_the_seal_it_was_signed_with():
    db, bucket = _setup()
    _stamp(db, bucket)
    signing.run(db, bucket, ADMIN2, {"action": "transferAsk", "docNumber": "123456782"}, build101)
    seal = _seal_copies(bucket)
    assert len(seal) == 1
    assert _call(db, bucket, action="sign", signaturePng=SIG)["ok"]
    for which in signing.WHICH:
        assert _call(db, bucket, action="build", which=which)["part"]
    assert _req(db)["status"] == "done" and _seal_copies(bucket) == seal and _staged_paths(bucket) == []


def test_a_declined_move_s_seal_goes_with_its_pages():
    db, bucket = _setup()
    _stamp(db, bucket)
    signing.run(db, bucket, ADMIN2, {"action": "transferAsk", "docNumber": "123456782"}, build101)
    assert _seal_copies(bucket) and _staged_paths(bucket)
    assert _call(db, bucket, action="decline") == {"ok": True}
    assert _seal_copies(bucket) == [] and _staged_paths(bucket) == []
    assert "tenants/t2/firmSeal/stamp-1.png" in bucket.store  # the firm's own stamp is never touched


def test_the_next_ask_sweeps_an_expired_asked_move_with_its_files():
    db, bucket = _setup()
    _stamp(db, bucket)
    signing.run(db, bucket, ADMIN2, {"action": "transferAsk", "docNumber": "123456782"}, build101)
    rid = _rid(db)
    db.data[("transferRequests", rid)]["expiresAt"] = "2000-01-01T00:00:00.000Z"
    assert _staged_paths(bucket) and _seal_copies(bucket)
    # any firm's ask (here one that finds nobody) ends it: no need for the worker's page to open
    assert signing.run(db, bucket, ADMIN2, {"action": "transferAsk", "docNumber": "999999999"}, build101)["ok"]
    assert db.data[("transferRequests", rid)]["status"] == "expired"
    assert _staged_paths(bucket) == [] and _seal_copies(bucket) == []


def test_the_sweep_leaves_a_request_answered_meanwhile(monkeypatch):
    db, bucket = _asked()
    rid = _rid(db)
    db.data[("transferRequests", rid)]["expiresAt"] = "2000-01-01T00:00:00.000Z"
    staged = _staged_paths(bucket)
    real = transfer.move

    def racing(db_, ref, ok, upd, **kw):  # the worker signs in the sweep's moment
        db.data[("transferRequests", rid)]["status"] = "signing"
        return real(db_, ref, ok, upd, **kw)
    monkeypatch.setattr(transfer, "move", racing)
    assert transfer.sweep_expired(db, bucket) == []
    assert db.data[("transferRequests", rid)]["status"] == "signing" and _staged_paths(bucket) == staged


def test_a_worker_on_the_old_sidecar_moves_with_its_copy_before_the_staged_one_goes():
    import json
    db, bucket = _setup()
    side = "tenants/t1/workers/w1/assets/w1_assets.json"
    raw = json.dumps({"scanB64": base64.b64encode(b"\xff\xd8jpeg").decode(), "scanMediaType": "image/jpeg", "sigPng": None, "extraPages": []}).encode()
    bucket.store[side] = raw
    wref = db.collection("tenants").document("t1").collection("workers").document("w1")
    wref.update({"scanPages": [], "assetsFileId": side})
    bucket.store.pop(PAGE)
    signing.run(db, bucket, ADMIN2, {"action": "transferAsk", "docNumber": "123456782"}, build101)
    rid = _rid(db)
    staged = f"tenants/t2/firmSeal/frozen/transfers/{rid}/pages/w1_assets.json"
    assert _req(db)["atAsk"]["pages"] == [{"sidecar": staged, "sha256": signing._sha(raw)}] and bucket.store[staged] == raw
    assert _call(db, bucket, action="sign", signaturePng=SIG)["ok"]
    for which in signing.WHICH:
        assert _call(db, bucket, action="build", which=which)["part"]
    moved = next(v for k, v in db.data.items() if k[:3] == ("tenants", "t2", "workers"))
    assert _req(db)["status"] == "done" and staged not in bucket.store  # the staged copy dropped only after …
    assert moved["scanPages"] == [] and bucket.store[moved["assetsFileId"]] == raw  # … the new worker got its own
    assert moved["assetsFileId"] == f"tenants/t2/workers/{moved['id']}/assets/w1_assets.json"


# --- The requests are read by queries, never every firm's (perf review C18b) ------------------------------------------

def _old_current_rows(rows, tenant, wid):
    """The requests the old full scan of transferRequests gave current() to look at, in document-id order."""
    return [rid for rid, x in sorted(rows.items()) if x.get("fromTenant") == tenant and x.get("fromWorker") == wid]


def _mixed_moves():
    db = GDb()
    rows = {
        "a1": {"fromTenant": "t1", "fromWorker": "w1", "toTenant": "t2", "status": "asked", "askedAt": "2099-01-01", "expiresAt": "2099-01-15T00:00:00.000Z"},
        "a2": {"fromTenant": "t1", "fromWorker": "w1", "toTenant": "t3", "status": "asked", "askedAt": "2099-02-01", "expiresAt": "2099-02-15T00:00:00.000Z"},
        "a3": {"fromTenant": "t1", "fromWorker": "w1", "toTenant": "t2", "status": "declined", "askedAt": "2099-03-01"},
        "b1": {"fromTenant": "t1", "fromWorker": "w2", "toTenant": "t2", "status": "asked", "askedAt": "2099-04-01", "expiresAt": "2099-04-15T00:00:00.000Z"},
        "c1": {"fromTenant": "t9", "fromWorker": "w1", "toTenant": "t2", "status": "asked", "askedAt": "2099-05-01", "expiresAt": "2099-05-15T00:00:00.000Z"},
        "e1": {"fromTenant": "t1", "fromWorker": "w1", "toTenant": "t2", "status": "asked", "askedAt": "2000-01-01", "expiresAt": "2000-01-15T00:00:00.000Z"},
        "e2": {"fromTenant": "t5", "fromWorker": "w5", "toTenant": "t2", "status": "asked", "askedAt": "2000-01-01"},  # no expiresAt
        "s1": {"fromTenant": "t5", "fromWorker": "w6", "toTenant": "t2", "status": "signing", "askedAt": "2000-01-01", "expiresAt": "2000-01-15T00:00:00.000Z"},
    }
    for rid, x in rows.items():
        db.collection("transferRequests").document(rid).set(x)
    return db, rows


def _moves_reads(db):
    return [s for s in db.streams if s[0] == "transferRequests"]


def test_current_reads_only_the_worker_s_own_requests_and_picks_as_before():
    db, rows = _mixed_moves()
    assert _old_current_rows(rows, "t1", "w1") == ["a1", "a2", "a3", "e1"]
    rid, req = transfer.current(db, "t1", "w1")
    # the latest open one of this worker in this firm: never another worker's (b1) or another firm's (c1), later as they are
    assert rid == "a2" and req["toTenant"] == "t3"
    assert db.data[("transferRequests", "e1")]["status"] == "expired"  # its own old one still ended on the way
    assert db.data[("transferRequests", "e2")]["status"] == "asked"  # another worker's is left to the sweep
    reads = _moves_reads(db)
    assert reads == [("transferRequests", (("fromTenant", "==", "t1"), ("fromWorker", "==", "w1")), 4)]


def test_the_sweep_reads_only_asked_requests_and_ends_the_same_ones():
    db, rows = _mixed_moves()
    now = "2050-01-01T00:00:00.000Z"
    old = sorted(rid for rid, x in rows.items() if x.get("status") == "asked" and str(x.get("expiresAt") or "") < now)
    assert old == ["e1", "e2"]  # one with no expiresAt is ended, as the full scan ended it
    assert transfer.sweep_expired(db, None, now) == old
    assert {rid for rid in rows if db.data[("transferRequests", rid)]["status"] == "expired"} == set(old)
    assert db.data[("transferRequests", "s1")]["status"] == "signing"
    assert _moves_reads(db) == [("transferRequests", (("status", "==", "asked"),), 6)]


def test_the_ask_reads_the_firm_s_open_requests_once_whatever_it_finds():
    db, bucket = _setup()
    # the same person in a third firm: two hits, still one read of this firm's open requests (and the sweep's)
    db.collection("tenants").document("t3").set({"companyName": "Third"})
    db.collection("tenants").document("t3").collection("workers").document("w7").set({"name": "Avi", "docKeys": ["123456782"], "status": "active"})
    for r in ({"fromTenant": "t1", "fromWorker": "w1", "toTenant": "t2", "status": "asked"},   # replaced by the new ask
              {"fromTenant": "t1", "fromWorker": "w1", "toTenant": "t4", "status": "asked"},   # another firm's ask stays
              {"fromTenant": "t1", "fromWorker": "w9", "toTenant": "t2", "status": "asked"}):  # another worker's stays
        db.collection("transferRequests").document("old-" + r["toTenant"] + r["fromWorker"]).set(dict(r, expiresAt="2999-01-01T00:00:00.000Z"))
    db.streams.clear()
    assert signing.run(db, bucket, ADMIN2, {"action": "transferAsk", "docNumber": "123456782"}, build101)["ok"]
    st = {rid: db.data[("transferRequests", rid)]["status"] for rid in ("old-t2w1", "old-t4w1", "old-t2w9")}
    assert st == {"old-t2w1": "replaced", "old-t4w1": "asked", "old-t2w9": "asked"}
    new = {(x["fromTenant"], x["fromWorker"]) for p, x in db.data.items() if p[0] == "transferRequests" and not p[1].startswith("old-")}
    assert new == {("t1", "w1"), ("t3", "w7")}
    assert [s[1] for s in _moves_reads(db)] == [(("status", "==", "asked"),),
                                                (("toTenant", "==", "t2"), ("status", "==", "asked"))]


def test_signed_on_reads_only_the_moves_into_the_firm():
    db, _ = _mixed_moves()
    db.data[("transferRequests", "s1")].update({"frozen": {"templateId": "tp1"}})
    db.collection("transferRequests").document("x1").set({"toTenant": "t8", "status": "done", "frozen": {"templateId": "tp9"}})
    assert contracts.signed_on(db, "t2", "tp1") is True
    assert contracts.signed_on(db, "t2", "tp9") is False  # another firm's move on a template of that id is not this firm's
    assert all(s[1] == (("toTenant", "==", "t2"),) for s in _moves_reads(db))


def test_the_pages_one_mine_call_answers_the_documents_and_another_firms_request():
    """C27: the worker's page asks once on open — the sign `mine` (no `transfer` flag) also carries the transfer state,
    the same summary as the transfer `mine` (transfer.mine_summary); a failed transfer read leaves the key out and
    still answers the documents."""
    db, bucket = _setup()
    one = lambda: signing.run_worker(db, bucket, {"action": "mine", "token": "tok-avi"}, build101, finder=finder(db))
    assert one() == {"ok": True, "request": None, "transfer": None}
    signing.run(db, bucket, ADMIN2, {"action": "transferAsk", "docNumber": "1234-5678-2"}, build101)
    got = one()
    assert got["request"] is None and got["transfer"] == w(db, bucket, {"action": "mine"})["transfer"]
    assert got["transfer"]["firm"] == "New Firm" and got["transfer"]["status"] == "asked"
    old = transfer.current
    try:
        transfer.current = lambda *a, **k: (_ for _ in ()).throw(RuntimeError("down"))
        assert one() == {"ok": True, "request": None}
    finally:
        transfer.current = old
