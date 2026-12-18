"""Worker punch link and supplier portal.

Neither caller may read Firestore directly (firestore.rules): a worker has no
login at all, only the token in their personal link, and a supplier must never
see wages, client billing or GPS data, which rules can't hide field by field.
So both go through these functions, which hand out only what the page needs.

punch_action(db, body)            worker-punch.html; body.token is the link token
  load                  this worker (id, name, colorIdx, token, clientIds) and
                        the sites assigned to them (id, name, object, lat, lng,
                        radius) — never the rest of the firm
  savePunch             a new punch for THIS worker only — create-only (a punch
                        already stored is never rewritten), its time checked
                        against the server's clock (_save_punch)
  myMonth               the worker's own punches for one month ('YYYY-MM') plus
                        what the pay functions need to estimate the pay: their
                        own rates (WORKER_PAY_FIELDS) and their sites' worker-pay
                        rates (CLIENT_PAY_FIELDS) — never billing, GPS or others
  myRequests            the worker's own requests (days they can't work, shifts
                        offered to a colleague) from today on, and the
                        colleagues they may offer a shift to: active workers
                        sharing one of their sites — id and name only
  setUnavailable        mark / unmark a day (today .. 120 days ahead) the
                        worker can't work; the manager only sees it
  offerShift            offer the worker's shift of one date to a colleague;
                        nothing changes in the schedule until a manager
                        confirms it (Schedule tab, firestore-backend.js)
  cancelRequest         withdraw an offer still pending
  logError              the page's error telemetry — only from a working link

supplier_action(db, caller, body)  supplier-portal.html; caller from the ID token
  loadSchedule / loadPunchLog      only the supplier's own workers, stripped
  supplierAddWorker / supplierUpdateWorker / supplierDeleteWorker
                                   (a signed worker is never deleted)
  supplierScanPage                 one page of a new worker's scan into its
                                   scanPages (no file link back); with rescan
                                   only the file, for supplierScanCommit
  supplierScanCommit               a rescan of an own worker: its uploaded pages
                                   replace the stored scan (the old files go)
  supplierScanVisa                 a scan's visa (one PDF) as its worker's visa
                                   document, with its expiry (no file link back)

A supplier gets workers through the SUPPLIER_WORKER_FIELDS allow-list: never
a wage, never the worker's punch-link token (a supplier must not be able to
punch for its workers), never a link to their stored files. It may edit only
SUPPLIER_EDITABLE.
"""

import logging
import secrets
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from google.api_core.exceptions import Conflict, FailedPrecondition
from google.cloud.firestore_v1.base_query import FieldFilter

from core import doc_keys

PUNCH_MONTHS = 13
# Taken from the page; `time` and `day` are always rebuilt from the checked ts.
PUNCH_FIELDS = ("workerName", "type", "site", "dist", "gpsAccuracy",
                "gpsSuspicious", "gpsWarnings", "notes", "clientId")
# How far the page's punch time may be from the server's clock before it is
# marked: later than this is the phone's clock ahead (the server's time is
# used), earlier is a punch sent late (an offline punch, or a clock set back).
CLOCK_SLACK = timedelta(minutes=5)
# A punch sent later than this after its time is still stored (a phone left
# offline over a weekend and a holiday: refusing it would lose the worked
# shift and turn the next tap into the wrong IN / OUT), but its warning names
# the days and asks to check its month, whose hours may already be approved or
# signed (an approved day whose shifts change shows as changed in the review).
MAX_LATE = timedelta(days=3)
# A punch sent later than this after its time is refused: far longer than any
# offline queue plausibly holds one (a holiday week included), so it is a phone
# whose clock is set back (a reset date, a wrong year) or a link used to fill
# in old months — the worker sees the refusal, and a manager adds an old shift
# by hand.
MAX_KEEP = timedelta(days=30)
SITE_FIELDS = ("id", "name", "object", "lat", "lng", "radius")

E_LINK = "Unknown worker link"
TZ = ZoneInfo("Asia/Jerusalem")


def _clip(v, n):
    return str("" if v is None else v)[:n]


def _to_dt(v):
    try:
        return datetime.fromisoformat(str(v).replace("Z", "+00:00"))
    except ValueError:
        return None


def find_worker(db, token):
    """(tenant id, worker snapshot) for a punch-link token, or (None, None).
    A collection-group query on workers.token (firestore.indexes.json), so a
    worker added or given a new link in the app is found at once. The snapshot
    holds only LINK_WORKER_FIELDS — every field the punch actions and the
    weather read (tests/auth/test_portal_reads.py holds the list whole)."""
    token = str(token or "").strip()
    if not token or len(token) > 200:
        return None, None
    q = (db.collection_group("workers").where(filter=FieldFilter("token", "==", token))
         .select(list(LINK_WORKER_FIELDS)).limit(2))
    hits = list(q.stream())
    if len(hits) != 1:  # none, or a token shared by two workers: refuse
        return None, None
    snap = hits[0]
    return snap.reference.parent.parent.id, snap


# ── Worker punch link ────────────────────────────────────────────────────────

def _week(schedule):
    """The worker's own weekly roster for "My schedule" on the punch page:
    seven days, Sunday first, each {type: 'work' | 'off', start, end} —
    nothing else from the day entry."""
    days = schedule if isinstance(schedule, list) else []
    out = []
    for i in range(7):
        day = days[i] if i < len(days) and isinstance(days[i], dict) else {}
        work = day.get("type") == "work" and day.get("start") and day.get("end")
        out.append({"type": "work" if work else "off",
                    "start": str(day.get("start")) if work else None,
                    "end": str(day.get("end")) if work else None})
    return out


def _dates(date_shifts, today=None):
    """The worker's own one-date changes ({'YYYY-MM-DD': {type, start, end}},
    the manager's "Only this date"), from 31 days back to 120 days ahead —
    each reduced to type/start/end like _week()."""
    if not isinstance(date_shifts, dict):
        return {}
    today = today or datetime.now(timezone.utc).date()
    lo, hi = (today - timedelta(days=31)).isoformat(), (today + timedelta(days=120)).isoformat()
    out = {}
    for k, v in date_shifts.items():
        if isinstance(k, str) and len(k) == 10 and lo <= k <= hi and isinstance(v, dict):
            out[k] = _week([v])[0]
    return out


def _ok_id(v):
    """A string that can name a Firestore document: not empty, no '/', not '.' / '..' / '__…__', at most 200 chars."""
    v = str(v)
    return bool(v) and "/" not in v and v not in (".", "..") and not (v.startswith("__") and v.endswith("__")) and len(v) <= 200


