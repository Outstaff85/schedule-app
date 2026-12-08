"""The leftovers' cleanup (scripts/migrate/leftovers.py, docs/documents-plan.md → N6), on in-memory stand-ins for
Firestore and Storage: what a record keeps, each reason a file is listed for, what is kept on purpose, and that apply
deletes exactly the dry-run's list."""

import datetime
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "scripts", "migrate"))
sys.path.insert(0, os.path.dirname(__file__))

import leftovers as lo  # noqa: E402
from test_contracts import Db  # noqa: E402

T = "t1"
NOW = datetime.datetime(2026, 12, 8, 12, 0, tzinfo=datetime.timezone.utc)
OLD = NOW - datetime.timedelta(days=30)
W = f"tenants/{T}/workers/"


class Blob:
    def __init__(self, bucket, name):
        self.bucket, self.name = bucket, name
        f = bucket.files[name]
        self.size, self.updated, self.generation = len(f["data"]), f["updated"], f["gen"]
        self.time_created = f.get("created") or f["updated"]
        self.temporary_hold, self.event_based_hold = f.get("hold", False), f.get("ehold", False)

    def delete(self, if_generation_match=None):
        f = self.bucket.files.get(self.name)
        if f is None:
            raise FileNotFoundError(self.name)
        if f.get("hold") or f.get("ehold"):
            raise PermissionError("403 held " + self.name)
        if if_generation_match is not None and f["gen"] != if_generation_match:
            raise RuntimeError("412 conditionNotMet " + self.name)
        if self.bucket.fail and self.name in self.bucket.fail:
            raise ConnectionError("503")
        del self.bucket.files[self.name]
        self.bucket.deleted.append(self.name)


class Bucket:
    def __init__(self):
        self.files, self.deleted, self.fail = {}, [], set()

    def put(self, name, data=b"x", updated=OLD, hold=False, ehold=False, gen=1, created=None):
        self.files[name] = {"data": data, "updated": updated, "hold": hold, "ehold": ehold, "gen": gen, "created": created}

    def list_blobs(self, prefix=""):
        return [Blob(self, k) for k in sorted(self.files) if k.startswith(prefix)]

    def get_blob(self, name):
        return Blob(self, name) if name in self.files else None

    # nothing else: the dry-run's read-only wrapper must never reach a write
    def blob(self, name):
        raise AssertionError("no blob() in this script")


def URL(path):
    import urllib.parse
    return "https://firebasestorage.googleapis.com/v0/b/b/o/" + urllib.parse.quote(path, safe="") + "?alt=media&token=abc"


