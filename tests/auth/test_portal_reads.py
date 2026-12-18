"""What the punch link and the supplier portal read (functions-auth/portal.py), on a stand-in store (fake_firestore.py,
no emulator): the link's worker read only with LINK_WORKER_FIELDS — every action answers the same as on the whole
record —, its sites in one batch, a punch saved without a read first (a replay still answered ok, also one past
MAX_KEEP), the colleagues only of the worker's own sites, the requests from today on (and without their index), and a
supplier's workers, punches and sites read only with the fields it is handed — never the rest of the firm."""

import os
import sys
from datetime import datetime, timedelta, timezone

import pytest

HERE = os.path.dirname(__file__)
sys.path.insert(0, os.path.join(HERE, "..", "..", "functions-auth"))
sys.path.insert(0, HERE)

import portal  # noqa: E402
import weather  # noqa: E402
from fake_firestore import FakeDb  # noqa: E402

T = "t1"
TODAY = datetime.now(portal.TZ).date()
NOW = datetime.now(timezone.utc).replace(microsecond=0)  # one clock for both stores a test compares


def _day(n):
    return (TODAY + timedelta(days=n)).isoformat()


def _iso(dt):
    return dt.isoformat().replace("+00:00", "Z")


def _seed(db):
    # The link's worker carries far more than the link may read: a phone, documents, scans, a Form 101 field.
    db.put(f"tenants/{T}/workers/w1", {
        "id": "w1", "name": "Avi Cohen", "token": "tok-avi", "colorIdx": 2, "clientIds": ["c1", "c2", "c-gone"],
        "hrId": "u-hr", "payMode": "hourly", "hourlyRate": 55, "regRate": 55, "clientRates": {"c1": 60}, "travelAllowance": 10,
        "schedule": [{"type": "work", "start": "08:00", "end": "16:00"}] * 7,
        "dateShifts": {_day(2): {"type": "work", "start": "10:00", "end": "18:00"}},
        "phone": "0501", "docId": "123456782", "docs": [{"type": "visa", "fileId": "f"}], "scanPages": [{"fileId": "p"}],
        "supplierId": "sp1", "supplierRates": {"sp1": {"rate": 7}}, "sortIndex": 0, "spouseName": "x"})
    db.put(f"tenants/{T}/workers/w2", {"id": "w2", "name": "Dana", "token": "tok-dana", "clientIds": ["c2"], "status": "active",
                                       "supplierId": "sp2", "phone": "0502"})
    db.put(f"tenants/{T}/workers/w3", {"id": "w3", "name": "Fired", "clientIds": ["c1"], "status": "fired"})
    db.put(f"tenants/{T}/workers/w4", {"id": "w4", "name": "Elsewhere", "clientIds": ["c3"]})
    db.put(f"tenants/{T}/workers/w5", {"id": "w5", "name": "Bob", "clientIds": ["c1"], "supplierId": "sp1", "sortIndex": 1,
                                       "avatarB64": "AAAA"})
    db.put("tenants/t2/workers/w9", {"id": "w9", "name": "Other firm", "clientIds": ["c1"]})
    db.put(f"tenants/{T}/clients/c1", {"name": "Site A", "object": "Gate", "lat": 32.1, "lng": 34.8, "radius": 150,
                                       "defaultHourlyRate": 70, "billRate": 90, "companyNumber": "5123"})
    db.put(f"tenants/{T}/clients/c2", {"name": "Site B"})
    db.put(f"tenants/{T}/clients/c3", {"name": "Site C", "defaultHourlyRate": 80, "billRate": 99})
    db.put(f"tenants/{T}/clients/c4", {"name": "Not anyone's", "billRate": 1})
    now = NOW
    for i, (wid, cid) in enumerate((("w1", "c1"), ("w1", "c3"), ("w5", "c1"), ("w2", "c2"))):
        db.put(f"tenants/{T}/punches/p{i}", {"id": f"p{i}", "workerId": wid, "workerName": "n", "type": "in", "time": "08:00",
                                             "date": "x", "site": "s", "clientId": cid, "ts": now - timedelta(days=i + 1),
                                             "lat": 1.0, "gpsAccuracy": 5, "notes": "secret note"})
    db.put(f"tenants/{T}/shiftRequests/u_w1_{_day(-3)}", {"kind": "unavailable", "workerId": "w1", "date": _day(-3), "status": "active"})
    db.put(f"tenants/{T}/shiftRequests/u_w1_{_day(1)}", {"kind": "unavailable", "workerId": "w1", "date": _day(1), "status": "active"})
    db.put(f"tenants/{T}/shiftRequests/u_w2_{_day(1)}", {"kind": "unavailable", "workerId": "w2", "date": _day(1), "status": "active"})
    db.put(f"tenants/{T}/suppliers/sp1", {"name": "Agency", "commission": [{"from": "2026-01-01", "mode": "hour", "rate": 6}]})
    db.put(f"tenants/{T}/settings/schedule", {"weekStart": "x", "savedAt": "S1"})
    return db


