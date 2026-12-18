"""Login, user management, the worker punch link, the supplier portal and the
AI document reads — Cloud Functions.

A codebase of its own (firebase.json, codebase "auth"), separate from
functions/: that one imports OpenCV and PyMuPDF at load time, which a login
would pay on every cold start. Region europe-west3 (Frankfurt), next to the
Firestore database. The logic is in core.py, files.py, portal.py and ai.py.

  login        POST {username, password} -> Firebase custom token + profile
  users_admin  POST {action, ...} with "Authorization: Bearer <ID token>":
               listUsers, createUser (new firm), createTenantUser,
               updateUser, resetUserPassword, deleteUser, listTenants,
               setTenantActive, deleteTenant (also deletes the firm's Storage
               files), updateTenant, loadTenantProfile; loadWorkerAssets,
               deleteWorkerDoc for files in Storage (files.py; a signed file is
               never deleted)
  punch        POST {action, token, ...}: the worker punch link (portal.py)
  supplier     POST {action, ...} with "Authorization: Bearer <ID token>" of a
               supplier login: the supplier portal (portal.py)
  hours        the same with a client, supplier or HR login (hours review), or a
               manager's (the month's approvals, fixes accepted / rejected): hours.py
  ai_read      POST {action, image, ...} with a manager's ID token: the AI
               document reading actions (ai.py)
  weather      POST {token} (worker punch link) or a manager's ID token: the
               weather at the worker's site / the firm's main site (weather.py)
  archive      POST {action, ...} with the super-admin's ID token: Admin →
               Archive — the signed archive listed, a file or a worker's
               folder as a zip answered raw, a folder deleted (holds released,
               logged in archiveLog) (archive_admin.py)

Minting custom tokens needs the runtime service account to hold
"Service Account Token Creator" (granted 2026-10-01).
"""

import json
import logging
import threading
import time
import uuid

import requests

import firebase_admin
from firebase_admin import auth, firestore, storage
from firebase_functions import https_fn, options
from firebase_functions.params import SecretParam

import ai
import archive_admin
import core
import signed_archive
import files
import hours as hours_mod
import portal
import weather as weather_mod

options.set_global_options(region="europe-west3", memory=options.MemoryOption.MB_256)

_CORS = options.CorsOptions(cors_origins="*", cors_methods=["post"])
ANTHROPIC_API_KEY = SecretParam("ANTHROPIC_API_KEY")
OPENWEATHER_API_KEY = SecretParam("OPENWEATHER_API_KEY")
_db_client = None
_db_lock = threading.Lock()  # ai_read serves several requests at once (threads)


def _db():
    global _db_client
    if _db_client is None:
        with _db_lock:
            if _db_client is None:
                if not firebase_admin._apps:
                    firebase_admin.initialize_app()
                _db_client = firestore.client()
    return _db_client


def _json(obj, status=200):
    return https_fn.Response(json.dumps(obj, ensure_ascii=False), status=status, mimetype="application/json")


_log = logging.getLogger(__name__)

# A failure the caller cannot fix (a bug, Firestore or Storage not answering): the caller is told only this and the
# error's id, never the exception's own text (it may name paths, buckets, ids or other firms); the id is in the log
# beside the traceback. The same text and shape as functions/main.py's. An expected refusal is still an ordinary
# {"error": <its own text>} answer from the action itself (200 / 4xx), never this.
E_SERVER = "Server error — try again. If it happens again, give this error id: {}"


def _server_error(where):
    """The 500 answer for the exception being handled (called inside `except`): logged with its traceback under a new
    short id, answered {"error": E_SERVER with the id, "errorId": id}."""
    error_id = uuid.uuid4().hex[:12]
    _log.exception("%s failed (error id %s)", where, error_id)
    return _json({"error": E_SERVER.format(error_id), "errorId": error_id}, 500)


def _mint(uid, claims):
    return auth.create_custom_token(uid, claims).decode()


def _revoke(uid, delete=False):
    """Ends a user's Firebase sessions after their rights change. A user who
    never signed in through Firebase has no Auth record yet: nothing to end."""
    try:
        if delete:
            auth.delete_user(uid)
        else:
            auth.revoke_refresh_tokens(uid)
    except auth.UserNotFoundError:
        pass


def _log_refused(username, reason):
    """Why a login was refused, for the super-admin (Firestore errors
    collection, readable only by a superadmin). Never the password or hash."""
    from datetime import datetime, timezone
    _db().collection("errors").add({
        "when": datetime.now(timezone.utc).isoformat(), "source": "login",
        "user": username, "message": "login refused: " + reason,
    })