def world():
    db, b = Db(), Bucket()
    db.collection("tenants").document(T).set({"companyName": "Odinson"})
    db.collection("tenants").document("t2").set({"companyName": "Two"})
    wc = db.collection("tenants").document(T).collection("workers")
    # a live unsigned worker with every reference field
    wc.document("w1").set({"name": "Avi", "scanPages": [{"fileId": W + "w1/pages/1-0-id_front.jpg"}], "sigFileId": W + "w1/signature/1-signature.png",
                           "assetsFileId": W + "w1/assets/1-x_assets.json", "docFileId": W + "w1/form101/1-f101.pdf",
                           "docUrl": URL(W + "w1/form101/0-older.pdf"),
                           "docs": [{"id": "d1", "fileId": W + "w1/docs/1-visa.pdf"}, {"id": "d2", "url": URL(W + "w1/docs/0-permit.pdf")},
                                    {"id": "d3", "url": "https://drive.google.com/file/d/xyz"}]})
    for p in ("pages/1-0-id_front.jpg", "signature/1-signature.png", "assets/1-x_assets.json", "form101/1-f101.pdf", "form101/0-older.pdf",
              "docs/1-visa.pdf", "docs/0-permit.pdf"):
        b.put(W + "w1/" + p)
    # leftovers of w1: an old page, an old signature, an old Form 101 (no signing history), a loose file
    b.put(W + "w1/pages/0-0-id_front.jpg", b"old page")
    b.put(W + "w1/signature/0-signature.png", b"sig")
    b.put(W + "w1/form101/0-unref.pdf", b"%PDF unref")
    b.put(W + "w1/loose.bin", b"?")
    # a signed worker: an unreferenced Form 101 may be an earlier signed copy
    wc.document("wS").set({"name": "Signed", "signedAt": "2026-01-01", "docFileId": W + "wS/form101/2-signed.pdf"})
    b.put(W + "wS/form101/2-signed.pdf")
    b.put(W + "wS/form101/1-earlier.pdf")
    b.put(W + "wS/docs/1-earlier-contract.pdf")
    b.put(W + "wS/pages/0-old.jpg")
    # a gone worker: its pages go, its documents only with the flag
    for p in ("pages/1.jpg", "assets/1.json", "form101/1.pdf", "docs/1.pdf", "signature/1.png"):
        b.put(W + "wGone/" + p)
    # signing requests
    rc = db.collection("tenants").document(T).collection("signRequests")
    rc.document("rSent").set({"workerId": "w1", "status": "sent", "templatePath": W + "w1/sign/rSent/contract-template.pdf",
                              "seal": {"stamp": f"tenants/{T}/firmSeal/frozen/workers/w1/sign/rSent/stamp.png"}})
    rc.document("rRep").set({"workerId": "w1", "status": "replaced", "templatePath": W + "w1/sign/rRep/contract-template.pdf",
                             "seal": {"stamp": f"tenants/{T}/firmSeal/frozen/workers/w1/sign/rRep/stamp.png"}})
    rc.document("rWd").set({"workerId": "w1", "status": "withdrawn", "templatePath": W + "w1/sign/rWd/contract-template.pdf"})
    rc.document("rWdSig").set({"workerId": "wGone", "status": "withdrawn", "sigPath": W + "wGone/signature/2-sig.png",
                               "templatePath": W + "wGone/sign/rWdSig/contract-template.pdf",
                               "parts": {"form101": {"path": W + "wGone/form101/2-signed.pdf"}}})
    rc.document("rSigned").set({"workerId": "wGone", "status": "signed", "parts": {"contract": {"path": W + "wGone/docs/2-signed.pdf"}}})
    for p in ("w1/sign/rSent/contract-template.pdf", "w1/sign/rRep/contract-template.pdf", "w1/sign/rWd/contract-template.pdf",
              "w1/sign/rNone/contract-template.pdf", "wGone/signature/2-sig.png", "wGone/sign/rWdSig/contract-template.pdf",
              "wGone/form101/2-signed.pdf", "wGone/docs/2-signed.pdf"):
        b.put(W + p)
    for rid in ("rSent", "rRep"):
        b.put(f"tenants/{T}/firmSeal/frozen/workers/w1/sign/{rid}/stamp.png")
    # migration records keep their files
    db.collection("tenants").document(T).collection("migrations").document("unsignedDoc_w9").set({"docFileId": W + "w9/form101/1-kept.pdf"})
    b.put(W + "w9/form101/1-kept.pdf")
    # moves into the firm: a done one (staged pages go, its seal stays), declined, asked, asked past its date, signing
    tr = db.collection("transferRequests")
    S = f"tenants/{T}/firmSeal/frozen/transfers/"
    def move(rid, status, **kw):
        tr.document(rid).set(dict({"fromTenant": "t2", "toTenant": T, "status": status, "expiresAt": "2026-12-20T00:00:00.000Z",
                                   "seal": {"stamp": S + rid + "/stamp.png", "signature": None},
                                   "atAsk": {"pages": [{"fileId": S + rid + "/pages/1.jpg", "sha256": "h"}]}}, **kw))
        b.put(S + rid + "/stamp.png")
        b.put(S + rid + "/pages/1.jpg")
    move("mDone", "done", newWorkerId="wX", frozen={"pages": [{"fileId": S + "mDone/pages/1.jpg", "sha256": "h"}]})
    move("mDecl", "declined")
    move("mAsk", "asked")
    move("mOld", "asked", expiresAt="2026-11-01T00:00:00.000Z")
    move("mSign", "signing", newWorkerId="wNew", sigPath=W + "wNew/signature/9-sig.png")
    b.put(W + "wNew/signature/9-sig.png")
    move("mPend", "declined", discardPending=[W + "wNew2/form101/9.pdf"])
    b.put(W + "wNew2/form101/9.pdf")
    # never looked at
    for p in ("archive/Odinson/Avi 1/Form 101/x.pdf", "archive/Odinson Ltd/legacy.pdf", f"tenants/{T}/clients/c1/documents/x.pdf",
              f"tenants/{T}/contracts/tp/v1.pdf", f"tenants/{T}/firmSeal/current/stamp.png", f"tenants/{T}/firmSeal/frozen/clients/c1/x.png"):
        b.put(p)
    return db, b


