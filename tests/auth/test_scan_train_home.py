"""The training runs leave the PC usable (scripts/scan-train/home.py, docs/scan-training.md → The PC stays usable):
cores 0 and 1 are never used, and 20 % of ALL the PC's memory stays free (owner, 2026-12-08)."""
import pathlib
import sys

HERE = pathlib.Path(__file__).resolve().parents[2] / "scripts" / "scan-train"
sys.path.insert(0, str(HERE))
import home  # noqa: E402

GB = 2 ** 30


def test_cores_0_and_1_are_never_used():
    keep, jobs = home.spare_cores(16)
    assert 0 not in keep and 1 not in keep
    assert keep == set(range(2, 16)) and jobs == 14


def test_the_reserve_is_a_fifth_of_all_the_memory(monkeypatch):
    monkeypatch.setattr(home, "memory", lambda: (15 * GB, 32 * GB))
    assert home.RESERVE == 0.2
    assert home.usable() == 15 * GB - int(32 * GB * 0.2)
    # 8.6 GB left to use: 5 processes of 1.5 GB, not 14
    assert home.memory_jobs(14, 1.5) == 5


def test_no_room_still_runs_one_process(monkeypatch):
    monkeypatch.setattr(home, "memory", lambda: (5 * GB, 32 * GB))
    assert home.usable() == 0
    assert home.memory_jobs(14, 1.5) == 1


def test_unknown_memory_keeps_the_jobs(monkeypatch):
    monkeypatch.setattr(home, "memory", lambda: (None, None))
    assert home.usable() is None
    assert home.memory_jobs(6, 1.5) == 6


def test_the_training_scripts_spare_the_cores():
    for f in ("train.py", "train_doctypes.py", "train_he.py", "train_mrz.py"):
        assert "spare_core=False" not in (HERE / f).read_text(encoding="utf-8"), f


def test_a_drawing_process_counts_its_imports():
    # albumentations pulls in torch: 1.35 GB committed per process before it draws (WinError 1455 on 2026-12-08)
    assert home.IMPORT_GB >= 1.35
    assert "IMPORT_GB" in (HERE / "gen" / "build.py").read_text(encoding="utf-8")