def _warm():
    """A ping's warm-up (perf review auth-core-3): the Admin SDK set up and one Firestore read, so the channel, its
    credentials and core's _converted flag are ready before the real call; the read is skipped once the flag is set.
    A failure is left for the real call to meet."""
    try:
        core.convert_old_rights(_db())
    except Exception:
        _log.warning("warm-up read failed", exc_info=True)


def _body(req):
    # force=True: parse regardless of Content-Type (Flask's get_json() otherwise
    # returns None for a text/plain body).
    return req.get_json(silent=True, force=True) or {}


# min_instances=0: no standing cost; after a long idle the first login waits
# for a cold start (10-30 s in the Timings pane). Set 1 to keep one warm.
# cpu=1, concurrency=20 (perf review C10): one instance serves the logins of a
# busy morning at once instead of a cold start each, scrypt on a whole CPU. No
# per-request state is shared (_db() is under its lock, core._converted is an
# idempotent flag); 512 MB because each scrypt takes 16 MB (20 at once: 320 MB).
@https_fn.on_request(cors=_CORS, timeout_sec=30, min_instances=0, memory=options.MemoryOption.MB_512, cpu=1, concurrency=20)
def login(req: https_fn.Request) -> https_fn.Response:
    if req.method != "POST":
        return _json({"error": "POST only"}, 405)
    body = _body(req)
    if body.get("ping") is True:  # warm-up while the user types
        _warm()
        return _json({"ok": True, "warm": True})
    try:
        return _json(core.login(_db(), body.get("username"), body.get("password"), _mint,
                                on_refused=_log_refused))
    except Exception:
        return _server_error("login")


def _verified(req):
    """The caller's verified ID token, or None (missing, bad, revoked)."""
    header = req.headers.get("Authorization", "")
    id_token = header[7:] if header.startswith("Bearer ") else ""
    if not id_token:
        return None
    _db()  # initializes the Admin SDK
    try:
        return auth.verify_id_token(id_token, check_revoked=True)
    except Exception:
        return None


E_SESSION = "Session expired or invalid — please sign in again"


# A firm's delete stops starting new file batches this long after its call began (users_admin's timeout is 60 s): the
# rest of the time is the records' delete. The files still there come back as `left`, and the caller calls again.
DELETE_FILES_BUDGET_S = 35
# A firm's `deletingSince` mark skips the signed archive's copy only this long (one delete and the calls that follow it):
# a firm whose delete was left half done and that signs something later is copied again at its next delete (the copy is
# idempotent and passes over the files already deleted).
DELETE_MARK_TTL_S = 15 * 60


def _fresh_mark(mark, now):
    """True when a firm's deletingSince mark (an ISO time) is younger than DELETE_MARK_TTL_S."""
    from datetime import datetime
    try:
        age = (now - datetime.fromisoformat(str(mark))).total_seconds()
    except (TypeError, ValueError):
        return False
    return 0 <= age < DELETE_MARK_TTL_S


def _delete_tenant(caller, body, started):
    """deleteTenant (the super-admin's): what the firm's workers signed by hand into the signed archive first (a failure
    stops the delete, so nothing signed is lost), then its Storage files in parallel batches, and only when none is left
    its records and logins (core.delete_tenant). A call that runs out of time answers {ok, left, removed: {files}} with
    the records kept; the caller calls again. The archive's copy is made once per delete: the firm is marked
    `deletingSince` after it, so a repeated call goes straight on to the files. A
    file under a hold is never deleted (counted in removed.held). The mark counts for DELETE_MARK_TTL_S only."""
    from datetime import datetime, timezone
    tid = str(body["tenantId"])
    if "/" in tid:
        return {"error": "No tenantId"}
    t_ref = _db().collection("tenants").document(tid)
    snap = t_ref.get()
    now = datetime.now(timezone.utc)
    if not (snap.exists and _fresh_mark((snap.to_dict() or {}).get("deletingSince"), now)):
        try:
            signed_archive.archive_tenant(_db(), storage.bucket(), tid)
        except signed_archive.NotArchived as e:
            print("deleteTenant stopped: " + str(e))
            return {"error": signed_archive.E_FIRM}
        if snap.exists:
            t_ref.set({"deletingSince": now.isoformat()}, merge=True)
    gone = files.delete_tenant_files_until(storage.bucket(), tid, deadline=started + DELETE_FILES_BUDGET_S)
    if gone["left"]:
        return {"ok": True, "left": gone["left"], "removed": {"files": gone["deleted"], "held": gone["held"]}}
    result = core.run_action(_db(), caller, body, _revoke)
    if result.get("ok"):
        result["removed"]["files"] = gone["deleted"]
        result["removed"]["held"] = gone["held"]
        result["left"] = 0
    return result


