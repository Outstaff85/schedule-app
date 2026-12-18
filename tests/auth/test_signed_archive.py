"""The signed archive (functions-auth/signed_archive.py, docs/contracts.md → The signed archive; owner, 2026-11-03): a
document the worker signed by hand — and the scans it was signed on — is copied into
archive/<firm>/<given surname ID>/Form 101 | Contracts | Scans when a person deletes it, the worker or the firm, and
only then deleted; what was not signed by hand is deleted with no copy; a copy that fails stops the delete."""

import json
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "functions-auth"))
sys.path.insert(0, os.path.dirname(__file__))

import files  # noqa: E402
import signed_archive  # noqa: E402
from test_contracts import Bucket, Db  # noqa: E402

T = "t1"
W = f"tenants/{T}/workers/w1"
F101, CTR, SIG, UPL = W + "/form101/1700-f101 Avi.pdf", W + "/docs/1700-Hourly - Avi.pdf", W + "/signature/1-sig.png", W + "/docs/2-visa.pdf"
PAGE1, PAGE2, NEWPAGE = W + "/pages/1-0-id_front.jpg", W + "/pages/1-1-appendix.jpg", W + "/pages/2-0-id_front.jpg"
TPL = W + "/sign/r1abcdef/contract-template.pdf"
REQ = {"_id": "r1abcdef", "workerId": "w1", "status": "signed", "way": "person", "sigPath": SIG, "signDate": "03/11/2026",
       "signedAtIso": "2026-11-03T10:00:00Z", "templateId": "tp", "templateName": "Hourly", "templateVersion": 2, "templatePath": TPL,
       "values": {"given": "Avi", "surname": "Cohen", "id": "123456782"},
       "frozen": {"pages": [{"fileId": PAGE1, "sha256": "x", "kind": "id_front"}, {"fileId": PAGE2, "sha256": "y"}]},
       "parts": {"form101": {"path": F101, "name": "f101 Avi.pdf"}, "contract": {"path": CTR, "name": "Hourly - Avi.pdf"}}}
WORKER = {"id": "w1", "name": "Avi", "docGiven": "Avi", "docSurname": "Cohen", "docId": "123456782", "signedAt": "x",
          "docFileId": F101, "sigFileId": SIG, "scanPages": [{"fileId": NEWPAGE}],
          "docs": [{"id": "d1", "fileId": CTR, "signed": True}, {"id": "d2", "fileId": UPL}]}
BASE = "archive/Odinson Ltd (t1)/Avi Cohen 123456782/"  # <company name> (<tenant id>), frozen at the first write
ADMIN = {"role": "tenant_admin", "tenantId": T}


class ListBucket(Bucket):
    """The stand-in bucket, its list_blobs and holds included (test_contracts.Bucket)."""


def _jpeg(w, h, shade):
    import io
    from PIL import Image
    out = io.BytesIO()
    Image.new("RGB", (w, h), (shade, shade, shade)).save(out, "JPEG")
    return out.getvalue()


def _world():
    db, b = Db(), ListBucket()
    db.collection("tenants").document(T).set({"companyName": "Odinson / Ltd"})
    for p in (F101, CTR, SIG, UPL, TPL):
        b.store[p] = ("bytes of " + p).encode()
    b.store[PAGE1], b.store[PAGE2], b.store[NEWPAGE] = _jpeg(856, 540, 40), _jpeg(600, 900, 120), _jpeg(856, 540, 200)
    return db, b


def _sheets(pdf):
    import pymupdf
    doc = pymupdf.open(stream=pdf)
    return [(round(p.rect.width), round(p.rect.height), len(p.get_images())) for p in doc]


def _delete(db, b, path, worker=WORKER, reqs=(REQ,), manual=True):
    def keep(p, w, r):
        signed_archive.put(db, b, T, p, w, r)
    body = {"action": "deleteWorkerDoc", "fileId": path}
    if manual:
        body["manual"] = True
    return files.run(b, ADMIN, body, None, lambda wid: (worker, list(reqs)), keep)


def _archived(b):
    return sorted(k[len(BASE):] for k in b.store if k.startswith(BASE))


