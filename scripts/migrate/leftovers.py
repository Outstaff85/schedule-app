"""The leftovers in Storage that nothing points at any more, deleted once, on the owner's yes (docs/documents-plan.md
→ N6).

  python scripts/migrate/leftovers.py dry-run [--tenant T] [--include-gone-documents]
      lists every file it would delete, with its reason, size and time, and every file it keeps on purpose (held,
      recent, may be signed, a gone worker's documents) — reads only, through read-only wrappers
  python scripts/migrate/leftovers.py apply --plan <sha256 the dry-run printed> [same flags]
      deletes exactly the dry-run's list: it builds the list again with the same code and refuses (exit 2) unless its
      sha256 is the one given

What it looks at (the candidates), under each firm `tenants/<t>/` only:
  workers/**                                a worker's files (pages, signature, assets, form101, docs, sign/<rid>/, loose)
  firmSeal/frozen/workers/<w>/sign/<rid>/** a send's frozen copy of the firm's signature and stamp
  firmSeal/frozen/transfers/<id>/**         a move's pages staged at the ask, its frozen seal, an old own template copy
Never anything else: not archive/ (the signed archive, the legacy folder named by the company name alone included),
clients/, contracts/, firmSeal/current or a client send's frozen seal.

What keeps a file (a reference): any string, anywhere in these records, that is the file's path — or a Firebase Storage
download URL whose /o/<path> decodes to it (an old `docUrl` / `docs[].url`):
  every worker record (scanPages, sigFileId, assetsFileId, docFileId, docUrl, docs[], the signed fields — all of it);
  every tenants/<t>/migrations/* record (an unsigned Form 101 kept until N4's cleanup, an old sidecar before its split);
  every signing request sent / signing / signed, and a replaced or withdrawn one that was signed or built anything
    (`sigPath`, `parts`, `signedAt`, `appliedAt`: signed, or withdrawn once stuck) — its template path, signature,
    parts and frozen seal;
  every move (transferRequests) from or into the firm: asked (within its 14 days) or signing — all of it; done — all of
    it but its pages staged at the ask (the new worker has its own copies; `frozen.pages` keeps their names and sha256)
    — a staged old sidecar only once the new worker carries its own (`assetsFileId`);
    declined, expired or replaced — nothing, but what transfer.py still has to delete itself (`discardPending`,
    `stagedPending`), left to it.

A file no reference keeps is listed with one reason. Kept on purpose (listed, never deleted):
  held            a temporary or event-based hold is on it
  recent          created less than MIN_AGE_DAYS ago (pages and documents are uploaded before the worker is saved; the
                  object's creation time, not its `updated` — a metadata patch, such as download_tokens' strip, resets
                  that one)
  mayBeSigned     a live worker's form101/ or docs/ file when the worker has a signing history (signed, a signing
                  request with parts, a move into it done, a signed docs[] entry): an earlier signed copy may be it
  goneDocuments   a gone worker's form101/, docs/ or signature/ file — may have been signed by hand before the archive
                  existed; deleted only with --include-gone-documents, once the owner has read the list
  transferPending a path transfer.py still deletes itself (discardPending / stagedPending)
  requestLive     a file under a live signing request's sign/<rid>/ that the request does not name
  moveLive        a file under a live move's folder that the move does not name
  moveDone        a done move's file other than its staged pages that the move does not name
  moveUnknown     a move's folder with no move record
  stray           a file right under tenants/<t>/workers/ (no worker folder)
Deleted (apply):
  unreferenced         a live worker's pages/, signature/, assets/ or other file; or form101/ / docs/ of a worker with no
                       signing history (the inventory's unreferenced Form 101 files and orphan signature)
  workerGone           any file of a worker whose record is gone (its documents only with --include-gone-documents)
  sendCopyReplaced / sendCopyWithdrawn / sendCopyUnknown
                       workers/<w>/sign/<rid>/** and firmSeal/frozen/workers/<w>/sign/<rid>/** of a replaced or
                       withdrawn send that was never signed (or of a request id no record has)
  moveStaged:<status>  the pages a done, declined, expired or replaced move staged at the ask
  moveSeal:<status>    the frozen seal (or an old own template copy) of a move that never completed
  askedExpired         every file of a move still marked asked past its 14 days: apply first marks it expired, only
                       while it is still asked and past its date (moves.move, as transfer.current does) — if that
                       fails (answered meanwhile) its files are kept

Output: one JSON line per firm {tenant, delete: [{path, reason, size, updated}] (every file, nothing cut), kept:
[{path, reason, size}], byReason: {reason: {n, bytes}}}, then `TOTAL <mode> {...}` and `PLAN <sha256>` — the sha256 of
the sorted delete list (path, reason, size), which apply must be given. apply also reports deleted, failed [{path,
error}], skippedChanged (referenced again when re-read just before its delete: the worker, its firm's requests, moves
and migration records are read again for every worker's group), skippedHeld (a hold put on since), skippedMoved (an
asked move answered meanwhile); every delete carries the generation seen when listed (if_generation_match), so a file
written again since is not deleted. Exit 1 on any failure, 2 on a refused run.

Run by the workflow migrate-docs.yml (`leftovers-dry-run` / `leftovers-apply`, the deploy's service account) — only with
the owner's yes: after N4's unsigned_docs apply and cleanup and the download_tokens migration (docs/documents-plan.md →
N6, the run order). tests/auth/test_migrate_leftovers.py.
"""