def _clients_of(db, tid, ids, fields):
    """The stored clients of the given ids, in the order of `ids` (a repeated id repeated, a missing one left out), read
    in one batch (get_all) with only `fields`."""
    ids = [str(c) for c in ids or [] if _ok_id(c)]
    if not ids:
        return []
    col = db.collection("tenants").document(tid).collection("clients")
    got = {s.id: s for s in db.get_all([col.document(c) for c in dict.fromkeys(ids)], field_paths=list(fields))}
    return [got[c] for c in ids if c in got and got[c].exists]


def _load(db, tid, w):
    d = w.to_dict()
    me = {"id": w.id, "name": d.get("name") or "", "colorIdx": d.get("colorIdx") or 0,
          "token": d.get("token"), "clientIds": d.get("clientIds") or [],
          "schedule": _week(d.get("schedule")),
          "dates": _dates(d.get("dateShifts"))}
    clients = []
    for c in _clients_of(db, tid, me["clientIds"], [k for k in SITE_FIELDS if k != "id"]):
        cd = c.to_dict() or {}
        clients.append({k: (c.id if k == "id" else cd.get(k)) for k in SITE_FIELDS})
    return {"workers": [me], "clients": clients}



def _save_punch(db, tid, w, data):
    """A new punch of this link's worker. Create-only: a punch already stored
    (the offline queue sending it again, or one a manager or an accepted fix
    has changed since) is answered ok and left as it is. The time is checked
    against the server's clock: a time ahead of it is replaced by the server's
    time, a time behind it (sent late) is kept; both are marked suspicious with
    a warning the punch log shows. A time more than MAX_LATE behind is kept
    too, its warning in days; one more than MAX_KEEP behind is refused. `day` and `time` come from that ts in Israel
    time, whatever the page's clock or time zone said."""
    if not isinstance(data, dict):
        return {"error": "No punch data"}
    if str(data.get("workerId") or "") != w.id:
        return {"error": "This link can only record its own worker's punches"}
    if str(data.get("type") or "").lower() not in ("in", "out"):
        return {"error": "Bad punch type"}
    pid = str(data.get("id") or int(time.time() * 1000))
    if "/" in pid or len(pid) > 100:
        return {"error": "Bad punch id"}
    out_id = data.get("id") if data.get("id") is not None else pid
    ref = db.collection("tenants").document(tid).collection("punches").document(pid)

    def stored(snap):
        if (snap.to_dict() or {}).get("workerId") != w.id:
            return {"error": "Bad punch id"}  # never touch someone else's punch
        return {"ok": True, "id": out_id}  # already stored: never rewritten

    # No read first: create() refuses a stored id (Conflict), answered by stored() below.
    doc = {k: data.get(k) for k in PUNCH_FIELDS if data.get(k) is not None}
    # A punch is filed only under one of the worker's own clients — never
    # another client of the firm (its hours review, signed month, billing).
    if "clientId" in doc and str(doc["clientId"]) not in set(str(c) for c in ((w.to_dict() or {}).get("clientIds") or [])):
        doc.pop("clientId", None)
        doc.pop("site", None)
    doc["type"] = str(data.get("type")).lower()
    # The name the Punch Log lists and exports is the worker record's, never
    # the page's; the free text is clipped (the log and its CSV).
    name = (w.to_dict() or {}).get("name")
    if name:
        doc["workerName"] = _clip(name, 120)
    else:
        doc.pop("workerName", None)
    for k, n in (("site", 200), ("notes", 500)):
        if k in doc:
            doc[k] = _clip(doc[k], n)
    warnings = [_clip(x, 200) for x in (data.get("gpsWarnings") or [])][:20]
    now = datetime.now(timezone.utc)
    ts = _to_dt(data.get("ts")) or now
    if ts.tzinfo is None:
        ts = ts.replace(tzinfo=timezone.utc)
    if ts > now + CLOCK_SLACK:
        warnings.append(f"clock ahead {round((ts - now).total_seconds() / 60)} min (server time used)")
        ts = now
        doc["gpsSuspicious"] = True
    elif ts < now - MAX_KEEP:
        # A punch already stored (the offline queue sending it again after a month) is still answered ok — the page
        # would otherwise drop a stored punch from its history; only a new one is refused.
        old = ref.get()
        return stored(old) if old.exists else {"error": "Punch time too old"}
    elif ts < now - CLOCK_SLACK:
        late = now - ts
        if late > MAX_LATE:
            warnings.append(f"sent {late.days} days after the punch time (check its month's approved hours)")
        else:
            warnings.append(f"sent {round(late.total_seconds() / 60)} min after the punch time")
        doc["gpsSuspicious"] = True
    local = ts.astimezone(TZ)
    doc["gpsWarnings"] = warnings
    doc.update(id=out_id, workerId=w.id, day=local.strftime("%Y-%m-%d"), time=local.strftime("%H:%M"),
               archived=False, ts=ts, receivedAt=now)
    # The worker's HR (if any): an own-workers hr login reads punches by it
    # (firestore.rules). Taken from the worker, never from the page.
    hr = (w.to_dict() or {}).get("hrId")
    if hr:
        doc["hrId"] = str(hr)
    try:
        ref.create(doc)
    except Conflict:  # already stored (sent again, or twice at once): the first one stands
        return stored(ref.get())
    return {"ok": True, "id": out_id}


MY_PUNCH_FIELDS = ("id", "type", "time", "date", "clientId", "dist")  # dist: metres from the site, shown in My Hours
WORKER_PAY_FIELDS = ("payMode", "hourlyRate", "regRate", "otRate", "shabbatRate", "clientRates",
                     "dayOverrides", "travelAllowance", "travelMonthly")
# Every field of the link's worker that the punch actions (load, savePunch, myMonth, the requests, logError) and the
# weather (weather.py: clientIds) read — find_worker reads only these, never the whole record (its documents, scans,
# Form 101 fields). A new read of the worker adds its field here; tests/auth/test_portal_reads.py runs every action on
# the projected record and on the whole one and holds their replies equal.
LINK_WORKER_FIELDS = ("name", "colorIdx", "token", "clientIds", "schedule", "dateShifts", "hrId") + WORKER_PAY_FIELDS


