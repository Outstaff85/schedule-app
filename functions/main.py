"""The `functions/` codebase's entry points. Form 101 (docs/form101.md): no unsigned Form 101 is stored (documents plan
N4) — `fill_form_101` only answers the warm-up, the builders' self-check and `E_RELOAD`; the build itself,
`build_form101_pdf`, is the frozen builder of the version its payload names, else the current one (builders/), fed by
the worker / employer values the manager app sends (`form101Payload`, src/manager/logic/form101.ts) and the scanned
pages and signature the app keeps in Storage (`scanPages`, docs/contracts.md → Scanned pages), called by `worker_docs`
(the preview, Download data) and the signing.

The same module also holds the scanner's training-data function (`scan_feedback`), the entry points of the contract
templates and the signing (contracts.py, signing.py) and the worker's documents built on request (workerdocs.py).
"""
import datetime
import json
import logging
import pathlib
import threading
import uuid

import firebase_admin
from firebase_admin import auth as fb_auth
from firebase_functions import https_fn, options
from firebase_functions.params import SecretParam
from werkzeug.exceptions import RequestEntityTooLarge

# Only the light modules at import (C21): builders (pymupdf, bidi, PIL, the frozen builders and their assets' hash
# check), contracts, signing and workerdocs are imported by the handlers that need them, so scan_feedback and the
# warm-up of fill_form_101 never load the PDF stack.
import datastore
import feedback
import gate

# Frankfurt, next to Firestore and Storage (2026-10-24).
options.set_global_options(region="europe-west3")


_app_lock = threading.Lock()


def _init_app():
    """The default Firebase app, made once: two first requests on a cold instance (concurrency 20) never both make it
    (the second would raise ValueError) — the check is repeated under the lock, as functions-auth's `_db()` does."""
    if not firebase_admin._apps:
        with _app_lock:
            if not firebase_admin._apps:
                firebase_admin.initialize_app()


def _verify_token(token):
    """The claims of a verified, not revoked Firebase ID token (gate.claims_of)."""
    _init_app()
    return fb_auth.verify_id_token(token, check_revoked=True)


def _ping_response(payload):
    """Warm-up call from the app ({"ping": true}, 2026-10-01): wakes a cold
    instance while the user is still taking photos / filling the worker
    form, so the real request that follows doesn't pay the cold start.
    Returns a response for a ping, None otherwise."""
    if isinstance(payload, dict) and payload.get("ping") is True:
        return https_fn.Response(json.dumps({"ok": True, "warm": True}), status=200, mimetype="application/json")
    return None


def build_form101_pdf(p, *args, **kw):
    """builders.build_form101 (the frozen builder of the version a payload names), the builders imported on the first
    build — their import checks the template's and the font's hashes (builders.check_assets)."""
    from builders import build_form101
    return build_form101(p, *args, **kw)


_selftest_lock = threading.Lock()
_selftest_answer = None


def _selftest():
    """builders.selftest's answer, built once per instance and only one at a time, a failure kept like an answer: the
    call needs no login, so calls at once wait for the one build, and a failure is not built again by each caller."""
    global _selftest_answer
    with _selftest_lock:
        if _selftest_answer is None:
            try:
                from builders import selftest
                _selftest_answer = selftest.answer()
            except Exception as e:
                _selftest_answer = {"ok": False, "error": type(e).__name__}
        return _selftest_answer


# fill_form_101's answer to a build call from a device that has not reloaded since N4.
E_RELOAD = "E_RELOAD"


@https_fn.on_request(
    cors=options.CorsOptions(cors_origins="*", cors_methods=["post"]),
    memory=options.MemoryOption.GB_1,
    cpu=1,
    concurrency=20,
    timeout_sec=60,
)
def fill_form_101(req: https_fn.Request) -> https_fn.Response:
    """Kept as the warm-up and the builders' self-check endpoint (documents plan N6): it builds nothing for the app any
    more — the unsigned Form 101 is never stored (N4), its preview is built on request by `worker_docs`. Every other call
    is answered {"error": "E_RELOAD"} (410), so a device that has not reloaded since N4 fails loudly.
    {"ping": true}: the warm-up answer. {"ping": true, "selftest": true}: a fixed input built by the current builder, its
    hashes, compared with tests/auth/builder_golden.json after each deploy (scripts/builder_selfcheck.py); no login, no
    worker's data."""
    if req.method != "POST":
        return https_fn.Response(json.dumps({"error": "POST only"}), status=405, mimetype="application/json")
    # force=True: parse the JSON body whatever Content-Type the caller sent
    # (Flask's get_json() otherwise returns None for text/plain).
    payload = req.get_json(silent=True, force=True) or {}
    if isinstance(payload, dict) and payload.get("ping") is True and payload.get("selftest") is True:
        return _json(_selftest())
    pong = _ping_response(payload)
    if pong:
        return pong
    return https_fn.Response(json.dumps({"error": E_RELOAD}), status=410, mimetype="application/json")