def _run_all(db):
    """Every punch action of the link (and the weather's site), with what each wrote: comparable across two stores."""
    out = {}
    tok = {"token": "tok-avi"}
    out["load"] = portal.punch_action(db, dict(tok, action="load"))
    out["myMonth"] = portal.punch_action(db, dict(tok, action="myMonth", month=TODAY.strftime("%Y-%m")))
    out["myRequests"] = portal.punch_action(db, dict(tok, action="myRequests"))
    out["setUnavailable"] = portal.punch_action(db, dict(tok, action="setUnavailable", date=_day(3), note="n"))
    out["offerShift"] = portal.punch_action(db, dict(tok, action="offerShift", date=_day(2), toWorkerId="w2"))
    ts = _iso(datetime.now(timezone.utc).replace(microsecond=0))
    out["savePunch"] = portal.punch_action(db, dict(tok, action="savePunch", data={"id": "np1", "workerId": "w1", "type": "in",
                                                                                     "ts": ts, "clientId": "c1", "workerName": "fake"}))
    out["logError"] = portal.punch_action(db, dict(tok, action="logError", message="m"))
    out["weather"] = weather._worker_point(db, "tok-avi", "c2")
    written = {}
    for p, d in db.data.items():
        if p[-2] in ("shiftRequests", "punches", "errors"):
            written["/".join(p)] = {k: v for k, v in d.items() if k not in ("createdAt", "receivedAt", "when")}
    out["written"] = written
    return out


def test_the_links_worker_is_read_only_with_its_fields_and_every_action_answers_the_same():
    projected, whole = _seed(FakeDb()), _seed(FakeDb(project=False))
    a, b = _run_all(projected), _run_all(whole)
    assert a == b
    # every link lookup selected exactly LINK_WORKER_FIELDS, and they hold no document, scan, phone or Form 101 field
    looks = [x for x in projected.reads("stream") if x[1] == "group:workers"]
    assert looks and all(x[3] == portal.LINK_WORKER_FIELDS for x in looks)
    assert not {"docs", "scanPages", "phone", "docId", "spouseName", "supplierRates"} & set(portal.LINK_WORKER_FIELDS)
    assert a["load"]["workers"][0]["name"] == "Avi Cohen" and a["offerShift"]["ok"] and a["savePunch"]["ok"]
    assert a["written"][f"tenants/{T}/punches/np1"]["hrId"] == "u-hr" and a["written"][f"tenants/{T}/punches/np1"]["workerName"] == "Avi Cohen"
    assert a["myMonth"]["pay"]["hourlyRate"] == 55 and a["myMonth"]["pay"]["travelAllowance"] == 10


def test_the_sites_come_in_one_batch_in_the_workers_order():
    db = _seed(FakeDb())
    r = portal.punch_action(db, {"action": "load", "token": "tok-avi"})
    assert [c["id"] for c in r["clients"]] == ["c1", "c2"]  # the store answers in reverse: put back in clientIds' order
    assert r["clients"][0] == {"id": "c1", "name": "Site A", "object": "Gate", "lat": 32.1, "lng": 34.8, "radius": 150}
    batches = db.reads("get_all")
    assert len(batches) == 1 and batches[0][2] == ("name", "object", "lat", "lng", "radius")
    assert not [x for x in db.reads("get") if "/clients/" in x[1]]
    db.log.clear()
    m = portal.punch_action(db, {"action": "myMonth", "token": "tok-avi", "month": TODAY.strftime("%Y-%m")})
    assert m["clients"] == [{"id": "c1", "defaultHourlyRate": 70}, {"id": "c2"}]
    assert [x[2] for x in db.reads("get_all")] == [portal.CLIENT_PAY_FIELDS]


