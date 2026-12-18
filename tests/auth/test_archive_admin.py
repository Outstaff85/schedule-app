"""Admin → Archive (functions-auth/archive_admin.py; documents plan N5, owner 2026-12-07; docs/admin.md → Archive pane): the
signed archive is the super-admin's alone — listed, a file opened, a worker's folder zipped, a folder or a firm's deleted
with its holds released and every delete logged in archiveLog; every other role is refused."""

import io
import json
import os
import sys
import zipfile

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "functions-auth"))
sys.path.insert(0, os.path.dirname(__file__))

import archive_admin  # noqa: E402
from test_contracts import Bucket, Db  # noqa: E402

SUPER = {"uid": "u-super", "role": "superadmin"}
AVI = "archive/Firm Gone/Avi Cohen 123456782/"
AVI2 = "archive/Firm Gone/Avi 12/"
AVI3 = "archive/Firm Gone/Avi 123/"
DANA = "archive/Other Ltd/Dana Levi AB1234567/"


def _world(held=True):
    import datetime
    db, b = Db(), Bucket()
    db.collection("users").document("u-super").set({"username": "boss", "fullName": "The Boss"})
    files = {AVI + "Form 101/2026-11-03 f101 Avi abc123.pdf": b"%PDF f101",
             AVI + "Form 101/2026-11-03 f101 Avi abc123.json": b'{"requestId": "abc123"}',
             AVI + "Contracts/2026-11-03 Hourly - Avi abc123.pdf": b"%PDF contract",
             AVI + "Scans/2026-11-03 scans abc123.pdf": b"%PDF scans" * 10,
             AVI2 + "Contracts/x.pdf": b"%PDF 12", AVI3 + "Contracts/y.pdf": b"%PDF 123",
             DANA + "Contracts/z.pdf": b"%PDF dana",
             "archive/Firm Gone/stray.pdf": b"stray"}
    for i, (k, v) in enumerate(files.items()):
        b.store[k] = v
        b.meta[k] = datetime.datetime(2026, 11, 3 + i % 3, 10, 0, tzinfo=datetime.timezone.utc)
        if held:
            b.holds.add(k)
    b.store["tenants/t1/workers/w1/docs/live.pdf"] = b"live"
    return db, b


def run(db, b, body, caller=SUPER):
    return archive_admin.run(db, b, caller, body)


def test_every_other_role_is_refused_whatever_firm_it_names():
    db, b = _world()
    for role in ("tenant_admin", "staff", "hr", "supplier", "client", None):
        for body in ({"action": "list"}, {"action": "file", "path": AVI + "Contracts/2026-11-03 Hourly - Avi abc123.pdf"},
                     {"action": "zip", "firm": "Firm Gone", "worker": "Avi Cohen 123456782"},
                     {"action": "delete", "firm": "Firm Gone", "all": True, "confirm": "delete"}, {"action": "log"}):
            caller = {"uid": "x", "role": role, "tenantId": "t1", "own": True, "asTenantId": "t1"}
            assert run(db, b, dict(body, asTenantId="t1", tenantId="t1"), caller) == {"error": archive_admin.E_NO_RIGHTS, "status": 403}
    assert len([k for k in b.store if k.startswith("archive/")]) == 8 and not [p for p in db.data if p[0] == "archiveLog"]


def test_the_list_groups_firms_and_workers_with_their_numbers_counts_and_holds():
    db, b = _world()
    b.holds.discard(DANA + "Contracts/z.pdf")
    out = run(db, b, {"action": "list"})
    assert out["ok"] and out["files"] == 8 and [f["firm"] for f in out["firms"]] == ["Firm Gone", "Other Ltd"]
    gone = out["firms"][0]
    assert gone["files"] == 7 and gone["stray"] == 1
    by = {w["folder"]: w for w in gone["workers"]}
    avi = by["Avi Cohen 123456782"]
    assert (avi["name"], avi["number"], avi["files"], avi["documents"]) == ("Avi Cohen", "123456782", 4, 3)
    assert avi["bytes"] == sum(len(b.store[k]) for k in b.store if k.startswith(AVI)) and avi["unheld"] == 0
    assert avi["archivedAt"] <= avi["lastAt"] and avi["archivedAt"].startswith("2026-11-0")
    assert (by["Avi 12"]["name"], by["Avi 12"]["number"]) == ("Avi 12", "")  # two digits: no ID number
    dana = out["firms"][1]["workers"][0]
    assert (dana["name"], dana["number"], dana["unheld"]) == ("Dana Levi", "AB1234567", 1)
    assert archive_admin.split_folder("worker w123456") == {"name": "worker w123456", "number": ""}
    assert "tenants/" not in json.dumps(out)