# ===== The scanner's training data (scan_feedback below) =====
# The site's scanner is the lab's page (docs/scan.md); the server keeps only the training data.
# The scanner's model version: the same as scripts/scan/models-version (tests/auth checks it),
# written into each kept example.
MODEL_PREFIX = "models/scan/" + (pathlib.Path(__file__).parent / "scan_models_version.txt").read_text().strip() + "/"
SITE_VERSION = MODEL_PREFIX.rstrip("/").rsplit("/", 1)[-1]  # the site's version (a lab example names its own)
MODEL_BUCKETS = ("schedule-odinson.firebasestorage.app", "schedule-odinson.appspot.com")


_bucket_found = None
_bucket_lock = threading.Lock()


def _model_bucket(storage):
    """The project's default bucket (one of its two possible names): found once per instance (its probe, a Storage list,
    is not paid again on every contract, signing or worker_docs call); a failed probe is not kept — the next call tries
    again."""
    global _bucket_found
    if _bucket_found is None:
        with _bucket_lock:
            if _bucket_found is None:
                _bucket_found = _probe_bucket(storage)
    return _bucket_found


def _probe_bucket(storage):
    _init_app()
    last = None
    for name in MODEL_BUCKETS:
        try:
            b = storage.bucket(name)
            # listing needs only the objects' read right (exists() also needs storage.buckets.get)
            next(iter(b.list_blobs(max_results=1)), None)
            return b
        except Exception as e:  # not this project's bucket name
            last = e
    raise RuntimeError(f"no Storage bucket reachable: {last}")


# The server's Hugging Face token, in Secret Manager (docs/hf-plan.md → H1): it may only write to
# the private bucket (the server never needs to read it back: an attempt's firm is kept in Firestore scanAttempts);
# scan_feedback gets it as the environment variable datastore.py reads.
HF_DATA_TOKEN = SecretParam("HF_DATA_TOKEN")


# How the scan window uses the document type model on the phone (Admin → Scanner, docs/hf-plan.md →
# The way a model replaces the AI): "off" — not used; "shadow" — Haiku types the page, the model's
# answer only recorded (doctypeShadow), never trusted; "mixed" — a page it is sure of needs no Haiku.
# scanSettings/current.doctypeMode, read by the scan window ("mode"); shadow until the super-admin moves it on.
DOCTYPE_MODES = ("off", "shadow", "mixed")


def _json(obj, status=200):
    return https_fn.Response(json.dumps(obj, default=str), status=status, mimetype="application/json")


_log = logging.getLogger(__name__)
# A failure the caller cannot fix (a bug, Storage or Firestore not answering): the caller is told only this and the
# error's id, never the exception's own text (it may name paths, buckets or other firms' ids); the id is in the log
# beside the traceback. A ValueError of contract_templates / sign_documents is an expected refusal: its own text, 400.
E_SERVER = "Server error — try again. If it happens again, give this error id: {}"


def _server_error(where):
    """The 500 answer for the exception being handled (called inside `except`): logged with its traceback under a new
    short id, answered {"error": E_SERVER with the id, "errorId": id}."""
    error_id = uuid.uuid4().hex[:12]
    _log.exception("%s failed (error id %s)", where, error_id)
    return _json({"error": E_SERVER.format(error_id), "errorId": error_id}, 500)


# scan_feedback's largest body a valid call can carry (feedback.py's limits: a full document's six pages of at most
# 3 MB each, base64, and its reads; ten scan attempts of 1.5 MB; twenty page copies), with room for the other fields.
# A body over it is refused (413) before it is read, so no oversized body is ever held in memory.
def _b64_len(n):
    return (n + 2) // 3 * 4


SCAN_MAX_BODY = max(feedback.DOC_MAX_PAGES * _b64_len(feedback.DOC_MAX_PAGE_BYTES) + 2 * feedback.DOC_MAX_READ_BYTES,
                    feedback.MAX_ATTEMPTS * _b64_len(feedback.MAX_ATTEMPT_BYTES),
                    feedback.MAX_EXAMPLES * 2 * _b64_len(feedback.MAX_IMAGE_BYTES)) + 1_000_000
E_BODY_TOO_BIG = "The request is too large"

# scan_feedback's bodies in memory at once on one instance (512 MiB, concurrency 20): each call reserves BODY_FACTOR × its
# Content-Length (SCAN_MAX_BODY for a body sent without one) — the body, its parsed JSON and the decoded JPEGs are about
# three copies — from SCAN_MEMORY_BUDGET before it is read, and gives it back when answered (finally). No room: 429 with
# Retry-After at once, nothing read — about three of the largest full documents at a time, any number of small calls.
SCAN_MEMORY_BUDGET = 256 * 1024 * 1024
BODY_FACTOR = 3
RETRY_AFTER_S = 5
E_BUSY = "The server is busy — try again in a few seconds"
_budget_lock = threading.Lock()
_budget_used = 0