def _my_month(db, tid, w, month):
    """The worker's own punches of one month (a day of margin each side for
    the device's time zone; the page keeps the month's own punches, as
    Accounting does) and the pay inputs for the estimate on "My Hours and Pay"."""
    month = str(month or "")
    try:
        start = datetime.strptime(month + "-01", "%Y-%m-%d").replace(tzinfo=TZ)
    except ValueError:
        return {"error": "Bad month"}
    nxt = (start + timedelta(days=32)).replace(day=1)
    t_ref = db.collection("tenants").document(tid)
    q = (t_ref.collection("punches").where(filter=FieldFilter("workerId", "==", w.id))
         .where(filter=FieldFilter("ts", ">=", start - timedelta(days=1)))
         .where(filter=FieldFilter("ts", "<", nxt + timedelta(days=1))))
    punches = []
    for p in q.stream():
        d = p.to_dict() or {}
        ts = d.get("ts")
        if not hasattr(ts, "isoformat"):
            continue
        e = {k: d.get(k) for k in MY_PUNCH_FIELDS if d.get(k) is not None}
        e.setdefault("id", p.id)
        e["workerId"] = w.id
        e["ts"] = ts.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")
        punches.append(e)
    wd = w.to_dict() or {}
    pay = {k: wd.get(k) for k in WORKER_PAY_FIELDS if wd.get(k) is not None}
    pay["id"] = w.id
    clients = []
    for c in _clients_of(db, tid, wd.get("clientIds"), CLIENT_PAY_FIELDS):
        cd = c.to_dict() or {}
        clients.append({"id": c.id, **{k: cd.get(k) for k in CLIENT_PAY_FIELDS if cd.get(k) is not None}})
    return {"punches": punches, "pay": pay, "clients": clients}


# ── Days off and shift offers (tenants/{t}/shiftRequests, stage 5b) ─────────
# One document per worker and date and kind: u_<worker>_<date> (a day the
# worker can't work, status 'active') and s_<worker>_<date> (their shift of that
# date offered to a colleague: 'pending' until a manager confirms or declines
# it). Written here only; managers read them and decide an offer
# (firestore.rules). The worker's hrId is copied so an own-workers HR sees them.
REQ_DAYS_AHEAD = 120
REQ_FIELDS = ("id", "kind", "date", "start", "end", "toWorkerId", "toWorkerName", "note", "status")


def _req_col(db, tid):
    return db.collection("tenants").document(tid).collection("shiftRequests")


def _req_date(v):
    """'YYYY-MM-DD' from today (Israel) to REQ_DAYS_AHEAD days ahead, else None."""
    v = str(v or "")
    try:
        d = datetime.strptime(v, "%Y-%m-%d").date()
    except ValueError:
        return None
    today = datetime.now(TZ).date()
    return v if today <= d <= today + timedelta(days=REQ_DAYS_AHEAD) else None


def _shift_on(wd, date):
    """The worker's shift on a date, as the app's shiftOn(): a change for that
    date wins over the weekly roster (Sunday first)."""
    dated = (wd.get("dateShifts") or {}).get(date) if isinstance(wd.get("dateShifts"), dict) else None
    if isinstance(dated, dict):
        return _week([dated])[0]
    d = datetime.strptime(date, "%Y-%m-%d").date()
    return _week(wd.get("schedule"))[(d.weekday() + 1) % 7]


def _site_values(ids):
    """The values a worker's clientIds may hold for these sites: each id as stored by the app (a string), and an
    all-digits one also as a number (an old record's), so array-contains-any finds either."""
    out = []
    for c in dict.fromkeys(str(c) for c in ids):
        out.append(c)
        if c.isdigit() and str(int(c)) == c:
            out.append(int(c))
    return out


def _colleagues(db, tid, w):
    """Active workers of the firm who share one of this worker's sites: id and name only. Only those workers are
    read (array-contains-any on clientIds, up to 30 values a query), never the whole firm."""
    mine = set(str(c) for c in ((w.to_dict() or {}).get("clientIds") or []))
    if not mine:
        return []
    col = db.collection("tenants").document(tid).collection("workers")
    vals = _site_values(sorted(mine))
    seen = {}
    for i in range(0, len(vals), 30):
        q = col.where(filter=FieldFilter("clientIds", "array_contains_any", vals[i:i + 30])).select(["name", "clientIds", "status"])
        for s in q.stream():
            seen[s.id] = s
    out = []
    for s in seen.values():
        d = s.to_dict() or {}
        if s.id == w.id or d.get("status") == "fired" or not mine & set(str(c) for c in (d.get("clientIds") or [])):
            continue
        out.append({"id": s.id, "name": d.get("name") or ""})
    return sorted(out, key=lambda x: (x["name"].lower(), x["id"]))


def _req_doc(w, kind, date, **extra):
    wd = w.to_dict() or {}
    doc = {"kind": kind, "workerId": w.id, "workerName": wd.get("name") or "", "date": date,
           "createdAt": datetime.now(timezone.utc).isoformat(), **extra}
    if wd.get("hrId"):
        doc["hrId"] = str(wd.get("hrId"))
    return doc


def _my_requests(db, tid, w):
    today = datetime.now(TZ).date().isoformat()
    mine = _req_col(db, tid).where(filter=FieldFilter("workerId", "==", w.id))
    with ThreadPoolExecutor(2) as pool:
        colleagues = pool.submit(_colleagues, db, tid, w)
        try:
            # From today on only (the (workerId, date) index): the past requests are never read.
            snaps = list(mine.where(filter=FieldFilter("date", ">=", today)).stream())
        except FailedPrecondition:
            # The index is still building (functions deploy apart from the indexes) or its deploy failed: every
            # request of the worker, the past ones dropped below.
            logging.warning("myRequests: the shiftRequests (workerId, date) index is missing; filtering in Python")
            snaps = list(mine.stream())
        colleagues = colleagues.result()
    reqs = []
    for s in snaps:
        d = s.to_dict() or {}
        if str(d.get("date") or "") >= today:
            reqs.append({k: (s.id if k == "id" else d.get(k)) for k in REQ_FIELDS if k == "id" or d.get(k) is not None})
    reqs.sort(key=lambda x: (x.get("date") or "", x.get("kind") or ""))
    return {"requests": reqs, "colleagues": colleagues}


def _set_unavailable(db, tid, w, body):
    date = _req_date(body.get("date"))
    if not date:
        return {"error": "Bad date"}
    ref = _req_col(db, tid).document(f"u_{w.id}_{date}")
    if body.get("on") is False:
        ref.delete()
        return {"ok": True}
    ref.set(_req_doc(w, "unavailable", date, status="active", note=_clip(body.get("note"), 200)))
    return {"ok": True, "id": ref.id}


