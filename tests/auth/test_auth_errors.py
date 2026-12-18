"""functions-auth/main.py's answers to an unexpected exception (docs/backend.md → Errors of the auth functions): a
500 with the fixed text E_SERVER and a 12-character errorId, never the exception's own text, and the id logged with
the traceback; ai.py's failed request to Anthropic the same (E_REQUEST_FAILED). No emulator: the handlers' work is
replaced by one that raises."""
import json
import logging
import os
import sys

import flask
import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "functions-auth"))

import ai  # noqa: E402
import main  # noqa: E402

SECRET = "gs://some-bucket/tenants/t9/workers/w1 — Firestore said no"
TOKEN = {"uid": "u1", "role": "superadmin", "tenantId": "t1"}


def _boom(*_a, **_k):
    raise RuntimeError(SECRET)


def call(fn, body):
    app = flask.Flask("auth-errors")
    with app.test_request_context("/", method="POST", data=json.dumps(body)):
        resp = fn(flask.request)
    return resp.status_code, json.loads(resp.get_data())


# handler, the body it is called with, the (module, name) whose call raises
CASES = [
    ("login", {"username": "a", "password": "b"}, (main.core, "login")),
    ("users_admin", {"action": "listUsers"}, (main.core, "run_action")),
    ("punch", {"action": "load", "token": "x"}, (main.portal, "punch_action")),
    ("supplier", {"action": "load"}, (main.portal, "supplier_action")),
    ("hours", {"action": "load"}, (main.hours_mod, "hours_action")),
    ("ai_read", {"action": "aiReadDoc", "image": "I"}, (main.ai, "run")),
    ("weather", {"token": "x"}, (main.weather_mod, "weather_action")),
    ("archive", {"action": "list"}, (main.archive_admin, "run")),
]


@pytest.mark.parametrize("name,body,target", CASES, ids=[c[0] for c in CASES])
def test_an_unexpected_error_is_answered_with_an_id_never_its_own_text(monkeypatch, caplog, name, body, target):
    monkeypatch.setattr(main, "_db", lambda: None)
    monkeypatch.setattr(main, "_verified", lambda req: dict(TOKEN))
    monkeypatch.setattr(main.core, "caller_rights", lambda decoded: [])
    monkeypatch.setattr(main.storage, "bucket", lambda: None)
    monkeypatch.setattr(*target, _boom)
    with caplog.at_level(logging.ERROR):
        status, out = call(getattr(main, name), body)
    assert status == 500
    eid = out["errorId"]
    assert len(eid) == 12 and out["error"] == main.E_SERVER.format(eid)
    assert SECRET not in json.dumps(out, ensure_ascii=False) and "RuntimeError" not in json.dumps(out)
    rec = [r for r in caplog.records if eid in r.getMessage()]
    assert rec and name in rec[0].getMessage() and rec[0].exc_info and SECRET in str(rec[0].exc_info[1])


def test_each_error_gets_its_own_id(monkeypatch):
    monkeypatch.setattr(main, "_db", lambda: None)
    monkeypatch.setattr(main.core, "login", _boom)
    ids = {call(main.login, {"username": "a", "password": "b"})[1]["errorId"] for _ in range(3)}
    assert len(ids) == 3


def test_an_expected_refusal_keeps_its_own_text(monkeypatch):
    monkeypatch.setattr(main, "_db", lambda: None)
    monkeypatch.setattr(main.core, "login", lambda *a, **k: {"error": "Wrong username or password"})
    assert call(main.login, {"username": "a", "password": "b"}) == (200, {"error": "Wrong username or password"})