def _reserve(n):
    """True and n bytes taken from SCAN_MEMORY_BUDGET, or False when they are not free (nothing taken)."""
    global _budget_used
    with _budget_lock:
        if _budget_used + n > SCAN_MEMORY_BUDGET:
            return False
        _budget_used += n
        return True


def _release(n):
    global _budget_used
    with _budget_lock:
        _budget_used = max(0, _budget_used - n)


def _busy():
    return https_fn.Response(json.dumps({"error": E_BUSY, "retryAfter": RETRY_AFTER_S}), status=429, mimetype="application/json",
                             headers={"Retry-After": str(RETRY_AFTER_S)})


def _body_too_big(req, limit):
    """A 413 answer when the body's Content-Length is over `limit` bytes, told before it is read. A body sent without
    one (chunked) is never read past the limit (Flask's max_content_length): cut there, it is no JSON and is taken as
    an empty call, or the reader raises RequestEntityTooLarge, answered 413 by the caller. None when it may be read."""
    if req.content_length is not None and req.content_length > limit:
        return _json({"error": E_BODY_TOO_BIG}, 413)
    req.max_content_length = limit
    return None


def collects_documents(db, tenant_id):
    """Whether a firm's full documents are collected (docs/hf-plan.md → H8a): on unless the
    super-admin turned it off (tenants/<id>/settings/scan.collectDocuments == false)."""
    if not tenant_id:
        return False
    snap = db.collection("tenants").document(tenant_id).collection("settings").document("scan").get()
    return (snap.to_dict() or {}).get("collectDocuments") is not False


def _scan_settings(payload, db):
    """Admin → Scanner (a super-admin): {"action": "settings"} → the document type model's mode and
    every firm's full-document collection; {"action": "setSettings", "doctypeMode"?, "collect"?: {tenantId: bool}}."""
    ref = db.collection("scanSettings").document("current")
    scan_of = lambda tid: db.collection("tenants").document(tid).collection("settings").document("scan")
    if payload.get("action") == "setSettings":
        mode = payload.get("doctypeMode")
        if mode is not None and mode not in DOCTYPE_MODES:
            return _json({"error": "unknown mode"}, 400)
        batch = db.batch()  # the mode and every firm's switch in one commit
        if mode is not None:
            batch.set(ref, {"doctypeMode": mode}, merge=True)
        for tid, on in (payload.get("collect") or {}).items():
            if isinstance(tid, str) and tid and "/" not in tid and isinstance(on, bool):
                batch.set(scan_of(tid), {"collectDocuments": on}, merge=True)
        batch.commit()
    cur = ref.get().to_dict() or {}
    # every firm's switch in one get_all (collects_documents' rule: on unless collectDocuments is false)
    ids = [t.id for t in db.collection("tenants").stream()]
    found = {}
    for snap in (db.get_all([scan_of(t) for t in ids]) if ids else []):
        path = snap.reference.path if isinstance(snap.reference.path, str) else "/".join(snap.reference.path)
        found[path.split("/")[1]] = snap.to_dict() if snap.exists else None
    collect = {t: (found.get(t) or {}).get("collectDocuments") is not False for t in ids}
    return _json({"ok": True, "doctypeMode": cur.get("doctypeMode") if cur.get("doctypeMode") in DOCTYPE_MODES else "shadow", "collect": collect})


E_NOT_OWN = "Worker not found"


def own_worker(db, claims, wid, seen=None):
    """Whether this login may name the worker in its training data: a manager-side login any id (as before); a supplier
    login (gate.scan_claims_of) only a worker of its own firm whose supplierId is its own (docs/portals.md: a supplier
    only ever reaches its own workers). seen: {id: answer}, so a batch asks Firestore once per worker."""
    if claims.get("role") != "supplier":
        return True
    wid = feedback.worker_id(wid)
    if seen is not None and wid in seen:
        return seen[wid]
    ok = False
    if wid and "/" not in wid and claims.get("tenantId") and claims.get("supplierId"):
        snap = db.collection("tenants").document(str(claims["tenantId"])).collection("workers").document(wid).get()
        ok = bool(snap.exists and (snap.to_dict() or {}).get("supplierId") == claims["supplierId"])
    if seen is not None:
        seen[wid] = ok
    return ok