def dry(db, b, **kw):
    lines = []
    code = lo.run(db, b, "dry-run", now=NOW, log=lambda *a: lines.append(" ".join(str(x) for x in a)), **kw)
    built = lo.build(lo.ReadOnlyDb(db), lo.ReadOnlyBucket(b), kw.get("tenants"), NOW, kw.get("gone_docs", False))
    plan = next(x.split()[1] for x in lines if x.startswith("PLAN "))
    return code, built, plan, lines


def reasons(built, t=T):
    d, k = built[t]
    return {r["path"]: r["reason"] for r in d}, {r["path"]: r["reason"] for r in k}


def test_every_reference_keeps_its_file_a_link_s_path_included():
    db, b = world()
    _, built, _, _ = dry(db, b)
    dele, kept = reasons(built)
    listed = set(dele) | set(kept)
    for p in ("w1/pages/1-0-id_front.jpg", "w1/signature/1-signature.png", "w1/assets/1-x_assets.json", "w1/form101/1-f101.pdf",
              "w1/form101/0-older.pdf", "w1/docs/1-visa.pdf", "w1/docs/0-permit.pdf", "w1/sign/rSent/contract-template.pdf",
              "w9/form101/1-kept.pdf", "wGone/form101/2-signed.pdf", "wGone/docs/2-signed.pdf", "wGone/signature/2-sig.png",
              "wGone/sign/rWdSig/contract-template.pdf", "wNew/signature/9-sig.png", "wS/form101/2-signed.pdf"):
        assert W + p not in listed, p
    S = f"tenants/{T}/firmSeal/frozen/"
    for p in ("workers/w1/sign/rSent/stamp.png", "transfers/mDone/stamp.png", "transfers/mAsk/stamp.png", "transfers/mAsk/pages/1.jpg",
              "transfers/mSign/pages/1.jpg"):
        assert S + p not in listed, p


def test_each_deletable_reason_with_its_size():
    db, b = world()
    _, built, _, _ = dry(db, b)
    dele, _ = reasons(built)
    S = f"tenants/{T}/firmSeal/frozen/"
    assert dele[W + "w1/pages/0-0-id_front.jpg"] == "unreferenced"
    assert dele[W + "w1/signature/0-signature.png"] == "unreferenced"
    assert dele[W + "w1/form101/0-unref.pdf"] == "unreferenced"
    assert dele[W + "w1/loose.bin"] == "unreferenced"
    assert dele[W + "wS/pages/0-old.jpg"] == "unreferenced"
    assert dele[W + "wGone/pages/1.jpg"] == dele[W + "wGone/assets/1.json"] == "workerGone"
    assert dele[W + "w1/sign/rRep/contract-template.pdf"] == dele[S + "workers/w1/sign/rRep/stamp.png"] == "sendCopyReplaced"
    assert dele[W + "w1/sign/rWd/contract-template.pdf"] == "sendCopyWithdrawn"
    assert dele[W + "w1/sign/rNone/contract-template.pdf"] == "sendCopyUnknown"
    assert dele[S + "transfers/mDone/pages/1.jpg"] == "moveStaged:done"
    assert dele[S + "transfers/mDecl/pages/1.jpg"] == "moveStaged:declined" and dele[S + "transfers/mDecl/stamp.png"] == "moveSeal:declined"
    assert dele[S + "transfers/mOld/pages/1.jpg"] == dele[S + "transfers/mOld/stamp.png"] == "askedExpired"
    sizes = {r["path"]: r["size"] for r in built[T][0]}
    assert sizes[W + "w1/form101/0-unref.pdf"] == len(b"%PDF unref") and all(r["updated"] for r in built[T][0])