def test_a_punch_is_saved_without_a_read_first_and_a_replay_is_still_ok():
    db = _seed(FakeDb())
    now = datetime.now(timezone.utc)
    send = lambda pid, ts, wid="w1": portal.punch_action(db, {"action": "savePunch", "token": "tok-avi",
                                                              "data": {"id": pid, "workerId": wid, "type": "in", "ts": _iso(ts)}})
    db.log.clear()
    assert send("a1", now) == {"ok": True, "id": "a1"}
    assert not [x for x in db.reads("get") if "/punches/" in x[1]] and db.reads("create") == [("create", f"tenants/{T}/punches/a1")]
    stored = dict(db.doc(f"tenants/{T}/punches/a1"))
    assert send("a1", now - timedelta(hours=2)) == {"ok": True, "id": "a1"}  # sent again: ok, never rewritten
    assert db.doc(f"tenants/{T}/punches/a1") == stored
    # A punch already stored, replayed past MAX_KEEP (a queue held over a month): still ok, still unchanged.
    db.put(f"tenants/{T}/punches/old1", {"id": "old1", "workerId": "w1", "type": "in", "time": "07:00"})
    assert send("old1", now - portal.MAX_KEEP - timedelta(days=2)) == {"ok": True, "id": "old1"}
    assert db.doc(f"tenants/{T}/punches/old1")["time"] == "07:00"
    # A new one that old is refused; another worker's stored punch is never ours.
    assert send("old2", now - portal.MAX_KEEP - timedelta(days=2)) == {"error": "Punch time too old"}
    assert db.doc(f"tenants/{T}/punches/old2") is None
    db.put(f"tenants/{T}/punches/x1", {"id": "x1", "workerId": "w2", "type": "in"})
    assert send("x1", now) == {"error": "Bad punch id"}
    assert send("x1", now - portal.MAX_KEEP - timedelta(days=2)) == {"error": "Bad punch id"}
    assert db.doc(f"tenants/{T}/punches/x1") == {"id": "x1", "workerId": "w2", "type": "in"}


def test_colleagues_are_read_only_from_the_workers_own_sites():
    db = _seed(FakeDb())
    db.log.clear()
    r = portal.punch_action(db, {"action": "myRequests", "token": "tok-avi"})
    assert r["colleagues"] == [{"id": "w5", "name": "Bob"}, {"id": "w2", "name": "Dana"}]  # not the fired one, not c3's, not t2's
    q = [x for x in db.reads("stream") if x[1] == f"tenants/{T}/workers"]
    assert len(q) == 1 and q[0][2] == (("clientIds", "array_contains_any", ["c-gone", "c1", "c2"]),) and q[0][5] == 4
    # the requests from today on, by the (workerId, date) index
    assert [x["id"] for x in r["requests"]] == [f"u_w1_{_day(1)}"]
    rq = [x for x in db.reads("stream") if x[1].endswith("/shiftRequests")]
    assert rq[0][2] == (("workerId", "==", "w1"), ("date", ">=", TODAY.isoformat()))


def test_requests_without_their_index_are_the_same():
    a = portal.punch_action(_seed(FakeDb()), {"action": "myRequests", "token": "tok-avi"})
    b = portal.punch_action(_seed(FakeDb(missing=[("workerId", "date")])), {"action": "myRequests", "token": "tok-avi"})
    assert a == b and a["requests"]


def test_colleagues_of_many_sites_and_an_old_numeric_site_id():
    db = FakeDb()
    sites = [f"s{i}" for i in range(40)] + ["17"]
    db.put(f"tenants/{T}/workers/me", {"name": "Me", "token": "tok", "clientIds": sites})
    db.put(f"tenants/{T}/workers/a", {"name": "Far", "clientIds": ["s39"]})
    db.put(f"tenants/{T}/workers/b", {"name": "Old", "clientIds": [17]})  # an old record's number
    db.put(f"tenants/{T}/workers/c", {"name": "None", "clientIds": ["zz"]})
    r = portal.punch_action(db, {"action": "myRequests", "token": "tok"})
    assert r["colleagues"] == [{"id": "a", "name": "Far"}, {"id": "b", "name": "Old"}]
    assert len([x for x in db.reads("stream") if x[1] == f"tenants/{T}/workers"]) == 2  # 42 values: two queries of ≤ 30


SUP = {"uid": "u-sup", "role": "supplier", "tenantId": T, "supplierId": "sp1", "rights": {"workers", "commission"}}