def _scan_document(payload, claims, db, stats_ref, storage):
    """A full document with the fields the user saved (H8a): kept when the firm collects them."""
    from firebase_admin import firestore
    # a super-admin has no firm of its own: its scan belongs to the firm it is viewing
    tenant = claims.get("tenantId") or ""
    if not tenant and claims.get("role") == "superadmin" and isinstance(payload.get("asTenantId"), str):
        tenant = payload["asTenantId"]
    if not own_worker(db, claims, payload.get("workerId")):  # a supplier's document names its own worker
        return _json({"error": E_NOT_OWN}, 403)
    if not collects_documents(db, tenant):
        return _json({"ok": True, "kept": False, "why": "off for this firm"})
    doc, why = feedback.check_document(payload)
    if not doc:
        return _json({"error": why}, 400)
    now = datetime.datetime.now(datetime.timezone.utc)
    doc_id = db.collection("scanTraining").document().id
    base = f"documents/{tenant}/{now:%Y-%m}/{doc_id}"
    # the pages and the record naming them: one commit to the bucket (two steps in Firebase when it refuses)
    datastore.put_with_records([([(f"{base}/page-{i + 1}.jpg", pg["image"]) for i, pg in enumerate(doc["pages"])], f"{base}/record.json",
                                 lambda paths: datastore.as_json(feedback.document_record(doc, tenant, now, doc_id, paths)))],
                               lambda: _model_bucket(storage))
    # the real documents by kind (feedback.real_kinds): all time and since the last training (publish.py clears it)
    kinds = feedback.real_kinds(doc)
    real = {"realDocs": {k: firestore.Increment(1) for k in kinds}, "realDocsSince": {k: firestore.Increment(1) for k in kinds}} if kinds else {}
    stats_ref.set({"documentsSince": firestore.Increment(1), "documents": firestore.Increment(1),
                   "fieldsCorrected": firestore.Increment(len(doc["corrected"])), "updatedAt": now,
                   **{k: firestore.Increment(n) for k, n in {**feedback.mrz_counts(doc), **feedback.he_counts(doc),
                                                             **feedback.reader_counts(doc)}.items()}, **real}, merge=True)
    return _json({"ok": True, "kept": True})


def _scan_attempts(payload, claims, db, stats_ref, storage):
    """Every scan attempt (S8): {"action": "attempt", "attempts": [...]} from the scanner on the
    site or in the lab, sent as each attempt is decided (any manager login). Each goes to
    attempts/new/<source>/<YYYY-MM-DD>/<id>/ (picture.jpg + answer.json) and counts toward the
    training (attemptsSince; not one closed without Done that no one looked at); none for a firm whose collection is off (collects_documents). Each kept one also gets
    an owner note, Firestore scanAttempts/<feedback.attempt_key(folder)> {tenantId, dir, createdAt}: a later
    outcome is checked against it (the server's bucket token may only write). → the folder of each kept attempt,
    for a later outcome."""
    from firebase_admin import firestore
    attempts = payload.get("attempts")
    if not isinstance(attempts, list) or not attempts:
        return _json({"error": "no attempts"}, 400)
    tenant = claims.get("tenantId") or ""
    if not feedback.attempts_wanted(tenant, tenant and collects_documents(db, tenant)):
        return _json({"ok": True, "kept": 0, "refused": 0, "dirs": {}, "why": "off for this firm"})
    now = datetime.datetime.now(datetime.timezone.utc)
    bucket = []
    fb = lambda: bucket[0] if bucket else (bucket.append(_model_bucket(storage)) or bucket[0])
    dirs, refused, teach, groups = {}, 0, 0, []
    for raw in attempts[:feedback.MAX_ATTEMPTS]:
        a, why = feedback.check_attempt(raw)
        if not a:
            refused += 1
            continue
        base = feedback.attempt_dir(a, now)
        groups.append(([(f"{base}/picture.jpg", a["picture"])], f"{base}/answer.json",
                       lambda paths, a=a: datastore.as_json(feedback.attempt_record(a, claims.get("tenantId"), now, paths[0]))))
        dirs[a["id"]] = base
        teach += a["outcome"] != "closed"   # one no one looked at (closed without Done) is kept, but makes no training due
    if groups:
        # every picture and answer in one commit to the bucket (each two steps in Firebase when it refuses), then the
        # owner notes in one Firestore batch
        datastore.put_with_records(groups, fb)
        notes = db.batch()
        for base in dirs.values():
            notes.set(db.collection("scanAttempts").document(feedback.attempt_key(base)), {"tenantId": tenant, "dir": base, "createdAt": now})
        notes.commit()
    if dirs:
        stats_ref.set({"attemptsSince": firestore.Increment(teach), "attempts": firestore.Increment(len(dirs)), "updatedAt": now}, merge=True)
    return _json({"ok": True, "kept": len(dirs), "refused": refused, "dirs": dirs})


# why a later outcome is refused → its status (else 400)
OUTCOME_STATUS = {"no such attempt": 404, "not this firm's attempt": 403}