def test_a_folder_s_files_never_take_a_neighbour_whose_name_starts_the_same():
    db, b = _world()
    out = run(db, b, {"action": "files", "firm": "Firm Gone", "worker": "Avi 12"})
    assert [f["path"] for f in out["files"]] == [AVI2 + "Contracts/x.pdf"]
    out = run(db, b, {"action": "files", "firm": "Firm Gone", "worker": "Avi Cohen 123456782"})
    assert [(f["folder"], f["note"], f["held"]) for f in out["files"]] == [
        ("Contracts", False, True), ("Form 101", True, True), ("Form 101", False, True), ("Scans", False, True)]
    assert run(db, b, {"action": "files", "firm": "Firm Gone", "worker": "Nobody"})["error"] == archive_admin.E_NOT_FOUND
    for bad in ("..", "a/b", "", None):
        assert run(db, b, {"action": "files", "firm": "Firm Gone", "worker": bad})["error"] == archive_admin.E_NO_FOLDER


def test_a_file_is_answered_raw_and_only_from_inside_the_archive():
    db, b = _world()
    path = AVI + "Contracts/2026-11-03 Hourly - Avi abc123.pdf"
    out = run(db, b, {"action": "file", "path": path})
    assert out["raw"] == b"%PDF contract" and out["headers"]["Content-Type"] == "application/pdf"
    assert out["headers"]["X-Name"] == "2026-11-03%20Hourly%20-%20Avi%20abc123.pdf" and "X-Name" in out["headers"]["Access-Control-Expose-Headers"]
    assert out["headers"]["Cache-Control"] == "no-store"
    for bad in ("tenants/t1/workers/w1/docs/live.pdf", "archive/Firm Gone/../../tenants/t1/workers/w1/docs/live.pdf",
                "archive/Firm Gone/stray.pdf", "archive//x/y.pdf", ""):
        assert run(db, b, {"action": "file", "path": bad})["error"] == archive_admin.E_PATH, bad
    assert run(db, b, {"action": "file", "path": AVI + "Contracts/missing.pdf"})["error"] == archive_admin.E_FILE_GONE
    # one metadata round trip: get_blob, never exists() then reload()
    calls = []
    orig = type(b.blob("x"))
    real_exists, real_reload = orig.exists, orig.reload
    try:
        orig.exists = lambda self: calls.append("exists") or real_exists(self)
        orig.reload = lambda self: calls.append("reload") or real_reload(self)
        assert run(db, b, {"action": "file", "path": path})["raw"] == b"%PDF contract" and calls == []
    finally:
        orig.exists, orig.reload = real_exists, real_reload


def test_a_worker_s_folder_is_one_zip_and_a_folder_over_the_cap_is_refused_before_any_read(monkeypatch):
    db, b = _world()
    out = run(db, b, {"action": "zip", "firm": "Firm Gone", "worker": "Avi Cohen 123456782"})
    z = zipfile.ZipFile(io.BytesIO(out["raw"]))
    assert sorted(z.namelist()) == sorted(k[len(AVI):] for k in b.store if k.startswith(AVI))
    for n in z.namelist():
        assert z.read(n) == b.store[AVI + n]
    assert out["headers"]["Content-Type"] == "application/zip" and out["headers"]["X-Files"] == "4"
    assert out["headers"]["X-Name"] == "Avi%20Cohen%20123456782.zip" and "attachment" in out["headers"]["Content-Disposition"]
    # a PDF or a picture is stored as it is (already compressed), anything else deflated
    for i in z.infolist():
        want = zipfile.ZIP_STORED if i.filename.lower().endswith((".pdf", ".jpg", ".jpeg", ".png")) else zipfile.ZIP_DEFLATED
        assert i.compress_type == want, i.filename
    assert {i.compress_type for i in z.infolist()} == {zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED}
    monkeypatch.setattr(archive_admin, "ZIP_MAX", 50)
    read = []
    real = b.blob
    monkeypatch.setattr(type(real("x")), "download_as_bytes", lambda self: read.append(self.path) or self.store[self.path])
    out = run(db, b, {"action": "zip", "firm": "Firm Gone", "worker": "Avi Cohen 123456782"})
    assert out["error"] == archive_admin.E_ZIP_TOO_BIG and out["status"] == 413 and out["limit"] == 50 and out["bytes"] > 50
    assert read == []


