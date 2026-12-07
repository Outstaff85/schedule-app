"""Puts a temporary hold on every object already in the signed archive, once (docs/documents-plan.md → N5; docs/contracts.md
→ The signed archive).

Since N5 the server holds every archived object as it writes it (functions-auth/signed_archive.py `_hold`): no ordinary
delete removes a held object, with no fixed term, until the super-admin's delete from Admin → Archive releases it. The
objects archived before N5 have no hold; this script gives them theirs.

  python scripts/migrate/archive_holds.py dry-run [--firm "<archive firm folder>"]   lists; writes nothing
  python scripts/migrate/archive_holds.py apply   [--firm "<archive firm folder>"]   holds every object not held yet

Only objects under archive/ (with --firm: archive/<firm>/) are read or changed. `apply` sets `temporary_hold` on an object
that has none and reads it back to confirm; it never deletes, rewrites content or touches anything outside archive/, and
run again it does nothing more. Exit 1 when any hold failed (the failures listed).

Run by the workflow migrate-docs.yml (workflow_dispatch, the deploy's service account) — only with the owner's yes.
"""

import json
import sys

BUCKETS = ["schedule-odinson.firebasestorage.app", "schedule-odinson.appspot.com"]
ROOT = "archive/"
LIST_MAX = 50


def held(blob):
    return bool(getattr(blob, "temporary_hold", False))


class ReadOnly:
    """The bucket for a dry-run: listing only."""
    def __init__(self, bucket):
        self._b = bucket

    def list_blobs(self, prefix=""):
        return self._b.list_blobs(prefix=prefix)


def migrate(bucket, mode, firm=None, log=print):
    """-> {firm: {objects, held, toHold, bytes, toHoldPaths, failed}}."""
    if firm is not None and (not firm or "/" in firm or firm in (".", "..")):
        raise ValueError("--firm is one archive firm folder")
    prefix = ROOT + (firm + "/" if firm else "")
    report = {}
    for blob in bucket.list_blobs(prefix=prefix):
        name = str(blob.name)
        if not name.startswith(ROOT) or name.endswith("/"):
            continue
        f = name.split("/")[1] if name.count("/") >= 2 else ""
        r = report.setdefault(f, {"objects": 0, "held": 0, "toHold": 0, "bytes": 0, "toHoldPaths": [], "failed": []})
        r["objects"] += 1
        r["bytes"] += int(getattr(blob, "size", 0) or 0)
        if held(blob):
            r["held"] += 1
            continue
        r["toHold"] += 1
        if len(r["toHoldPaths"]) < LIST_MAX:
            r["toHoldPaths"].append(name)
        if mode != "apply":
            continue
        try:
            blob.temporary_hold = True
            blob.patch()
            blob.reload()
            if not held(blob):
                raise RuntimeError("the hold did not stay")
            r["held"] += 1
        except Exception as e:
            r["failed"].append({"path": name, "error": str(e)[:200]})
    for f, r in sorted(report.items()):
        log(json.dumps({"firm": f, **r}, ensure_ascii=False))
    return report


def main(argv):
    mode = argv[1] if len(argv) > 1 else "dry-run"
    if mode not in ("dry-run", "apply"):
        print(__doc__)
        return 2
    firm = argv[argv.index("--firm") + 1] if "--firm" in argv else None
    import firebase_admin
    from firebase_admin import storage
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
    report = migrate(bucket if mode == "apply" else ReadOnly(bucket), mode, firm)
    total = {k: sum(r[k] for r in report.values()) for k in ("objects", "held", "toHold", "bytes")}
    total["failed"] = sum(len(r["failed"]) for r in report.values())
    print("TOTAL", mode, json.dumps(total))
    return 1 if total["failed"] else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