import datetime
import hashlib
import json
import os
import re
import sys
import urllib.parse

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "functions"))

BUCKETS = ["schedule-odinson.firebasestorage.app", "schedule-odinson.appspot.com"]
MIN_AGE_DAYS = 7
LIVE_SIGN = ("sent", "signing", "signed")
DOCS_KINDS = ("form101", "docs")
GONE_DOC_KINDS = ("form101", "docs", "signature")
KEPT_REASONS = ("held", "recent", "mayBeSigned", "goneDocuments", "transferPending", "requestLive", "moveLive", "moveDone",
                "moveUnknown", "stray")


# ---- references -------------------------------------------------------------------------------------------------

_URL_O = re.compile(r"/o/([^?#]+)")


def url_path(s):
    """A Firebase Storage download URL (…/v0/b/<bucket>/o/<url-encoded path>?alt=media&token=…) → the object path, else
    None. Shared with download_tokens.py."""
    if not isinstance(s, str) or not s.startswith(("http://", "https://")):
        return None
    if "firebasestorage" not in s and "/v0/b/" not in s:
        return None
    m = _URL_O.search(s)
    if not m:
        return None
    p = urllib.parse.unquote(m.group(1))
    return p if p.startswith("tenants/") else None


def refs_in(value, out=None):
    """Every Storage path a record names anywhere (a deep walk of its strings): a path itself, or a download URL's."""
    out = set() if out is None else out
    if isinstance(value, str):
        if value.startswith("tenants/"):
            out.add(value)
        else:
            p = url_path(value)
            if p:
                out.add(p)
    elif isinstance(value, dict):
        for v in value.values():
            refs_in(v, out)
    elif isinstance(value, (list, tuple)):
        for v in value:
            refs_in(v, out)
    return out


def _staged_of(rid, path):
    return f"/firmSeal/frozen/transfers/{rid}/pages/" in path


def expired(x, now_iso):
    return x.get("status") == "asked" and str(x.get("expiresAt") or "") < now_iso


def request_signed_any(x):
    """A replaced or withdrawn send that was signed or built anything: kept whole, as a signed one."""
    return bool(x.get("sigPath") or x.get("parts") or x.get("signedAt") or x.get("appliedAt"))


def references(state, now_iso):
    """→ (refs: set of paths a record keeps, pending: set of paths transfer.py still deletes itself)."""
    refs, pending = set(), set()
    for w in state["workers"].values():
        refs_in(w, refs)
    for m in state["migrations"]:
        refs_in(m, refs)
    for x in state["requests"].values():
        st = x.get("status")
        if st in LIVE_SIGN or st not in ("replaced", "withdrawn") or request_signed_any(x):
            refs_in(x, refs)
    for rid, x in state["transfers"].items():
        st = x.get("status")
        if st == "signing" or (st == "asked" and not expired(x, now_iso)):
            refs_in(x, refs)
        elif st == "done":
            refs |= {p for p in refs_in(x) if not _staged_of(rid, p)}
            refs |= _staged_sidecars_uncopied(x, state)
        elif st == "asked":  # past its date: nothing of it is kept (askedExpired)
            pass
        elif st in ("declined", "expired", "replaced"):
            pass
        else:  # a status this script does not know: all of it kept
            refs_in(x, refs)
        for k in ("discardPending", "stagedPending"):
            pending |= {str(p) for p in (x.get(k) or []) if p}
    return refs, pending


