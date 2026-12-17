"""ai_read's retries and limits (functions-auth/ai.py, main._anthropic_post): what is sent again and after how long.

No emulator: ai.run is driven with a stand-in post, main._anthropic_post with a stand-in requests.post.
"""

import os
import sys
import types

import pytest

HERE = os.path.dirname(__file__)
sys.path.insert(0, os.path.join(HERE, "..", "..", "functions-auth"))

import ai  # noqa: E402

GOOD = (200, '{"content":[{"type":"text","text":"{\\"kind\\":\\"sefach\\"}"}]}')
BUSY = (529, '{"error":{"type":"overloaded_error","message":"Overloaded"}}')


@pytest.fixture
def pauses(monkeypatch):
    slept = []
    monkeypatch.setattr(ai, "_sleep", slept.append)
    return slept


def _replies(*answers):
    sent = []

    def post(url, payload, headers):
        a = answers[len(sent)]
        sent.append(payload)
        if isinstance(a, Exception):
            raise a
        return a
    return post, sent


def _align(post, meta=None):
    return ai.run("aiDetectAlign", {"image": "I"}, "KEY", post, "m", "a", meta)


def test_read_doc_max_tokens():
    payload, _ = ai.build_request("aiReadDoc", {"image": "I"}, "m", "a")
    assert payload["max_tokens"] == 3000


def test_no_answer_in_time_is_not_tried_again(pauses):
    post, sent = _replies(ai.AnswerTimeout("read timed out"), GOOD)
    assert _align(post) == {"error": ai.E_NO_ANSWER} and len(sent) == 1 and pauses == []


@pytest.mark.parametrize("exc", [TimeoutError("t"), ValueError("bug"), KeyError("k")])
def test_other_failures_are_not_tried_again(pauses, exc):
    post, sent = _replies(exc, GOOD)
    assert "error" in _align(post) and len(sent) == 1 and pauses == []


@pytest.mark.parametrize("exc", [ConnectionError("reset"), ConnectionRefusedError("refused"), OSError("dns")])
def test_connection_errors_are_tried_again(pauses, exc):
    post, sent = _replies(exc, GOOD)
    assert _align(post) == {"ok": True, "align": {"kind": "sefach"}} and len(sent) == 2 and pauses == [1.5]


def test_retry_after_is_honoured(pauses):
    post, sent = _replies((429, "{}", {"retry-after": "7"}), (503, "{}", {"Retry-After": "2"}), GOOD)
    meta = {}
    assert _align(post, meta)["ok"] and len(sent) == 3
    assert pauses == [7, 4] and meta["waitMs"] == 11000 and meta["tries"] == 3


def test_too_long_retry_after_gives_up(pauses):
    post, sent = _replies((429, '{"error":{"type":"rate_limit_error","message":"slow down"}}', {"retry-after": "60"}), GOOD)
    assert _align(post) == {"error": "slow down"} and len(sent) == 1 and pauses == []


def test_no_retry_past_the_window(pauses, monkeypatch):
    # the first try's failure came after 18 s: a 4 s pause (retry-after) would end past RETRY_WINDOW (20 s)
    clock = [0, 18]
    monkeypatch.setattr(ai, "time", types.SimpleNamespace(monotonic=lambda: clock.pop(0) if clock else 18))
    post, sent = _replies((529, "{}", {"retry-after": "4"}), GOOD)
    assert "error" in _align(post) and len(sent) == 1 and pauses == []


def test_three_tries_at_most(pauses):
    post, sent = _replies(BUSY, BUSY, BUSY, GOOD)
    assert "error" in _align(post) and len(sent) == 3 and pauses == [1.5, 4]


@pytest.mark.parametrize("headers,want", [(None, None), ({}, None), ({"retry-after": None}, None),
                                          ({"retry-after": "3"}, 3.0), ({"Retry-After": " 1.5 "}, 1.5),
                                          ({"retry-after": "Wed, 21 Oct 2026 07:28:00 GMT"}, None),
                                          ({"retry-after": "-1"}, None), ({"retry-after": "nan"}, None)])
def test_retry_after_header(headers, want):
    assert ai.retry_after(headers) == want


def test_pause_rules():
    assert ai.reply_pause(0, 200, '{"content":[]}', None, 0) is None          # a real answer
    assert ai.reply_pause(0, 400, "{}", None, 0) is None                       # a real error
    assert ai.reply_pause(0, 500, "{}", None, 0) == 1.5
    assert ai.reply_pause(1, 500, "{}", {"retry-after": "1"}, 0) == 4
    assert ai.reply_pause(2, 500, "{}", None, 0) is None                       # the third answer stands
    assert ai.reply_pause(0, 429, "{}", {"retry-after": str(ai.RETRY_AFTER_MAX)}, 0) == ai.RETRY_AFTER_MAX
    assert ai.reply_pause(0, 429, "{}", {"retry-after": str(ai.RETRY_AFTER_MAX + 1)}, 0) is None
    assert ai.reply_pause(0, 500, "{}", None, ai.RETRY_WINDOW - 1) is None     # 19 + 1.5 > 20
    assert ai.exception_pause(0, ConnectionResetError(), 0) == 1.5
    assert ai.exception_pause(0, ai.AnswerTimeout(), 0) is None


def test_post_timeouts_and_headers(monkeypatch):
    """main._anthropic_post: (connect, read) timeouts under the app's 100 s, a read timeout raised as
    ai.AnswerTimeout, a connect timeout left a connection error, the retry-after header handed on."""
    requests = pytest.importorskip("requests")
    # main.py imports firebase_functions and firebase_admin at load; read the function from its source instead
    src = open(os.path.join(HERE, "..", "..", "functions-auth", "main.py"), encoding="utf-8").read()
    start = src.index("ANTHROPIC_TIMEOUT = ")
    end = src.index("\n\n\n", src.index("def _anthropic_post"))
    ns = {"requests": requests, "ai": ai}
    exec(src[start:end], ns)
    connect, read = ns["ANTHROPIC_TIMEOUT"]
    assert connect <= 15 and read + ai.RETRY_WINDOW < 100
    calls = []

    class Resp:
        status_code, text, headers = 429, "{}", requests.structures.CaseInsensitiveDict({"Retry-After": "3"})

    def fake(url, json=None, headers=None, timeout=None):
        calls.append(timeout)
        return Resp()
    monkeypatch.setattr(requests, "post", fake)
    assert ns["_anthropic_post"]("u", {}, {}) == (429, "{}", {"retry-after": "3"}) and calls == [(connect, read)]

    def slow(*a, **k):
        raise requests.exceptions.ReadTimeout("read timed out")
    monkeypatch.setattr(requests, "post", slow)
    with pytest.raises(ai.AnswerTimeout):
        ns["_anthropic_post"]("u", {}, {})
    assert ai.exception_pause(0, requests.exceptions.ConnectTimeout("c"), 0) == 1.5
    assert ai.exception_pause(0, requests.exceptions.ConnectionError("c"), 0) == 1.5
