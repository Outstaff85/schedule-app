"""functions/main.py's answers to what went wrong (docs/backend.md → Cloud Functions — `functions/`): an unexpected
exception is answered 500 with a fixed text and an error id, never the exception's own text, and the id is logged with
the traceback; an expected refusal (a ValueError of contract_templates / sign_documents) keeps its own text, 400; and
scan_feedback refuses a body over SCAN_MAX_BODY (413) before reading it."""
import json
import logging

import flask
import pytest

# functions/main.py comes from the `functions_main` fixture (conftest.py): loaded once per run

SECRET = "gs://some-bucket/tenants/t9/workers/w1 — Firestore said no"
HANDLERS = ("scan_feedback", "contract_templates", "sign_documents", "worker_docs")


def call(fn, body, environ=None, chunked=False):
    """The function called as the functions framework calls it: inside a Flask request. chunked: sent without its
    length, the stream terminated by the server (as gunicorn tells it: wsgi.input_terminated)."""
    app = flask.Flask("functions-errors")
    with app.test_request_context("/", method="POST", data=body, environ_overrides=environ or {}):
        if chunked:
            flask.request.environ.pop("CONTENT_LENGTH", None)
            flask.request.environ["wsgi.input_terminated"] = True
        resp = fn(flask.request)
    return resp.status_code, json.loads(resp.get_data())


def _boom(*_a, **_k):
    raise RuntimeError(SECRET)


def _refuse(*_a, **_k):
    raise ValueError("The template is not a PDF")


@pytest.mark.parametrize("name", HANDLERS)
def test_an_unexpected_error_is_answered_with_an_id_never_its_own_text(functions_main, monkeypatch, caplog, name):
    monkeypatch.setattr(functions_main.gate, "claims_of", _boom)
    monkeypatch.setattr(functions_main.gate, "scan_claims_of", _boom)  # scan_feedback's own gate
    monkeypatch.setattr(functions_main, "_init_app", lambda: None)
    import firebase_admin.firestore
    monkeypatch.setattr(firebase_admin.firestore, "client", _boom)   # sign_documents reaches Firestore before the gate
    with caplog.at_level(logging.ERROR):
        status, body = call(getattr(functions_main, name), json.dumps({"action": "list"}))
    assert status == 500
    eid = body["errorId"]
    assert len(eid) == 12 and eid in body["error"] and body["error"] == functions_main.E_SERVER.format(eid)
    assert SECRET not in json.dumps(body) and "RuntimeError" not in json.dumps(body)
    # the log holds the id beside the exception and its traceback
    rec = [r for r in caplog.records if eid in r.getMessage()]
    assert rec and name in rec[0].getMessage() and rec[0].exc_info and SECRET in str(rec[0].exc_info[1])


def test_each_error_gets_its_own_id(functions_main, monkeypatch):
    monkeypatch.setattr(functions_main.gate, "claims_of", _boom)
    monkeypatch.setattr(functions_main.gate, "scan_claims_of", _boom)  # scan_feedback's own gate
    ids = {call(functions_main.worker_docs, json.dumps({"action": "bundle"}))[1]["errorId"] for _ in range(3)}
    assert len(ids) == 3


@pytest.mark.parametrize("name", ("contract_templates", "sign_documents"))
def test_an_expected_refusal_keeps_its_own_text(functions_main, monkeypatch, name):
    monkeypatch.setattr(functions_main, "_init_app", lambda: None)
    monkeypatch.setattr(functions_main.gate, "claims_of", lambda *_a: (0, None, {"role": "tenant_admin", "tenantId": "t1"}))
    monkeypatch.setattr(functions_main.gate, "scan_claims_of", functions_main.gate.claims_of)  # scan_feedback's gate: the same answer
    import firebase_admin.firestore
    monkeypatch.setattr(firebase_admin.firestore, "client", lambda: None)
    monkeypatch.setattr(functions_main, "_model_bucket", lambda storage: None)
    import contracts   # the handlers import them when called (C21): the same modules
    import signing
    monkeypatch.setattr(contracts, "run", _refuse)
    monkeypatch.setattr(signing, "run", _refuse)
    status, body = call(getattr(functions_main, name), json.dumps({"action": "list"}))
    assert (status, body) == (400, {"error": "The template is not a PDF"})