def _attempt_owner(db, base, fb):
    """Who an attempt belongs to → {"tenantId"} or None: its owner note (scanAttempts, written as it was kept), else —
    an attempt kept before the notes — its answer.json read back where it went (datastore.get: from Firebase, or from
    the bucket only where the server's token may read it)."""
    snap = db.collection("scanAttempts").document(feedback.attempt_key(base)).get()
    note = snap.to_dict() if snap.exists else None
    if isinstance(note, dict) and note.get("dir") == base:
        return {"tenantId": note.get("tenantId") or ""}
    raw = datastore.get(f"{base}/answer.json", fb)
    try:
        answer = json.loads(raw) if raw else None
    except ValueError:
        return None
    return answer if isinstance(answer, dict) else None


def _scan_attempt_outcome(payload, claims, db, storage):
    """A later outcome of a kept attempt: {"action": "attemptOutcome", "dir", "outcome", "page"?, "workerId"?} —
    "deleted" (a page deleted from its batch; page: which, none for all) or "saved" (the worker window saved after
    the scan, with the worker's id). Only a login of the attempt's own firm (its owner note's tenantId, _attempt_owner)
    may add one → outcome-<time>.json beside it: {outcome, page, workerId, at}."""
    base = feedback.outcome_dir(payload.get("dir"))
    if not base or payload.get("outcome") not in feedback.LATER_OUTCOMES:
        return _json({"error": "bad outcome"}, 400)
    fb = lambda: _model_bucket(storage)
    answer = _attempt_owner(db, base, fb)
    out, why = feedback.check_outcome(payload, claims.get("tenantId"), answer)
    if not out:
        return _json({"error": why}, OUTCOME_STATUS.get(why, 400))
    if out["workerId"] and not own_worker(db, claims, out["workerId"]):  # a supplier's "saved" names its own worker
        return _json({"error": E_NOT_OWN}, 403)
    now = datetime.datetime.now(datetime.timezone.utc)
    datastore.put([(f"{base}/outcome-{now:%Y%m%dT%H%M%S%f}.json", datastore.as_json({**out, "at": now}))], fb)
    return _json({"ok": True})


def _scan_add(payload, claims, db, stats_ref, storage):
    """The scan window's page examples: {"action": "add", "examples": [...]} (feedback.check). Pages whose
    corners moved or whose document type changed (and one right page in five) are kept with their copies, the
    rest only counted; a firm whose collection the super-admin turned off (collects_documents) keeps no copy —
    its pages are only counted. A lab example keeps the version the lab names, a site one the site's."""
    from firebase_admin import firestore
    examples = payload.get("examples")
    if not isinstance(examples, list) or not examples:
        return _json({"error": "no examples"}, 400)
    tenant = claims.get("tenantId") or ""
    wanted = []  # whether this login's copies are kept, asked once
    copies = lambda: wanted[0] if wanted else (wanted.append(feedback.attempts_wanted(tenant, tenant and collects_documents(db, tenant))) or wanted[0])
    now = datetime.datetime.now(datetime.timezone.utc)
    bucket = []
    fb = lambda: bucket[0] if bucket else (bucket.append(_model_bucket(storage)) or bucket[0])
    kept = right = bad = fixes = 0
    moved_sum = 0.0
    doctypes, shadow, owned = {}, {}, {}
    pending = []  # (Firestore ref, example, its copies) kept: stored together below
    for raw in examples[:feedback.MAX_EXAMPLES]:
        ex, why = feedback.check(raw)
        # a supplier's example names only its own worker (a device's queue may still hold another login's): refused
        if not ex or (ex["workerId"] and not own_worker(db, claims, ex["workerId"], owned)):
            bad += 1
            continue
        if not feedback.correction(ex):
            right += 1
        for k, n in feedback.shadow_counts(ex).items():
            shadow[k] = shadow.get(k, 0) + n
        if not feedback.kept(ex) or not copies():
            continue
        ex["model"] = feedback.example_version(ex, SITE_VERSION)  # the version that gave these corners and this type
        ref = db.collection("scanTraining").document()
        files = []
        if ex["image"] is not None:
            files.append((f"edges/{now:%Y-%m}/{ref.id}.jpg", ex["image"]))
        if ex["pageImage"] is not None:
            files.append((f"doctype/{now:%Y-%m}/{ref.id}.jpg", ex["pageImage"]))
            doctypes[ex["doctypeFixed"]] = doctypes.get(ex["doctypeFixed"], 0) + 1
        pending.append((ref, ex, files))
        kept += 1
        fixes += feedback.edges_correction(ex)
        moved_sum += ex["moved"]
    if pending:
        _keep_examples(db, pending, claims.get("tenantId"), now, fb)
    # edgesSince counts the corrections only: they make a retraining due, the kept right pages do not
    # doctypesSince: the page copies of each document type (by the type the user left), for the document type model
    update = {"edgesSince": firestore.Increment(fixes), "kept": firestore.Increment(kept),
              "right": firestore.Increment(right), "movedSum": firestore.Increment(moved_sum), "updatedAt": now}
    if doctypes:  # an empty map under merge would wipe the counts
        update["doctypesSince"] = {k: firestore.Increment(n) for k, n in doctypes.items()}
    update.update({k: firestore.Increment(n) for k, n in shadow.items()})
    stats_ref.set(update, merge=True)
    return _json({"ok": True, "kept": kept, "right": right, "refused": bad})