def test_removing_a_signed_contract_archives_it_with_its_template_and_scans_then_deletes_it():
    db, b = _world()
    assert _delete(db, b, CTR) == {"ok": True}
    assert CTR not in b.store
    got = _archived(b)
    assert got == ["Contracts/2026-11-03 Hourly - Avi r1abcd.json", "Contracts/2026-11-03 Hourly - Avi r1abcd.pdf",
                   "Contracts/2026-11-03 Hourly - template v2 r1abcd.pdf", "Scans/2026-11-03 scans r1abcd.pdf"], got
    # the two pages it was signed on on one A4 sheet (A4 at 200 dpi read as points: 1654 x 2339 / 200 * 72)
    assert _sheets(b.store[BASE + "Scans/2026-11-03 scans r1abcd.pdf"]) == [(595, 842, 1)]
    assert b.store[BASE + "Contracts/2026-11-03 Hourly - Avi r1abcd.pdf"] == ("bytes of " + CTR).encode()
    assert b.store[BASE + "Contracts/2026-11-03 Hourly - template v2 r1abcd.pdf"] == ("bytes of " + TPL).encode()
    note = json.loads(b.store[BASE + "Contracts/2026-11-03 Hourly - Avi r1abcd.json"])
    assert note["way"] == "person" and note["requestId"] == "r1abcdef" and note["templateVersion"] == 2 and len(note["files"]) == 3
    assert note["files"][2]["from"] == [PAGE1, PAGE2]  # the scans it was signed on, not today's


def test_form_101_goes_to_its_own_folder_and_a_second_copy_never_overwrites():
    db, b = _world()
    assert _delete(db, b, F101) == {"ok": True}
    assert "Form 101/2026-11-03 f101 Avi r1abcd.pdf" in _archived(b)
    b.store[F101] = b"changed"
    _delete(db, b, F101)
    assert b.store[BASE + "Form 101/2026-11-03 f101 Avi r1abcd.pdf"] == ("bytes of " + F101).encode()


def test_what_was_not_signed_by_hand_is_deleted_with_no_copy():
    db, b = _world()
    for p in (UPL, SIG, NEWPAGE):
        assert _delete(db, b, p) == {"ok": True} and p not in b.store
    assert _archived(b) == []
    # an unsigned worker's Form 101 too
    db, b = _world()
    assert _delete(db, b, F101, {"id": "w1", "docFileId": F101}, ()) == {"ok": True}
    assert F101 not in b.store and _archived(b) == []


def test_a_rescan_just_replaces_the_pages_and_a_later_delete_takes_the_new_ones():
    db, b = _world()
    for p in (PAGE1, PAGE2):  # the rescan's deletes on their own: nothing archived (owner, 2026-11-03)
        assert _delete(db, b, p, manual=False) == {"ok": True} and p not in b.store
    assert _archived(b) == []
    assert _delete(db, b, CTR) == {"ok": True}
    note = json.loads(b.store[BASE + "Contracts/2026-11-03 Hourly - Avi r1abcd.json"])
    assert note["files"][2]["from"] == [NEWPAGE]  # the worker's pages now
    assert _sheets(b.store[BASE + "Scans/2026-11-03 scans r1abcd.pdf"]) == [(595, 842, 1)]


def test_the_worker_record_gone_names_the_folder_from_the_signing():
    db, b = _world()
    assert _delete(db, b, CTR, None) == {"ok": True}
    assert any(k.startswith(BASE + "Contracts/") for k in b.store)


def test_a_signing_from_before_the_requests_is_archived_from_the_worker_record():
    db, b = _world()
    assert _delete(db, b, F101, dict(WORKER, signDate="01/02/2026"), ()) == {"ok": True}
    got = _archived(b)
    assert [g for g in got if g.startswith("Form 101/2026-02-01 f101 Avi ")] and [g for g in got if g.startswith("Scans/2026-02-01 scans ")]


def test_a_copy_that_fails_stops_the_delete():
    db, b = _world()
    real = b.blob

    def blob(path):
        x = real(path)
        if path.startswith("archive/"):
            def up(*a, **k):
                raise ConnectionError("no storage")
            x.upload_from_string = up
        return x
    b.blob = blob
    assert _delete(db, b, CTR) == {"error": files.E_NOT_ARCHIVED} and CTR in b.store


def test_a_firm_s_delete_archives_every_signed_document_first_and_the_archive_stays():
    db, b = _world()
    t = db.collection("tenants").document(T)
    t.collection("workers").document("w1").set({k: v for k, v in WORKER.items() if k != "id"})
    t.collection("signRequests").document("r1abcdef").set({k: v for k, v in REQ.items() if k != "_id"})
    assert signed_archive.archive_tenant(db, b, T) == 2
    files.delete_tenant_files(b, T)
    assert not any(k.startswith("tenants/") for k in b.store)
    got = _archived(b)
    assert [g.split("/")[0] for g in got] == ["Contracts"] * 3 + ["Form 101"] * 2 + ["Scans"], got