def test_kept_on_purpose_and_the_flag_for_a_gone_worker_s_documents():
    db, b = world()
    b.put(W + "w1/pages/2-new.jpg", updated=NOW - datetime.timedelta(days=1))
    b.put(W + "w1/pages/0-held.jpg", hold=True)
    b.put(W + "w1/pages/0-eheld.jpg", ehold=True)
    _, built, _, _ = dry(db, b)
    dele, kept = reasons(built)
    assert kept[W + "w1/pages/2-new.jpg"] == "recent"
    assert kept[W + "w1/pages/0-held.jpg"] == kept[W + "w1/pages/0-eheld.jpg"] == "held"
    assert kept[W + "wS/form101/1-earlier.pdf"] == kept[W + "wS/docs/1-earlier-contract.pdf"] == "mayBeSigned"
    for p in ("form101/1.pdf", "docs/1.pdf", "signature/1.png"):
        assert kept[W + "wGone/" + p] == "goneDocuments"
    assert kept[W + "wNew2/form101/9.pdf"] == "transferPending"
    _, built, _, _ = dry(db, b, gone_docs=True)
    dele, kept = reasons(built)
    for p in ("form101/1.pdf", "docs/1.pdf", "signature/1.png"):
        assert dele[W + "wGone/" + p] == "workerGone"
    assert W + "wGone/form101/2-signed.pdf" not in dele  # a signed request's part: never


def test_a_withdrawn_send_that_was_signed_is_kept_whole():
    db, b = world()
    _, built, _, _ = dry(db, b)
    dele, kept = reasons(built)
    assert W + "wGone/sign/rWdSig/contract-template.pdf" not in dele and W + "wGone/signature/2-sig.png" not in dele


def test_a_signed_worker_s_live_files_signed_by_a_move_count_as_history():
    db, b = world()
    db.collection("tenants").document(T).collection("workers").document("wM").set({"name": "Moved"})
    db.collection("transferRequests").document("mDone2").set({"toTenant": T, "fromTenant": "t2", "status": "done", "newWorkerId": "wM"})
    b.put(W + "wM/docs/0-old.pdf")
    _, built, _, _ = dry(db, b)
    assert reasons(built)[1][W + "wM/docs/0-old.pdf"] == "mayBeSigned"


def test_nothing_outside_the_three_areas_is_listed():
    db, b = world()
    _, built, _, _ = dry(db, b)
    for rows in built[T]:
        for r in rows:
            assert r["path"].startswith((W, f"tenants/{T}/firmSeal/frozen/workers/", f"tenants/{T}/firmSeal/frozen/transfers/")), r
    assert not any("archive/" in r["path"] or "/clients/" in r["path"] or "/contracts/" in r["path"] or "/current/" in r["path"]
                   for t in built for rows in built[t] for r in rows)


def test_the_dry_run_writes_and_deletes_nothing():
    db, b = world()
    before_db, before_files = repr(sorted(db.data.items(), key=str)), dict(b.files)
    code, _, _, lines = dry(db, b)
    assert code == 0 and b.deleted == [] and dict(b.files) == before_files and repr(sorted(db.data.items(), key=str)) == before_db
    assert any(x.startswith("TOTAL dry-run") for x in lines)
    src = open(lo.__file__, encoding="utf-8").read()
    ro = src[src.index("class ReadOnlyBucket"):src.index("def report(")]
    assert ".delete(" not in ro and "patch" not in ro.split('"""')[2] and "upload" not in ro.split('"""')[2]


def test_apply_deletes_exactly_the_dry_run_s_list():
    db, b = world()
    _, built, plan, _ = dry(db, b)
    want = sorted(r["path"] for r in built[T][0])
    assert lo.run(db, b, "apply", plan=plan, now=NOW, log=lambda *a: None) == 0
    assert sorted(b.deleted) == want
    assert db.data[("transferRequests", "mOld")]["status"] == "expired"  # moved first, as transfer.current does
    # nothing referenced went; a second dry-run finds nothing more to delete
    _, again, _, _ = dry(db, b)
    assert again[T][0] == []


def test_apply_refuses_another_plan():
    db, b = world()
    assert lo.run(db, b, "apply", plan="0" * 64, now=NOW, log=lambda *a: None) == 2
    assert lo.run(db, b, "apply", plan=None, now=NOW, log=lambda *a: None) == 2
    assert b.deleted == []


