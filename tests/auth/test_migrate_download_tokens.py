"""The download links revoked (scripts/migrate/download_tokens.py, docs/documents-plan.md → N6, Q5), on in-memory
stand-ins for Firestore and Storage: the gate on N4's migration, the links cleared and file ids derived from them, the
foreign links kept, the tokens stripped under workers/ only, the record written first, restore, a rerun, a conflict."""

import copy
import os
import sys
import urllib.parse

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "scripts", "migrate"))

import download_tokens as dt  # noqa: E402

T = "t1"
DEL = object()
NOW = "2026-12-08T10:00:00.000Z"
W = f"tenants/{T}/workers/"


def URL(path):
    return "https://firebasestorage.googleapis.com/v0/b/b/o/" + urllib.parse.quote(path, safe="") + "?alt=media&token=tok"


class Blob:
    def __init__(self, store, name):
        self.store, self.name = store, name
        f = store[name]
        self.metadata = dict(f.get("meta") or {})
        self.temporary_hold, self.event_based_hold = f.get("hold", False), False

    def patch(self):
        meta = self.store[self.name].setdefault("meta", {})
        for k, v in (self.metadata or {}).items():
            if v is None:
                meta.pop(k, None)
            else:
                meta[k] = v


class Bucket:
    def __init__(self, store):
        self.store = store

    def get_blob(self, name):
        return Blob(self.store, name) if name in self.store else None

    def list_blobs(self, prefix=""):
        return [Blob(self.store, k) for k in sorted(self.store) if k.startswith(prefix)]


class Conflict(Exception):
    pass


class Snap:
    def __init__(self, id, data, update_time):
        self.id, self._d, self.update_time = id, data, update_time

    @property
    def exists(self):
        return self._d is not None

    def to_dict(self):
        return copy.deepcopy(self._d)


class Doc:
    def __init__(self, db, coll, id):
        self.db, self.coll, self.id = db, coll, id

    def get(self):
        return Snap(self.id, self.coll.get(self.id), self.db.times.get((id(self.coll), self.id), 0))

    def set(self, data):
        self.coll[self.id] = copy.deepcopy(data)
        self._bump()

    def _bump(self):
        k = (id(self.coll), self.id)
        self.db.times[k] = self.db.times.get(k, 0) + 1

    def update(self, fields, option=None):
        if self.db.before_update:
            f, self.db.before_update = self.db.before_update, None
            f()
        if option is not None and option != self.db.times.get((id(self.coll), self.id), 0):
            raise Conflict("FailedPrecondition")
        for k, v in fields.items():
            if v is DEL:
                self.coll[self.id].pop(k, None)
            else:
                self.coll[self.id][k] = copy.deepcopy(v)
        self._bump()

    def delete(self):
        self.coll.pop(self.id, None)


class Coll:
    def __init__(self, db, parent, name):
        self.db, self.data = db, parent.setdefault(name, {})

    def stream(self):
        return [Snap(k, self.data[k], 0) for k in list(self.data)]

    def document(self, id):
        return Doc(self.db, self.data, id)


class Db:
    def __init__(self, tenants):
        self.tenants, self.times, self.before_update = tenants, {}, None

    def write_option(self, last_update_time):
        return last_update_time

    def collection(self, name):
        db = self

        class Tenants:
            def stream(self):
                return [type("D", (), {"id": t})() for t in db.tenants]

            def document(self, t):
                return type("R", (), {"collection": lambda _s, n: Coll(db, db.tenants[t], n)})()
        return Tenants()


def world():
    store = {
        W + "w1/form101/1-f101.pdf": {"meta": {dt.TOKENS: "tok-f"}},
        W + "w1/docs/1-visa.pdf": {"meta": {dt.TOKENS: "tok-v"}},
        W + "w1/docs/2-permit.pdf": {"meta": {dt.TOKENS: "tok-p"}},
        W + "w1/pages/1-0-id_front.jpg": {"meta": {}},
        W + "wS/form101/1-signed.pdf": {"meta": {dt.TOKENS: "tok-s"}},
        f"tenants/{T}/clients/c1/documents/hours-signed.pdf": {"meta": {dt.TOKENS: "tok-client"}},
        "archive/Odinson (t1)/x.pdf": {"meta": {dt.TOKENS: "tok-arch"}},
    }
    tenants = {T: {"workers": {
        # a signed worker: docFileId set, its old docUrl to the same file
        "wS": {"signedAt": "x", "docFileId": W + "wS/form101/1-signed.pdf", "docUrl": URL(W + "wS/form101/1-signed.pdf")},
        # documents with links: one with its fileId, one with only its link, one foreign, one gone
        "w1": {"scanPages": [{"fileId": W + "w1/pages/1-0-id_front.jpg"}],
               "docs": [{"id": "d1", "fileId": W + "w1/docs/1-visa.pdf", "url": URL(W + "w1/docs/1-visa.pdf")},
                        {"id": "d2", "url": URL(W + "w1/docs/2-permit.pdf")},
                        {"id": "d3", "url": "https://drive.google.com/file/d/xyz"},
                        {"id": "d4", "url": URL(W + "w1/docs/9-gone.pdf")},
                        {"id": "d5", "url": URL(W + "w2/docs/1-other.pdf")}]},
        # a link with no docFileId, its file there (a signed worker from before the requests)
        "wL": {"signedAt": "y", "docUrl": URL(W + "wS/form101/1-signed.pdf")},
        "wO": {"signed": True, "docUrl": URL(W + "wO/form101/1-old.pdf")},
    }}}
    store[W + "wO/form101/1-old.pdf"] = {"meta": {}}
    return Db(tenants), Bucket(store), tenants, store


