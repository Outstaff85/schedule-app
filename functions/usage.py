"""How much room the project's files take (Admin → Archive → Storage used; owner, 2026-12-09), for the super-admin:
the project's Firebase Storage (every object, summed by its top folder) and the private Hugging Face places — the
training-data bucket (datastore.BUCKET) and the models' repo (MODELS_REPO, every version kept). A place the server's
token may not read is said so ("no access"), never guessed.

The count runs inside scan_feedback's 120 s, so it is made cheap: the Storage listing asks only for each object's name
and size (FIELDS), is split by top folder — and tenants/ by firm — and listed on threads beside the two Hugging Face
calls (WORKERS); the result is kept in Firestore storageUsage/current with its computedAt and served from there for
FRESH_S, unless the super-admin asks to count again (refresh)."""
import time
from concurrent.futures import ThreadPoolExecutor

import datastore

MODELS_REPO = "OutStaff/scanner-models"
# the top folders of Firebase Storage, by what they hold (docs/backend.md); anything else is "other"
PARTS = {"tenants": "workers", "archive": "archive", "training": "training"}
# a firm's own files, by their folder (tenants/<t>/workers/<w>/<folder>/…, else tenants/<t>/<folder>/…)
KINDS = {"pages": "scans", "docs": "documents", "form101": "form101", "signature": "signatures", "sign": "signed",
         "assets": "form101", "contracts": "templates", "firmSeal": "seals", "clients": "clients"}
# only what the sum needs from the listing: smaller pages, a faster list
FIELDS = "items(name,size),nextPageToken"
TOP_FIELDS = "items(name,size),prefixes,nextPageToken"
WORKERS = 16          # the listing's and Hugging Face's threads (scan_feedback has cpu=1: the work is waiting on the network)
FRESH_S = 15 * 60     # a count this young is served from Firestore
CACHE = ("storageUsage", "current")


def kind_of(name):
    """What a firm's file is, by its folder: scans, documents (contracts, visas…), form101, signatures, signed
    (documents signed through the app), templates, seals, clients — else other."""
    seg = name.split("/")
    folder = seg[4] if len(seg) > 5 and seg[2] == "workers" else seg[2] if len(seg) > 3 else ""
    return KINDS.get(folder, "other")


def _empty():
    return {"bytes": 0, "files": 0, "parts": {}, "kinds": {}}


def _add(acc, blobs):
    """Sum blobs into acc (the shape firebase() returns)."""
    for b in blobs:
        size = int(b.size or 0)
        part = PARTS.get(b.name.split("/", 1)[0], "other")
        p = acc["parts"].setdefault(part, {"bytes": 0, "files": 0})
        p["bytes"] += size
        p["files"] += 1
        if part == "workers":
            k = acc["kinds"].setdefault(kind_of(b.name), {"bytes": 0, "files": 0})
            k["bytes"] += size
            k["files"] += 1
        acc["bytes"] += size
        acc["files"] += 1
    return acc


def _merge(into, part):
    into["bytes"] += part["bytes"]
    into["files"] += part["files"]
    for key in ("parts", "kinds"):
        for k, v in part[key].items():
            t = into[key].setdefault(k, {"bytes": 0, "files": 0})
            t["bytes"] += v["bytes"]
            t["files"] += v["files"]
    return into


def _level(bucket, prefix):
    """The objects right under prefix and its sub-folders (one delimited listing)."""
    it = bucket.list_blobs(prefix=prefix, delimiter="/", fields=TOP_FIELDS)
    blobs = list(it)  # the prefixes fill in as the pages are read
    return blobs, sorted(it.prefixes or ())


def _subtree(bucket, prefix):
    return _add(_empty(), bucket.list_blobs(prefix=prefix, fields=FIELDS))


def firebase(bucket, pool=None):
    """Every object of the Storage bucket, summed: {bytes, files, parts: {workers|archive|training|other: {bytes, files}},
    kinds: {scans|documents|…: {bytes, files}} — the firms' own files (under tenants/) by what they are}. The top folders
    (and each firm under tenants/) are listed side by side on pool's threads; the sum is the same in any order."""
    own = pool is None
    pool = pool or ThreadPoolExecutor(WORKERS)
    try:
        acc = _empty()
        root, tops = _level(bucket, None)
        _add(acc, root)
        jobs = []
        for top in tops:
            if top == "tenants/":
                loose, firms = _level(bucket, top)
                _add(acc, loose)
                jobs += [pool.submit(_subtree, bucket, f) for f in firms]
            else:
                jobs.append(pool.submit(_subtree, bucket, top))
        for j in jobs:
            _merge(acc, j.result())
        return acc
    finally:
        if own:
            pool.shutdown(wait=False)


def _hf(fn):
    try:
        return fn()
    except Exception as e:  # out of reach or not allowed: told, not guessed
        print(f"usage: Hugging Face refused ({type(e).__name__}: {e})")
        return {"error": "no access"}


def hugging_face(pool=None):
    """The training-data bucket's and the models' repo's sizes, each {bytes, files?} or {error}; the two asked at once
    on pool's threads when given."""
    tok = datastore.token()
    if not tok:
        none = {"error": "no token"}
        return {"bucket": none, "models": none}
    from huggingface_hub import HfApi
    api = HfApi(token=tok)

    def bucket():
        info = api.bucket_info(datastore.BUCKET)
        return {"bytes": int(info.size or 0), "files": int(info.total_files or 0)}

    def models():
        info = api.model_info(MODELS_REPO, expand=["usedStorage"])
        used = getattr(info, "used_storage", None)
        if used is None:
            raise ValueError("no usedStorage")
        return {"bytes": int(used)}
    if pool is None:
        return {"bucket": _hf(bucket), "models": _hf(models)}
    b, m = pool.submit(_hf, bucket), pool.submit(_hf, models)
    return {"bucket": b.result(), "models": m.result()}


def count(bucket):
    """Count now: Hugging Face asked while Storage is listed, all on one pool of threads."""
    with ThreadPoolExecutor(WORKERS) as pool:
        hf_job = pool.submit(hugging_face)  # its own two calls run one after the other on this thread: no pool inside a pool's job
        fb = firebase(bucket, pool)
        hf = hf_job.result()
    known = [x["bytes"] for x in (hf["bucket"], hf["models"]) if "bytes" in x]
    return {"ok": True, "firebase": fb, "hf": hf, "total": fb["bytes"] + sum(known)}


def usage(bucket, db=None, refresh=False, now=None):
    """The storage used, with computedAt (ms) and cached (served from Firestore). Without db it is counted every time."""
    now_ms = int((time.time() if now is None else now) * 1000)
    ref = db.collection(CACHE[0]).document(CACHE[1]) if db is not None else None
    if ref is not None and not refresh:
        try:
            kept = ref.get().to_dict() or {}
        except Exception as e:  # an unread cache is only a slower answer
            print(f"usage: cache unread ({type(e).__name__}: {e})")
            kept = {}
        at = kept.get("computedAt")
        if isinstance(at, (int, float)) and 0 <= now_ms - at < FRESH_S * 1000 and "firebase" in kept:
            return {**kept, "ok": True, "cached": True}
    out = {**count(bucket), "computedAt": now_ms}
    if ref is not None:
        try:
            ref.set({k: v for k, v in out.items() if k != "ok"})
        except Exception as e:
            print(f"usage: cache unwritten ({type(e).__name__}: {e})")
    return {**out, "cached": False}