def _offer_shift(db, tid, w, body):
    date = _req_date(body.get("date"))
    if not date:
        return {"error": "Bad date"}
    sh = _shift_on(w.to_dict() or {}, date)
    if sh["type"] != "work":
        return {"error": "No shift on this date"}
    to = next((c for c in _colleagues(db, tid, w) if c["id"] == str(body.get("toWorkerId") or "")), None)
    if not to:
        return {"error": "Pick a colleague from your site"}
    ref = _req_col(db, tid).document(f"s_{w.id}_{date}")
    old = ref.get()
    if old.exists and (old.to_dict() or {}).get("status") == "confirmed":
        return {"error": "This shift was already handed over"}
    ref.set(_req_doc(w, "swap", date, start=sh["start"], end=sh["end"], toWorkerId=to["id"],
                     toWorkerName=to["name"], note=_clip(body.get("note"), 200), status="pending"))
    return {"ok": True, "id": ref.id}


def _cancel_request(db, tid, w, rid):
    rid = str(rid or "")
    if not rid.startswith(f"s_{w.id}_") or "/" in rid or len(rid) > 200:
        return {"error": "Not your request"}
    ref = _req_col(db, tid).document(rid)
    snap = ref.get()
    d = (snap.to_dict() or {}) if snap.exists else {}
    if not snap.exists or d.get("workerId") != w.id:
        return {"error": "Not your request"}
    if d.get("status") != "pending":
        return {"error": "The manager has already decided"}
    ref.delete()
    return {"ok": True}


def punch_action(db, body):
    action = str(body.get("action") or "")
    tid, w = find_worker(db, body.get("token"))
    if not w:
        return {"error": E_LINK}
    if action == "logError":
        # Only from a working link (no one can fill the errors collection
        # without one); the firm and the worker come from the link.
        db.collection("errors").add({
            "when": datetime.now(timezone.utc).isoformat(), "page": _clip(body.get("page"), 200),
            "role": "worker", "tenantId": tid, "worker": _clip((w.to_dict() or {}).get("name") or w.id, 80),
            "message": _clip(body.get("message"), 500),
            "source": _clip(body.get("source"), 300), "stack": _clip(body.get("stack"), 1200)})
        return {"ok": True}
    if action == "load":
        return _load(db, tid, w)
    if action == "savePunch":
        return _save_punch(db, tid, w, body.get("data"))
    if action == "myMonth":
        return _my_month(db, tid, w, body.get("month"))
    if action == "myRequests":
        return _my_requests(db, tid, w)
    if action == "setUnavailable":
        return _set_unavailable(db, tid, w, body)
    if action == "offerShift":
        return _offer_shift(db, tid, w, body)
    if action == "cancelRequest":
        return _cancel_request(db, tid, w, body.get("id"))
    return {"error": "Unknown action"}


# ── Supplier portal ──────────────────────────────────────────────────────────

SUPPLIER_WORKER_FIELDS = ("id", "name", "docGiven", "docSurname", "docId", "docType", "docDob", "docSex",
                          "address", "houseNumber", "city", "maritalStatus", "healthFund", "workStartDate",
                          "phone", "docChildren", "clientIds", "supplierId", "startDate",
                          "expiryEnabled", "expiryMonths", "expiryWarnMonths", "docExpiry",
                          "colorIdx", "notes", "createdAt", "schedule", "dateShifts", "status",
                          "signDate")
# A worker's documents go to its supplier only as dates, for the bell (an expiring visa, permit, insurance; the
# contract term's start): never a file, a link, a name or a scan (docs/portals.md → The supplier's bell).
SUPPLIER_DOC_FIELDS = ("type", "expiry", "uploadedAt", "contractDate", "signed")
# The bell's read list (notifReads/{uid}, the same doc a manager-side login keeps): at most 500 ids of 200 characters.
NOTIF_READ_MAX, NOTIF_ID_MAX = 500, 200
SUPPLIER_EDITABLE = ("docGiven", "docSurname", "phone", "docId", "address", "houseNumber", "city", "docDob",
                     "docSex", "maritalStatus", "healthFund", "startDate", "notes", "status", "docType", "docExpiry")
DOC_TYPES = ("israeli_id", "passport")


def _editable(fields):
    """The fields a supplier may write, as given (a document type only one of DOC_TYPES)."""
    out = {k: fields[k] for k in SUPPLIER_EDITABLE if fields.get(k) is not None}
    if "docType" in out and out["docType"] not in DOC_TYPES:
        del out["docType"]
    return out
SUPPLIER_PUNCH_FIELDS = ("id", "workerId", "workerName", "type", "time", "date", "site", "clientId")
# With "sees pay" (claim pay, on unless the owner turned it off) the supplier
# also gets what the app's pay functions need for its own workers: their own
# rates, pay mode and days set by hand, and the clients' worker-pay rates.
# Never client billing (billRate, rateMode…), GPS, tokens or file links.
SUPPLIER_PAY_FIELDS = ("payMode", "hourlyRate", "regRate", "otRate", "shabbatRate", "clientRates", "dayOverrides")
CLIENT_PAY_FIELDS = ("defaultHourlyRate", "defaultOtRate", "defaultShabbatRate")
E_SUPPLIER_ONLY = "Supplier role only"
E_NO_SECTION = "Not allowed for this login"


def strip_worker(d, supplier_id, pay=False):
    o = {k: d[k] for k in SUPPLIER_WORKER_FIELDS if k in d}
    o["docs"] = [{k: x[k] for k in SUPPLIER_DOC_FIELDS if k in x} for x in (d.get("docs") or []) if isinstance(x, dict)]
    if pay:
        o.update({k: d[k] for k in SUPPLIER_PAY_FIELDS if k in d})
    sr = (d.get("supplierRates") or {}).get(supplier_id) or {}
    o["supplierRate"] = sr.get("rate")
    # A worker paid by the day: the supplier's commission is a fixed ₪ per day
    # (dayRate) when one is set; never the worker's own pay inputs.
    o["supplierDayRate"] = sr.get("dayRate") if d.get("payMode") == "daily" else None
    # That commission counts the days set by hand when there are some (as the
    # manager's Salary table does): the day counts go with it even without
    # "See workers' pay" — a commission input, never a wage.
    if o["supplierDayRate"] is not None and isinstance(d.get("dayOverrides"), dict):
        o["dayOverrides"] = d["dayOverrides"]
    return o


