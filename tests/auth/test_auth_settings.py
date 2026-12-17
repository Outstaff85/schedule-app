"""The functions-auth functions' instance settings (docs/backend.md → Parallel AI calls; perf review C10): login, punch
and hours serve up to 20 requests at once on a whole CPU (they keep no shared per-request state); users_admin and
supplier stay at one request per instance, since their scan sheets and uploads would not fit 20 at a time in memory."""
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "functions-auth"))

import main  # noqa: E402


def _ep(fn):
    return getattr(main, fn).__firebase_endpoint__


def test_parallel_functions():
    for fn, mb in (("login", 512), ("punch", 256), ("hours", 512)):
        ep = _ep(fn)
        assert ep.concurrency == 20 and ep.cpu == 1, fn
        assert ep.availableMemoryMb == mb, fn
        assert ep.region == ["europe-west3"], fn
    assert _ep("login").timeoutSeconds == 30 and _ep("punch").timeoutSeconds == 30 and _ep("hours").timeoutSeconds == 60


def test_one_request_per_instance_where_memory_is_heavy():
    for fn in ("users_admin", "supplier"):
        ep = _ep(fn)
        assert not isinstance(ep.concurrency, int) or ep.concurrency == 1, fn   # unset: the default, one at a time
        assert ep.cpu != 1, fn                                                     # unset: the fractional default
        assert ep.timeoutSeconds == 60, fn


def test_firm_delete_budget_leaves_time_for_the_records():
    assert 0 < main.DELETE_FILES_BUDGET_S <= 40


def test_firm_delete_mark_counts_for_a_while_only():
    """A firm's deletingSince mark skips the signed archive's copy only within DELETE_MARK_TTL_S: a delete left half done
    and tried again later copies again (something may have been signed meanwhile)."""
    from datetime import datetime, timedelta, timezone
    now = datetime(2026, 12, 17, 12, 0, tzinfo=timezone.utc)
    assert main._fresh_mark((now - timedelta(minutes=1)).isoformat(), now)
    assert not main._fresh_mark((now - timedelta(seconds=main.DELETE_MARK_TTL_S + 1)).isoformat(), now)
    assert not main._fresh_mark((now + timedelta(minutes=5)).isoformat(), now)
    assert not main._fresh_mark(None, now) and not main._fresh_mark("garbage", now)