def _keep_examples(db, pending, tenant_id, now, fb):
    """The kept page examples [(ref, example, copies)]: with the token, every copy and every record (the record beside
    its copies, nothing about the example in Firebase) in ONE commit to the bucket; without it, or when the bucket
    refuses, each example's copies in Firebase and its record in Firestore (with its copies' paths) — the records in
    one Firestore batch."""
    def record(ex, files, paths):
        stored = dict(zip([f[0].split("/", 1)[0] for f in files], paths))
        return feedback.record(ex, tenant_id, now, stored.get("edges"), stored.get("doctype"))
    if datastore.on_hf():
        add = []
        for ref, ex, files in pending:
            rec = record(ex, files, [p for p, _ in files])
            rec.pop("deleteAt", None)
            add += files + [(f"records/{now:%Y-%m}/{ref.id}.json", datastore.as_json({"id": ref.id, **rec}))]
        if datastore.commit_hf(add):
            return
        keep = lambda files: datastore.to_firebase(files, fb)  # refused: straight to Firebase, not asked again
    else:
        keep = lambda files: datastore.put(files, fb)
    batch = db.batch()
    for ref, ex, files in pending:
        batch.set(ref, record(ex, files, keep(files)))
    batch.commit()


@https_fn.on_request(
    cors=options.CorsOptions(cors_origins="*", cors_methods=["post"]),
    memory=options.MemoryOption.MB_512,
    cpu=1,
    concurrency=20,
    timeout_sec=120,
    secrets=[HF_DATA_TOKEN],  # writes to the private training-data bucket (datastore.py); reads only its size (usage.py)
)
def scan_feedback(req: https_fn.Request) -> https_fn.Response:
    """The scanner's training examples (feedback.py; docs/scan-plan.md → S6).
    {"action": "add", "examples": [...]} from the scan window's Done and the scanner lab (any manager
    login, and a supplier login for its own scans — gate.scan_claims_of, own_worker; _scan_add): pages whose document type changed (and one right page in five) are kept, the rest only counted.
    {"action": "document", "pages", "read", "reads", "scanned", "saved", "workerId", "sessionId", "mrzShadow"?, "heShadow"?} from
    the save of the worker window after a scan: a full document for the field reader model (H8a), with the
    passport zone reader's answer in shadow (H8b; counted: mrzShadowPassports / mrzShadowRight / mrzAiRight)
    and the Hebrew field reader's (H8c; counted: heShadowCards / heShadowRight / heAiRight).
    {"action": "attempt", "attempts": [...]} / {"action": "attemptOutcome", "dir", "outcome", "workerId"?} from
    the scanner (S8): every scan attempt, for the training, and what became of it (a page deleted, the worker saved).
    {"action": "deleteLoop", "ids": [...]} (a super-admin): the automatic training cycle's reports of those ids deleted
    (feedback.drop_loop_reports). {"action": "stats"} (a super-admin): the counts, and whether retraining is due — the edges, the document type, the
    scan attempts, and the readers (passportsSince / idCardsSince against REAL_NEEDED: the real passports and ID cards
    saved since each reader's last training, feedback.reader_counts), and the automatic training cycle's reports
    (_scan_stats: "loop").
    The files go to the private Hugging Face bucket once the server has its token, else to
    Firebase Storage training/ (datastore.py)."""
    if req.method != "POST":
        return _json({"error": "POST only"}, 405)
    too_big = _body_too_big(req, SCAN_MAX_BODY)
    if too_big:
        return too_big
    need = BODY_FACTOR * (req.content_length if req.content_length is not None else SCAN_MAX_BODY)
    if not _reserve(need):
        return _busy()
    try:
        payload = req.get_json(silent=True, force=True) or {}
        pong = _ping_response(payload)
        if pong:
            return pong
        # a supplier login only for a scan's writes (gate.SUPPLIER_SCAN_ACTIONS), naming only its own workers
        status, error, claims = gate.scan_claims_of(req.headers, _verify_token, payload.get("action"))
        if status:
            return _json({"error": error}, status)
        from firebase_admin import firestore, storage
        db = firestore.client()
        stats_ref = db.collection("scanTrainingStats").document("current")
        if payload.get("action") in ("settings", "setSettings"):
            if claims.get("role") != "superadmin":
                return _json({"error": "Only the super-admin sees the scanner's training"}, 403)
            return _scan_settings(payload, db)
        if payload.get("action") == "mode":  # the scan window (any manager login): how to use the document type model
            cur = db.collection("scanSettings").document("current").get().to_dict() or {}
            return _json({"ok": True, "doctypeMode": cur.get("doctypeMode") if cur.get("doctypeMode") in DOCTYPE_MODES else "shadow"})
        if payload.get("action") == "deleteLoop":   # Admin → Scanner → Automatic training: the super-admin deletes reports
            if claims.get("role") != "superadmin":
                return _json({"error": "Only the super-admin sees the scanner's training"}, 403)
            ids = payload.get("ids")
            if not isinstance(ids, list) or not ids or len(ids) > 100:
                return _json({"error": "ids: a list of 1–100 cycle ids"}, 400)
            ref = db.collection("scanTrainingStats").document(feedback.LOOP_DOC)

            @firestore.transactional
            def drop(tx):
                doc, n = feedback.drop_loop_reports((ref.get(transaction=tx).to_dict() or {}), ids)
                tx.set(ref, doc)
                return n
            return _json({"ok": True, "deleted": drop(db.transaction())})
        if payload.get("action") == "usage":  # Admin → Archive → Storage used: Firebase Storage and Hugging Face, in bytes
            if claims.get("role") != "superadmin":
                return _json({"error": "Only the super-admin sees the storage used"}, 403)
            import usage
            # kept in Firestore storageUsage/current for usage.FRESH_S; "refresh": count again now
            return _json(usage.usage(storage.bucket(), db, refresh=payload.get("refresh") is True))
        if payload.get("action") == "stats":
            if claims.get("role") != "superadmin":
                return _json({"error": "Only the super-admin sees the scanner's training"}, 403)
            return _json(_scan_stats(db, stats_ref))
        if payload.get("action") == "document":
            return _scan_document(payload, claims, db, stats_ref, storage)
        if payload.get("action") == "attempt":
            return _scan_attempts(payload, claims, db, stats_ref, storage)
        if payload.get("action") == "attemptOutcome":
            return _scan_attempt_outcome(payload, claims, db, storage)
        return _scan_add(payload, claims, db, stats_ref, storage)
    except RequestEntityTooLarge:   # a body sent without its length, over SCAN_MAX_BODY (_body_too_big)
        return _json({"error": E_BODY_TOO_BIG}, 413)
    except Exception:
        return _server_error("scan_feedback")
    finally:
        _release(need)


