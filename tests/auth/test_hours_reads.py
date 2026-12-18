"""What the hours review reads (functions-auth/hours.py), on a stand-in store (fake_firestore.py, no emulator): an
approve, dispute or fix checks only the workers it names — a client's are those with a punch at its site within the
month and a day either side (one punch read each, the same without the (clientId, workerId, ts) index and for a whole
month's approve), a supplier's its own, an HR's its own or all —, the caller's and the owner's names in one batch,
a signature with no scan of the scope; a load reads the owner once, only the fields it hands out, a moved worker's
name in one batch; list reads every HR's ownOnly in one batch."""

import os
import sys
from datetime import datetime, timezone

import pytest

HERE = os.path.dirname(__file__)
sys.path.insert(0, os.path.join(HERE, "..", "..", "functions-auth"))
sys.path.insert(0, HERE)

import hours  # noqa: E402
from fake_firestore import FakeDb  # noqa: E402

T = "t1"
ALL = {"hours", "approveHours", "disputeHours", "fixHours", "schedule", "export"}
CL = {"uid": "u-cl", "role": "client", "tenantId": T, "clientId": "c1", "rights": ALL}
SUP = {"uid": "u-sup", "role": "supplier", "tenantId": T, "supplierId": "s1", "rights": ALL}
HR = {"uid": "u-hr", "role": "hr", "tenantId": T, "own": True, "rights": ALL}
OWNER = {"uid": "u-own", "role": "tenant_admin", "tenantId": T}


def at(s):
    return datetime.fromisoformat(s).replace(tzinfo=timezone.utc)


@pytest.fixture(autouse=True)
def plain_update(monkeypatch):
    """_update_days without a transaction (the stand-in has none): read, mutate, write back."""
    def run(db, ref, kind, owner, name, month, mutate):
        s = ref.get()
        days = ((s.to_dict() or {}).get("days") or {}) if s.exists else {}
        mutate(days)
        ref.set({"kind": kind, "ownerId": owner, "ownerName": name, "month": month, "days": days}, merge=True)
        return days
    monkeypatch.setattr(hours, "_update_days", run)


def seed(db):
    for uid, name in (("u-cl", "Site boss"), ("u-sup", "Agency boss"), ("u-hr", "Hr One"), ("u-hr2", "Hr Two"), ("u-own", "Owner")):
        db.put(f"users/{uid}", {"username": uid, "fullName": name})
    db.put("users/u-hr2", {"username": "u-hr2", "ownOnly": False})
    db.put(f"tenants/{T}/clients/c1", {"name": "Site A", "object": "Gate", "billRate": 90})
    db.put(f"tenants/{T}/suppliers/s1", {"name": "Agency"})
    db.put(f"tenants/{T}/workers/w1", {"name": "Avi", "clientIds": ["c1"], "supplierId": "s1", "hrId": "u-hr", "hourlyRate": 50,
                                       "token": "tok", "phone": "0501", "schedule": [], "docs": [{"fileId": "f"}]})
    db.put(f"tenants/{T}/workers/w2", {"name": "Dana", "clientIds": [], "supplierId": "s2", "hrId": "u-hr2"})
    db.put(f"tenants/{T}/workers/w3", {"name": "Moved", "clientIds": ["c9"], "supplierId": "s2"})
    db.put(f"tenants/{T}/workers/w4", {"name": "Long ago", "clientIds": ["c1"]})
    P = lambda pid, **d: db.put(f"tenants/{T}/punches/{pid}", dict({"id": pid, "type": "in", "time": "08:00", "dist": 4, "notes": "n"}, **d))
    P("a1", workerId="w1", clientId="c1", hrId="u-hr", ts=at("2026-10-05T05:00:00"), workerName="Avi")
    P("a2", workerId="w1", clientId="c1", hrId="u-hr", ts=at("2026-10-05T14:00:00"), type="out", time="17:00", workerName="Avi")
    P("b1", workerId="w2", clientId="c2", hrId="u-hr2", ts=at("2026-10-06T06:00:00"), workerName="Dana")
    # w3 worked at c1 on the evening of September 30th (within the month's day of margin), then moved
    P("m1", workerId="w3", clientId="c1", ts=at("2026-09-30T10:00:00"), workerName="Moved (punch)")
    # w4's punch at c1 is two days before the month: outside it
    P("o1", workerId="w4", clientId="c1", ts=at("2026-09-28T10:00:00"), workerName="Long ago")
    return db


def call(db, caller, **body):
    return hours.hours_action(db, caller, body)


LINES = ["w1|2026-10-05|08:00|17:00", "w2|2026-10-06|09:00|", "w3|2026-10-01|13:00|", "w4|2026-10-02|08:00|",
         "w1|2026-11-01|08:00|09:00", "bad", "a/b|2026-10-03||", "__x__|2026-10-03||"]