def test_a_delete_needs_its_confirm_releases_the_holds_deletes_and_is_logged():
    db, b = _world()
    body = {"action": "delete", "firm": "Firm Gone", "workers": ["Avi Cohen 123456782"]}
    assert run(db, b, body) == {"error": archive_admin.E_CONFIRM}
    assert len([k for k in b.store if k.startswith(AVI)]) == 4
    # a plain delete of a held object is refused, as GCS does
    try:
        b.blob(AVI + "Contracts/2026-11-03 Hourly - Avi abc123.pdf").delete()
        assert False, "held"
    except Exception as e:
        assert "403" in str(e)
    sizes = {k[len(AVI):]: len(v) for k, v in b.store.items() if k.startswith(AVI)}
    out = run(db, b, dict(body, confirm="delete"))
    assert out == {"ok": True, "deleted": 4, "bytes": sum(sizes.values()), "failed": [], "left": 0}
    assert not [k for k in b.store if k.startswith(AVI)] and not [h for h in b.holds if h.startswith(AVI)]
    assert b.store[AVI2 + "Contracts/x.pdf"] and b.store[DANA + "Contracts/z.pdf"] and b.store["tenants/t1/workers/w1/docs/live.pdf"]
    (row,) = [d for p, d in db.data.items() if p[0] == "archiveLog"]
    assert (row["by"], row["byName"], row["firm"], row["worker"], row["scope"], row["status"]) == (
        "u-super", "The Boss", "Firm Gone", "Avi Cohen 123456782", "worker", "done")
    assert {f["path"]: f["size"] for f in row["files"]} == sizes and row["count"] == 4 and row["bytes"] == sum(sizes.values())
    assert row["deleted"] == 4 and row["deletedBytes"] == row["bytes"] and row["failed"] == [] and row["at"].endswith("Z")


def test_a_firm_s_whole_archive_is_deleted_with_a_row_per_worker():
    db, b = _world()
    out = run(db, b, {"action": "delete", "firm": "Firm Gone", "all": True, "confirm": "delete"})
    assert out["ok"] and out["deleted"] == 7
    assert not [k for k in b.store if k.startswith("archive/Firm Gone/")] and b.store[DANA + "Contracts/z.pdf"]
    rows = sorted((d["worker"], d["scope"], d["count"]) for p, d in db.data.items() if p[0] == "archiveLog")
    assert rows == [("", "firm", 1), ("Avi 12", "firm", 1), ("Avi 123", "firm", 1), ("Avi Cohen 123456782", "firm", 4)]


def test_a_delete_that_fails_halfway_is_logged_partial_keeps_the_rest_and_a_rerun_finishes():
    db, b = _world()
    bad = AVI + "Scans/2026-11-03 scans abc123.pdf"
    b.fail_patch = lambda path: path == bad
    body = {"action": "delete", "firm": "Firm Gone", "worker": "Avi Cohen 123456782", "confirm": "delete"}
    out = run(db, b, body)
    assert out["deleted"] == 3 and out["failed"] == [bad] and bad in b.store and bad in b.holds
    (row,) = [d for p, d in db.data.items() if p[0] == "archiveLog"]
    assert row["status"] == "partial" and row["failed"] == [bad] and "no storage" in row["error"]
    b.fail_patch = None
    out = run(db, b, body)
    assert out["deleted"] == 1 and not [k for k in b.store if k.startswith(AVI)]
    assert sorted(d["status"] for p, d in db.data.items() if p[0] == "archiveLog") == ["done", "partial"]


