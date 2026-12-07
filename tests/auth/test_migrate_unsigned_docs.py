"""The one-time removal of the stored unsigned Form 101 (scripts/migrate/unsigned_docs.py, docs/documents-plan.md →
N4), on in-memory stand-ins for Firestore and Storage."""

import copy
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "scripts", "migrate"))

import unsigned_docs as ud  # noqa: E402

T = "t1"
DEL = object()
NOW = "2026-12-07T10:00:00.000Z"


def F(w, name="1-f101.pdf"):
    return f"tenants/{T}/workers/{w}/form101/{name}"


class Blob:
    def __init__(self, store, path):
        self.store, self.path = store, path
        f = store.get(path) or {}
        self.metadata = dict(f.get("meta") or {}) if f else None
        self.size = len(f.get("data", b"")) if f else None
        self.temporary_hold = f.get("hold", False)
        self.event_based_hold = False

    def exists(self):
        return self.path in self.store

    def patch(self):
        meta = self.store[self.path].setdefault("meta", {})
        for k, v in (self.metadata or {}).items():
            if v is None:
                meta.pop(k, None)
            else:
                meta[k] = v

    def delete(self):
        del self.store[self.path]


class Bucket:
    def __init__(self, store):
        self.store = store

    def blob(self, path):
        return Blob(self.store, path)

    def get_blob(self, path):
        return Blob(self.store, path) if path in self.store else None


class Doc:
    def __init__(self, coll, id):
        self.coll, self.id = coll, id

    def to_dict(self):
        return copy.deepcopy(self.coll[self.id])

    def set(self, data):
        self.coll[self.id] = copy.deepcopy(data)

    def update(self, fields):
        for k, v in fields.items():
            if v is DEL:
                self.coll[self.id].pop(k, None)
            else:
                self.coll[self.id][k] = v

    def delete(self):
        self.coll.pop(self.id, None)


class Coll:
    def __init__(self, parent, name):
        self.parent, self.name = parent, name

    def stream(self):
        data = self.parent.get(self.name, {})
        return [Doc(data, k) for k in list(data)]

    def document(self, id):
        return Doc(self.parent.setdefault(self.name, {}), id)


class Db:
    def __init__(self, tenants):
        self.tenants = tenants

    def collection(self, name):
        tenants = self.tenants

        class Tenants:
            def stream(self):
                return [type("D", (), {"id": t})() for t in tenants]

            def document(self, t):
                return type("R", (), {"collection": lambda _s, n: Coll(tenants[t], n)})()
        return Tenants()


PAGES = [{"fileId": f"tenants/{T}/workers/w1/pages/1-0-id_front.jpg", "kind": "id_front", "primary": True}]
PAGES2 = PAGES + [{"fileId": f"tenants/{T}/workers/w1/pages/1-1-sefach.jpg", "kind": "sefach"}]
SIG = f"tenants/{T}/workers/w1/signature/1-signature.png"


