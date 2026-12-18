"""Admin → Archive: the super-admin's own view of the signed archive (documents plan N5; owner, 2026-12-07;
docs/contracts.md → The signed archive, docs/admin.md → Archive pane).

The archive (archive/<firm>/<worker>/Form 101 | Contracts | Scans/…, written by signed_archive.py before a person's
delete) is held: every object carries a temporary hold from its write, with no fixed term, so no ordinary delete removes
it. Only the super-admin lists it, opens a file, downloads a worker's folder as one zip, or deletes from it — a worker's
folder or a whole firm's, a deliberate action confirmed in the app: the holds released, then the files deleted, and each
delete logged in archiveLog/<id> (who, when, firm, worker, the files and their bytes). No other login reaches it — the
`archive` function refuses every other role, and storage.rules keep every browser out of archive/.

run(db, bucket, caller, body) -> a dict: JSON, or {"raw": bytes, "headers": {...}} for a file or a zip; "status" with an
error that is not 400.
"""

import datetime
import io
import re
import time
import uuid
import zipfile
from concurrent.futures import ThreadPoolExecutor
from urllib.parse import quote

import signed_archive

ROOT = signed_archive.ROOT
FILE_MAX = 30 * 1024 * 1024  # under the 32 MiB answer limit of a 2nd-gen function
ZIP_MAX = 30 * 1024 * 1024
LOG_FILES_MAX = 500
EXPOSE = "X-Name, X-Files, X-Bytes"
DELETE_BUDGET_S = 200  # one delete call stops starting new objects after this (the function's timeout is 300 s); the
#                        app calls again for what is left (`left`), so a large firm never dies half way between a hold
#                        released and its delete

E_NO_RIGHTS = "Not enough rights"  # core.E_NO_RIGHTS
E_PATH = "Not an archived file"
E_NOT_FOUND = "The archived folder is gone"
E_FILE_GONE = "The archived file is gone"
E_FILE_TOO_BIG = "The file is too large to open here"
E_ZIP_TOO_BIG = "The folder is too large for one zip — open its files one by one"
E_CONFIRM = "Confirm the delete"
E_NO_FOLDER = "Pick a firm and a worker"
E_UNKNOWN = "Unknown action"


def _now_iso():
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")


def _seg(s):
    """One path segment as the archive writes it, or None: not empty, no '/', not '.' or '..', 200 characters at most."""
    s = str(s if s is not None else "")
    if not s or "/" in s or s in (".", "..") or len(s) > 200 or any(ord(c) < 32 for c in s):
        return None
    return s


def _folder(firm, worker):
    """A worker's folder prefix, always with its trailing slash: "Avi 12" never matches "Avi 123"."""
    f, w = _seg(firm), _seg(worker)
    return f"{ROOT}/{f}/{w}/" if f and w else None


def _inside(path):
    """An archived file's path: under archive/<firm>/<worker>/, no empty, '.' or '..' segment."""
    parts = str(path or "").split("/")
    return len(parts) >= 4 and parts[0] == ROOT and all(p and p not in (".", "..") for p in parts)


NUMBER = re.compile(r"^(?=(?:.*[0-9]))[A-Za-z0-9]{5,}$")


def split_folder(name):
    """A worker folder ("<given surname ID>", signed_archive.worker_folder) -> {name, number}: its last word holding a digit
    and at least five letters or digits is the ID or passport number; "worker <id>" has none."""
    name = str(name or "")
    if name.startswith("worker "):
        return {"name": name, "number": ""}
    words = name.split(" ")
    if len(words) > 1 and NUMBER.match(words[-1]):
        return {"name": " ".join(words[:-1]), "number": words[-1]}
    if len(words) == 1 and NUMBER.match(words[0]):
        return {"name": "", "number": words[0]}
    return {"name": name, "number": ""}