def test_an_unheld_object_is_deleted_too_and_the_log_reads_newest_first():
    db, b = _world(held=False)
    run(db, b, {"action": "delete", "firm": "Other Ltd", "worker": "Dana Levi AB1234567", "confirm": "delete"})
    run(db, b, {"action": "delete", "firm": "Firm Gone", "worker": "Avi 12", "confirm": "delete"})
    for p, d in db.data.items():
        if p[0] == "archiveLog" and d["worker"] == "Avi 12":
            d["at"] = "2099-01-01T00:00:00.000Z"
    rows = run(db, b, {"action": "log"})["rows"]
    assert [r["worker"] for r in rows] == ["Avi 12", "Dana Levi AB1234567"] and all(r["id"] for r in rows)
    # the newest `limit` rows read, never the whole log
    db.streams.clear()
    assert [r["worker"] for r in run(db, b, {"action": "log", "limit": 1})["rows"]] == ["Avi 12"]
    assert [x[:3] for x in db.streams if x[0] == "archiveLog"] == [("archiveLog", (), 1)]
    assert run(db, b, {"action": "delete", "firm": "Firm Gone", "worker": "Avi 12", "confirm": "delete"})["error"] == archive_admin.E_NOT_FOUND
    assert run(db, b, {"action": "what"}) == {"error": archive_admin.E_UNKNOWN}


def test_firms_are_named_from_their_frozen_folder_and_a_folder_from_before_is_legacy():
    db, b = _world()
    b.store["archive/Odinson (t1)/Avi Cohen 123456782/Contracts/a.pdf"] = b"%PDF"
    db.collection("archiveFirms").document("t1").set({"folder": "Odinson (t1)", "tenantId": "t1", "name": "Odinson"})
    out = run(db, b, {"action": "list"})
    by = {f["firm"]: f for f in out["firms"]}
    assert (by["Odinson (t1)"]["name"], by["Odinson (t1)"]["tenantId"], by["Odinson (t1)"]["legacy"]) == ("Odinson", "t1", False)
    assert (by["Firm Gone"]["name"], by["Firm Gone"]["tenantId"], by["Firm Gone"]["legacy"]) == ("Firm Gone", "", True)


def test_a_delete_that_fails_after_its_hold_was_released_puts_the_hold_back():
    db, b = _world()
    bad = AVI + "Contracts/2026-11-03 Hourly - Avi abc123.pdf"
    b.fail_delete = lambda path: path == bad
    out = run(db, b, {"action": "delete", "firm": "Firm Gone", "worker": "Avi Cohen 123456782", "confirm": "delete"})
    assert out["deleted"] == 3 and out["failed"] == [bad] and out["left"] == 0
    assert bad in b.store and bad in b.holds  # still protected: no ordinary delete removes it
    try:
        b.fail_delete = None
        b.blob(bad).delete()
        assert False, "held"
    except Exception as e:
        assert "403" in str(e)
    (row,) = [d for p, d in db.data.items() if p[0] == "archiveLog"]
    assert row["status"] == "partial" and row["failed"] == [bad] and row["unheld"] == [] and "503" in row["error"]


def test_a_large_delete_stops_at_its_time_budget_between_objects_and_the_next_call_finishes(monkeypatch):
    db, b = _world()

    class Clock:
        t = 0.0

        @classmethod
        def monotonic(cls):
            cls.t += 1.0
            return cls.t

    monkeypatch.setattr(archive_admin, "time", Clock)
    monkeypatch.setattr(archive_admin, "DELETE_BUDGET_S", 3.5)  # the clock moves one second a look: two objects fit
    body = {"action": "delete", "firm": "Firm Gone", "all": True, "confirm": "delete"}
    out = run(db, b, body)
    assert out["ok"] and out["deleted"] >= 1 and out["left"] == 7 - out["deleted"] and out["failed"] == []
    assert not [k for k in b.store if k.startswith("archive/Firm Gone/") and k not in b.holds]  # what is left stays held
    rows = [d for p, d in db.data.items() if p[0] == "archiveLog"]
    assert rows and all(r["status"] in ("done", "partial") for r in rows)  # never left "deleting"
    assert any(r["status"] == "partial" and r["left"] > 0 for r in rows)
    total = out["deleted"]
    for _ in range(20):
        if not [k for k in b.store if k.startswith("archive/Firm Gone/")]:
            break
        Clock.t = 0.0
        out = run(db, b, body)
        total += out["deleted"]
    assert total == 7 and not [k for k in b.store if k.startswith("archive/Firm Gone/")] and b.store[DANA + "Contracts/z.pdf"]