def _scan_stats(db, stats_ref):
    """scan_feedback {"action": "stats"} (a super-admin's): the counts and what is due — the edges, the document type,
    the scan attempts, the readers — and "loop": the automatic training cycle's latest report and the last 20 (the
    owner's PC writes scanTrainingStats/loop, scripts/scan-train/loop_report.py; feedback.loop_reports)."""
    stats = (stats_ref.get().to_dict() or {})
    loop = db.collection("scanTrainingStats").document(feedback.LOOP_DOC).get().to_dict() or {}
    return {"ok": True, "stats": stats, "due": feedback.edges_since(stats) >= feedback.RETRAIN_AT, "edgesSince": feedback.edges_since(stats),
            "doctypes": feedback.doctype_counts(stats), "doctypesDue": feedback.doctypes_due(stats),
            "attemptsSince": feedback.attempts_since(stats), "attemptsAt": feedback.ATTEMPTS_AT, "attemptsDue": feedback.attempts_due(stats),
            **feedback.readers_due(stats), "realDocs": feedback.real_counts(stats), "loop": feedback.loop_reports(loop)}


# ===== Contract templates (contracts.py; docs/contracts.md → Contract templates) =====

@https_fn.on_request(
    cors=options.CorsOptions(cors_origins="*", cors_methods=["post"]),
    memory=options.MemoryOption.GB_1,
    cpu=1,
    concurrency=20,
    # a Word file's prepare converts twice (the file and its sample filled in Word, side by side), each up to 110 s on a
    # cold docx2pdf service (two instances may both start cold): 300 s, so a cold start never cuts the upload off
    timeout_sec=300,
)
def contract_templates(req: https_fn.Request) -> https_fn.Response:
    """Admin → Contract templates: {"action": "list" | "file" | "prepare" | "sample" | "save" |
    "update" | "delete" | "seal" | "sealSave" | "sealDelete", …} from a manager login of the firm (contracts.run;
    the firm's signature and stamp: seal.py). No shared state per
    request: the uploads of several files are sent at once (CLAUDE.md → Parallel AI calls)."""
    if req.method != "POST":
        return _json({"error": "POST only"}, 405)
    try:
        payload = req.get_json(silent=True, force=True) or {}
        pong = _ping_response(payload)
        if pong:
            return pong
        status, error, claims = gate.claims_of(req.headers, _verify_token)
        if status:
            return _json({"error": error}, status)
        from firebase_admin import firestore, storage
        import contracts
        return _json(contracts.run(firestore.client(), _model_bucket(storage), claims, payload, req.headers.get("Authorization") or ""))
    except ValueError as e:
        return _json({"error": str(e)}, 400)
    except Exception:
        return _server_error("contract_templates")