def test_a_failed_request_to_anthropic_is_answered_with_an_id(monkeypatch, caplog):
    monkeypatch.setattr(ai, "_sleep", lambda s: None)

    def down(*_a):
        raise OSError("proxy.internal:3128 refused " + SECRET)
    with caplog.at_level(logging.ERROR):
        out = ai.run("aiReadDoc", {"image": "I"}, "K", down)
    eid = out["errorId"]
    assert len(eid) == 12 and out["error"] == ai.E_REQUEST_FAILED.format(eid) and SECRET not in out["error"]
    rec = [r for r in caplog.records if eid in r.getMessage()]
    assert rec and rec[0].exc_info and SECRET in str(rec[0].exc_info[1])


@pytest.mark.parametrize("name", ["login", "users_admin", "archive"])
def test_a_ping_warms_the_firestore_channel_and_never_fails(monkeypatch, name):
    """auth-core-3: a ping makes the one read of core.convert_old_rights (the channel and its credentials ready, the
    flag cached); a failed read still answers the ping."""
    reads = []
    monkeypatch.setattr(main, "_db", lambda: "db")
    monkeypatch.setattr(main.core, "convert_old_rights", lambda db: reads.append(db))
    assert call(getattr(main, name), {"ping": True}) == (200, {"ok": True, "warm": True}) and reads == ["db"]
    monkeypatch.setattr(main.core, "convert_old_rights", _boom)
    assert call(getattr(main, name), {"ping": True}) == (200, {"ok": True, "warm": True})


def test_delete_worker_doc_reads_the_worker_once_and_its_signings_beside_it(monkeypatch):
    """auth-core-9: an own-workers HR's deleteWorkerDoc — the worker's record read once (the HR check and the signed
    check share it), the signings and the moves queried at once."""
    sys.path.insert(0, os.path.dirname(__file__))
    from test_contracts import Bucket, Db, Doc
    db, b = Db(), Bucket()
    path = "tenants/t1/workers/w1/docs/1-a.pdf"
    b.store[path] = b"%PDF"
    db.collection("tenants").document("t1").collection("workers").document("w1").set({"hrId": "u-hr", "name": "Avi"})
    reads = []
    real_get = Doc.get
    monkeypatch.setattr(Doc, "get", lambda self: reads.append(self.path) or real_get(self))
    monkeypatch.setattr(main, "_db", lambda: db)
    monkeypatch.setattr(main.storage, "bucket", lambda: b)
    monkeypatch.setattr(main, "_verified", lambda req: {"uid": "u-hr", "role": "hr", "tenantId": "t1", "own": True,
                                                        "rt": ["workers", "editWorkers"]})
    status, out = call(main.users_admin, {"action": "deleteWorkerDoc", "fileId": path})
    assert (status, out) == (200, {"ok": True}) and path not in b.store
    assert reads == [("tenants", "t1", "workers", "w1")]
    assert sorted(s[0] for s in db.streams) == ["tenants/t1/signRequests", "transferRequests"]


def test_anthropic_requests_share_one_session(monkeypatch):
    """scan-process-ai-5: every request to Anthropic goes through ai.session() — one requests.Session, created once
    even when threads ask at once, its https pool sized for ai_read's concurrency."""
    import threading
    monkeypatch.setattr(ai, "_session", None)
    got, start = [], threading.Barrier(8, timeout=5)

    def ask():
        start.wait()
        got.append(ai.session())
    ts = [threading.Thread(target=ask) for _ in range(8)]
    [t.start() for t in ts]
    [t.join() for t in ts]
    assert len({id(s) for s in got}) == 1
    adapter = got[0].get_adapter("https://api.anthropic.com/v1/messages")
    assert adapter._pool_maxsize == ai.SESSION_POOL == 20

    sent = []

    class Resp:
        status_code, text, headers = 200, "{}", {}

    monkeypatch.setattr(got[0], "post", lambda url, **kw: sent.append((url, kw["timeout"])) or Resp())
    assert main._anthropic_post(ai.ANTHROPIC_URL, {}, {}, 30) == (200, "{}", {"retry-after": None})
    assert sent == [(ai.ANTHROPIC_URL, (ai.CONNECT_TIMEOUT, 30))]