def test_a_file_written_again_or_held_or_referenced_since_the_list_is_skipped():
    db, b = world()
    built = lo.build(lo.ReadOnlyDb(db), lo.ReadOnlyBucket(b), None, NOW)
    b.files[W + "w1/pages/0-0-id_front.jpg"]["gen"] = 2                     # written again since
    b.files[W + "w1/signature/0-signature.png"]["hold"] = True               # held since
    db.data[("tenants", T, "workers", "w1")]["extra"] = W + "w1/loose.bin"   # referenced since
    out = []
    rep = lo.apply(db, b, built, NOW, log=lambda *a: out.append(a))
    assert W + "w1/pages/0-0-id_front.jpg" in b.files and [f["path"] for f in rep["failed"]] == [W + "w1/pages/0-0-id_front.jpg"]
    assert rep["skippedHeld"] == [W + "w1/signature/0-signature.png"] and W + "w1/signature/0-signature.png" in b.files
    assert rep["skippedChanged"] == [W + "w1/loose.bin"] and W + "w1/loose.bin" in b.files


def test_an_expired_move_answered_meanwhile_keeps_its_files():
    db, b = world()
    built = lo.build(lo.ReadOnlyDb(db), lo.ReadOnlyBucket(b), None, NOW)
    db.data[("transferRequests", "mOld")]["status"] = "signing"
    rep = lo.apply(db, b, built, NOW, log=lambda *a: None)
    S = f"tenants/{T}/firmSeal/frozen/transfers/mOld/"
    assert S + "pages/1.jpg" in b.files and S + "stamp.png" in b.files
    assert sorted(rep["skippedMoved"]) == [S + "pages/1.jpg", S + "stamp.png"]
    assert db.data[("transferRequests", "mOld")]["status"] == "signing"


def test_one_firm_only():
    db, b = world()
    b.put("tenants/t2/workers/x/pages/1.jpg")
    _, built, _, _ = dry(db, b, tenants=["t2"])
    assert list(built) == ["t2"] and [r["path"] for r in built["t2"][0]] == ["tenants/t2/workers/x/pages/1.jpg"]


def test_a_url_is_read_back_to_its_path():
    assert lo.url_path(URL("tenants/t1/workers/w1/docs/1 a.pdf")) == "tenants/t1/workers/w1/docs/1 a.pdf"
    assert lo.url_path("https://drive.google.com/file/d/xyz") is None
    assert lo.url_path("tenants/t1/x") is None


def test_recent_is_by_creation_so_a_token_strip_just_before_does_not_keep_everything():
    db, b = world()
    patched = NOW - datetime.timedelta(hours=1)  # download_tokens' metadata patch moved `updated`, not the creation time
    b.put(W + "w1/pages/0-0-id_front.jpg", b"old page", updated=patched, created=OLD)
    b.put(W + "w1/pages/3-new.jpg", updated=patched, created=patched)
    _, built, _, _ = dry(db, b)
    dele, kept = reasons(built)
    assert dele[W + "w1/pages/0-0-id_front.jpg"] == "unreferenced" and kept[W + "w1/pages/3-new.jpg"] == "recent"


def test_a_done_move_s_staged_old_sidecar_stays_until_the_new_worker_has_its_own():
    db, b = world()
    S = f"tenants/{T}/firmSeal/frozen/transfers/"
    side = S + "mSide/pages/w1_assets.json"
    db.collection("transferRequests").document("mSide").set({
        "fromTenant": "t2", "toTenant": T, "status": "done", "newWorkerId": "wM", "atAsk": {"pages": [{"sidecar": side, "sha256": "h"}]},
        "frozen": {"pages": [{"sidecar": side, "sha256": "h"}]}})
    b.put(side)
    wm = db.collection("tenants").document(T).collection("workers").document("wM")
    wm.set({"name": "Moved before the copy took sidecars", "scanPages": []})
    _, built, _, _ = dry(db, b)
    dele, kept = reasons(built)
    assert side not in dele and side not in kept  # the new firm's only copy: kept as referenced
    wm.set({"name": "Moved", "scanPages": [], "assetsFileId": W + "wM/assets/w1_assets.json"})
    b.put(W + "wM/assets/w1_assets.json")
    _, built, _, _ = dry(db, b)
    dele, _ = reasons(built)
    assert dele[side] == "moveStaged:done" and W + "wM/assets/w1_assets.json" not in dele