def test_supplier_load_reads_only_its_workers_fields_and_their_sites():
    db = _seed(FakeDb())
    r = portal.supplier_action(db, SUP, {"action": "loadSchedule"})
    assert [w["id"] for w in r["workers"]] == ["w1", "w5"]
    assert all("avatarB64" not in w for w in r["workers"]) and "AAAA" not in str(r)  # portals-9: never a photo
    assert r["clients"] == [{"id": "c1", "name": "Site A", "object": "Gate"}, {"id": "c2", "name": "Site B", "object": None}]
    assert "weekStart" not in r and "savedAt" not in r
    assert not [x for x in db.reads("get") if "/settings/" in x[1]]  # the unused settings read is gone
    assert not [x for x in db.reads("stream") if x[1].endswith("/clients")]  # never every client of the firm
    ws = [x for x in db.reads("stream") if x[1].endswith("/workers")]
    assert ws[0][2] == (("supplierId", "==", "sp1"),) and ws[0][3] == portal.SUPPLIER_READ_FIELDS
    assert not {"token", "scanPages", "sigFileId", "avatarB64", "docUrl", "docFileId"} & set(portal.SUPPLIER_READ_FIELDS)
    # the same reply as from the whole records
    assert r == portal.supplier_action(_seed(FakeDb(project=False)), SUP, {"action": "loadSchedule"})
    pay = portal.supplier_action(db, dict(SUP, rights={"seePay"}), {"action": "loadSchedule"})
    assert pay["clients"][0] == {"id": "c1", "name": "Site A", "object": "Gate", "defaultHourlyRate": 70}
    assert "billRate" not in str(pay) and "lat" not in str(pay["clients"]) and pay["workers"][0]["hourlyRate"] == 55


def test_supplier_punch_log_reads_only_the_handed_out_fields_and_names_its_sites():
    db = _seed(FakeDb())
    r = portal.supplier_action(db, SUP, {"action": "loadPunchLog"})
    assert sorted(e["id"] for e in r["entries"]) == ["p0", "p1", "p2"]  # w1's and w5's, never w2's
    assert all(set(e) <= set(portal.SUPPLIER_PUNCH_FIELDS) | {"ts"} for e in r["entries"])
    assert "secret note" not in str(r) and "gpsAccuracy" not in str(r) and "lat" not in str(r)
    pq = [x for x in db.reads("stream") if x[1].endswith("/punches")]
    assert pq and all(x[3] == portal.SUPPLIER_PUNCH_FIELDS + ("ts", "tsRaw") for x in pq)
    # c3: a site of a punch its worker's record no longer lists — named for the page, without billing
    assert r["clients"] == [{"id": "c1", "name": "Site A", "object": "Gate"}, {"id": "c3", "name": "Site C", "object": None}]
    assert r == portal.supplier_action(_seed(FakeDb(project=False)), SUP, {"action": "loadPunchLog"})


def test_supplier_punch_log_of_many_workers_in_chunks():
    db = FakeDb()
    now = datetime.now(timezone.utc)
    for i in range(65):
        db.put(f"tenants/{T}/workers/w{i:02d}", {"id": f"w{i:02d}", "supplierId": "sp1", "sortIndex": i})
        db.put(f"tenants/{T}/punches/p{i:02d}", {"id": f"p{i:02d}", "workerId": f"w{i:02d}", "type": "in", "ts": now - timedelta(hours=i)})
    db.put(f"tenants/{T}/punches/old", {"id": "old", "workerId": "w00", "type": "in", "ts": now - timedelta(days=31 * portal.PUNCH_MONTHS + 5)})
    r = portal.supplier_action(db, SUP, {"action": "loadPunchLog"})
    assert sorted(e["id"] for e in r["entries"]) == [f"p{i:02d}" for i in range(65)] and r["clients"] == []
    assert len([x for x in db.reads("stream") if x[1].endswith("/punches")]) == 3


def test_link_lookup_refuses_an_unknown_or_shared_token():
    db = _seed(FakeDb())
    db.put("tenants/t2/workers/dup", {"name": "Twin", "token": "tok-avi"})
    assert portal.find_worker(db, "tok-avi") == (None, None)
    assert portal.find_worker(db, "nope") == (None, None)
    tid, w = portal.find_worker(db, "tok-dana")
    assert tid == T and w.id == "w2" and "phone" not in w.to_dict()


@pytest.mark.parametrize("bad", ["", "a/b", ".", "..", "__x__"])
def test_a_bad_site_id_is_never_read(bad):
    db = FakeDb()
    db.put(f"tenants/{T}/workers/w", {"name": "W", "token": "t", "clientIds": [bad, "c1"]})
    db.put(f"tenants/{T}/clients/c1", {"name": "A"})
    assert [c["id"] for c in portal.punch_action(db, {"action": "load", "token": "t"})["clients"]] == ["c1"]