# Left at the default (one request per instance, perf review C10): a bulk Delete worker sends its calls at once and
# each builds the signed archive's scan sheets in memory (signed_archive.scans_pdf, ~100+ MB for a long scan), so 20 in
# one 256 MB instance would run it out of memory; a firm delete deletes its files in parallel batches itself.
@https_fn.on_request(cors=_CORS, timeout_sec=60)
def users_admin(req: https_fn.Request) -> https_fn.Response:
    if req.method != "POST":
        return _json({"error": "POST only"}, 405)
    started = time.monotonic()
    body = _body(req)
    if body.get("ping") is True:  # warm-up when the app opens: no data, no token needed
        _warm()
        return _json({"ok": True, "warm": True})
    decoded = _verified(req)
    if not decoded:
        return _json({"error": E_SESSION}, 401)
    # own: an HR login with only its own workers (the token's claim, as firestore.rules hrMine) — core.linked_workers
    caller = {"uid": decoded["uid"], "role": decoded.get("role"), "tenantId": decoded.get("tenantId"),
              "own": decoded.get("own") is True}
    if caller["role"] == "superadmin":
        caller["tenantId"] = body.get("asTenantId") or None  # the firm it is viewing
    try:
        if body.get("action") in files.ACTIONS:
            caller["rights"] = core.caller_rights(decoded)
            caller["own"] = decoded.get("own") is True
            tid = caller["tenantId"]
            seen = {}  # a worker's record read once per call: the HR check and the signed check share it

            def worker_snap(wid):
                if wid not in seen:
                    seen[wid] = _db().collection("tenants").document(tid).collection("workers").document(wid).get()
                return seen[wid]

            def worker_hr(wid):
                snap = worker_snap(wid)
                return (snap.to_dict() or {}).get("hrId") if snap.exists else None

            def signed_lookup(wid):
                # what a file delete is checked against (files.signed_file): the worker and its signings, the three
                # reads at once (the worker's record from the HR check when it made one)
                from concurrent.futures import ThreadPoolExecutor
                from google.cloud.firestore_v1.base_query import FieldFilter
                t_ref = _db().collection("tenants").document(tid)
                signings = t_ref.collection("signRequests").where(filter=FieldFilter("workerId", "==", wid))
                moves = (_db().collection("transferRequests").where(filter=FieldFilter("toTenant", "==", tid))
                         .where(filter=FieldFilter("newWorkerId", "==", wid)))
                with ThreadPoolExecutor(max_workers=3) as pool:
                    got = [pool.submit(lambda q=q: [dict(d.to_dict(), _id=d.id) for d in q.stream()]) for q in (signings, moves)]
                    snap = worker_snap(wid)
                    reqs = got[0].result() + got[1].result()
                return (snap.to_dict() if snap.exists else None), reqs

            def keep(path, worker, requests):
                # the signed archive: a document signed by hand (and its scans) copied before its delete
                signed_archive.put(_db(), storage.bucket(), tid, path, worker, requests)
            return _json(files.run(storage.bucket(), caller, body, worker_hr, signed_lookup, keep))
        if body.get("action") == "deleteWorker":
            # Delete worker in one call (documents plan N1): the signed archive first, then the files and the record
            caller["rights"] = core.caller_rights(decoded)
            tid, wid = caller["tenantId"], str(body.get("workerId") or "")
            if caller["role"] not in files.MANAGER_ROLES or not tid or not files._workers_writer(caller):
                return _json({"error": files.E_NO_RIGHT})
            if not wid or "/" in wid:
                return _json({"error": "No worker"})
            if caller["role"] == "hr" and decoded.get("own") is True:
                snap = _db().collection("tenants").document(tid).collection("workers").document(wid).get()
                if snap.exists and (snap.to_dict() or {}).get("hrId") != caller["uid"]:
                    return _json({"error": files.E_NOT_FIRM})
            try:
                return _json(signed_archive.delete_worker(_db(), storage.bucket(), tid, wid))
            except signed_archive.NotArchived as e:
                print("deleteWorker stopped: " + str(e))
                return _json({"error": signed_archive.E_WORKER})
        if body.get("action") == "deleteTenant" and caller["role"] == "superadmin" and body.get("tenantId"):
            return _json(_delete_tenant(caller, body, started))
        return _json(core.run_action(_db(), caller, body, _revoke))
    except Exception:
        return _server_error("users_admin")