def run(db, bucket, mode):
    return dt.migrate(db, bucket, mode, delete_field=DEL, now=NOW, log=lambda *a: None)[T]


def test_dry_run_reports_and_writes_nothing():
    db, b, tenants, store = world()
    before, sbefore = copy.deepcopy(tenants), copy.deepcopy(store)
    r = run(db, b, "dry-run")
    assert tenants[T]["workers"] == before[T]["workers"] and not tenants[T].get("migrations") and store == sbefore
    assert r["docUrlCleared"] == 2 and r["docsUrlCleared"] == 3 and r["fileIdsAdded"] == 2
    assert {x["worker"] for x in r["foreignLink"]} == {"w1", "wL"} and len(r["foreignLink"]) == 3
    assert [x.get("id") for x in r["linkOnly"]] == ["d4"]
    assert r["objects"] == 4 and r["tokensStripped"] == 0


def test_apply_clears_the_links_derives_file_ids_and_strips_the_tokens_under_workers_only():
    db, b, tenants, store = world()
    r = run(db, b, "apply")
    ws = tenants[T]["workers"]
    assert "docUrl" not in ws["wS"] and ws["wS"]["docFileId"] == W + "wS/form101/1-signed.pdf"
    assert "docUrl" not in ws["wO"] and ws["wO"]["docFileId"] == W + "wO/form101/1-old.pdf"  # derived from its link
    docs = {d["id"]: d for d in ws["w1"]["docs"]}
    assert "url" not in docs["d1"] and docs["d2"] == {"id": "d2", "fileId": W + "w1/docs/2-permit.pdf"}
    assert docs["d3"]["url"].startswith("https://drive.google.com") and "url" not in docs["d4"] and "fileId" not in docs["d4"]
    assert docs["d5"]["url"]  # another worker's file: a foreign link, kept for the owner
    assert ws["wL"]["docUrl"]  # a link to another worker's file: kept, listed
    assert all(dt.TOKENS not in f.get("meta", {}) for p, f in store.items() if p.startswith(W))
    assert store[f"tenants/{T}/clients/c1/documents/hours-signed.pdf"]["meta"][dt.TOKENS] == "tok-client"
    assert store["archive/Odinson (t1)/x.pdf"]["meta"][dt.TOKENS] == "tok-arch"
    assert r["tokensStripped"] == 4 and not r["failed"]
    # the records first
    m = tenants[T]["migrations"]
    assert m["downloadTokens_wS"]["docUrl"] == URL(W + "wS/form101/1-signed.pdf")
    assert m["downloadTokens_w1"]["docsUrls"]["d2"] == URL(W + "w1/docs/2-permit.pdf") and m["downloadTokens_w1"]["fileIdsAdded"]["docs"] == ["d2"]
    assert {f["path"]: f["token"] for f in m["downloadTokens_files"]["files"]}[W + "w1/docs/1-visa.pdf"] == "tok-v"


def test_a_rerun_changes_nothing_and_a_stale_save_s_link_is_cleared_again():
    db, b, tenants, store = world()
    run(db, b, "apply")
    snap = copy.deepcopy(tenants)
    r = run(db, b, "apply")
    assert tenants[T]["workers"] == snap[T]["workers"] and r["workers"] == 0 and r["tokensStripped"] == 0
    tenants[T]["workers"]["wS"]["docUrl"] = URL(W + "wS/form101/1-signed.pdf")  # an old device's save
    run(db, b, "apply")
    assert "docUrl" not in tenants[T]["workers"]["wS"]
    assert tenants[T]["migrations"]["downloadTokens_wS"]["docUrl"] == URL(W + "wS/form101/1-signed.pdf")


def test_restore_puts_the_links_and_tokens_back():
    db, b, tenants, store = world()
    before, sbefore = copy.deepcopy(tenants), copy.deepcopy(store)
    run(db, b, "apply")
    r = run(db, b, "restore")
    assert tenants[T]["workers"] == before[T]["workers"] and r["restored"] == 3 and r["tokensRestored"] == 4
    assert store == sbefore
    assert not [k for k in tenants[T].get("migrations", {}) if k.startswith(dt.REC)]


def test_apply_waits_for_n4_s_migration():
    db, b, tenants, store = world()
    tenants[T]["workers"]["wU"] = {"docFileId": W + "wU/form101/1-unsigned.pdf", "scanPages": [{"fileId": W + "wU/pages/1.jpg"}]}
    r = run(db, b, "apply")
    assert r["failed"] and r["failed"][0]["workers"] == ["wU"] and r["tokensStripped"] == 0
    assert tenants[T]["workers"]["wS"].get("docUrl")  # nothing written
    # a worker N4 keeps on purpose (its file holds what is stored nowhere else) does not hold it back
    tenants[T]["workers"]["wU"]["scanPages"] = []
    assert not run(db, b, "apply")["failed"]


def test_a_worker_changed_meanwhile_is_read_again():
    db, b, tenants, store = world()
    ws = tenants[T]["workers"]

    def edit():  # another device saves the worker between the read and the write
        ws["wS"]["phone"] = "050"
        db.times[(id(ws), "wS")] = db.times.get((id(ws), "wS"), 0) + 1
    db.before_update = edit
    r = run(db, b, "apply")
    assert not r["failed"] and "docUrl" not in ws["wS"] and ws["wS"]["phone"] == "050"


def test_the_gate_and_the_url_path():
    assert dt.gate({"a": {"docFileId": "x", "scanPages": [{"fileId": "p"}]}, "b": {"signedAt": "x", "docFileId": "y"}}) == ["a"]
    assert dt.own(T, "w1", W + "w1/docs/x") and not dt.own(T, "w1", W + "w10/docs/x")