# What strip_worker reads of a worker (SUPPLIER_WORKER_FIELDS, its documents' dates, the commission inputs, the
# order): loadSchedule reads only these, never the rest of the record (scans, signatures, Form 101 fields, tokens).
SUPPLIER_READ_FIELDS = tuple(dict.fromkeys(SUPPLIER_WORKER_FIELDS + SUPPLIER_PAY_FIELDS
                                           + ("docs", "supplierRates", "payMode", "dayOverrides", "sortIndex")))


def _own_workers(db, tid, supplier_id, fields=SUPPLIER_READ_FIELDS):
    q = db.collection("tenants").document(tid).collection("workers").where(
        filter=FieldFilter("supplierId", "==", supplier_id)).select(list(fields))
    out = []
    for s in q.stream():
        d = s.to_dict()
        d.setdefault("id", s.id)
        out.append((s, d))
    out.sort(key=lambda x: (x[1].get("sortIndex", 1e9), str(x[1].get("id"))))
    return out


def _supplier_clients(db, tid, ids, pay):
    """The supplier's view of the given sites: id, name, object — and with "sees pay" the clients' worker-pay rates
    (CLIENT_PAY_FIELDS); never billing, GPS or anything else of the client. Each once, by id."""
    fields = ["name", "object"] + (list(CLIENT_PAY_FIELDS) if pay else [])
    out = []
    for c in _clients_of(db, tid, sorted(set(str(x) for x in ids)), fields):
        cd = c.to_dict() or {}
        row = {"id": c.id, "name": cd.get("name"), "object": cd.get("object") or None}
        if pay:
            row.update({k: cd[k] for k in CLIENT_PAY_FIELDS if k in cd})
        out.append(row)
    return out


def supplier_action(db, caller, body, bucket=None):
    if caller.get("role") != "supplier" or not caller.get("tenantId") or not caller.get("supplierId"):
        return {"error": E_SUPPLIER_ONLY}
    tid, sid = caller["tenantId"], caller["supplierId"]
    t_ref = db.collection("tenants").document(tid)
    action = str(body.get("action") or "")

    rights = caller.get("rights") or set()  # the flat rights (core.caller_rights)
    pay = "seePay" in rights
    if action == "loadSchedule":
        # The supplier's own commission rate (set by the firm owner in the
        # supplier window): [{from, mode: hour|day, rate}] — what the firm owes
        # this supplier, never anyone's wage. Read beside its workers.
        with ThreadPoolExecutor(2) as pool:
            sp = pool.submit(lambda: t_ref.collection("suppliers").document(sid).get())
            own = _own_workers(db, tid, sid)
            sp = sp.result()
        workers = [strip_worker(d, sid, pay) for _, d in own]
        # Only the sites its workers are on (their names, and with pay their worker-pay rates); a site of a punch
        # from before a move comes with the punch log (loadPunchLog's clients).
        clients = _supplier_clients(db, tid, [c for _, d in own for c in (d.get("clientIds") or [])], pay)
        com = [{"from": str(x.get("from") or ""), "mode": "day" if x.get("mode") == "day" else "hour", "rate": x.get("rate")}
               for x in ((sp.to_dict() or {}).get("commission") or [] if sp.exists else []) if isinstance(x, dict)]
        return {"workers": workers, "clients": clients, "suppliers": [], "showPay": pay, "commission": com}

    if action == "loadPunchLog":
        ids = [str(d.get("id")) for _, d in _own_workers(db, tid, sid, ("id", "sortIndex"))]
        since = datetime.now(timezone.utc) - timedelta(days=31 * PUNCH_MONTHS)

        def chunk(part):
            # Bounded by ts (the (workerId, ts) index): only the 13 months are read, only the fields handed out.
            q = (t_ref.collection("punches").where(filter=FieldFilter("workerId", "in", part))
                 .where(filter=FieldFilter("ts", ">=", since)).select(list(SUPPLIER_PUNCH_FIELDS) + ["ts", "tsRaw"]))
            out = []
            for p in q.stream():
                d = p.to_dict() or {}
                ts = d.get("ts")
                e = {k: d.get(k) for k in SUPPLIER_PUNCH_FIELDS if k in d}
                e["ts"] = ts.isoformat().replace("+00:00", "Z") if hasattr(ts, "isoformat") else d.get("tsRaw")
                out.append(e)
            return out

        parts = [ids[i:i + 30] for i in range(0, len(ids), 30)]  # 'in' takes up to 30 values
        with ThreadPoolExecutor(max(1, min(8, len(parts)))) as pool:
            entries = [e for got in pool.map(chunk, parts) for e in got]
        # The sites those punches name (a worker since moved worked at one its record no longer lists): the same
        # fields as loadSchedule's clients, merged with them by the page.
        return {"entries": entries, "clients": _supplier_clients(db, tid, [e.get("clientId") for e in entries if e.get("clientId")], pay)}

    # The bell's read list: this login's own notifReads doc, merged (never a blind overwrite — another device's reads
    # stay), the ids sent last, so the cut to the last 500 drops the oldest stored ones first.
    if action in ("loadNotifReads", "saveNotifReads"):
        uid = str(caller.get("uid") or "")
        if not uid:
            return {"error": E_SUPPLIER_ONLY}
        ref = db.collection("notifReads").document(uid)
        if action == "loadNotifReads":
            snap = ref.get()
            return {"ok": True, "ids": list((snap.to_dict() or {}).get("ids") or []) if snap.exists else []}
        sent = [x for x in (body.get("ids") or []) if isinstance(x, str) and len(x) <= NOTIF_ID_MAX]
        if not isinstance(body.get("ids"), list):
            sent = []

        from google.cloud import firestore as gfs

        @gfs.transactional
        def _merge(tx):
            snap = ref.get(transaction=tx)
            mine = set(sent)
            stored = [x for x in ((snap.to_dict() or {}).get("ids") or [] if snap.exists else [])
                      if isinstance(x, str) and x not in mine]
            ids = list(dict.fromkeys(stored + sent))[-NOTIF_READ_MAX:]
            tx.set(ref, {"ids": ids, "at": datetime.now(timezone.utc).isoformat()})

        _merge(db.transaction())
        return {"ok": True}

    # Its workers are changed with the Workers tab, its hours sent and listed with Commission.
    if action in ("supplierAddWorker", "supplierUpdateWorker", "supplierDeleteWorker", "supplierScanPage", "supplierScanCommit",
                  "supplierScanVisa") and "workers" not in rights:
        return {"error": E_NO_SECTION}
    if action in ("supplierSubmitHours", "supplierListHours", "supplierGetHours") and "commission" not in rights:
        return {"error": E_NO_SECTION}

    fields = body.get("worker") or {}
    if action == "supplierAddWorker":
        wid = str(uuid.uuid4())
        w = {"id": wid, "supplierId": sid, "clientIds": [], "schedule": [], "sortIndex": int(time.time()),
             "createdAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")}
        w.update(_editable(fields))
        w["name"] = f"{w.get('docGiven') or ''} {w.get('docSurname') or ''}".strip()
        w["docKeys"] = doc_keys(w)
        # Its punch link from the start (the app's genToken makes the same
        # kind); strip_worker never hands it to the supplier.
        w["token"] = secrets.token_urlsafe(16)
        t_ref.collection("workers").document(wid).set(w)
        return {"ok": True, "worker": strip_worker(w, sid, pay)}

    if action in ("supplierUpdateWorker", "supplierDeleteWorker"):
        wid = str(body.get("workerId") or "")
        ref = t_ref.collection("workers").document(wid) if wid and "/" not in wid else None
        snap = ref.get() if ref else None
        if not snap or not snap.exists or (snap.to_dict() or {}).get("supplierId") != sid:
            return {"error": "Worker not found"}
        if action == "supplierDeleteWorker":
            # a person's own delete, as the manager's Delete worker (documents plan N1): what the worker signed by hand
            # into the signed archive first, then their files and the record; a failed copy deletes nothing
            if bucket is None:
                return {"error": "Not available"}
            import signed_archive
            try:
                signed_archive.delete_worker(db, bucket() if callable(bucket) else bucket, tid, wid)
            except signed_archive.NotArchived:
                return {"error": signed_archive.E_WORKER}
            return {"ok": True}
        upd = _editable(fields)
        d = dict(snap.to_dict(), **upd)
        # The name is rebuilt from the document's names only when there are
        # some — a worker added with just a name keeps it.
        built = f"{d.get('docGiven') or ''} {d.get('docSurname') or ''}".strip()
        if built:
            upd["name"] = built
        upd["docKeys"] = doc_keys(d)
        ref.update(upd)
        d.update(upd)
        d.setdefault("id", wid)
        return {"ok": True, "worker": strip_worker(d, sid, pay)}

    if action == "supplierScanPage":
        return _scan_page(db, t_ref, tid, sid, body, bucket)
    if action == "supplierScanCommit":
        return _scan_commit(db, t_ref, tid, sid, body, bucket)
    if action == "supplierScanVisa":
        return _scan_visa(db, t_ref, tid, sid, body, bucket)

    if action == "supplierSubmitHours":
        return _submit_hours(t_ref, caller, sid, body)
    if action == "supplierListHours":
        return {"batches": _list_hours(t_ref, sid)}
    if action == "supplierGetHours":
        return _get_hours(t_ref, sid, body)

    return {"error": "Unknown action"}


