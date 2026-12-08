"""The download links revoked, once (docs/documents-plan.md → N6, Q5: the owner's yes of 2026-10-31).

Since N2b every worker's file opens through the server (worker_docs `file` / `signed` / `bundle`, users_admin
loadWorkerPages) and no code opens a file of ours by `docUrl` or `docs[].url` or makes a link (the worker card opens
an entry's `url` only when it has no `fileId`: the ones this script gives an id, the foreign ones it keeps); since N6
the app neither drops a link nor puts one back (saveSchedule writes them as the server holds them, `linksAsStored`), so
only this script takes them off, recording them first. This script takes the old links off the records and revokes the tokens on the files, so a
link copied before stops working.

  python scripts/migrate/download_tokens.py dry-run [--tenant T]   reads and reports; writes nothing
  python scripts/migrate/download_tokens.py apply   [--tenant T]   records, then clears the links and strips the tokens
  python scripts/migrate/download_tokens.py restore [--tenant T]   the links, the file ids it added and the tokens back

The gate: apply refuses (exit 2) while a worker still carries an unsigned stored Form 101 that N4's migration
(unsigned_docs.py) would take off — that migration records the file's token for its own restore, so it runs first.

Firestore, per worker (tenants/<t>/workers/<w>):
  docUrl        a link to one of the worker's own files (tenants/<t>/workers/<w>/…): removed; when the worker has no
                `docFileId` and the file is there, `docFileId` is set to it (`fileIdsAdded`); a link to a file that is
                gone is removed and listed (`linkOnly`). Any other link (Drive, another bucket or worker) is kept
                untouched and listed (`foreignLink`) for the owner.
  docs[].url    the same per entry: an own file's link dropped (its `fileId` set from it when missing and the file is
                there, else listed `linkOnly`); a foreign link kept and listed.
  The record `tenants/<t>/migrations/downloadTokens_<w>` = {docUrl, docsUrls {entry id: url}, fileIdsAdded {docFileId,
  docs [entry ids]}, at} is written first (merged with an earlier one: a stale save that put a link back is cleared again
  by a later apply, the first value kept), then a field update of `docUrl` / `docFileId` / `docs` only, made only while
  the worker is as read (its update time as the precondition; read again and retried on a conflict).
Storage: every object under tenants/<t>/workers/ carrying `firebaseStorageDownloadTokens` has it removed (a metadata
patch); each path and its token are recorded first in tenants/<t>/migrations/downloadTokens_files {files: [{path,
token}]}. A held object is left alone. The clients' files (clients/) are out of scope: the app makes their link when it
opens one (storageUrl).
restore: the links back (an entry's url, the worker's docUrl, the file ids added removed while still the same) and the
tokens back on the files; the records go.

Output: per firm {workers, docUrlCleared, docsUrlCleared, fileIdsAdded, linkOnly [], foreignLink [], objects,
tokensStripped, restored, tokensRestored, failed []}, then TOTAL. Exit 1 on a failure, 2 on a refused run.

Run by the workflow migrate-docs.yml (`download_tokens-dry-run` / `-apply` / `-restore`) — only with the owner's yes,
after N6 is deployed and every manager device has reloaded, and after unsigned_docs apply (docs/documents-plan.md → N6,
the run order). tests/auth/test_migrate_download_tokens.py.
"""

import datetime
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import unsigned_docs  # noqa: E402
from leftovers import url_path  # noqa: E402

BUCKETS = ["schedule-odinson.firebasestorage.app", "schedule-odinson.appspot.com"]
REC = "downloadTokens_"
FILES = "downloadTokens_files"
TOKENS = "firebaseStorageDownloadTokens"
RETRIES = 3


def _now():
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")


def gate(workers):
    """The workers N4's migration would still take a stored unsigned Form 101 off (→ ids): apply waits for it."""
    return sorted(wid for wid, w in workers.items() if unsigned_docs.selected(w) and not unsigned_docs.kept_in_file(w))


def own(t, wid, path):
    return bool(path) and path.startswith(f"tenants/{t}/workers/{wid}/")