def test_scan_feedbacks_body_limit_covers_every_valid_call(functions_main):
    fb = functions_main.feedback
    b64 = functions_main._b64_len
    assert functions_main.SCAN_MAX_BODY > fb.DOC_MAX_PAGES * b64(fb.DOC_MAX_PAGE_BYTES) + 2 * fb.DOC_MAX_READ_BYTES
    assert functions_main.SCAN_MAX_BODY > fb.MAX_ATTEMPTS * b64(fb.MAX_ATTEMPT_BYTES)
    assert functions_main.SCAN_MAX_BODY > fb.MAX_EXAMPLES * 2 * b64(fb.MAX_IMAGE_BYTES)
    assert functions_main.SCAN_MAX_BODY <= 26_000_000   # under Cloud Run's 32 MiB request cap


def test_a_body_over_the_limit_is_refused_before_it_is_read(functions_main, monkeypatch):
    read = []
    monkeypatch.setattr(flask.Request, "get_json", lambda self, *a, **k: read.append(1) or {})
    monkeypatch.setattr(flask.Request, "get_data", lambda self, *a, **k: read.append(1) or b"")
    monkeypatch.setattr(functions_main.gate, "claims_of", _boom)
    monkeypatch.setattr(functions_main.gate, "scan_claims_of", _boom)  # scan_feedback's own gate
    big = str(functions_main.SCAN_MAX_BODY + 1)
    status, body = call(functions_main.scan_feedback, b'{"action":"document"}', {"CONTENT_LENGTH": big})
    assert (status, body) == (413, {"error": functions_main.E_BODY_TOO_BIG}) and read == []


def test_a_body_at_the_limit_is_read(functions_main, monkeypatch):
    seen = []
    monkeypatch.setattr(functions_main.gate, "claims_of", lambda *_a: seen.append(1) or (401, "no token", None))
    monkeypatch.setattr(functions_main.gate, "scan_claims_of", functions_main.gate.claims_of)  # scan_feedback's gate: the same answer
    status, _ = call(functions_main.scan_feedback, b'{"action":"document"}')
    assert status == 401 and seen == [1]


def test_a_chunked_body_is_never_read_past_the_limit(functions_main, monkeypatch):
    """A body sent without its length (the server terminates the stream): read only up to SCAN_MAX_BODY, so an
    endless or huge body is cut there and is no valid JSON — or refused 413 — never held whole."""
    monkeypatch.setattr(functions_main, "SCAN_MAX_BODY", 100)
    got = []
    real = flask.Request.get_data

    def spy(self, *a, **k):
        data = real(self, *a, **k)
        got.append(len(data))
        return data
    monkeypatch.setattr(flask.Request, "get_data", spy)
    monkeypatch.setattr(functions_main.gate, "claims_of", lambda *_a: (401, "no token", None))
    monkeypatch.setattr(functions_main.gate, "scan_claims_of", functions_main.gate.claims_of)  # scan_feedback's gate: the same answer
    body = b'{"action":"document","pages":["' + b"x" * 10_000 + b'"]}'
    status, _ = call(functions_main.scan_feedback, body, chunked=True)
    assert status in (401, 413) and got and all(n <= 100 for n in got)


# ---------- scan_feedback's memory budget: 429 when the bodies in memory would pass it ----------

