"""core.login's round trips (perf review C33; docs/backend.md → core.py → Login), without the emulator: the login's
two records come in one get_all, the password is checked against the secret the reservation's transaction read, and
after it the counter's reset, the firm's profile and the token go together; the reservation still comes before the
password check, and a disabled account gets no token. The emulator tests (test_core.py) check the login end to end."""
import os
import sys
import threading

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "functions-auth"))

import core  # noqa: E402


class Snap:
    def __init__(self, ref, data):
        self.reference, self._d = ref, data
        self.exists = data is not None

    def to_dict(self):
        return dict(self._d) if self._d is not None else None

    def get(self, k):
        return self._d[k]


class Ref:
    def __init__(self, db, path):
        self.db, self.path = db, path

    def get(self):
        self.db.log.append(("get", self.path))
        return Snap(self, self.db.docs.get(self.path))

    def update(self, upd):
        self.db.log.append(("update", self.path, threading.get_ident()))
        self.db.docs[self.path].update(upd)


class Col:
    def __init__(self, db, name):
        self.db, self.name = db, name

    def document(self, i):
        return Ref(self.db, self.name + "/" + i)


class DB:
    def __init__(self, docs):
        self.docs, self.log = docs, []

    def collection(self, name):
        return Col(self, name)

    def get_all(self, refs):
        self.log.append(("get_all", tuple(r.path for r in refs)))
        return [Snap(r, self.docs.get(r.path)) for r in refs]


def _db(active=True, tenant=True):
    docs = {
        "usernames/ann": {"uid": "u1"},
        "users/u1": {"username": "ann", "role": "tenant_admin", "tenantId": "t1", "active": active},
        "authSecrets/u1": dict(core.hash_password("right-pass"), failCount=0, lastFailAt=0),
    }
    if tenant:
        docs["tenants/t1"] = {"companyName": "Firm"}
    return DB(docs)


def _reserve(db, log):
    def reserve(_db, secret_ref, now):
        log.append(("reserve", secret_ref.path))
        return 1, 0, db.docs[secret_ref.path]   # the secret as the transaction read it
    return reserve


def test_the_records_in_one_get_all_and_the_rest_together(monkeypatch):
    db = _db()
    monkeypatch.setattr(core, "_converted", True)
    monkeypatch.setattr(core, "_reserve_attempt", _reserve(db, db.log))
    minted = []
    out = core.login(db, "Ann", "right-pass", lambda uid, claims: (minted.append(threading.get_ident()), "tok")[1])
    assert out["ok"] and out["token"] == "tok" and out["tenantProfile"] == {"companyName": "Firm", "tenantId": "t1"}
    kinds = [e[0] for e in db.log]
    # one lookup of the name, the two records together, the reservation, then the reset and the profile
    assert db.log[0] == ("get", "usernames/ann")
    assert db.log[1] == ("get_all", ("users/u1", "authSecrets/u1"))
    assert db.log[2] == ("reserve", "authSecrets/u1")
    assert sorted(kinds[3:]) == ["get", "update"] and ("get", "tenants/t1") in db.log
    assert db.docs["authSecrets/u1"]["failCount"] == 0
    # the reset ran beside the token, not in its thread
    reset_thread = next(e[2] for e in db.log if e[0] == "update")
    assert minted and reset_thread != minted[0]


def test_a_wrong_password_after_the_reservation_gets_no_token(monkeypatch):
    db = _db()
    monkeypatch.setattr(core, "_converted", True)
    monkeypatch.setattr(core, "_reserve_attempt", _reserve(db, db.log))
    out = core.login(db, "ann", "wrong-pass", lambda *a: "tok")
    assert out == {"error": core.E_BAD_LOGIN}
    assert [e[0] for e in db.log] == ["get", "get_all", "reserve"]


def test_a_disabled_account_resets_its_counter_and_gets_no_token(monkeypatch):
    db = _db(active=False)
    monkeypatch.setattr(core, "_converted", True)
    monkeypatch.setattr(core, "_reserve_attempt", _reserve(db, db.log))
    db.docs["authSecrets/u1"]["failCount"] = 3
    out = core.login(db, "ann", "right-pass", lambda *a: (_ for _ in ()).throw(AssertionError("minted")))
    assert out == {"error": "Account disabled"} and db.docs["authSecrets/u1"]["failCount"] == 0
    assert ("get", "tenants/t1") not in db.log


def test_a_missing_secret_is_refused_before_any_reservation(monkeypatch):
    db = _db()
    del db.docs["authSecrets/u1"]
    monkeypatch.setattr(core, "_converted", True)
    monkeypatch.setattr(core, "_reserve_attempt", _reserve(db, db.log))
    why = []
    out = core.login(db, "ann", "right-pass", lambda *a: "tok", on_refused=lambda u, r: why.append(r))
    assert out == {"error": core.E_BAD_LOGIN} and why == ["users doc exists=True, authSecrets doc exists=False"]
    assert "reserve" not in [e[0] for e in db.log]


def test_the_rights_conversion_runs_beside_the_name_lookup_and_before_the_records(monkeypatch):
    db = _db()
    order = []
    monkeypatch.setattr(core, "_converted", False)
    monkeypatch.setattr(core, "convert_old_rights", lambda _db: order.append("converted"))
    monkeypatch.setattr(core, "_reserve_attempt", _reserve(db, db.log))
    orig = db.get_all
    monkeypatch.setattr(db, "get_all", lambda refs: (order.append("records"), orig(refs))[1])
    assert core.login(db, "ann", "right-pass", lambda *a: "tok")["ok"]
    assert order == ["converted", "records"]