def _iso(t):
    if t is None:
        return ""
    if hasattr(t, "astimezone"):
        return t.astimezone(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")
    return str(t)


def _held(b):
    return bool(getattr(b, "temporary_hold", False)) or bool(getattr(b, "event_based_hold", False))


def _size(b):
    return int(getattr(b, "size", 0) or 0)


def _list(bucket, prefix):
    return [b for b in bucket.list_blobs(prefix=prefix) if not str(b.name).endswith("/")]


def _tree(bucket):
    """Every archived object, grouped: {firm: {worker: [blob]}}; a stray file right under a firm under worker ""."""
    out = {}
    for b in _list(bucket, ROOT + "/"):
        parts = str(b.name).split("/")
        if len(parts) < 3:
            continue
        worker = parts[2] if len(parts) >= 4 else ""
        out.setdefault(parts[1], {}).setdefault(worker, []).append(b)
    return out


def _worker_row(folder, blobs):
    times = sorted(_iso(getattr(b, "time_created", None)) for b in blobs if getattr(b, "time_created", None))
    return dict(split_folder(folder), folder=folder, files=len(blobs),
                documents=len([b for b in blobs if not str(b.name).endswith(".json")]),
                bytes=sum(_size(b) for b in blobs), archivedAt=times[0] if times else "", lastAt=times[-1] if times else "",
                unheld=len([b for b in blobs if not _held(b)]))


def _firms(db):
    """The frozen firm folders (signed_archive.firm_folder, archiveFirms/<tenant id>) -> {folder: {tenantId, name}}."""
    out = {}
    for d in db.collection(signed_archive.FIRMS).stream():
        x = d.to_dict() or {}
        if x.get("folder"):
            out[str(x["folder"])] = {"tenantId": str(x.get("tenantId") or d.id), "name": str(x.get("name") or "")}
    return out


def list_all(db, bucket):
    """The firms' folders, each with its firm's name and tenant id from archiveFirms; a folder written before N5's firm
    folders (by the company name alone) is `legacy`: named by its folder, no tenant id."""
    firms, total, total_bytes = [], 0, 0
    known = _firms(db)
    for firm, workers in sorted(_tree(bucket).items(), key=lambda x: (known.get(x[0], {}).get("name") or x[0]).lower()):
        rows = sorted((_worker_row(w, bl) for w, bl in workers.items() if w), key=lambda r: (r["name"].lower(), r["folder"]))
        n = sum(len(bl) for bl in workers.values())
        size = sum(_size(b) for bl in workers.values() for b in bl)
        total, total_bytes = total + n, total_bytes + size
        info = known.get(firm)
        firms.append({"firm": firm, "name": (info or {}).get("name") or firm, "tenantId": (info or {}).get("tenantId") or "",
                      "legacy": info is None, "files": n, "bytes": size, "workers": rows, "stray": len(workers.get("", []))})
    return {"ok": True, "files": total, "bytes": total_bytes, "firms": firms}


def _kind_folder(rel):
    first = rel.split("/", 1)[0] if "/" in rel else ""
    return first if first in signed_archive.FOLDERS.values() else ""


def files_of(bucket, firm, worker):
    prefix = _folder(firm, worker)
    if not prefix:
        return {"error": E_NO_FOLDER}
    blobs = _list(bucket, prefix)
    if not blobs:
        return {"error": E_NOT_FOUND, "status": 404}
    out = []
    for b in sorted(blobs, key=lambda x: str(x.name)):
        rel = str(b.name)[len(prefix):]
        out.append({"path": str(b.name), "folder": _kind_folder(rel), "name": rel.rsplit("/", 1)[-1], "size": _size(b),
                    "contentType": getattr(b, "content_type", None) or "", "createdAt": _iso(getattr(b, "time_created", None)),
                    "held": _held(b), "note": rel.endswith(".json")})
    return {"ok": True, "folder": dict(split_folder(worker), folder=worker, firm=firm), "files": out}


def _headers(name, ctype, disposition, files=1, size=0):
    return {"Content-Type": ctype, "Content-Disposition": disposition + "; filename=\"archive\"; filename*=UTF-8''" + quote(name),
            "X-Name": quote(name), "X-Files": str(files), "X-Bytes": str(size),
            "Access-Control-Expose-Headers": EXPOSE, "Cache-Control": "no-store"}


def file_of(bucket, path):
    path = str(path or "")
    if not _inside(path):
        return {"error": E_PATH, "status": 400}
    b = bucket.get_blob(path)  # one round trip: the object with its size and type, or None when it is gone
    if b is None:
        return {"error": E_FILE_GONE, "status": 404}
    if _size(b) > FILE_MAX:
        return {"error": E_FILE_TOO_BIG, "status": 413, "bytes": _size(b), "limit": FILE_MAX}
    data = b.download_as_bytes()
    name = path.rsplit("/", 1)[-1]
    ctype = getattr(b, "content_type", None) or ("application/json" if name.endswith(".json") else "application/octet-stream")
    return {"raw": data, "headers": _headers(name, ctype, "inline", 1, len(data))}


ZIP_READERS = 8  # a zip's files downloaded at once
_COMPRESSED = (".pdf", ".jpg", ".jpeg", ".png", ".webp", ".zip", ".docx")


def _compressed(name):
    """True for a file that is already compressed (stored in the zip as it is)."""
    return name.lower().endswith(_COMPRESSED)


def zip_of(bucket, firm, worker):
    prefix = _folder(firm, worker)
    if not prefix:
        return {"error": E_NO_FOLDER}
    blobs = sorted(_list(bucket, prefix), key=lambda x: str(x.name))
    if not blobs:
        return {"error": E_NOT_FOUND, "status": 404}
    total = sum(_size(b) for b in blobs)
    if total > ZIP_MAX:  # before anything is read
        return {"error": E_ZIP_TOO_BIG, "status": 413, "bytes": total, "limit": ZIP_MAX}
    # the files read in parallel (their total is under ZIP_MAX, checked above), written in their sorted order; a PDF
    # or a picture is already compressed, so it is stored as it is (deflating it again costs time and saves nothing)
    with ThreadPoolExecutor(max_workers=ZIP_READERS) as pool:
        contents = list(pool.map(lambda b: b.download_as_bytes(), blobs))
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
        for b, content in zip(blobs, contents):
            name = str(b.name)[len(prefix):]
            z.writestr(name, content, compress_type=zipfile.ZIP_STORED if _compressed(name) else zipfile.ZIP_DEFLATED)
    data = out.getvalue()
    return {"raw": data, "headers": _headers(worker + ".zip", "application/zip", "attachment", len(blobs), total)}


def _by_name(db, uid):
    try:
        snap = db.collection("users").document(str(uid)).get()
        d = (snap.to_dict() or {}) if snap.exists else {}
    except Exception:
        d = {}
    return d.get("fullName") or d.get("username") or ""


def _rehold(bucket, b):
    """A hold put back on an object whose delete failed after its hold was released: it stays protected until the next
    try. -> True when it is held again."""
    try:
        r = bucket.blob(str(b.name))
        r.temporary_hold = True
        r.patch()
        return True
    except Exception:
        return False


def _delete_folder(db, bucket, caller, firm, worker, blobs, scope, deadline=None):
    """One folder's delete, logged first (status deleting), then each object's holds released and the object deleted —
    a delete that fails after its release puts the hold back (_rehold), so a failure never leaves a file unprotected.
    Past the deadline no new object is started: those are `left`, for the next call. The log row then says done, or
    partial with what failed, what is left and anything that could not be held again. A rerun deletes what is left.
    -> (deleted, bytes, failed, left)."""
    prefix = f"{ROOT}/{firm}/" + (worker + "/" if worker else "")
    files = [{"path": str(b.name)[len(prefix):], "size": _size(b)} for b in blobs]
    row = {"at": _now_iso(), "by": caller.get("uid") or "", "byName": _by_name(db, caller.get("uid")), "firm": firm,
           "worker": worker, "scope": scope, "files": files[:LOG_FILES_MAX], "more": max(0, len(files) - LOG_FILES_MAX),
           "count": len(files), "bytes": sum(f["size"] for f in files), "status": "deleting"}
    ref = db.collection("archiveLog").document(uuid.uuid4().hex[:20])
    ref.set(row)
    deleted, deleted_bytes, failed, unheld, error, left = 0, 0, [], [], "", 0
    try:
        for i, b in enumerate(blobs):
            if deadline is not None and time.monotonic() > deadline:
                left = len(blobs) - i
                break
            size = _size(b)  # read before the delete
            released = False
            try:
                if _held(b):
                    b.temporary_hold = False
                    b.event_based_hold = False
                    b.patch()
                    released = True
                b.delete()
                deleted += 1
                deleted_bytes += size
            except Exception as e:
                failed.append(str(b.name))
                error = error or str(e)[:300]
                if released and not _rehold(bucket, b):
                    unheld.append(str(b.name))
    finally:
        ref.update({"status": "done" if not failed and not left and deleted == len(blobs) else "partial", "deleted": deleted,
                    "deletedBytes": deleted_bytes, "failed": failed[:LOG_FILES_MAX], "left": left,
                    "unheld": unheld[:LOG_FILES_MAX], "error": error, "doneAt": _now_iso()})
    return deleted, deleted_bytes, failed, left


def delete(db, bucket, caller, body):
    """A worker's folder (or several of one firm), or a whole firm's (`all`), deleted for good. -> {deleted, bytes,
    failed, left}: `left` > 0 when the call stopped at its time budget — the app calls again for the rest."""
    deadline = time.monotonic() + DELETE_BUDGET_S
    if body.get("confirm") != "delete":
        return {"error": E_CONFIRM}
    firm = _seg(body.get("firm"))
    if not firm:
        return {"error": E_NO_FOLDER}
    if body.get("all") is True:
        groups = _tree(bucket).get(firm, {})
        targets = sorted(groups.items())
        scope = "firm"
    else:
        names = body.get("workers") if isinstance(body.get("workers"), list) else [body.get("worker")]
        targets = []
        for w in names:
            prefix = _folder(firm, w)
            if not prefix:
                return {"error": E_NO_FOLDER}
            blobs = _list(bucket, prefix)
            if blobs:
                targets.append((w, blobs))
        scope = "worker"
    if not targets:
        return {"error": E_NOT_FOUND, "status": 404}
    n, size, failed, left = 0, 0, [], 0
    for worker, blobs in targets:
        if time.monotonic() > deadline:  # not started: no log row, all of it left for the next call
            left += len(blobs)
            continue
        d, s, f, rest = _delete_folder(db, bucket, caller, firm, worker, blobs, scope, deadline)
        n, size, failed, left = n + d, size + s, failed + f, left + rest
    return {"ok": True, "deleted": n, "bytes": size, "failed": failed, "left": left}


def log_rows(db, limit=100):
    try:
        limit = max(1, min(200, int(limit)))
    except (TypeError, ValueError):
        limit = 100
    # the newest `limit` rows only (every row has `at`, an ISO time: its order is the time's), never the whole log
    q = db.collection("archiveLog").order_by("at", direction="DESCENDING").limit(limit)
    return {"ok": True, "rows": [dict(d.to_dict() or {}, id=d.id) for d in q.stream()]}


def run(db, bucket, caller, body):
    """The super-admin's archive actions: list, files, file, zip, delete, log."""
    if (caller or {}).get("role") != "superadmin":
        return {"error": E_NO_RIGHTS, "status": 403}
    action = str(body.get("action") or "")
    if action == "list":
        return list_all(db, bucket)
    if action == "files":
        return files_of(bucket, body.get("firm"), body.get("worker"))
    if action == "file":
        return file_of(bucket, body.get("path"))
    if action == "zip":
        return zip_of(bucket, body.get("firm"), body.get("worker"))
    if action == "delete":
        return delete(db, bucket, caller, body)
    if action == "log":
        return log_rows(db, body.get("limit") or 100)
    return {"error": E_UNKNOWN}

