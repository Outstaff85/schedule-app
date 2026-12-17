"""functions-auth/'s pinned packages (docs/backend.md → The lock file): requirements.txt installs requirements.lock, the
full resolved set with hashes made from requirements.in, universal from Python 3.12 up; every package it shares with
functions/requirements.lock is at that lock's version — the test venvs install both locks, and functions/'s fixes the
PDFs' bytes (the golden hashes)."""
import pathlib
import re

ROOT = pathlib.Path(__file__).resolve().parents[2]
AUTH, FN = ROOT / "functions-auth", ROOT / "functions"


def _norm(n):
    return re.sub(r"[-_.]+", "-", n).lower()


def _locked(folder):
    pins = re.findall(r"^([A-Za-z0-9._-]+)==([^ \\\n;]+)", (folder / "requirements.lock").read_text(encoding="utf-8"), re.M)
    return {_norm(n): v for n, v in pins}


def test_requirements_txt_installs_the_lock():
    lines = [x for x in (AUTH / "requirements.txt").read_text(encoding="utf-8").splitlines() if x and not x.startswith("#")]
    assert lines == ["-r requirements.lock"]


def test_every_direct_requirement_is_locked_with_a_hash():
    lock, pins = (AUTH / "requirements.lock").read_text(encoding="utf-8"), _locked(AUTH)
    names = [m.group() for m in (re.match(r"^[A-Za-z0-9._-]+", x) for x in (AUTH / "requirements.in").read_text(encoding="utf-8").splitlines()) if m]
    assert {"firebase-functions", "firebase-admin", "requests", "pillow"} <= {_norm(n) for n in names}
    for n in names:
        assert _norm(n) in pins, n
    assert len(re.findall(r"^[a-z0-9].*==.*\\$", lock, re.M | re.I)) == len(pins)  # each pin carries --hash lines
    assert "--hash=sha256:" in lock


def test_shared_packages_are_at_the_functions_lock_s_versions():
    auth, fn = _locked(AUTH), _locked(FN)
    moved = {n: (v, fn[n]) for n, v in auth.items() if n in fn and fn[n] != v}
    assert not moved, f"functions-auth/requirements.lock differs from functions/requirements.lock: {moved}"