def plan_worker(t, wid, w, exists):
    """What apply changes on one worker → (fields or None, record part, report part). exists(path) → bool."""
    fields, rec = {}, {"docUrl": None, "docsUrls": {}, "fileIdsAdded": {"docFileId": None, "docs": []}}
    out = {"docUrlCleared": 0, "docsUrlCleared": 0, "fileIdsAdded": 0, "linkOnly": [], "foreignLink": []}
    url = w.get("docUrl")
    if url:
        p = url_path(url)
        if p and own(t, wid, p):
            rec["docUrl"] = url
            fields["docUrl"] = "DELETE"
            out["docUrlCleared"] += 1
            if not w.get("docFileId"):
                if exists(p):
                    fields["docFileId"] = p
                    rec["fileIdsAdded"]["docFileId"] = p
                    out["fileIdsAdded"] += 1
                else:
                    out["linkOnly"].append({"worker": wid, "field": "docUrl", "path": p})
        else:
            out["foreignLink"].append({"worker": wid, "field": "docUrl", "url": str(url)[:200]})
    docs = w.get("docs") if isinstance(w.get("docs"), list) else []
    new_docs, changed = [], False
    for d in docs:
        if not isinstance(d, dict) or not d.get("url"):
            new_docs.append(d)
            continue
        p = url_path(d["url"])
        if not (p and own(t, wid, p)):
            out["foreignLink"].append({"worker": wid, "field": "docs", "id": d.get("id"), "url": str(d["url"])[:200]})
            new_docs.append(d)
            continue
        e = {k: v for k, v in d.items() if k != "url"}
        rec["docsUrls"][str(d.get("id"))] = d["url"]
        out["docsUrlCleared"] += 1
        if not d.get("fileId"):
            if exists(p):
                e["fileId"] = p
                rec["fileIdsAdded"]["docs"].append(str(d.get("id")))
                out["fileIdsAdded"] += 1
            else:
                out["linkOnly"].append({"worker": wid, "field": "docs", "id": d.get("id"), "path": p})
        new_docs.append(e)
        changed = True
    if changed:
        fields["docs"] = new_docs
    return (fields or None), rec, out


def _merge(old, new):
    """An earlier record kept first: a later apply adds only what it did not have."""
    if not old:
        return new
    out = dict(old)
    out["docUrl"] = old.get("docUrl") or new.get("docUrl")
    out["docsUrls"] = dict(new.get("docsUrls") or {}, **(old.get("docsUrls") or {}))
    fa_o, fa_n = old.get("fileIdsAdded") or {}, new.get("fileIdsAdded") or {}
    out["fileIdsAdded"] = {"docFileId": fa_o.get("docFileId") or fa_n.get("docFileId"),
                           "docs": list(dict.fromkeys((fa_o.get("docs") or []) + (fa_n.get("docs") or [])))}
    return out


def _report():
    return {"workers": 0, "docUrlCleared": 0, "docsUrlCleared": 0, "fileIdsAdded": 0, "linkOnly": [], "foreignLink": [],
            "objects": 0, "tokensStripped": 0, "restored": 0, "tokensRestored": 0, "failed": []}


def _write(db, ref, fields, snap, delete_field):
    """The field update, only while the worker is as read (its update time), where the client offers it."""
    upd = {k: (delete_field if v == "DELETE" else v) for k, v in fields.items()}
    t = getattr(snap, "update_time", None)
    if t is not None and hasattr(db, "write_option"):
        ref.update(upd, option=db.write_option(last_update_time=t))
    else:
        ref.update(upd)


