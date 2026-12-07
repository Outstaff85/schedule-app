"""The migration that holds what the signed archive kept before N5 (scripts/migrate/archive_holds.py; docs/documents-plan.md
→ N5): dry-run reads only; apply holds every object under archive/ with no hold, and nothing else; run again it does
nothing more; a failure is listed and the exit is 1."""

import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "scripts", "migrate"))
sys.path.insert(0, os.path.dirname(__file__))

import archive_holds as ah  # noqa: E402
from test_contracts import Bucket  # noqa: E402

A = "archive/Firm Gone/Avi Cohen 123456782/Contracts/a.pdf"
B = "archive/Firm Gone/Avi Cohen 123456782/Contracts/a.json"
C = "archive/Other Ltd/Dana AB1234567/Form 101/f.pdf"
LIVE = "tenants/t1/workers/w1/docs/live.pdf"


def _bucket():
    b = Bucket()
    for k in (A, B, C, LIVE):
        b.store[k] = b"x" * 10
    b.holds.add(B)
    return b


def test_dry_run_writes_nothing_and_counts():
    b = _bucket()
    b.fail_patch = lambda path: True  # any write would fail the run
    rep = ah.migrate(ah.ReadOnly(b), "dry-run", log=lambda *a: None)
    assert rep["Firm Gone"]["objects"] == 2 and rep["Firm Gone"]["held"] == 1 and rep["Firm Gone"]["toHold"] == 1
    assert rep["Firm Gone"]["toHoldPaths"] == [A] and rep["Other Ltd"]["toHold"] == 1 and rep["Other Ltd"]["bytes"] == 10
    assert b.holds == {B} and not any(r["failed"] for r in rep.values())


def test_apply_holds_every_archived_object_and_only_those_and_again_does_nothing():
    b = _bucket()
    rep = ah.migrate(b, "apply", log=lambda *a: None)
    assert b.holds == {A, B, C} and LIVE not in b.holds
    assert rep["Firm Gone"]["held"] == 2 and not rep["Firm Gone"]["failed"]
    stored = dict(b.store)
    rep = ah.migrate(b, "apply", log=lambda *a: None)
    assert all(r["toHold"] == 0 for r in rep.values()) and b.store == stored


def test_one_firm_only():
    b = _bucket()
    ah.migrate(b, "apply", firm="Other Ltd", log=lambda *a: None)
    assert b.holds == {B, C}
    for bad in ("", "a/b", ".."):
        try:
            ah.migrate(b, "apply", firm=bad, log=lambda *a: None)
            assert False, bad
        except ValueError:
            pass


def test_a_hold_that_fails_is_listed():
    b = _bucket()
    b.fail_patch = lambda path: path == C
    rep = ah.migrate(b, "apply", log=lambda *a: None)
    assert rep["Other Ltd"]["failed"][0]["path"] == C and b.holds == {A, B}
    assert sum(len(r["failed"]) for r in rep.values()) == 1
