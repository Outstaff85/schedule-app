"""Removes the stored unsigned Form 101 from the workers, once (docs/documents-plan.md → N4; docs/form101.md →
The migration of the stored unsigned Form 101).

Before N4 the app built every worker's unsigned Form 101 and stored it (`form101/` in Storage, named on the worker by
`docFileId`, with `docUrl`, `docSavedAt`, `docHasSignature`, `docExtraPages`, `docUploadFailed`). Since N4 nothing is
stored until a worker signs: the preview and Download data are built on request (`worker_docs`), from the record, the
scanned pages and the signature. This script takes the old unsigned files off the workers.

  python scripts/migrate/unsigned_docs.py dry-run [--tenant T]   reads and reports (count, bytes, exceptions); writes nothing
  python scripts/migrate/unsigned_docs.py apply   [--tenant T]   records each worker's fields and the file's download
                                                                 token, removes the fields, strips the token; keeps the file
  python scripts/migrate/unsigned_docs.py restore [--tenant T]   (before cleanup) the fields and the token back
  python scripts/migrate/unsigned_docs.py cleanup [--tenant T]   deletes the files `apply` took off (the owner's yes)

Selected: a worker with `docFileId` or `docUrl` that is not signed (no `signedAt`, `signed` or `signedRequestId`).
Never touched: a signed worker; a `docFileId` that is a signing request's Form 101 (`parts.form101.path`: a legacy
signed file); a file under a hold (GCS temporary or event-based). Skipped and listed: a file outside the worker's own
`form101/` folder, and a worker whose PDF may hold what is stored nowhere else (`kept_in_file`): no `scanPages` and
no `assetsFileId`, or (no sidecar) `docHasSignature` with no `sigFileId`, or `docExtraPages` above its stored extra
pages — its photos or signature may exist only inside that PDF (they are extracted into pages first, a separate step
on the owner's yes; until then the app opens that file as it is).

`apply` writes `tenants/<t>/migrations/unsignedDoc_<w>` = {docFileId, docUrl, size, downloadTokens, fields, at}
(`fields`: every removed field's value) first, outside the worker, then a field update deletes `docUrl`, `docFileId`,
`docSavedAt`, `docHasSignature`, `docExtraPages` and `docUploadFailed` (a worker on the old sidecar keeps
`docHasSignature` and `docExtraPages`: its signature and ספח statuses) and sets `docScheme: 2` — an edit made at the
same time is not lost — and strips `firebaseStorageDownloadTokens` from the file, so the old links stop at once. The
file is kept. The app saves a worker as a whole document, so a device holding a copy from before `apply` can put the
fields back: `apply` run again finds such a worker by its record (the same `docFileId`) and removes them again,
keeping the record's token (the file's was already stripped).
`restore` puts the recorded fields back (and removes `docScheme`) and the recorded token back on the file, so the
restored `docUrl` works again; its record goes. Only before `cleanup`, while the file is there.
`cleanup` deletes a file only while the worker still carries no `docFileId` / `docUrl`, has `docScheme: 2`, is not
signed and the file is not held nor a signing's; the record stays (`cleanedAt`), so a stale save that comes later is
still repaired by `apply`. After cleanup the preview is still built on request, so nothing is lost.

Run by the workflow migrate-docs.yml (workflow_dispatch, the deploy's service account) — only with the owner's yes
for `apply`, `restore` and `cleanup` (real workers' data), after every manager device has reloaded the app of N4.
"""

import datetime
import json
import sys

BUCKETS = ["schedule-odinson.firebasestorage.app", "schedule-odinson.appspot.com"]
REC = "unsignedDoc_"
FIELDS = ("docUrl", "docFileId", "docSavedAt", "docHasSignature", "docExtraPages", "docUploadFailed")
TOKENS = "firebaseStorageDownloadTokens"


def signed(w):
    """A worker with signed documents: never touched."""
    return bool(w.get("signedAt") or w.get("signed") or w.get("signedRequestId"))


def signing_paths(requests):
    """Every signing request's stored Form 101 (a legacy signed file may sit on a worker's `docFileId`)."""
    out = set()
    for r in requests:
        p = ((r.get("parts") or {}).get("form101") or {}).get("path")
        if p:
            out.add(p)
    return out


def held(blob):
    return bool(blob is not None and (getattr(blob, "temporary_hold", None) or getattr(blob, "event_based_hold", None)))


def selected(w):
    """Carries an unsigned stored Form 101 (its file or an older link)."""
    return bool((w.get("docFileId") or w.get("docUrl")) and not signed(w))