# cpu=1, concurrency=20 (perf review C10): the punch page's parallel calls (load, myMonth) share one warm
# instance; Firestore only, nothing shared per request.
@https_fn.on_request(cors=_CORS, timeout_sec=30, cpu=1, concurrency=20)
def punch(req: https_fn.Request) -> https_fn.Response:
    """Worker punch link (worker-punch.html). No login: the
    link token picks the worker, and only that worker's data goes out."""
    if req.method != "POST":
        return _json({"error": "POST only"}, 405)
    body = _body(req)
    if body.get("ping") is True:
        _db()
        return _json({"ok": True, "warm": True})
    try:
        return _json(portal.punch_action(_db(), body))
    except Exception:
        return _server_error("punch")


# Left at the default (perf review C10): its scan uploads (up to 12 pages of 4 MB sent at once, a 15 MB visa) and its
# Delete worker (the signed archive's scan sheets) would not fit 20 at a time in 256 MB.
@https_fn.on_request(cors=_CORS, timeout_sec=60)
def supplier(req: https_fn.Request) -> https_fn.Response:
    """Supplier portal (supplier-portal.html)."""
    if req.method != "POST":
        return _json({"error": "POST only"}, 405)
    decoded = _verified(req)
    if not decoded:
        return _json({"error": E_SESSION}, 401)
    caller = {"uid": decoded["uid"], "role": decoded.get("role"), "tenantId": decoded.get("tenantId"),
              "supplierId": decoded.get("supplierId"), "rights": core.caller_rights(decoded)}
    try:
        # storage.bucket is passed uncalled: Storage is reached only by a delete
        return _json(portal.supplier_action(_db(), caller, _body(req), storage.bucket))
    except Exception:
        return _server_error("supplier")


# cpu=1, concurrency=20 (perf review C10): a review's bursts share one instance; nothing shared per request. 512 MB
# for `sign`, whose month pages (up to 12 × 2 MB) are held while the PDF is built.
@https_fn.on_request(cors=_CORS, timeout_sec=60, memory=options.MemoryOption.MB_512, cpu=1, concurrency=20)
def hours(req: https_fn.Request) -> https_fn.Response:
    """Hours review (hours.py): a client, supplier or HR login reviews its
    workers' shifts; a manager lists the approvals and resolves fixes."""
    if req.method != "POST":
        return _json({"error": "POST only"}, 405)
    decoded = _verified(req)
    if not decoded:
        return _json({"error": E_SESSION}, 401)
    caller = {k: decoded.get(k) for k in ("role", "tenantId", "clientId", "supplierId", "own")}
    caller["uid"] = decoded["uid"]
    caller["rights"] = core.caller_rights(decoded)
    try:
        return _json(hours_mod.hours_action(_db(), caller, _body(req), storage.bucket))
    except Exception:
        return _server_error("hours")


def _anthropic_post(url, payload, headers, read=ai.READ_TIMEOUT):
    """One request to Anthropic: ai.CONNECT_TIMEOUT to connect, `read` seconds for the answer (ai.read_timeout of
    the action); a missing answer is raised as ai.AnswerTimeout, never tried again."""
    try:
        resp = ai.session().post(url, json=payload, headers=headers, timeout=(ai.CONNECT_TIMEOUT, read))
    except requests.exceptions.ReadTimeout as e:
        raise ai.AnswerTimeout(str(e)) from e
    return resp.status_code, resp.text, {"retry-after": resp.headers.get("retry-after")}


# Pattern: a function that receives parallel AI calls (docs/backend.md →
# Parallel AI calls). The page sends a scan's independent requests at once
# (align ×2, read, zoom re-checks, ספח); one warm instance serves them all:
#   cpu=1          a full CPU (the default third makes cold starts slow)
#   concurrency=20 up to 20 requests per instance (the default 1 started an
#                  instance per parallel call, a cold one cost 5-20 s); the
#                  requests mostly wait on Anthropic, so 20 fit
#   min_instances  0 (default): an idle function costs nothing
# Requests run in threads: no per-request state in globals, shared objects
# are created once under a lock (_db). Copy this for a new such function.
# What a supplier may ask of ai_read: the actions of a new worker's scan (src/scan-process/, src/scan/doctype.ts).
SUPPLIER_AI = ("aiReadDoc", "aiReadSefach", "aiReadVisa", "aiDetectAlign", "aiVerifyField", "aiVerifyFields")


