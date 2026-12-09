"""Admin → Archive → Storage used (functions/usage.py): Firebase Storage summed by its top folder, Hugging Face told
"no access" / "no token" when out of reach, and the total of what is known."""
import usage


class Blob:
    def __init__(self, name, size):
        self.name, self.size = name, size


class Bucket:
    def __init__(self, blobs):
        self.blobs = blobs

    def list_blobs(self):
        return iter(self.blobs)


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