# ── A new worker's scanned pages (docs/portals.md → My Workers) ────────────────
# The supplier's scan (the same scanner and scan process as the manager's) keeps
# its pages with the worker it just added, as the manager's save does
# (docs/contracts.md → Scanned pages): each page its own JPEG under the
# worker's pages/, listed in `scanPages`, the ID card or passport first. One
# request per page, sent at once; the pages of one scan share its `batch` (the
# scan's time in ms), so a page is added only to a worker with no pages or with
# this scan's — never over a stored scan. The reply names no file: a supplier
# never gets a link or a path to a worker's files.
SCAN_PAGE_KINDS = ("id_front", "id_back", "sefach", "passport", "other")
MAX_SCAN_PAGES = 12
MAX_PAGE_BYTES = 4 * 1024 * 1024
MAX_WAITING_PAGES = 2 * MAX_SCAN_PAGES   # a rescan's files not yet committed (security review, 2026-12-17)
# The batch is the scan's time on the phone, only the prefix of its files' names: a phone whose clock is off by days
# (and the browser tests' fixed day, up to six days back) still saves its pages; a value far off is refused.
_BATCH_SLACK_MS = 30 * 24 * 3600 * 1000


def _scan_page(db, t_ref, tid, sid, body, bucket):
    import base64
    import binascii
    from google.cloud import firestore as gfs
    if bucket is None:
        return {"error": "Not available"}
    wid = str(body.get("workerId") or "")
    ref = t_ref.collection("workers").document(wid) if wid and "/" not in wid else None
    snap = ref.get() if ref else None
    if not snap or not snap.exists or (snap.to_dict() or {}).get("supplierId") != sid:
        return {"error": "Worker not found"}
    batch = body.get("batch")
    now_ms = int(time.time() * 1000)
    if not isinstance(batch, int) or isinstance(batch, bool) or abs(now_ms - batch) > _BATCH_SLACK_MS:
        return {"error": "Bad page"}
    index = body.get("index")
    if not isinstance(index, int) or isinstance(index, bool) or not 0 <= index < MAX_SCAN_PAGES:
        return {"error": "Bad page"}
    kind = body.get("kind") if body.get("kind") in SCAN_PAGE_KINDS else "other"
    primary = body.get("primary") is True and index == 0
    try:
        data = base64.b64decode(str(body.get("b64") or ""), validate=True)
    except (binascii.Error, ValueError):
        return {"error": "Bad page"}
    if not data.startswith(bytes((0xFF, 0xD8, 0xFF))) or len(data) > MAX_PAGE_BYTES:
        return {"error": "Bad page"}
    prefix = f"{batch}-"
    name = f"{batch}-{index}-{kind}.jpg"
    path = f"tenants/{tid}/workers/{wid}/pages/{name}"

    def ours(pages):
        return all(isinstance(p, dict) and str(p.get("fileId") or "").rsplit("/", 1)[-1].startswith(prefix) for p in pages)

    rescan = body.get("rescan") is True
    if not rescan and not ours((snap.to_dict() or {}).get("scanPages") or []):
        return {"error": "This worker already has a scan"}
    b = bucket() if callable(bucket) else bucket
    if rescan:
        # a rescan never writes over a page of the stored scan (it stays until the commit), and the files waiting for a
        # commit are capped: a rescan never committed cannot fill the worker's folder
        stored = {str(p.get("fileId") or "") for p in (snap.to_dict() or {}).get("scanPages") or [] if isinstance(p, dict)}
        if path in stored:
            return {"error": "Bad page"}
        waiting = [x.name for x in b.list_blobs(prefix=f"tenants/{tid}/workers/{wid}/pages/") if x.name not in stored and x.name != path]
        if len(waiting) >= MAX_WAITING_PAGES:
            return {"error": "Too many pages waiting"}
    blob = b.blob(path)
    meta = {"workerId": wid, "kind": "pages", "supplierId": sid}
    hr = (snap.to_dict() or {}).get("hrId")
    if hr:
        meta["hrId"] = str(hr)
    blob.metadata = meta
    blob.upload_from_string(data, content_type="image/jpeg")
    if rescan:  # a rescan's page waits for supplierScanCommit: the stored scan stays until every page is up
        return {"ok": True}
    page = {"fileId": path, "kind": kind, "savedAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")}
    if primary:
        page["primary"] = True

    def order(p):
        n = str(p.get("fileId") or "").rsplit("/", 1)[-1].split("-")
        return int(n[1]) if len(n) > 2 and n[1].isdigit() else MAX_SCAN_PAGES

    @gfs.transactional
    def put(tx):
        cur = (ref.get(transaction=tx).to_dict() or {})
        pages = cur.get("scanPages") or []
        if not ours(pages):
            return False
        pages = [p for p in pages if p.get("fileId") != path] + [page]
        tx.update(ref, {"scanPages": sorted(pages, key=order)})
        return True

    if not put(db.transaction()):
        blob.delete()
        return {"error": "This worker already has a scan"}
    return {"ok": True}