@https_fn.on_request(cors=_CORS, timeout_sec=300, memory=options.MemoryOption.MB_512, cpu=1, concurrency=20,
                     secrets=[ANTHROPIC_API_KEY])
def ai_read(req: https_fn.Request) -> https_fn.Response:
    """AI document reading for the manager app (ai.py). Manager logins; a
    supplier with its Workers tab only for a new worker's scan (SUPPLIER_AI:
    the document reads — a visa's too —, the scanner's page type, the zoomed re-reads) — never
    the hours import or a stored worker's field search."""
    if req.method != "POST":
        return _json({"error": "POST only"}, 405)
    body = _body(req)
    if body.get("ping") is True:
        return _json({"ok": True, "warm": True})
    decoded = _verified(req)
    if not decoded:
        return _json({"error": E_SESSION}, 401)
    role = decoded.get("role")
    if role == "supplier":
        if str(body.get("action") or "") not in SUPPLIER_AI or "workers" not in core.caller_rights(decoded):
            return _json({"error": "Not available for the supplier role"})
    elif role not in ("superadmin", "tenant_admin", "staff", "hr"):
        return _json({"error": "Not available for the supplier role"})
    try:
        meta = {}
        action = str(body.get("action") or "")
        read = ai.read_timeout(action)
        result = ai.run(action, body, (ANTHROPIC_API_KEY.value or "").strip(),
                        lambda u, p, h: _anthropic_post(u, p, h, read), meta=meta)
        # How the call went, for the app's Timings pane (ai.run's meta).
        if meta.get("tries"):
            result["_meta"] = meta
        return _json(result)
    except Exception:
        return _server_error("ai_read")


def _owm_get(url, params):
    """(status, JSON body) of an OpenWeatherMap GET; the tests replace it."""
    r = requests.get(url, params=params, timeout=8)
    try:
        return r.status_code, r.json()
    except ValueError:
        return r.status_code, None


@https_fn.on_request(cors=_CORS, timeout_sec=20, concurrency=20, cpu=1, secrets=[OPENWEATHER_API_KEY])
def weather(req: https_fn.Request) -> https_fn.Response:
    """The weather in the greeting (weather.py): the worker punch page sends
    its link token, the manager app its ID token. Only {kind, temp} goes out;
    {} when it can't be read (the page keeps its time-of-day icon)."""
    if req.method != "POST":
        return _json({"error": "POST only"}, 405)
    body = _body(req)
    caller = None
    if not body.get("token"):
        decoded = _verified(req)
        if not decoded:
            return _json({"error": E_SESSION}, 401)
        if decoded.get("role") not in ("superadmin", "tenant_admin", "staff", "hr"):
            return _json({})
        tid = body.get("asTenantId") if decoded.get("role") == "superadmin" else decoded.get("tenantId")
        caller = {"tenantId": tid or None}
    try:
        return _json(weather_mod.weather_action(_db(), body, caller, (OPENWEATHER_API_KEY.value or "").strip(), _owm_get))
    except Exception:
        return _server_error("weather")


# Admin → Archive (archive_admin.py; documents plan N5): the super-admin alone. A file or a zip is answered raw (its own
# type, X-Name / X-Files / X-Bytes exposed through CORS), so a GB of memory: a zip of up to archive_admin.ZIP_MAX is
# built in memory, so at most four requests per instance. Five minutes: a delete stops starting new objects after
# archive_admin.DELETE_BUDGET_S and answers what is `left`, which the app deletes in a next call — never killed between
# a hold released and its delete. No AI calls, no shared state.
@https_fn.on_request(cors=_CORS, timeout_sec=300, memory=options.MemoryOption.GB_1, cpu=1, concurrency=4)
def archive(req: https_fn.Request) -> https_fn.Response:
    if req.method != "POST":
        return _json({"error": "POST only"}, 405)
    body = _body(req)
    if body.get("ping") is True:
        _warm()
        return _json({"ok": True, "warm": True})
    decoded = _verified(req)
    if not decoded:
        return _json({"error": E_SESSION}, 401)
    if decoded.get("role") != "superadmin":
        return _json({"error": core.E_NO_RIGHTS}, 403)
    try:
        out = archive_admin.run(_db(), storage.bucket(), {"uid": decoded["uid"], "role": decoded.get("role")}, body)
        if "raw" in out:
            return https_fn.Response(out["raw"], status=200, headers=out["headers"])
        status = out.pop("status", None)
        return _json(out, status or (400 if out.get("error") else 200))
    except Exception:
        return _server_error("archive")