def _setup():
    store = {
        F("w1"): {"data": b"%PDF unsigned w1", "meta": {ud.TOKENS: "tok-w1", "workerId": "w1"}},
        F("wS"): {"data": b"%PDF signed", "meta": {ud.TOKENS: "tok-s"}},
        F("wL"): {"data": b"%PDF legacy signed", "meta": {ud.TOKENS: "tok-l"}},
        F("wH"): {"data": b"%PDF held", "meta": {ud.TOKENS: "tok-h"}, "hold": True},
        F("wP"): {"data": b"%PDF photoless", "meta": {ud.TOKENS: "tok-p"}},
        F("wX"): {"data": b"%PDF sidecar", "meta": {}},
        F("wG"): {"data": b"%PDF signature inside", "meta": {}},
        F("wE"): {"data": b"%PDF extra page inside", "meta": {}},
        f"tenants/{T}/workers/other/form101/1-x.pdf": {"data": b"%PDF elsewhere", "meta": {}},
    }
    workers = {
        # an unsigned worker with its stored Form 101 and its pages: migrated
        "w1": {"name": "Avi", "docFileId": F("w1"), "docUrl": "https://x/w1?token=tok-w1", "docSavedAt": "2026-10-01",
               "docHasSignature": True, "docExtraPages": 1, "docUploadFailed": False, "scanPages": PAGES2,
               "sigFileId": SIG, "phone": "050"},
        # signed: never touched
        "wS": {"name": "Signed", "docFileId": F("wS"), "signedAt": "2026-11-01T10:00:00Z", "scanPages": PAGES},
        # not signed on the worker, but its file is a signing request's Form 101: never touched
        "wL": {"name": "Legacy", "docFileId": F("wL"), "scanPages": PAGES},
        # held: skipped
        "wH": {"name": "Held", "docFileId": F("wH"), "scanPages": PAGES},
        # no pages and no sidecar: skipped and listed
        "wP": {"name": "Photoless", "docFileId": F("wP"), "docUrl": "https://x/wP"},
        # on the old sidecar: its pages are there; its statuses' flags stay
        "wX": {"name": "Sidecar", "docFileId": F("wX"), "assetsFileId": f"tenants/{T}/workers/wX/assets/1-x.json",
               "docHasSignature": False, "docExtraPages": 0, "docSavedAt": "2026-09-01"},
        # pages, but the signature only inside the PDF (its upload failed quietly): skipped and listed
        "wG": {"name": "SigInside", "docFileId": F("wG"), "docHasSignature": True, "docExtraPages": 0, "scanPages": PAGES},
        # the ID card stored, its ספח only inside the PDF: skipped and listed
        "wE": {"name": "ExtraInside", "docFileId": F("wE"), "docHasSignature": False, "docExtraPages": 1, "scanPages": PAGES},
        # an older link alone, with pages: the fields go
        "wU": {"name": "Link", "docUrl": "https://x/old", "scanPages": PAGES},
        # a file outside its own folder: skipped
        "wO": {"name": "Odd", "docFileId": f"tenants/{T}/workers/other/form101/1-x.pdf", "scanPages": PAGES},
        # nothing stored: not selected
        "wN": {"name": "None"},
    }
    tenants = {T: {"workers": workers, "signRequests": {"r1": {"workerId": "wL", "status": "signed",
                                                                 "parts": {"form101": {"path": F("wL")}}}}}}
    return Db(tenants), Bucket(store), tenants, store


def _run(db, bucket, mode):
    return ud.migrate(db, bucket, mode, delete_field=DEL, now=NOW, log=lambda *a: None)[T]


def _skipped(r):
    return {s["worker"] for s in r["skipped"]}


def test_dry_run_reports_and_writes_nothing():
    db, bucket, tenants, store = _setup()
    before = copy.deepcopy((tenants, store))
    r = _run(db, bucket, "dry-run")
    assert (tenants, store) == before
    assert r["workers"] == 3 and r["links"] == 1  # w1, wX, wU (a link alone)
    assert r["bytes"] == len(b"%PDF unsigned w1") + len(b"%PDF sidecar")
    assert _skipped(r) == {"wL", "wH", "wP", "wO", "wG", "wE"} and not r["failed"]
    for wid in ("wP", "wG", "wE"):
        assert any(s["worker"] == wid and "only inside the PDF" in s["reason"] for s in r["skipped"]), wid