# ── A rescan of an own worker (owner, 2026-12-17; docs/portals.md → Workers → Rescan) ──────────────────────
# The pages of a rescan are sent with `rescan: true` (only their files, under the worker's pages/, named by the scan's
# batch and their place); once every one is up, supplierScanCommit {workerId, batch, count, primary} makes them the
# worker's scan in one transaction — a new scan replaces the older one, as the manager's rescan does (docs/contracts.md
# → Scanned pages) — and deletes the replaced files (only the worker's own pages/). Pages that did not all get up: no
# commit, the stored scan stays. The reply names no file.
def _scan_commit(db, t_ref, tid, sid, body, bucket):
    from google.cloud import firestore as gfs
    if bucket is None:
        return {"error": "Not available"}
    wid = str(body.get("workerId") or "")
    ref = t_ref.collection("workers").document(wid) if wid and "/" not in wid else None
    snap = ref.get() if ref else None
    if not snap or not snap.exists or (snap.to_dict() or {}).get("supplierId") != sid:
        return {"error": "Worker not found"}
    batch, count = body.get("batch"), body.get("count")
    now_ms = int(time.time() * 1000)
    if (not isinstance(batch, int) or isinstance(batch, bool) or abs(now_ms - batch) > _BATCH_SLACK_MS
            or not isinstance(count, int) or isinstance(count, bool) or not 0 < count <= MAX_SCAN_PAGES):
        return {"error": "Bad page"}
    folder = f"tenants/{tid}/workers/{wid}/pages/"
    b = bucket() if callable(bucket) else bucket
    found = {}
    for blob in b.list_blobs(prefix=f"{folder}{batch}-"):
        parts = blob.name[len(folder):].split("-", 2)
        kind = parts[2][:-4] if len(parts) == 3 and parts[2].endswith(".jpg") else ""
        if parts[1].isdigit() and kind in SCAN_PAGE_KINDS:
            found[int(parts[1])] = (blob.name, kind)
    if sorted(found) != list(range(count)):
        return {"error": "Not every page was saved"}
    at = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
    pages = []
    for i in range(count):
        page = {"fileId": found[i][0], "kind": found[i][1], "savedAt": at}
        if i == 0 and body.get("primary") is True:
            page["primary"] = True
        pages.append(page)
    keep = {p["fileId"] for p in pages}
    old = []

    @gfs.transactional
    def put(tx):
        old.clear()
        cur = ref.get(transaction=tx)
        d = (cur.to_dict() or {}) if cur.exists else {}
        if not cur.exists or d.get("supplierId") != sid:
            return False
        old.extend(str(p.get("fileId") or "") for p in d.get("scanPages") or [] if isinstance(p, dict))
        tx.update(ref, {"scanPages": pages})
        return True

    if not put(db.transaction()):
        return {"error": "Worker not found"}
    for f in old:
        if f not in keep and f.startswith(folder):  # only the worker's own older pages
            try:
                b.blob(f).delete()
            except Exception:
                pass
    return {"ok": True}


# ── A scanned visa as the worker's document (docs/portals.md → My Workers) ─────
# A supplier scans its workers' visas as their passports (owner, 2026-12-17): the scan's visa pages, made one PDF in
# the browser (as the manager's saveScanVisa), are kept as a document of type "visa" of its own worker — the file
# under the worker's docs/ (stamped with the worker's HR, as the manager's upload of an own-workers HR), the document
# added to `docs` in a transaction, with its expiry (the visa's valid-until date, YYYY-MM-DD, or none when it was not
# read) and workAllowed false when the document says it is no work permit. The server writes both: the supplier has no
# Storage or Firestore access, and the reply names no file — it sees the document only as its dates
# (SUPPLIER_DOC_FIELDS, the bell).
MAX_VISA_BYTES = 15 * 1024 * 1024
_ISO_DAY = __import__("re").compile(r"^\d{4}-\d{2}-\d{2}$")


