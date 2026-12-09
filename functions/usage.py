"""How much room the project's files take (Admin → Archive → Storage used; owner, 2026-12-09), for the super-admin:
the project's Firebase Storage (every object, summed by its top folder) and the private Hugging Face places — the
training-data bucket (datastore.BUCKET) and the models' repo (MODELS_REPO, every version kept). A place the server's
token may not read is said so ("no access"), never guessed."""
import datastore

MODELS_REPO = "OutStaff/scanner-models"
# the top folders of Firebase Storage, by what they hold (docs/backend.md); anything else is "other"
PARTS = {"tenants": "workers", "archive": "archive", "training": "training"}
# a firm's own files, by their folder (tenants/<t>/workers/<w>/<folder>/…, else tenants/<t>/<folder>/…)
KINDS = {"pages": "scans", "docs": "documents", "form101": "form101", "signature": "signatures", "sign": "signed",
         "assets": "form101", "contracts": "templates", "firmSeal": "seals", "clients": "clients"}


def kind_of(name):
    """What a firm's file is, by its folder: scans, documents (contracts, visas…), form101, signatures, signed
    (documents signed through the app), templates, seals, clients — else other."""
    seg = name.split("/")
    folder = seg[4] if len(seg) > 5 and seg[2] == "workers" else seg[2] if len(seg) > 3 else ""
    return KINDS.get(folder, "other")


def firebase(bucket):
    """Every object of the Storage bucket, summed: {bytes, files, parts: {workers|archive|training|other: {bytes, files}},
    kinds: {scans|documents|…: {bytes, files}} — the firms' own files (under tenants/) by what they are}."""
    parts, kinds, total, files = {}, {}, 0, 0
    for b in bucket.list_blobs():
        size = int(b.size or 0)
        part = PARTS.get(b.name.split("/", 1)[0], "other")
        p = parts.setdefault(part, {"bytes": 0, "files": 0})
        p["bytes"] += size
        p["files"] += 1
        if part == "workers":
            k = kinds.setdefault(kind_of(b.name), {"bytes": 0, "files": 0})
            k["bytes"] += size
            k["files"] += 1
        total += size
        files += 1
    return {"bytes": total, "files": files, "parts": parts, "kinds": kinds}


def _hf(fn):
    try:
        return fn()
    except Exception as e:  # out of reach or not allowed: told, not guessed
        print(f"usage: Hugging Face refused ({type(e).__name__}: {e})")
        return {"error": "no access"}


def hugging_face():
    """The training-data bucket's and the models' repo's sizes, each {bytes, files?} or {error}."""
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
    return {"bucket": _hf(bucket), "models": _hf(models)}


def usage(bucket):
    fb, hf = firebase(bucket), hugging_face()
    known = [x["bytes"] for x in (hf["bucket"], hf["models"]) if "bytes" in x]
    return {"ok": True, "firebase": fb, "hf": hf, "total": fb["bytes"] + sum(known)}