@pytest.mark.parametrize("caller,ok", [(CL, {"w1", "w3"}), (SUP, {"w1"}), (HR, {"w1"}), (dict(HR, own=False), {"w1", "w2", "w3", "w4"})])
def test_approve_takes_only_the_scopes_workers(caller, ok):
    db = seed(FakeDb())
    r = call(db, caller, action="approve", month="2026-10", lines=LINES)
    assert {k.split("|")[0] for k in r["days"]} == ok
    by = {"client": "Site boss", "supplier": "Agency boss", "hr": "Hr One"}[hours.scope_of(caller)[0]]
    assert all(e["byName"] == by for e in r["days"].values())


@pytest.mark.parametrize("missing", [(), [("clientId", "workerId", "ts")]])
def test_a_clients_check_reads_one_punch_per_named_worker(missing):
    db = seed(FakeDb(missing=missing))
    db.log.clear()
    r = call(db, CL, action="approve", month="2026-10", lines=LINES)
    assert {k.split("|")[0] for k in r["days"]} == {"w1", "w3"}
    pq = [x for x in db.reads("stream") if x[1].endswith("/punches")]
    if not missing:
        assert len(pq) == 4 and all(x[4] == 1 and x[2][0] == ("clientId", "==", "c1") for x in pq)  # w1..w4, one punch each
    else:  # the index still building: each worker's own window, its site checked here
        assert all(x[2][0][0] == "workerId" and x[3] == ("clientId",) for x in pq)
    assert not [x for x in db.reads("stream") if x[1].endswith("/workers")]
    assert len(db.reads("get_all")) == 1  # the caller's and the owner's names


def test_a_clients_whole_month_reads_the_sites_month_once():
    db = seed(FakeDb())
    many = LINES + [f"g{i}|2026-10-03|08:00|" for i in range(hours.CLIENT_CHECK_MAX)]
    db.log.clear()
    r = call(db, CL, action="approve", month="2026-10", lines=many)
    assert {k.split("|")[0] for k in r["days"]} == {"w1", "w3"}
    pq = [x for x in db.reads("stream") if x[1].endswith("/punches")]
    assert len(pq) == 1 and pq[0][2][0] == ("clientId", "==", "c1") and pq[0][3] == ("workerId",)


def test_a_supplier_or_hr_check_reads_only_the_named_workers():
    db = seed(FakeDb())
    db.log.clear()
    call(db, SUP, action="approve", month="2026-10", lines=LINES)
    assert not db.reads("stream")
    batches = db.reads("get_all")
    w = next(b for b in batches if "/workers/" in b[1][0])
    assert sorted(w[1]) == [f"tenants/{T}/workers/w{i}" for i in (1, 2, 3, 4)] and w[2] == ("supplierId",)
    db.log.clear()
    assert call(db, HR, action="dispute", month="2026-10", workerId="w2", day="2026-10-06", comment="x")["error"] == "Bad day"
    w = next(b for b in db.reads("get_all") if "/workers/" in b[1][0])
    assert w[1] == (f"tenants/{T}/workers/w2",) and w[2] == ("hrId",)


def test_dispute_and_fix_out_of_scope_or_bad_ids():
    db = seed(FakeDb())
    assert call(db, CL, action="dispute", month="2026-10", workerId="w4", day="2026-10-02", comment="x")["error"] == "Bad day"
    assert call(db, CL, action="dispute", month="2026-10", workerId="w2", day="2026-10-06", comment="x")["error"] == "Bad day"
    for bad in ("", "a/b", "..", "__x__", "x" * 101):
        assert call(db, SUP, action="fix", month="2026-10", workerId=bad, day="2026-10-05", inT="08:00", outT="15:00")["error"] == "Bad day"
    r = call(db, CL, action="dispute", month="2026-10", workerId="w3", day="2026-10-01", comment="Left early", line="w3|2026-10-01|13:00|")
    assert r["days"]["w3|2026-10-01"]["status"] == "disputed" and r["days"]["w3|2026-10-01"]["byName"] == "Site boss"
    r = call(db, SUP, action="fix", month="2026-10", workerId="w1", day="2026-10-05", line="w1|2026-10-05|08:00|17:00",
             inT="08:00", outT="15:00")
    assert r["days"]["w1|2026-10-05"]["status"] == "fix"
    assert db.doc(f"tenants/{T}/hourApprovals/supplier_s1_2026-10")["ownerName"] == "Agency"


class _Bucket:
    def __init__(self):
        self.store = {}

    def blob(self, path):
        b = self

        class B:
            def upload_from_string(self, data, content_type=None):
                b.store[path] = data
        return B()


def _jpeg():
    import base64
    return base64.b64encode(bytes.fromhex("ffd8ffc0000b080010001001011100") + b"\x00" * 16).decode()