def _staged_sidecars_uncopied(x, state):
    """A done move's old sidecar staged at the ask, kept while the new worker carries no sidecar of its own: a copy made
    before transfer._copy copied sidecars gave the new worker no pages, so the staged file is the new firm's only copy."""
    refs = list(((x.get("atAsk") or {}).get("pages") or [])) + list(((x.get("frozen") or {}).get("pages") or []))
    side = {str(r["sidecar"]) for r in refs if isinstance(r, dict) and r.get("sidecar")}
    if not side:
        return set()
    nw = state["workers"].get(str(x.get("newWorkerId") or "")) if x.get("toTenant") == state["tenant"] else None
    return set() if (nw and nw.get("assetsFileId")) else side


def signing_history(wid, w, state):
    """A live worker that signed anything: an older unreferenced form101/ or docs/ file may be a signed copy."""
    if w.get("signedAt") or w.get("signedRequestId") or w.get("signed"):
        return True
    if any(isinstance(d, dict) and d.get("signed") for d in (w.get("docs") or [])):
        return True
    if any(str(x.get("workerId") or "") == wid and x.get("parts") for x in state["requests"].values()):
        return True
    return any(x.get("status") == "done" and x.get("toTenant") == state["tenant"] and x.get("newWorkerId") == wid
               for x in state["transfers"].values())


# ---- reading ----------------------------------------------------------------------------------------------------

def read_state(db, t, transfers=None):
    """One firm's records the rules read. transfers: the top-level moves already read (every firm's)."""
    tref = db.collection("tenants").document(t)
    workers = {d.id: (d.to_dict() or {}) for d in tref.collection("workers").stream()}
    migrations = [(d.to_dict() or {}) for d in tref.collection("migrations").stream()]
    requests = {d.id: (d.to_dict() or {}) for d in tref.collection("signRequests").stream()}
    if transfers is None:
        transfers = {d.id: (d.to_dict() or {}) for d in db.collection("transferRequests").stream()}
    mine = {k: v for k, v in transfers.items() if t in (v.get("fromTenant"), v.get("toTenant"))}
    return {"tenant": t, "workers": workers, "migrations": migrations, "requests": requests, "transfers": mine,
            "allTransfers": transfers}