# ===== One signature for Form 101 and the contract (signing.py; docs/contracts.md → Signing) =====

@https_fn.on_request(
    cors=options.CorsOptions(cors_origins="*", cors_methods=["post"]),
    memory=options.MemoryOption.GB_1,
    cpu=1,
    concurrency=20,
    # 180, not 120: a contract from a Word template waits for the docx2pdf service (a cold LibreOffice and a retry)
    timeout_sec=180,
)
def sign_documents(req: https_fn.Request) -> https_fn.Response:
    """The worker's page ({"token", "action": "mine" | "view" | "sign" | "build"}, the punch link's
    token) and a manager login ({"action": "send" | "list" | "view" | "sign" | "build" | "withdraw" |
    "client…"}, its ID token; `list` also puts a signing not yet on its worker there, signing.apply_pending — the
    browser's `applied` call is gone, documents plan N6), and a client's sign page ({"clientToken", "action": "mine" | "view" |
    "sign" | "build"}, client_signing.py). The two signed PDFs are built by two calls at once (build, which =
    form101 / contract); no shared state per request."""
    if req.method != "POST":
        return _json({"error": "POST only"}, 405)
    try:
        payload = req.get_json(silent=True, force=True) or {}
        pong = _ping_response(payload)
        if pong:
            return pong
        from firebase_admin import firestore, storage
        import signing
        _init_app()
        db, bucket = firestore.client(), _model_bucket(storage)
        build101 = build_form101_pdf
        bearer = (req.headers.get("Authorization") or "").startswith("Bearer ")
        if payload.get("clientToken") and not bearer:  # a client's sign page (client_signing.py): its link's token only
            import client_signing
            return _json(client_signing.run_public(db, bucket, payload, firestore.SERVER_TIMESTAMP))
        if payload.get("token") and not (req.headers.get("Authorization") or "").startswith("Bearer "):
            return _json(signing.run_worker(db, bucket, payload, build101, firestore.SERVER_TIMESTAMP))
        status, error, claims = gate.claims_of(req.headers, _verify_token)
        if status:
            return _json({"error": error}, status)
        return _json(signing.run(db, bucket, claims, payload, build101, firestore.SERVER_TIMESTAMP))
    except ValueError as e:
        return _json({"error": str(e)}, 400)
    except Exception:
        return _server_error("sign_documents")


# ===== The worker's documents built on request (workerdocs.py; docs/workers.md → Download data) =====

@https_fn.on_request(
    cors=options.CorsOptions(cors_origins="*", cors_methods=["post"]),
    memory=options.MemoryOption.GB_1,
    cpu=1,
    # 4, not the 20 of the parallel AI calls: each build holds every page of a worker in memory (docs/backend.md)
    concurrency=4,
    timeout_sec=120,
)
def worker_docs(req: https_fn.Request) -> https_fn.Response:
    """"Download data" with its picker ({"action": "bundle", "workerId", "include": {form101, contract, scans, docs},
    "form101"}), the Form 101 preview ({"action": "form101", "workerId", "form101"}), one stored file ({"action": "file",
    "workerId", "fileId"}) and a signed request's part ({"action": "signed", "workerId", "requestId", "which"}) from a
    manager login with the Workers right (workerdocs.run): answered raw (a PDF, or a stored file's own type) with X-Pages / X-Parts / X-Dropped / X-Withheld /
    X-Name (exposed through CORS), an error as JSON. Built now, never stored."""
    if req.method != "POST":
        return _json({"error": "POST only"}, 405)
    try:
        payload = req.get_json(silent=True, force=True) or {}
        pong = _ping_response(payload)
        if pong:
            return pong
        status, error, claims = gate.claims_of(req.headers, _verify_token)
        if status:
            return _json({"error": error}, status)
        from firebase_admin import firestore, storage
        import workerdocs
        out = workerdocs.run(firestore.client(), _model_bucket(storage), claims, payload, build_form101_pdf)
        if out.get("error"):
            return _json({"error": out["error"]}, out.get("status") or 400)
        return https_fn.Response(out["pdf"], status=200, headers=workerdocs.headers(out))
    except Exception:
        return _server_error("worker_docs")
