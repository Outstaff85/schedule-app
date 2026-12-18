"""Admin → Archive → Storage used (functions/usage.py): Firebase Storage summed by its top folder, Hugging Face told
"no access" / "no token" when out of reach, and the total of what is known."""
import usage


class Blob:
    def __init__(self, name, size):
        self.name, self.size = name, size


class Listing(list):
    prefixes = ()


class Bucket:
    """A Storage bucket's list_blobs with prefix / delimiter / fields, as google-cloud-storage answers them."""
    def __init__(self, blobs):
        self.blobs, self.calls = blobs, []

    def list_blobs(self, prefix=None, delimiter=None, fields=None):
        self.calls.append((prefix, delimiter, fields))
        assert fields and "items(name,size)" in fields and "nextPageToken" in fields  # only what the sum needs
        under = [b for b in self.blobs if b.name.startswith(prefix or "")]
        if not delimiter:
            return iter(under)
        out, subs = Listing(), set()
        for b in under:
            rest = b.name[len(prefix or ""):]
            if delimiter in rest:
                subs.add((prefix or "") + rest.split(delimiter, 1)[0] + delimiter)
            else:
                out.append(b)
        out.prefixes = subs
        return out


def test_firebase_summed_by_top_folder():
    b = Bucket([Blob("tenants/t1/workers/w1/pages/p.jpg", 1000), Blob("tenants/t2/x.pdf", 500),
                Blob("archive/Firm (t1)/w/a.pdf", 200), Blob("training/scan/2026-12/e.jpg", 50), Blob("misc.txt", 7), Blob("y", None)])
    r = usage.firebase(b)
    assert r["bytes"] == 1757 and r["files"] == 6
    assert r["parts"] == {"workers": {"bytes": 1500, "files": 2}, "archive": {"bytes": 200, "files": 1},
                          "training": {"bytes": 50, "files": 1}, "other": {"bytes": 7, "files": 2}}
    assert r["kinds"] == {"scans": {"bytes": 1000, "files": 1}, "other": {"bytes": 500, "files": 1}}


def test_a_firms_files_by_what_they_are():
    assert [usage.kind_of(n) for n in ("tenants/t/workers/w/pages/p.jpg", "tenants/t/workers/w/docs/c.pdf", "tenants/t/workers/w/form101/f.pdf",
                                      "tenants/t/workers/w/signature/s.png", "tenants/t/workers/w/sign/r/x.pdf", "tenants/t/contracts/c/v1.pdf",
                                      "tenants/t/firmSeal/stamp.png", "tenants/t/x.pdf")] == [
        "scans", "documents", "form101", "signatures", "signed", "templates", "seals", "other"]


def test_no_token_says_so_and_total_is_firebase(monkeypatch):
    monkeypatch.delenv("HF_DATA_TOKEN", raising=False)
    r = usage.usage(Bucket([Blob("tenants/a", 10)]))
    assert r["ok"] and r["hf"] == {"bucket": {"error": "no token"}, "models": {"error": "no token"}} and r["total"] == 10


def test_a_place_out_of_reach_is_no_access_not_a_guess(monkeypatch):
    monkeypatch.setenv("HF_DATA_TOKEN", "test-token")

    class Info:
        size, total_files = 3000, 4

    class Api:
        def __init__(self, token):
            assert token == "test-token"

        def bucket_info(self, bucket_id):
            assert bucket_id == "OutStaff/scanner-data"
            return Info()

        def model_info(self, repo, expand):
            raise PermissionError("403")
    import huggingface_hub
    monkeypatch.setattr(huggingface_hub, "HfApi", Api)
    r = usage.usage(Bucket([Blob("archive/x", 5)]))
    assert r["hf"]["bucket"] == {"bytes": 3000, "files": 4} and r["hf"]["models"] == {"error": "no access"} and r["total"] == 3005