def test_a_signature_scans_nothing():
    db = seed(FakeDb())
    call(db, CL, action="approve", month="2026-10", lines=["w1|2026-10-05|08:00|17:00"])
    db.log.clear()
    bk = _Bucket()
    r = hours.hours_action(db, CL, {"action": "sign", "month": "2026-10", "pages": [_jpeg()]}, lambda: bk)
    assert r["ok"] and r["signed"]["byName"] == "Site boss" and list(bk.store) == [f"tenants/{T}/clients/c1/documents/hours-2026-10-signed.pdf"]
    assert not db.reads("stream")
    assert db.doc(f"tenants/{T}/hourApprovals/client_c1_2026-10")["ownerName"] == "Site A"


@pytest.mark.parametrize("caller", [CL, SUP, HR])
def test_load_reads_once_and_only_what_it_hands_out(caller):
    db = seed(FakeDb())
    db.log.clear()
    r = call(db, caller, action="load", month="2026-10")
    kind = hours.scope_of(caller)[0]
    assert r["owner"]["kind"] == kind
    owner_doc = {"client": f"tenants/{T}/clients/c1", "supplier": f"tenants/{T}/suppliers/s1", "hr": "users/u-hr"}[kind]
    assert [x for x in db.reads("get") if x[1] == owner_doc] == [("get", owner_doc)]  # the owner read once
    ws = [x for x in db.reads("stream") if x[1].endswith("/workers")]
    assert len(ws) == 1 and ws[0][3] == ("name", "schedule", "dateShifts")
    assert all(x[3] == tuple(hours._PUNCH_READ) for x in db.reads("stream") if x[1].endswith("/punches"))
    text = str(r)
    for secret in ("hourlyRate", "billRate", "tok", "0501", "dist", "'n'", "fileId"):
        assert secret not in text, secret
    assert r == call(seed(FakeDb(project=False)), caller, action="load", month="2026-10")


def test_load_names_a_moved_worker_in_one_batch_and_a_missing_client():
    db = seed(FakeDb())
    db.log.clear()
    r = call(db, CL, action="load", month="2026-10")
    assert [(w["id"], w["name"]) for w in r["workers"]] == [("w1", "Avi"), ("w4", "Long ago"), ("w3", "Moved")]
    assert sorted(p["id"] for p in r["punches"]) == ["a1", "a2", "m1"]
    b = db.reads("get_all")
    assert len(b) == 1 and b[0][1] == (f"tenants/{T}/workers/w3",) and b[0][2] == ("name",)
    db.data.pop(("tenants", T, "workers", "w3"))  # a deleted worker: the punch's name
    assert ("w3", "Moved (punch)") in [(w["id"], w["name"]) for w in call(db, CL, action="load", month="2026-10")["workers"]]
    assert call(db, dict(CL, clientId="c-none"), action="load", month="2026-10") == {"error": "Client not found"}


def test_a_suppliers_punches_in_chunks():
    db = seed(FakeDb())
    for i in range(40):
        db.put(f"tenants/{T}/workers/x{i:02d}", {"name": f"X{i:02d}", "supplierId": "s1"})
        db.put(f"tenants/{T}/punches/x{i:02d}", {"id": f"x{i:02d}", "workerId": f"x{i:02d}", "type": "in", "time": "08:00",
                                                 "ts": at("2026-10-07T05:00:00")})
    r = call(db, SUP, action="load", month="2026-10")
    assert sorted(p["id"] for p in r["punches"]) == sorted(["a1", "a2"] + [f"x{i:02d}" for i in range(40)])
    assert len([x for x in db.reads("stream") if x[1].endswith("/punches")]) == 2


def test_list_reads_every_hrs_own_only_in_one_batch():
    db = seed(FakeDb())
    call(db, HR, action="approve", month="2026-10", lines=["w1|2026-10-05|08:00|17:00"])
    call(db, dict(HR, uid="u-hr2", own=False), action="approve", month="2026-10", lines=["w2|2026-10-06|09:00|"])
    call(db, dict(HR, uid="u-gone"), action="approve", month="2026-10", lines=[])
    call(db, SUP, action="approve", month="2026-10", lines=["w1|2026-10-05|08:00|17:00"])
    db.log.clear()
    docs = {d["id"]: d for d in call(db, OWNER, action="list", month="2026-10")["docs"]}
    assert docs["hr_u-hr_2026-10"]["ownOnly"] is True and docs["hr_u-hr2_2026-10"]["ownOnly"] is False
    assert docs["hr_u-gone_2026-10"]["ownOnly"] is True and "ownOnly" not in docs["supplier_s1_2026-10"]
    b = db.reads("get_all")
    assert len(b) == 1 and b[0][2] == ("ownOnly",) and len(b[0][1]) == 3 and not db.reads("get")