def kept_in_file(w):
    """Why the stored PDF may hold what is stored nowhere else (→ the reason, or None): no scanned pages and no
    sidecar; or, with no sidecar, a signature (`docHasSignature`) with no `sigFileId`, or more extra pages
    (`docExtraPages`) than the stored non-primary pages — a page or signature upload that failed quietly before N4.
    The same rule as `kept_in_file` in functions/workerdocs.py and `form101KeptInFile` in
    src/manager/logic/workers.ts, which open such a file as it is (kept equal by hand)."""
    if w.get("assetsFileId"):
        return None
    pages = w.get("scanPages") if isinstance(w.get("scanPages"), list) else []
    pages = [p for p in pages if isinstance(p, dict) and p.get("fileId")]
    if not pages:
        return "no scanPages and no assetsFileId: its photos and signature may be only inside the PDF"
    if w.get("docHasSignature") is True and not w.get("sigFileId"):
        return "docHasSignature with no sigFileId: its signature may be only inside the PDF"
    n = w.get("docExtraPages")
    if isinstance(n, int) and not isinstance(n, bool) and n > len([p for p in pages if not p.get("primary")]):
        return "docExtraPages above its stored extra pages: some may be only inside the PDF"
    return None


def removal(delete_field, w=None):
    """The worker's field update of `apply`. A worker on the old sidecar (`assetsFileId`) keeps `docHasSignature` and
    `docExtraPages`: the app reads its signature and ספח statuses from them until its sidecar is split into pages."""
    keep = ("docHasSignature", "docExtraPages") if w and w.get("assetsFileId") else ()
    return dict({k: delete_field for k in FIELDS if k not in keep}, docScheme=2)


def restoring(rec, delete_field):
    """The worker's field update of `restore`: the recorded fields back, `docScheme` gone."""
    out = {k: v for k, v in (rec.get("fields") or {}).items() if k in FIELDS}
    out["docScheme"] = delete_field
    return out


def set_tokens(blob, value):
    """`firebaseStorageDownloadTokens` set (a value) or removed (None) on the file's own metadata."""
    blob.metadata = {TOKENS: value}
    blob.patch()


def _now():
    return datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")


def _report():
    return {"workers": 0, "bytes": 0, "links": 0, "repaired": 0, "restored": 0, "cleaned": 0, "cleanedBytes": 0,
            "skipped": [], "failed": []}