def test_a_firm_s_delete_stops_when_a_copy_fails():
    db, b = _world()
    t = db.collection("tenants").document(T)
    t.collection("signRequests").document("r1abcdef").set({k: v for k, v in REQ.items() if k != "_id"})
    real = b.blob

    def blob(path):
        x = real(path)
        if path.startswith("archive/"):
            def up(*a, **k):
                raise ConnectionError("no storage")
            x.upload_from_string = up
        return x
    b.blob = blob
    try:
        signed_archive.archive_tenant(db, b, T)
        assert False, "should stop"
    except signed_archive.NotArchived:
        pass


def test_two_pictures_to_an_a4_sheet_the_document_first_a_third_starts_another():
    from PIL import Image
    import io
    front, back, sefach, other = _jpeg(856, 540, 10), _jpeg(856, 540, 90), _jpeg(600, 900, 170), _jpeg(700, 1000, 250)
    pdf = signed_archive.scans_pdf([front, back, sefach])
    assert _sheets(pdf) == [(595, 842, 1), (595, 842, 1)]
    # the order on the sheets: the document, then its back or the appendix, then the rest — whatever the scan's order
    b = ListBucket()
    for name, data in (("o", other), ("s", sefach), ("f", front), ("k", back)):
        b.store[name] = data
    pics = signed_archive._pictures(b, [{"path": "o", "kind": "other"}, {"path": "s", "kind": "sefach"},
                                        {"path": "f", "kind": "id_front"}, {"path": "k", "kind": "id_back"}])
    assert pics == [front, back, sefach, other]
    import pymupdf
    page = pymupdf.open(stream=signed_archive.scans_pdf([front, sefach]))[0]
    im = Image.open(io.BytesIO(page.get_pixmap(dpi=20).tobytes("png"))).convert("L")
    assert im.getpixel((im.width // 2, im.height // 4)) < 60 and im.getpixel((im.width // 2, im.height * 3 // 4)) > 120  # front above
    assert signed_archive.scans_pdf([b"not a picture"]) is None


def test_delete_worker_in_one_call_archives_then_deletes_files_and_record():
    db, b = _world()
    t = db.collection("tenants").document(T)
    t.collection("workers").document("w1").set({k: v for k, v in WORKER.items() if k != "id"})
    t.collection("signRequests").document("r1abcdef").set({k: v for k, v in REQ.items() if k != "_id"})
    r = signed_archive.delete_worker(db, b, T, "w1")
    assert r["ok"] and r["archived"] == 2 and r["files"] == 8
    assert not [k for k in b.store if k.startswith(W + "/")] and not t.collection("workers").document("w1").get().exists
    assert db.data.get(("tenants", T, "signRequests", "r1abcdef"))  # the firm's record of the signing stays
    got = _archived(b)
    assert [g.split("/")[0] for g in got] == ["Contracts"] * 3 + ["Form 101"] * 2 + ["Scans"], got


def test_delete_worker_names_the_firm_s_folder_once_and_keeps_the_record_when_a_file_delete_fails(monkeypatch):
    db, b = _world()
    t = db.collection("tenants").document(T)
    t.collection("workers").document("w1").set({k: v for k, v in WORKER.items() if k != "id"})
    t.collection("signRequests").document("r1abcdef").set({k: v for k, v in REQ.items() if k != "_id"})
    named = []
    real_folder = signed_archive.firm_folder
    monkeypatch.setattr(signed_archive, "firm_folder", lambda db_, tenant: named.append(tenant) or real_folder(db_, tenant))
    b.fail_delete = lambda path: path.startswith(W + "/") and path.endswith(".jpg")
    try:
        signed_archive.delete_worker(db, b, T, "w1")
        assert False, "a failed delete raises"
    except ConnectionError:
        pass
    assert named == [T]  # two documents archived, the firm's folder looked up once
    assert t.collection("workers").document("w1").get().exists  # the record goes only after every file
    b.fail_delete = None
    assert signed_archive.delete_worker(db, b, T, "w1")["ok"]
    assert not [k for k in b.store if k.startswith(W + "/")] and not t.collection("workers").document("w1").get().exists


def test_delete_worker_deletes_nothing_when_a_copy_fails():
    db, b = _world()
    t = db.collection("tenants").document(T)
    t.collection("workers").document("w1").set({k: v for k, v in WORKER.items() if k != "id"})
    before = dict(b.store)
    real = b.blob

    def blob(path):
        x = real(path)
        if path.startswith("archive/"):
            def up(*a, **k):
                raise ConnectionError("no storage")
            x.upload_from_string = up
        return x
    b.blob = blob
    try:
        signed_archive.delete_worker(db, b, T, "w1")
        assert False, "should stop"
    except signed_archive.NotArchived:
        pass
    assert b.store == before and t.collection("workers").document("w1").get().exists


# ---- documents plan N5 (owner, 2026-12-07): every archived object held from its write, no fixed term ----

def _held(b):
    return sorted(k[len(BASE):] for k in b.holds if k.startswith(BASE))


def test_every_archived_object_is_held_as_it_is_written():
    db, b = _world()
    docx = W + "/sign/r1abcdef/contract-template.docx"
    b.store[docx] = b"PK docx"
    reqs = (dict(REQ, templateDocxPath=docx),)
    assert _delete(db, b, CTR, reqs=reqs) == {"ok": True} and _delete(db, b, F101, reqs=reqs) == {"ok": True}
    got = _archived(b)
    assert any(g.endswith(".docx") for g in got) and any(g.endswith(".json") for g in got) and any(g.startswith("Scans/") for g in got)
    assert _held(b) == got  # the PDFs, the template's PDF and .docx, the scans and every .json note
    assert not [k for k in b.holds if not k.startswith("archive/")]  # nothing of the firm's own files is held


def test_a_second_delete_holds_the_copy_already_there_and_never_overwrites_it():
    db, b = _world()
    assert _delete(db, b, F101) == {"ok": True}
    pdf = BASE + "Form 101/2026-11-03 f101 Avi r1abcd.pdf"
    b.holds.discard(pdf)  # as one archived before N5
    b.store[F101] = b"changed"
    assert _delete(db, b, F101) == {"ok": True}
    assert b.store[pdf] == ("bytes of " + F101).encode() and pdf in b.holds


def test_a_hold_that_fails_stops_the_delete_and_nothing_is_deleted():
    db, b = _world()
    b.fail_patch = lambda path: path.startswith("archive/")
    assert _delete(db, b, CTR) == {"error": files.E_NOT_ARCHIVED} and CTR in b.store
    t = db.collection("tenants").document(T)
    t.collection("workers").document("w1").set({k: v for k, v in WORKER.items() if k != "id"})
    before = dict(b.store)
    try:
        signed_archive.delete_worker(db, b, T, "w1")
        assert False, "should stop"
    except signed_archive.NotArchived:
        pass
    assert {k: v for k, v in b.store.items() if not k.startswith("archive/")} == {k: v for k, v in before.items() if not k.startswith("archive/")}
    assert t.collection("workers").document("w1").get().exists
    try:
        signed_archive.archive_tenant(db, b, T)
        assert False, "should stop"
    except signed_archive.NotArchived:
        pass


def test_a_held_archive_object_refuses_a_plain_delete_and_an_overwrite():
    db, b = _world()
    assert _delete(db, b, CTR) == {"ok": True}
    pdf = BASE + "Contracts/2026-11-03 Hourly - Avi r1abcd.pdf"
    for act in (lambda: b.blob(pdf).delete(), lambda: b.blob(pdf).upload_from_string(b"x")):
        try:
            act()
            assert False, "held"
        except Exception as e:
            assert "403" in str(e)
    assert b.store[pdf] == ("bytes of " + CTR).encode()


def test_no_delete_of_a_worker_or_a_firm_touches_the_archive():
    db, b = _world()
    t = db.collection("tenants").document(T)
    t.collection("workers").document("w1").set({k: v for k, v in WORKER.items() if k != "id"})
    t.collection("signRequests").document("r1abcdef").set({k: v for k, v in REQ.items() if k != "_id"})
    b.store["archive/Other Firm/Someone 987654321/Contracts/a.pdf"] = b"%PDF"
    signed_archive.delete_worker(db, b, T, "w1")
    kept = {k: v for k, v in b.store.items() if k.startswith("archive/")}
    signed_archive.archive_tenant(db, b, T)
    files.delete_tenant_files(b, T)
    assert {k: v for k, v in b.store.items() if k.startswith("archive/")} == kept and len(kept) == 7


def test_a_firm_s_folder_carries_its_tenant_id_and_is_frozen_at_its_first_write():
    """Review of N5: a firm's admin edits companyName, so a folder by the name alone could be shared with another firm
    (and taken by its firm-wide delete) or split by a rename. "<name> (<tenant id>)", frozen in archiveFirms."""
    db, b = _world()
    assert signed_archive.firm_folder(db, T) == "Odinson Ltd (t1)"
    assert db.data[("archiveFirms", T)] == dict(db.data[("archiveFirms", T)], folder="Odinson Ltd (t1)", tenantId=T, name="Odinson / Ltd")
    db.collection("tenants").document(T).set({"companyName": "Renamed"})
    assert signed_archive.firm_folder(db, T) == "Odinson Ltd (t1)"  # one firm, one folder after a rename
    db.collection("tenants").document("t2").set({"companyName": "Odinson / Ltd"})  # another firm takes the same name
    assert signed_archive.firm_folder(db, "t2") == "Odinson Ltd (t2)"
    assert signed_archive.firm_folder(db, "t9") == "firm (t9)"  # no firm record, no name
    # a worker of the other, same-named firm never lands in this firm's folder
    _delete(db, b, CTR)
    assert _archived(b) and not [k for k in b.store if k.startswith("archive/") and not k.startswith("archive/Odinson Ltd (t1)/")]


def test_a_moved_worker_archived_after_its_staged_pages_went_takes_the_copies():
    """A move to another firm signs on pages staged under firmSeal/frozen/transfers/<id>/pages/; once done they are
    deleted (documents plan N6), and the archive takes the new worker's own copies of the same bytes."""
    db, b = _world()
    staged = f"tenants/{T}/firmSeal/frozen/transfers/m1/pages/1-0-id_front.jpg"
    move = dict(REQ, _id="m1abcdef", toTenant=T, newWorkerId="w1", frozen={"pages": [{"fileId": staged, "sha256": "x", "kind": "id_front"}]})
    copy = W + "/pages/1-0-id_front-copy.jpg"
    b.store[copy] = b.store[PAGE1]
    worker = dict(WORKER, scanPages=[{"fileId": copy, "kind": "id_front", "primary": True}], movedFromOtherFirm=True)
    assert staged not in b.store
    assert _delete(db, b, CTR, worker, (move,)) == {"ok": True}
    note = json.loads(b.store[BASE + "Contracts/2026-11-03 Hourly - Avi m1abcd.json"])
    assert note["files"][-1]["from"] == [copy]


def test_the_signings_are_read_by_queries_and_come_out_as_before():
    """perf review C18a: one worker's signings by workerId and the moves into the firm by toTenant (and newWorkerId) —
    never every firm's transferRequests; the firm's archive still reads its whole list of signings."""
    db = Db()
    col = db.collection("tenants").document(T).collection("signRequests")
    col.document("s1").set({"workerId": "w1", "status": "signed"})
    col.document("s2").set({"workerId": "w2", "status": "signed"})
    moves = db.collection("transferRequests")
    moves.document("m1").set({"toTenant": T, "newWorkerId": "w1", "status": "done"})
    moves.document("m2").set({"toTenant": T, "newWorkerId": "w3", "status": "done"})
    moves.document("m3").set({"toTenant": "t9", "newWorkerId": "w1", "status": "done"})  # another firm's worker w1
    moves.document("m4").set({"toTenant": T, "status": "asked"})  # not signed yet: no new worker
    one = signed_archive._signings(db, T, "w1")
    assert {k: [x["_id"] for x in v] for k, v in one.items()} == {"w1": ["s1", "m1"]}
    assert db.streams == [(f"tenants/{T}/signRequests", (("workerId", "==", "w1"),), 1),
                          ("transferRequests", (("toTenant", "==", T), ("newWorkerId", "==", "w1")), 1)]
    db.streams.clear()
    firm = signed_archive._signings(db, T)
    assert {k: [x["_id"] for x in v] for k, v in firm.items()} == {"w1": ["s1", "m1"], "w2": ["s2"], "w3": ["m2"]}
    assert db.streams == [(f"tenants/{T}/signRequests", (), 2), ("transferRequests", (("toTenant", "==", T),), 3)]