def test_a_call_with_no_room_in_the_budget_is_answered_429_at_once(functions_main, monkeypatch):
    read = []
    monkeypatch.setattr(flask.Request, "get_json", lambda self, *a, **k: read.append(1) or {})
    monkeypatch.setattr(functions_main, "_budget_used", functions_main.SCAN_MEMORY_BUDGET - 10)
    app = flask.Flask("functions-errors")
    with app.test_request_context("/", method="POST", data=b'{"action":"document"}'):
        resp = functions_main.scan_feedback(flask.request)
    assert resp.status_code == 429 and resp.headers["Retry-After"] == str(functions_main.RETRY_AFTER_S)
    assert json.loads(resp.get_data()) == {"error": functions_main.E_BUSY, "retryAfter": functions_main.RETRY_AFTER_S}
    assert read == [] and functions_main._budget_used == functions_main.SCAN_MEMORY_BUDGET - 10   # nothing taken


def test_the_budget_is_held_while_a_call_runs_and_given_back_after_its_answer(functions_main, monkeypatch):
    seen = []
    monkeypatch.setattr(functions_main, "_budget_used", 0)
    monkeypatch.setattr(functions_main.gate, "claims_of", lambda *_a: seen.append(functions_main._budget_used) or (401, "no token", None))
    monkeypatch.setattr(functions_main.gate, "scan_claims_of", functions_main.gate.claims_of)  # scan_feedback's gate: the same answer
    body = b'{"action":"document"}'
    status, _ = call(functions_main.scan_feedback, body)
    assert status == 401 and seen == [functions_main.BODY_FACTOR * len(body)] and functions_main._budget_used == 0


def test_the_budget_is_given_back_after_an_exception(functions_main, monkeypatch):
    monkeypatch.setattr(functions_main, "_budget_used", 0)
    monkeypatch.setattr(functions_main.gate, "claims_of", _boom)
    monkeypatch.setattr(functions_main.gate, "scan_claims_of", _boom)  # scan_feedback's own gate
    assert call(functions_main.scan_feedback, b'{"action":"document"}')[0] == 500
    assert functions_main._budget_used == 0


def test_a_chunked_body_reserves_the_whole_limit(functions_main, monkeypatch):
    seen = []
    monkeypatch.setattr(functions_main, "_budget_used", 0)
    monkeypatch.setattr(functions_main.gate, "claims_of", lambda *_a: seen.append(functions_main._budget_used) or (401, "no token", None))
    monkeypatch.setattr(functions_main.gate, "scan_claims_of", functions_main.gate.claims_of)  # scan_feedback's gate: the same answer
    call(functions_main.scan_feedback, b'{"action":"document"}', chunked=True)
    assert seen == [functions_main.BODY_FACTOR * functions_main.SCAN_MAX_BODY] and functions_main._budget_used == 0


def test_three_of_the_largest_documents_fit_the_budget_and_a_fourth_waits(functions_main, monkeypatch):
    m = functions_main
    monkeypatch.setattr(m, "_budget_used", 0)
    big = m.BODY_FACTOR * m.SCAN_MAX_BODY
    assert [m._reserve(big) for _ in range(4)] == [True, True, True, False]
    for _ in range(3):
        m._release(big)
    assert m._budget_used == 0


def test_main_does_not_load_the_pdf_stack_at_import():
    """C21: functions/main.py imports builders / contracts / signing / workerdocs only inside the handlers that need
    them, so scan_feedback and fill_form_101's warm-up never pay for pymupdf, bidi, PIL and the assets' hash check.
    In a fresh process: loading main leaves them out of sys.modules."""
    import pathlib
    import subprocess
    import sys
    fn = pathlib.Path(__file__).resolve().parents[2] / "functions"
    code = ("import importlib.util, sys; sys.path.insert(0, %r); "
            "spec = importlib.util.spec_from_file_location('fmain', %r); m = importlib.util.module_from_spec(spec); "
            "spec.loader.exec_module(m); "
            "print(sorted(n for n in ('builders', 'contracts', 'signing', 'workerdocs', 'pymupdf', 'bidi', 'PIL') if n in sys.modules))"
            ) % (str(fn), str(fn / "main.py"))
    out = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True, timeout=120)
    assert out.returncode == 0, out.stderr
    assert out.stdout.strip() == "[]"