def migrate(db, bucket, mode, tenants=None, delete_field=None, now=None, log=print):
    """db: a Firestore client; bucket: a Storage bucket. → the report {tenant: {...}}."""
    at = now or _now()
    report = {}
    tids = tenants or [d.id for d in db.collection("tenants").stream()]
    for t in tids:
        tref = db.collection("tenants").document(t)
        wcol, mcol = tref.collection("workers"), tref.collection("migrations")
        workers = {d.id: dict(d.to_dict() or {}, id=d.id) for d in wcol.stream()}
        records = {d.id[len(REC):]: (d.to_dict() or {}) for d in mcol.stream() if d.id.startswith(REC)}
        sign_paths = signing_paths([d.to_dict() or {} for d in tref.collection("signRequests").stream()])
        r = _report()
        skip = lambda wid, why: r["skipped"].append({"worker": wid, "reason": why})

        if mode == "restore":
            for wid, rec in records.items():
                if rec.get("cleanedAt"):
                    skip(wid, "the file was deleted by cleanup: nothing to restore")
                    continue
                w = workers.get(wid)
                if w is None:
                    skip(wid, "the worker is gone")
                    continue
                if signed(w) or w.get("docFileId") or w.get("docUrl"):
                    skip(wid, "the worker carries a Form 101 again (signed or saved since): check by hand")
                    continue
                path = rec.get("docFileId")
                blob = bucket.get_blob(path) if path else None
                if path and blob is None:
                    r["failed"].append({"worker": wid, "reason": "the recorded file is gone"})
                    continue
                r["restored"] += 1
                if mode_writes(mode):
                    if blob is not None and rec.get("downloadTokens"):
                        set_tokens(blob, rec["downloadTokens"])
                    wcol.document(wid).update(restoring(rec, delete_field))
                    mcol.document(REC + wid).delete()
            report[t] = r
            log(t, json.dumps(r))
            continue

        if mode == "cleanup":
            for wid, rec in records.items():
                if rec.get("cleanedAt"):
                    continue
                path = rec.get("docFileId")
                if not path:
                    continue  # an older link alone: no file of its own
                w = workers.get(wid)
                if w is None:
                    skip(wid, "the worker is gone: check its file by hand")
                    continue
                if signed(w) or w.get("docFileId") or w.get("docUrl") or w.get("docScheme") != 2:
                    skip(wid, "the worker's fields are not the migrated ones: run apply first, or check by hand")
                    continue
                if path in sign_paths:
                    skip(wid, "the file is a signing's Form 101")
                    continue
                if not path.startswith(f"tenants/{t}/workers/{wid}/form101/"):
                    skip(wid, "the file is not in the worker's form101/ folder")
                    continue
                blob = bucket.get_blob(path)
                if held(blob):
                    skip(wid, "the file is held")
                    continue
                r["cleaned"] += 1
                r["cleanedBytes"] += int(getattr(blob, "size", 0) or 0) if blob is not None else 0
                if mode_writes(mode):
                    if blob is not None:
                        blob.delete()
                    mcol.document(REC + wid).set(dict(rec, cleanedAt=at))
            report[t] = r
            log(t, json.dumps(r))
            continue

        # dry-run / apply
        for wid, w in workers.items():
            if not selected(w):
                continue
            path, rec = w.get("docFileId") or "", records.get(wid)
            same = rec and ((path and rec.get("docFileId") == path) or (not path and not rec.get("docFileId")
                                                                         and rec.get("docUrl") == w.get("docUrl")))
            if same:
                # put back by a stale whole-document save: removed again, the record (and its token) kept
                r["repaired"] += 1
                if mode_writes(mode):
                    wcol.document(wid).update(removal(delete_field, w))
                    blob = bucket.get_blob(path) if path and not rec.get("cleanedAt") else None
                    if blob is not None and (blob.metadata or {}).get(TOKENS):
                        set_tokens(blob, None)
                continue
            if rec and not rec.get("cleanedAt"):
                # another file than the recorded one (stored by a device that had not reloaded): the record is not
                # overwritten — its file and token would be lost track of
                skip(wid, "another Form 101 than the recorded one: check by hand")
                continue
            if path and path in sign_paths:
                skip(wid, "the file is a signing's Form 101 (a legacy signed file): never touched")
                continue
            if path and not path.startswith(f"tenants/{t}/workers/{wid}/form101/"):
                skip(wid, "the file is not in the worker's form101/ folder")
                continue
            why = kept_in_file(w)
            if why:
                skip(wid, why + " (extract them into pages first)")
                continue
            blob = bucket.get_blob(path) if path else None
            if held(blob):
                skip(wid, "the file is held")
                continue
            if path and blob is None:
                r["links"] += 1  # the file is already gone: only the fields go
            elif not path:
                r["links"] += 1  # an older link alone
            r["workers"] += 1
            size = int(getattr(blob, "size", 0) or 0) if blob is not None else 0
            r["bytes"] += size
            if not mode_writes(mode):
                continue
            tokens = (blob.metadata or {}).get(TOKENS) if blob is not None else None
            # the record first, outside the worker: a stale save can't wipe it
            mcol.document(REC + wid).set({"docFileId": path or None, "docUrl": w.get("docUrl") or None, "size": size,
                                          "downloadTokens": tokens, "at": at,
                                          "fields": {k: w[k] for k in FIELDS if k in w}})
            wcol.document(wid).update(removal(delete_field, w))
            if tokens:
                set_tokens(blob, None)
        report[t] = r
        log(t, json.dumps(r))
    return report


_WRITES = {"apply", "restore", "cleanup"}


def mode_writes(mode):
    return mode in _WRITES


def main(argv):
    mode = argv[1] if len(argv) > 1 else "dry-run"
    if mode not in ("dry-run", "apply", "restore", "cleanup"):
        print(__doc__)
        return 2
    tenants = [argv[argv.index("--tenant") + 1]] if "--tenant" in argv else None
    import firebase_admin
    from firebase_admin import firestore, storage
    firebase_admin.initialize_app(options={"projectId": "schedule-odinson"})
    bucket = None
    for name in BUCKETS:  # the project's default bucket: the new name or the old one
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
             for k in ("workers", "bytes", "links", "repaired", "restored", "cleaned", "cleanedBytes")}
    total["failed"] = sum(len(r["failed"]) for r in report.values())
    total["skipped"] = sum(len(r["skipped"]) for r in report.values())
    print("TOTAL", mode, json.dumps(total))
    return 1 if total["failed"] else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