def migrate(db, bucket, mode, tenants=None, delete_field=None, now=None, log=print):
    at = now or _now()
    writes = mode in ("apply", "restore")
    report = {}
    tids = tenants or [d.id for d in db.collection("tenants").stream()]
    for t in tids:
        tref = db.collection("tenants").document(t)
        wcol, mcol = tref.collection("workers"), tref.collection("migrations")
        workers = {d.id: (d.to_dict() or {}) for d in wcol.stream()}
        records = {d.id: (d.to_dict() or {}) for d in mcol.stream() if d.id.startswith(REC)}
        r = _report()
        report[t] = r

        if mode == "restore":
            for rid, rec in records.items():
                if rid == FILES:
                    continue
                wid = rid[len(REC):]
                ref = wcol.document(wid)
                snap = ref.get()
                if not snap.exists:
                    r["failed"].append({"worker": wid, "reason": "the worker is gone"})
                    continue
                w = snap.to_dict() or {}
                fields = {}
                if rec.get("docUrl") and not w.get("docUrl"):
                    fields["docUrl"] = rec["docUrl"]
                added = rec.get("fileIdsAdded") or {}
                if added.get("docFileId") and w.get("docFileId") == added["docFileId"]:
                    fields["docFileId"] = "DELETE"
                urls, drop = rec.get("docsUrls") or {}, set(added.get("docs") or [])
                if urls and isinstance(w.get("docs"), list):
                    docs = []
                    for d in w["docs"]:
                        if isinstance(d, dict) and str(d.get("id")) in urls:
                            d = dict(d, url=urls[str(d.get("id"))])
                            if str(d.get("id")) in drop:
                                d.pop("fileId", None)
                        docs.append(d)
                    fields["docs"] = docs
                r["restored"] += 1
                if fields:
                    _write(db, ref, fields, None, delete_field)
                mcol.document(rid).delete()
            frec = records.get(FILES) or {}
            for f in frec.get("files") or []:
                blob = bucket.get_blob(f.get("path"))
                if blob is None:
                    r["failed"].append({"path": f.get("path"), "reason": "the file is gone"})
                    continue
                blob.metadata = {TOKENS: f.get("token")}
                blob.patch()
                r["tokensRestored"] += 1
            if frec:
                mcol.document(FILES).delete()
            log(t, json.dumps(r, ensure_ascii=False))
            continue

        if mode == "apply":
            waiting = gate(workers)
            if waiting:
                r["failed"].append({"reason": "N4's unsigned_docs migration has not run on these workers yet", "workers": waiting[:50]})
                log(t, json.dumps(r, ensure_ascii=False))
                continue

        exists = lambda p: bucket.get_blob(p) is not None  # noqa: E731
        for wid in workers:
            ref = wcol.document(wid)
            for attempt in range(RETRIES):
                snap = ref.get()
                if not snap.exists:
                    break
                w = snap.to_dict() or {}
                fields, rec, out = plan_worker(t, wid, w, exists)
                if attempt == 0:
                    for k in ("docUrlCleared", "docsUrlCleared", "fileIdsAdded"):
                        r[k] += out[k]
                    r["linkOnly"] += out["linkOnly"]
                    r["foreignLink"] += out["foreignLink"]
                    if fields:
                        r["workers"] += 1
                if not fields or not writes:
                    break
                old = records.get(REC + wid)
                merged = _merge(old, dict(rec, at=at))
                mcol.document(REC + wid).set(merged)  # the record first, outside the worker
                records[REC + wid] = merged
                try:
                    _write(db, ref, fields, snap, delete_field)
                    break
                except Exception as e:  # the worker changed since it was read: read again
                    if attempt == RETRIES - 1:
                        r["failed"].append({"worker": wid, "reason": f"{type(e).__name__}: {e}"[:200]})

        # Storage: the tokens
        frec = dict(records.get(FILES) or {"files": []})
        known = {f["path"] for f in frec.get("files") or []}
        todo = []
        for b in bucket.list_blobs(prefix=f"tenants/{t}/workers/"):
            tok = (getattr(b, "metadata", None) or {}).get(TOKENS)
            if not tok or getattr(b, "temporary_hold", None) or getattr(b, "event_based_hold", None):
                continue
            r["objects"] += 1
            todo.append((b, tok))
        if writes and todo:
            frec["files"] = list(frec.get("files") or []) + [{"path": b.name, "token": tok} for b, tok in todo if b.name not in known]
            frec["at"] = at
            mcol.document(FILES).set(frec)  # the record first
            for b, _tok in todo:
                try:
                    b.metadata = {TOKENS: None}
                    b.patch()
                    r["tokensStripped"] += 1
                except Exception as e:
                    r["failed"].append({"path": b.name, "reason": f"{type(e).__name__}: {e}"[:200]})
        log(t, json.dumps(r, ensure_ascii=False))
    return report


def main(argv):
    mode = argv[1] if len(argv) > 1 else "dry-run"
    if mode not in ("dry-run", "apply", "restore"):
        print(__doc__)
        return 2
    tenants = [argv[argv.index("--tenant") + 1]] if "--tenant" in argv else None
    import firebase_admin
    from firebase_admin import firestore, storage
    firebase_admin.initialize_app(options={"projectId": "schedule-odinson"})
    bucket = None
    for name in BUCKETS:
        b = storage.bucket(name)
        try:
            b.reload()
            bucket = b
            break
        except Exception as e:
            print(f"{name}: {type(e).__name__}", file=sys.stderr)
    if bucket is None:
        print("no Storage bucket reachable", file=sys.stderr)
        return 2
    report = migrate(firestore.client(), bucket, mode, tenants, delete_field=firestore.DELETE_FIELD)
    total = {k: sum(r[k] for r in report.values())
             for k in ("workers", "docUrlCleared", "docsUrlCleared", "fileIdsAdded", "objects", "tokensStripped", "restored",
                       "tokensRestored")}
    for k in ("linkOnly", "foreignLink", "failed"):
        total[k] = sum(len(r[k]) for r in report.values())
    print("TOTAL", mode, json.dumps(total))
    if mode == "apply" and any(f.get("workers") for r in report.values() for f in r["failed"]):
        return 2
    return 1 if total["failed"] else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