def _iso(d):
    if d is None:
        return None
    if isinstance(d, str):
        return d
    return d.astimezone(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z")


def _when(d):
    if d is None:
        return None
    if isinstance(d, str):
        try:
            return datetime.datetime.fromisoformat(d.replace("Z", "+00:00"))
        except ValueError:
            return None
    return d if d.tzinfo else d.replace(tzinfo=datetime.timezone.utc)


def candidates(bucket, t):
    """Every object in the three areas → [{path, size, updated, created, generation, held}]."""
    out = []
    for prefix in (f"tenants/{t}/workers/", f"tenants/{t}/firmSeal/frozen/workers/", f"tenants/{t}/firmSeal/frozen/transfers/"):
        for b in bucket.list(prefix):
            if prefix.endswith("frozen/workers/") and "/sign/" not in b["path"][len(prefix):]:
                continue  # only a send's frozen seal under firmSeal/frozen/workers/<w>/sign/<rid>/
            out.append(b)
    return out


# ---- the list ---------------------------------------------------------------------------------------------------

def classify(state, files, now, gone_docs=False):
    """→ (delete [{path, reason, size, updated, generation, group, rid?}], kept [{path, reason, size}])."""
    t = state["tenant"]
    now_iso = _iso(now)
    refs, pending = references(state, now_iso)
    delete, kept = [], []
    base = f"tenants/{t}/"
    min_at = now - datetime.timedelta(days=MIN_AGE_DAYS)

    for f in files:
        path = f["path"]
        if path in refs:
            continue
        rel = path[len(base):]
        parts = rel.split("/")
        group, reason, rid = None, None, None

        if path in pending:  # transfer.py deletes it itself (a move's signature and parts under a worker never made too)
            kept.append({"path": path, "reason": "transferPending", "size": int(f.get("size") or 0)})
            continue
        if rel.startswith("firmSeal/frozen/transfers/"):
            rid = parts[3] if len(parts) > 4 else ""
            group = "transfer:" + rid
            x = state["allTransfers"].get(rid)
            if x is None:
                reason = "moveUnknown"
            else:
                st, staged = x.get("status"), _staged_of(rid, path)
                if expired(x, now_iso):
                    reason = "askedExpired"
                elif st in ("asked", "signing"):
                    reason = "moveLive"
                elif st == "done":
                    reason = "moveStaged:done" if staged else "moveDone"
                elif st in ("declined", "expired", "replaced"):
                    reason = ("moveStaged:" if staged else "moveSeal:") + st
                else:
                    reason = "moveLive"
        else:
            # workers/<w>/... or firmSeal/frozen/workers/<w>/sign/<rid>/...
            frozen = rel.startswith("firmSeal/frozen/workers/")
            wparts = parts[3:] if frozen else parts[1:]
            if len(wparts) < 2:
                reason, group = "stray", "stray"
            else:
                wid, kind = wparts[0], wparts[1] if len(wparts) > 2 else "loose"
                group = "worker:" + wid
                w = state["workers"].get(wid)
                if kind == "sign" or frozen:
                    rid = wparts[2] if len(wparts) > 3 else ""
                    x = state["requests"].get(rid)
                    if x is None:
                        reason = "sendCopyUnknown"
                    elif x.get("status") == "replaced" and not request_signed_any(x):
                        reason = "sendCopyReplaced"
                    elif x.get("status") == "withdrawn" and not request_signed_any(x):
                        reason = "sendCopyWithdrawn"
                    else:
                        reason = "requestLive"
                elif w is None:
                    reason = "goneDocuments" if (kind in GONE_DOC_KINDS and not gone_docs) else "workerGone"
                elif kind in DOCS_KINDS and signing_history(wid, w, state):
                    reason = "mayBeSigned"
                else:
                    reason = "unreferenced"

        if f.get("held"):
            reason = "held"
        elif reason not in KEPT_REASONS and (_when(f.get("created") or f.get("updated")) or now) > min_at:
            reason = "recent"
        row = {"path": path, "reason": reason, "size": int(f.get("size") or 0)}
        if reason in KEPT_REASONS:
            kept.append(row)
        else:
            delete.append(dict(row, updated=_iso(f.get("updated")), generation=f.get("generation"), group=group, rid=rid))
    delete.sort(key=lambda r: r["path"])
    kept.sort(key=lambda r: r["path"])
    return delete, kept


def by_reason(rows):
    out = {}
    for r in rows:
        x = out.setdefault(r["reason"], {"n": 0, "bytes": 0})
        x["n"] += 1
        x["bytes"] += r["size"]
    return out


def plan_hash(deletes):
    """The plan apply must be given: the sha256 of the sorted delete list (path, reason, size)."""
    rows = sorted([r["path"], r["reason"], r["size"]] for r in deletes)
    return hashlib.sha256(json.dumps(rows, separators=(",", ":")).encode()).hexdigest()


def build(db, bucket, tenants=None, now=None, gone_docs=False):
    """→ {tenant: (delete, kept)}, every firm (or the ones given)."""
    now = now or datetime.datetime.now(datetime.timezone.utc)
    tids = tenants or [d.id for d in db.collection("tenants").stream()]
    transfers = {d.id: (d.to_dict() or {}) for d in db.collection("transferRequests").stream()}
    out = {}
    for t in tids:
        state = read_state(db, t, transfers)
        out[t] = classify(state, candidates(bucket, t), now, gone_docs)
    return out


# ---- apply ------------------------------------------------------------------------------------------------------

def _expire(db, rid, now_iso):
    """An asked move past its date → expired, only while it is still asked and past it (as transfer.current does)."""
    from moves import move
    ref = db.collection("transferRequests").document(rid)
    return bool(move(db, ref, lambda y: y.get("status") == "asked" and str(y.get("expiresAt") or "") < now_iso,
                     {"status": "expired", "expiredBy": "leftovers"}))


def apply(db, bucket, built, now=None, log=print):
    """Deletes the built list, group by group, each re-checked just before (see the module's text)."""
    now = now or datetime.datetime.now(datetime.timezone.utc)
    now_iso = _iso(now)
    rep = {"deleted": 0, "deletedBytes": 0, "failed": [], "skippedChanged": [], "skippedHeld": [], "skippedMoved": []}
    for t, (deletes, _kept) in built.items():
        groups = {}
        for r in deletes:
            groups.setdefault(r["group"], []).append(r)
        for group, rows in groups.items():
            # the records read again right before this group's deletes: a reference added since keeps its file
            refs, _ = references(read_state(db, t), now_iso)
            if group.startswith("transfer:") and any(r["reason"] == "askedExpired" for r in rows):
                if not _expire(db, group.split(":", 1)[1], now_iso):
                    rep["skippedMoved"] += [r["path"] for r in rows if r["reason"] == "askedExpired"]
                    rows = [r for r in rows if r["reason"] != "askedExpired"]
            for r in rows:
                if r["path"] in refs:
                    rep["skippedChanged"].append(r["path"])
                    continue
                try:
                    blob = bucket.get_blob(r["path"])
                    if blob is None:
                        continue  # gone already
                    if getattr(blob, "temporary_hold", None) or getattr(blob, "event_based_hold", None):
                        rep["skippedHeld"].append(r["path"])
                        continue
                    blob.delete(if_generation_match=r["generation"])
                    rep["deleted"] += 1
                    rep["deletedBytes"] += r["size"]
                except Exception as e:
                    rep["failed"].append({"path": r["path"], "error": f"{type(e).__name__}: {e}"[:200]})
    log("APPLIED", json.dumps(rep))
    return rep


# ---- read-only wrappers (the dry-run) ---------------------------------------------------------------------------

class _Snap:
    __slots__ = ("id", "_data")

    def __init__(self, id, data):
        self.id, self._data = id, data

    def to_dict(self):
        return dict(self._data or {})


class _Coll:
    __slots__ = ("_c",)

    def __init__(self, c):
        self._c = c

    def stream(self):
        for d in self._c.stream():
            yield _Snap(d.id, d.to_dict() or {})

    def document(self, id):
        return _DocRef(self._c.document(id))


class _DocRef:
    __slots__ = ("_d",)

    def __init__(self, d):
        self._d = d

    def collection(self, name):
        return _Coll(self._d.collection(name))


class ReadOnlyDb:
    """A Firestore client that only streams collections: no set, update, delete, batch or transaction."""

    __slots__ = ("_db",)

    def __init__(self, db):
        self._db = db

    def collection(self, name):
        return _Coll(self._db.collection(name))


class ReadOnlyBucket:
    """A Storage bucket that only lists: names, sizes, times, generations and holds — no delete, upload or patch."""

    __slots__ = ("_b",)

    def __init__(self, bucket):
        self._b = bucket

    def list(self, prefix):
        for b in self._b.list_blobs(prefix=prefix):
            yield {"path": b.name, "size": int(b.size or 0), "updated": getattr(b, "updated", None),
                   "created": getattr(b, "time_created", None), "generation": getattr(b, "generation", None),
                   "held": bool(getattr(b, "temporary_hold", None) or getattr(b, "event_based_hold", None))}


def report(built, mode, log=print):
    total = {"files": 0, "bytes": 0, "kept": 0, "byReason": {}}
    alldel = []
    for t, (deletes, kept) in built.items():
        alldel += deletes
        log(json.dumps({"tenant": t, "delete": [{k: r[k] for k in ("path", "reason", "size", "updated")} for r in deletes],
                        "kept": kept, "byReason": by_reason(deletes + kept)}, ensure_ascii=False))
        total["files"] += len(deletes)
        total["bytes"] += sum(r["size"] for r in deletes)
        total["kept"] += len(kept)
    total["byReason"] = by_reason(alldel)
    log("TOTAL", mode, json.dumps(total))
    h = plan_hash(alldel)
    log("PLAN", h)
    return h


def run(db, bucket, mode, tenants=None, plan=None, gone_docs=False, now=None, log=print):
    """The whole run on a db and bucket (the tests' stand-ins or the real ones) → exit code."""
    now = now or datetime.datetime.now(datetime.timezone.utc)
    built = build(ReadOnlyDb(db), ReadOnlyBucket(bucket), tenants, now, gone_docs)
    h = report(built, mode, log)
    if mode == "dry-run":
        return 0
    if not plan or plan != h:
        log("REFUSED: the list differs from the plan given (run the dry-run again and read it): given", plan, "now", h)
        return 2
    rep = apply(db, bucket, built, now, log)
    return 1 if rep["failed"] else 0


def main(argv):
    mode = argv[1] if len(argv) > 1 else "dry-run"
    if mode not in ("dry-run", "apply"):
        print(__doc__)
        return 2
    tenants = [argv[argv.index("--tenant") + 1]] if "--tenant" in argv else None
    plan = argv[argv.index("--plan") + 1] if "--plan" in argv else None
    gone_docs = "--include-gone-documents" in argv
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
    return run(firestore.client(), bucket, mode, tenants, plan, gone_docs)


if __name__ == "__main__":
    sys.exit(main(sys.argv))