def test_apply_records_removes_the_fields_strips_the_token_and_keeps_the_file():
    db, bucket, tenants, store = _setup()
    r = _run(db, bucket, "apply")
    w1 = tenants[T]["workers"]["w1"]
    assert not any(k in w1 for k in ud.FIELDS) and w1["docScheme"] == 2 and w1["phone"] == "050" and w1["scanPages"] == PAGES2
    rec = tenants[T]["migrations"]["unsignedDoc_w1"]
    assert rec == {"docFileId": F("w1"), "docUrl": "https://x/w1?token=tok-w1", "size": len(b"%PDF unsigned w1"),
                   "downloadTokens": "tok-w1", "at": NOW,
                   "fields": {"docFileId": F("w1"), "docUrl": "https://x/w1?token=tok-w1", "docSavedAt": "2026-10-01",
                              "docHasSignature": True, "docExtraPages": 1, "docUploadFailed": False}}
    # the file is kept, its link stops working (the token stripped), its other metadata kept
    assert store[F("w1")]["data"] == b"%PDF unsigned w1" and store[F("w1")]["meta"] == {"workerId": "w1"}
    # a link alone: the fields go, no file
    assert "docUrl" not in tenants[T]["workers"]["wU"] and tenants[T]["migrations"]["unsignedDoc_wU"]["docFileId"] is None
    assert r["workers"] == 3
    # the old sidecar's worker keeps its statuses' flags (signature, ספח); the rest go
    wX = tenants[T]["workers"]["wX"]
    assert wX["docHasSignature"] is False and wX["docExtraPages"] == 0 and wX["docScheme"] == 2
    assert not any(k in wX for k in ("docFileId", "docUrl", "docSavedAt", "docUploadFailed"))


def test_signed_held_photoless_and_foreign_files_are_never_touched():
    db, bucket, tenants, store = _setup()
    before = copy.deepcopy((tenants[T]["workers"], store))
    _run(db, bucket, "apply")
    for wid in ("wS", "wL", "wH", "wP", "wO", "wN", "wG", "wE"):
        assert tenants[T]["workers"][wid] == before[0][wid], wid
        assert "unsignedDoc_" + wid not in tenants[T]["migrations"]
    for wid in ("wS", "wL", "wH", "wP", "wG", "wE"):
        assert store[F(wid)] == before[1][F(wid)], wid


def test_apply_again_changes_nothing_and_repairs_a_stale_save():
    db, bucket, tenants, store = _setup()
    old = copy.deepcopy(tenants[T]["workers"]["w1"])
    _run(db, bucket, "apply")
    rec = copy.deepcopy(tenants[T]["migrations"]["unsignedDoc_w1"])
    after = copy.deepcopy((tenants, store))
    r = _run(db, bucket, "apply")
    assert (tenants, store) == after and r["workers"] == 0 and r["repaired"] == 0
    # a device that had not reloaded saves its whole old copy: the fields come back (no docScheme)
    tenants[T]["workers"]["w1"] = dict(old, phone="052")
    r = _run(db, bucket, "dry-run")
    assert r["repaired"] == 1 and "docFileId" in tenants[T]["workers"]["w1"]
    r = _run(db, bucket, "apply")
    w1 = tenants[T]["workers"]["w1"]
    assert r["repaired"] == 1 and not any(k in w1 for k in ud.FIELDS) and w1["docScheme"] == 2 and w1["phone"] == "052"
    assert tenants[T]["migrations"]["unsignedDoc_w1"] == rec  # the token recorded first stays
    # another file than the recorded one is not migrated over the record
    tenants[T]["workers"]["w1"]["docFileId"] = F("w1", "2-new.pdf")
    store[F("w1", "2-new.pdf")] = {"data": b"%PDF new", "meta": {ud.TOKENS: "tok-new"}}
    r = _run(db, bucket, "apply")
    assert "w1" in _skipped(r) and tenants[T]["migrations"]["unsignedDoc_w1"] == rec


def test_restore_puts_the_fields_and_the_token_back():
    db, bucket, tenants, store = _setup()
    old = copy.deepcopy(tenants[T]["workers"])
    _run(db, bucket, "apply")
    tenants[T]["workers"]["w1"]["phone"] = "053"  # an edit after apply stays
    r = _run(db, bucket, "restore")
    assert r["restored"] == 3 and not r["failed"]
    w1 = tenants[T]["workers"]["w1"]
    assert {k: w1.get(k) for k in ud.FIELDS} == {k: old["w1"].get(k) for k in ud.FIELDS}
    assert "docScheme" not in w1 and w1["phone"] == "053"
    assert store[F("w1")]["meta"][ud.TOKENS] == "tok-w1"  # the restored docUrl works again
    assert tenants[T]["workers"]["wU"]["docUrl"] == "https://x/old"
    assert not any(k.startswith(ud.REC) for k in tenants[T].get("migrations", {}))