def _scan_visa(db, t_ref, tid, sid, body, bucket):
    import base64
    import binascii
    from google.cloud import firestore as gfs
    if bucket is None:
        return {"error": "Not available"}
    wid = str(body.get("workerId") or "")
    ref = t_ref.collection("workers").document(wid) if wid and "/" not in wid else None
    snap = ref.get() if ref else None
    if not snap or not snap.exists or (snap.to_dict() or {}).get("supplierId") != sid:
        return {"error": "Worker not found"}
    expiry = body.get("expiry") or ""
    if not isinstance(expiry, str) or (expiry and not _ISO_DAY.match(expiry)):
        return {"error": "Bad visa"}
    if expiry:
        try:
            datetime.strptime(expiry, "%Y-%m-%d")
        except ValueError:
            return {"error": "Bad visa"}
    work = body.get("workAllowed")
    if work is not None and work is not False:
        return {"error": "Bad visa"}
    try:
        data = base64.b64decode(str(body.get("b64") or ""), validate=True)
    except (binascii.Error, ValueError):
        return {"error": "Bad visa"}
    if not data.startswith(b"%PDF-") or len(data) > MAX_VISA_BYTES:
        return {"error": "Bad visa"}
    w = snap.to_dict() or {}
    name = f"Visa {str(w.get('name') or '').strip()}".strip() + ".pdf"
    safe = "".join("_" if ch in '/\\#?[]*' or ord(ch) < 32 else ch for ch in name)[:150]
    now = datetime.now(timezone.utc)
    path = f"tenants/{tid}/workers/{wid}/docs/{int(now.timestamp() * 1000)}-{safe}"
    b = bucket() if callable(bucket) else bucket
    blob = b.blob(path)
    meta = {"workerId": wid, "kind": "docs", "supplierId": sid}
    if w.get("hrId"):
        meta["hrId"] = str(w["hrId"])
    blob.metadata = meta
    from urllib.parse import quote
    blob.content_disposition = "inline; filename*=UTF-8''" + quote(safe)
    blob.upload_from_string(data, content_type="application/pdf")
    doc = {"id": "d" + secrets.token_hex(6), "type": "visa", "name": name, "fileId": path, "mediaType": "application/pdf",
           "uploadedAt": now.isoformat().replace("+00:00", "Z")}
    if expiry:
        doc["expiry"] = expiry
    if work is False:
        doc["workAllowed"] = False

    replaced = []

    @gfs.transactional
    def put(tx):
        replaced.clear()
        cur = ref.get(transaction=tx)
        d = (cur.to_dict() or {}) if cur.exists else {}
        if not cur.exists or d.get("supplierId") != sid:
            return False
        # a new visa replaces the older ones (owner, 2026-12-17: no duplicates); their files go after the write
        olds = [x for x in (d.get("docs") or []) if isinstance(x, dict) and x.get("type") == "visa"]
        replaced.extend(str(x.get("fileId") or "") for x in olds)
        upd = {"docs": [x for x in (d.get("docs") or []) if x not in olds] + [doc]}
        if d.get("visaUploadFailed"):
            upd["visaUploadFailed"] = gfs.DELETE_FIELD
        tx.update(ref, upd)
        return True

    if not put(db.transaction()):
        blob.delete()
        return {"error": "Worker not found"}
    for f in replaced:
        if f != path and f.startswith(f"tenants/{tid}/workers/{wid}/docs/"):  # only the worker's own older files
            try:
                b.blob(f).delete()
            except Exception:
                pass
    return {"ok": True}


# ── Hours sent by a supplier for approval ────────────────────────────────────
# The same pendingHours batch the app's "Upload hours" writes; the firm owner
# approves or rejects it in Accounting → Pending hours. The supplier sees each
# batch's status (pending / approved / rejected).
MAX_HOUR_ROWS = 62
_DATE_RE = __import__("re").compile(r"^\d{2}/\d{2}/\d{4}$")
_TIME_RE = __import__("re").compile(r"^\d{2}:\d{2}$")


def _submit_hours(t_ref, caller, sid, body):
    wid = str(body.get("workerId") or "")
    snap = t_ref.collection("workers").document(wid).get() if wid and "/" not in wid else None
    w = snap.to_dict() if snap and snap.exists else None
    if not w or w.get("supplierId") != sid:
        return {"error": "Worker not found"}
    client_id = str(body.get("clientId") or "")
    if client_id and client_id not in (w.get("clientIds") or []):
        client_id = ""
    rows = []
    for e in (body.get("entries") or [])[:MAX_HOUR_ROWS]:
        e = e if isinstance(e, dict) else {}
        date, tin, tout = str(e.get("date") or ""), str(e.get("inTime") or ""), str(e.get("outTime") or "")
        if _DATE_RE.match(date) and _TIME_RE.match(tin) and _TIME_RE.match(tout):
            rows.append({"rowId": str(uuid.uuid4()), "workerId": wid, "clientId": client_id or None,
                         "date": date, "inTime": tin, "outTime": tout})
    if not rows:
        return {"error": "No shifts to send"}
    sup = t_ref.collection("suppliers").document(sid).get()
    ref = t_ref.collection("pendingHours").document()
    ref.set({"status": "pending", "fileName": "entered by hand", "uploadedBy": (sup.to_dict() or {}).get("name", "") if sup.exists else "",
             "createdBy": caller.get("uid") or "", "supplierId": sid, "uploadedAt": datetime.now(timezone.utc).isoformat(),
             "createdAt": datetime.now(timezone.utc), "rows": rows})
    return {"ok": True, "batchId": ref.id, "count": len(rows)}


# The list is the newest LIST_HOURS_MAX batches, each as a summary (its worker,
# how many shifts, the first and last date) without its rows; a batch's rows come
# only when it is opened (supplierGetHours), and only for a batch of this
# supplier in this firm. Index: pendingHours (supplierId, uploadedAt desc).
LIST_HOURS_MAX = 50


def _batch_head(b_id, d):
    rows = d.get("rows") or []
    first, last = (rows[0] if rows else {}) or {}, (rows[-1] if rows else {}) or {}
    return {"batchId": b_id, "status": d.get("status"), "uploadedAt": d.get("uploadedAt") or "",
            "decidedAt": d.get("decidedAt") or "", "workerId": first.get("workerId") or "",
            "count": len(rows), "firstDate": first.get("date") or "", "lastDate": last.get("date") or ""}


_HEAD_FIELDS = ["status", "uploadedAt", "decidedAt", "rows"]


def _list_hours(t_ref, sid):
    mine = t_ref.collection("pendingHours").where(filter=FieldFilter("supplierId", "==", sid))
    try:
        snaps = list(mine.order_by("uploadedAt", direction="DESCENDING").limit(LIST_HOURS_MAX).stream())
    except FailedPrecondition:
        # The composite index is still building (functions deploy apart from the indexes) or its deploy
        # failed: the supplier's batches by the equality filter alone, sorted and cut here.
        logging.warning("supplierListHours: the pendingHours (supplierId, uploadedAt desc) index is missing; sorting in Python")
        snaps = sorted(mine.select(_HEAD_FIELDS).stream(), key=lambda b: str((b.to_dict() or {}).get("uploadedAt") or ""), reverse=True)[:LIST_HOURS_MAX]
    return [_batch_head(b.id, b.to_dict() or {}) for b in snaps]


def _get_hours(t_ref, sid, body):
    bid = str(body.get("batchId") or "")
    snap = t_ref.collection("pendingHours").document(bid).get() if bid and "/" not in bid else None
    d = (snap.to_dict() or {}) if snap and snap.exists else None
    if not d or d.get("supplierId") != sid:
        return {"error": "Batch not found"}
    out = _batch_head(bid, d)
    out["entries"] = [{k: r.get(k) for k in ("workerId", "date", "inTime", "outTime")} for r in d.get("rows") or []]
    return {"batch": out}