def test_each_firm_is_listed_on_its_own_and_the_sum_does_not_depend_on_the_threads():
    blobs = [Blob(f"tenants/t{i}/workers/w/pages/{j}.jpg", i * 10 + j) for i in range(20) for j in range(5)]
    blobs += [Blob("tenants/loose.txt", 3), Blob("archive/F (t1)/w/a.pdf", 200), Blob("training/x/e.jpg", 50), Blob("root.txt", 7)]
    b = Bucket(blobs)
    r = usage.firebase(b)
    assert r["bytes"] == sum(x.size for x in blobs) and r["files"] == len(blobs)
    assert r["parts"]["workers"] == {"bytes": sum(x.size for x in blobs if x.name.startswith("tenants/")), "files": 101}
    assert r["kinds"] == {"scans": {"bytes": sum(i * 10 + j for i in range(20) for j in range(5)), "files": 100}, "other": {"bytes": 3, "files": 1}}
    assert r["parts"]["other"] == {"bytes": 7, "files": 1}
    full = sorted(p for p, d, _ in b.calls if d is None)
    assert full == sorted(["archive/", "training/"] + [f"tenants/t{i}/" for i in range(20)])
    one_thread = usage._add(usage._empty(), blobs)
    assert r == one_thread


class Doc:
    def __init__(self, store):
        self.store = store

    def get(self):
        class Snap:
            def __init__(s, d):
                s.d = d

            def to_dict(s):
                return s.d
        return Snap(self.store.get("doc"))

    def set(self, data):
        self.store["doc"] = data
        self.store["writes"] = self.store.get("writes", 0) + 1


class Db:
    def __init__(self):
        self.store = {}

    def collection(self, name):
        store = self.store if name == "storageUsage" else {}  # the count's own doc; any other is not this test's

        class Col:
            def document(s, doc_id):
                assert name != "storageUsage" or doc_id == "current"
                return Doc(store)
        return Col()


def test_a_fresh_count_is_kept_and_served_and_refresh_counts_again(monkeypatch):
    monkeypatch.delenv("HF_DATA_TOKEN", raising=False)
    db, b = Db(), Bucket([Blob("tenants/a/x", 10)])
    first = usage.usage(b, db, now=1000)
    assert first["cached"] is False and first["computedAt"] == 1000_000 and first["total"] == 10
    assert db.store["doc"]["computedAt"] == 1000_000 and "ok" not in db.store["doc"] and "cached" not in db.store["doc"]
    b.blobs.append(Blob("archive/y", 5))
    kept = usage.usage(b, db, now=1000 + usage.FRESH_S - 1)
    assert kept["cached"] is True and kept["ok"] and kept["total"] == 10 and kept["computedAt"] == 1000_000
    again = usage.usage(b, db, refresh=True, now=1001)
    assert again["cached"] is False and again["total"] == 15 and again["computedAt"] == 1001_000 and db.store["writes"] == 2
    stale = usage.usage(b, db, now=1001 + usage.FRESH_S + 1)
    assert stale["cached"] is False and db.store["writes"] == 3


def test_an_unreadable_cache_only_counts_again(monkeypatch):
    monkeypatch.delenv("HF_DATA_TOKEN", raising=False)

    db = Db()
    monkeypatch.setattr(Doc, "get", lambda self: (_ for _ in ()).throw(RuntimeError("down")))
    r = usage.usage(Bucket([Blob("archive/x", 4)]), db, now=5)
    assert r["total"] == 4 and r["cached"] is False


def test_the_function_passes_refresh_and_keeps_the_count_for_the_super_admin_only(monkeypatch, functions_main):
    main = functions_main
    import json
    import firebase_admin.firestore
    import firebase_admin.storage
    db, b = Db(), Bucket([Blob("tenants/a/x", 10)])
    monkeypatch.delenv("HF_DATA_TOKEN", raising=False)
    monkeypatch.setattr(firebase_admin.firestore, "client", lambda: db)
    monkeypatch.setattr(firebase_admin.storage, "bucket", lambda: b)
    role = {"role": "superadmin"}
    monkeypatch.setattr(main, "_verify_token", lambda t: dict(role))
    seen = []
    real = usage.usage
    monkeypatch.setattr(usage, "usage", lambda bucket, d=None, refresh=False, now=None: seen.append(refresh) or real(bucket, d, refresh, now))

    import flask

    def call(body):  # a real Flask request, as the function gets one
        with flask.Flask("t").test_request_context(method="POST", json=body, headers={"Authorization": "Bearer x"}):
            r = main.scan_feedback(flask.request)
        return r.status_code, json.loads(r.get_data())
    st, j = call({"action": "usage"})
    assert st == 200 and j["total"] == 10 and j["cached"] is False and j["computedAt"]
    st, j = call({"action": "usage"})
    assert j["cached"] is True
    st, j = call({"action": "usage", "refresh": True})
    assert j["cached"] is False and seen == [False, False, True]
    role["role"] = "tenant_admin"
    role["tenantId"] = "t1"
    assert call({"action": "usage"})[0] == 403