def test_restore_leaves_a_worker_that_carries_a_form_101_again():
    db, bucket, tenants, store = _setup()
    _run(db, bucket, "apply")
    tenants[T]["workers"]["w1"].update(signedAt="2026-12-01T10:00:00Z", docFileId=F("w1", "9-signed.pdf"))
    r = _run(db, bucket, "restore")
    assert "w1" in _skipped(r) and tenants[T]["workers"]["w1"]["docFileId"] == F("w1", "9-signed.pdf")
    assert ud.TOKENS not in store[F("w1")]["meta"]


def test_cleanup_deletes_only_what_apply_took_off():
    db, bucket, tenants, store = _setup()
    _run(db, bucket, "apply")
    # a stale save brought w1's fields back before cleanup: its file is kept
    stale = copy.deepcopy(tenants[T]["workers"]["w1"])
    tenants[T]["workers"]["w1"]["docFileId"] = F("w1")
    r = _run(db, bucket, "cleanup")
    assert "w1" in _skipped(r) and F("w1") in store
    assert F("wX") not in store and r["cleaned"] == 1 and r["cleanedBytes"] == len(b"%PDF sidecar")
    assert tenants[T]["migrations"]["unsignedDoc_wX"]["cleanedAt"] == NOW
    # once repaired, cleanup takes it; the signed, held, photoless and foreign files stay
    tenants[T]["workers"]["w1"] = stale
    r = _run(db, bucket, "cleanup")
    assert r["cleaned"] == 1 and F("w1") not in store
    for wid in ("wS", "wL", "wH", "wP", "wG", "wE"):
        assert F(wid) in store
    assert f"tenants/{T}/workers/other/form101/1-x.pdf" in store
    # a stale save after cleanup is still repaired by apply (no file left to strip); restore has nothing to put back
    tenants[T]["workers"]["w1"]["docFileId"] = F("w1")
    r = _run(db, bucket, "apply")
    assert r["repaired"] == 1 and "docFileId" not in tenants[T]["workers"]["w1"]
    r = _run(db, bucket, "restore")
    assert "w1" in _skipped(r) and "docFileId" not in tenants[T]["workers"]["w1"]


def test_cleanup_refuses_a_worker_signed_since_and_a_held_file():
    db, bucket, tenants, store = _setup()
    _run(db, bucket, "apply")
    tenants[T]["workers"]["w1"]["signedAt"] = "2026-12-01T10:00:00Z"
    store[F("wX")]["hold"] = True
    r = _run(db, bucket, "cleanup")
    assert {"w1", "wX"} <= _skipped(r) and F("w1") in store and F("wX") in store and r["cleaned"] == 0


def test_one_firm_only():
    db, bucket, tenants, store = _setup()
    tenants["t2"] = {"workers": {"z": {"docFileId": "tenants/t2/workers/z/form101/1.pdf", "scanPages": PAGES}}}
    out = ud.migrate(db, bucket, "dry-run", tenants=["t2"], delete_field=DEL, now=NOW, log=lambda *a: None)
    assert list(out) == ["t2"] and out["t2"]["workers"] == 1 and out["t2"]["links"] == 1


def test_kept_in_file():
    k = ud.kept_in_file
    assert k({"docFileId": "x"}) and k({"docFileId": "x", "scanPages": [{"kind": "id_front"}]})  # a page with no file
    assert not k({"docFileId": "x", "assetsFileId": "a", "docHasSignature": True, "docExtraPages": 3})  # the sidecar
    assert k({"docFileId": "x", "scanPages": PAGES, "docHasSignature": True})
    assert not k({"docFileId": "x", "scanPages": PAGES, "docHasSignature": True, "sigFileId": SIG})
    assert k({"docFileId": "x", "scanPages": PAGES, "docExtraPages": 1})
    assert not k({"docFileId": "x", "scanPages": PAGES2, "docExtraPages": 1, "docHasSignature": False})
