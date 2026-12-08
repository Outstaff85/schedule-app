"""Where /scan-train keeps its copies on the owner's PC: ~/.scan-train, or the folder the SCAN_TRAIN_HOME
environment variable names (another disk: set SCAN_TRAIN_HOME=D:\\scan-train). Pure: no Google or
Hugging Face packages, so every script and the tests can import it. The scripts print in UTF-8 whatever
the console's code page (a Hebrew Windows' cp1255 has no "→" and stopped them)."""
import hashlib
import os
import pathlib
import sys

for _stream in (sys.stdout, sys.stderr):
    if hasattr(_stream, "reconfigure"):
        _stream.reconfigure(encoding="utf-8", errors="replace")

WORK = pathlib.Path(os.environ.get("SCAN_TRAIN_HOME") or pathlib.Path.home() / ".scan-train")
DATA = "OutStaff/scanner-data"   # the training data on Hugging Face (a PRIVATE bucket, docs/hf-plan.md → H7)
HE_FILES = ("he.onnx", "he-layouts.json")   # the Hebrew field reader and where it reads on a card (train_he.py; H8c) — here, so train_he.py needs no Google package


def sha256_of(path):
    """A file's sha256 (hex): what binds an exam's report to the exact model file it examined."""
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def model_hashes(names, folder=None):
    """{name: sha256} of the files of ~/.scan-train/new/ (or folder) an exam examined — written into its
    report as "model_sha256"; publish.py recomputes them and refuses a report written for another file."""
    folder = pathlib.Path(folder) if folder else WORK / "new"
    return {n: sha256_of(folder / n) for n in names if (folder / n).exists()}


def drop_report(*names):
    """A training that writes a new model deletes the report of the one before (the exam is run again)."""
    for n in names:
        (WORK / n).unlink(missing_ok=True)


def spare_cores(n):
    """The logical cores a drawing run may use and how many processes it starts: off the first physical
    core (logical 0 and 1 with hyper-threading) and two processes fewer than the cores."""
    keep = set(range(2, n)) if n >= 4 else set(range(n))
    return keep, max(1, n - 2)


RESERVE = 0.2   # the share of ALL the PC's memory every run leaves free for the system and the owner's own work (owner, 2026-12-08)
IMPORT_GB = 1.4   # what a started process commits just by its imports before it draws anything: albumentations pulls in torch
                  # and its CUDA libraries, 1.35 GB measured 2026-12-08 (a cycle's edges build failed with WinError 1455 without it)
MIN_CAP_GB = 2.0   # the memory cap is never set below this: a run that cannot get even this much fails at once instead of crawling


def memory():
    """(free, total) bytes of the PC's memory; (None, None) when it cannot be read. On Windows free is the smaller of
    the free physical memory and the commit still available (memory plus page file): a cycle's edges build failed on
    2026-11-01 with "the paging file is too small" (WinError 1455) though the physical memory held it."""
    try:
        if sys.platform == "win32":
            import ctypes

            class Status(ctypes.Structure):
                _fields_ = [("dwLength", ctypes.c_ulong), ("dwMemoryLoad", ctypes.c_ulong),
                            ("ullTotalPhys", ctypes.c_ulonglong), ("ullAvailPhys", ctypes.c_ulonglong),
                            ("ullTotalPageFile", ctypes.c_ulonglong), ("ullAvailPageFile", ctypes.c_ulonglong),
                            ("ullTotalVirtual", ctypes.c_ulonglong), ("ullAvailVirtual", ctypes.c_ulonglong),
                            ("ullAvailExtendedVirtual", ctypes.c_ulonglong)]
            st = Status()
            st.dwLength = ctypes.sizeof(Status)
            if not ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(st)):
                return None, None
            return min(st.ullAvailPhys, st.ullAvailPageFile), st.ullTotalPhys
        page = os.sysconf("SC_PAGE_SIZE")
        return os.sysconf("SC_AVPHYS_PAGES") * page, os.sysconf("SC_PHYS_PAGES") * page
    except (OSError, ValueError, AttributeError):
        return None, None


def usable(reserve=RESERVE):
    """Bytes a run may still take: the free memory less reserve × ALL the PC's memory (owner, 2026-12-08: 20 % of the
    total always stays free). None when the memory cannot be read."""
    free, total = memory()
    if not free or not total:
        return None
    return max(0, free - int(total * reserve))


def memory_jobs(jobs, per_process_gb, reserve=RESERVE):
    """The processes a run starts, cut to what the memory holds (owner, 2026-10-25: a cuts build of 15 processes,
    ~1.5 GB each, ran the PC out of memory): (free − reserve × total) / per process, at least 1 and at most jobs.
    Unknown memory: jobs as asked."""
    room = usable(reserve)
    if room is None or per_process_gb <= 0:
        return jobs
    fits = int(room / (per_process_gb * 2 ** 30))
    return max(1, min(jobs, fits))


_JOB = None   # the Windows job object that caps this process tree's memory (kept open while the process lives)


def cap_memory(reserve=RESERVE):
    """A hard cap on the memory this process and every process it starts may commit together: (free − reserve ×
    total) at the call, at least MIN_CAP_GB (owner, 2026-12-08: a run once took all the memory). On Windows a job
    object (its children are in it too; a nested cap from a child's own call is stricter, never looser): past the cap
    an allocation fails, so the step fails and the loop reports it — the PC itself keeps its 20 %. Elsewhere
    RLIMIT_AS on this process. Returns the cap in bytes, or None when none was set."""
    global _JOB
    if _JOB is not None:
        return None   # this process is capped already
    room = usable(reserve)
    if room is None:
        return None
    cap = max(room, int(MIN_CAP_GB * 2 ** 30))
    try:
        if sys.platform == "win32":
            import ctypes
            from ctypes import wintypes
            k = ctypes.WinDLL("kernel32", use_last_error=True)

            class Basic(ctypes.Structure):
                _fields_ = [("PerProcessUserTimeLimit", ctypes.c_int64), ("PerJobUserTimeLimit", ctypes.c_int64),
                            ("LimitFlags", wintypes.DWORD), ("MinimumWorkingSetSize", ctypes.c_size_t),
                            ("MaximumWorkingSetSize", ctypes.c_size_t), ("ActiveProcessLimit", wintypes.DWORD),
                            ("Affinity", ctypes.c_size_t), ("PriorityClass", wintypes.DWORD),
                            ("SchedulingClass", wintypes.DWORD)]

            class Io(ctypes.Structure):
                _fields_ = [(n, ctypes.c_uint64) for n in ("ReadOperationCount", "WriteOperationCount",
                                                           "OtherOperationCount", "ReadTransferCount",
                                                           "WriteTransferCount", "OtherTransferCount")]

            class Extended(ctypes.Structure):
                _fields_ = [("BasicLimitInformation", Basic), ("IoInfo", Io), ("ProcessMemoryLimit", ctypes.c_size_t),
                            ("JobMemoryLimit", ctypes.c_size_t), ("PeakProcessMemoryUsed", ctypes.c_size_t),
                            ("PeakJobMemoryUsed", ctypes.c_size_t)]

            k.CreateJobObjectW.restype = wintypes.HANDLE
            k.CreateJobObjectW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR]
            k.SetInformationJobObject.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD]
            k.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
            k.GetCurrentProcess.restype = wintypes.HANDLE
            job = k.CreateJobObjectW(None, None)
            if not job:
                return None
            info = Extended()
            info.BasicLimitInformation.LimitFlags = 0x200   # JOB_OBJECT_LIMIT_JOB_MEMORY
            info.JobMemoryLimit = cap
            if not k.SetInformationJobObject(job, 9, ctypes.byref(info), ctypes.sizeof(info)):   # Extended limits
                k.CloseHandle(job)
                return None
            if not k.AssignProcessToJobObject(job, k.GetCurrentProcess()):
                k.CloseHandle(job)
                return None
            _JOB = job
        else:
            import resource
            _JOB = True
            resource.setrlimit(resource.RLIMIT_AS, (cap, cap))
    except (OSError, AttributeError, ValueError, ImportError):
        return None
    return cap


def gentle(spare_core=True):
    """The run gives way to the owner's own work (owner, 2026-10-22: with every core drawing the PC
    slowed down and could hang; 2026-12-08: for every run — drawing, cutting and training alike — cores 0 and 1
    are never used and 20 % of all the memory stays free): below-normal priority, the first core left free
    (spare_cores; spare_core=False only for a test) and the memory cap (cap_memory). The processes it starts
    (a Pool, a DataLoader's workers, a subprocess) inherit all three. Returns the number of processes to draw with."""
    cap_memory()
    n = os.cpu_count() or 1
    keep, jobs = spare_cores(n)
    try:
        if sys.platform == "win32":
            import ctypes
            from ctypes import wintypes
            k = ctypes.WinDLL("kernel32", use_last_error=True)
            k.GetCurrentProcess.restype = wintypes.HANDLE
            k.SetPriorityClass.argtypes = [wintypes.HANDLE, wintypes.DWORD]
            k.SetProcessAffinityMask.argtypes = [wintypes.HANDLE, ctypes.c_size_t]
            me = k.GetCurrentProcess()
            k.SetPriorityClass(me, 0x4000)   # BELOW_NORMAL_PRIORITY_CLASS
            if spare_core and len(keep) < n:
                k.SetProcessAffinityMask(me, sum(1 << i for i in keep))
        else:
            os.nice(10)
            if spare_core and len(keep) < n and hasattr(os, "sched_setaffinity"):
                os.sched_setaffinity(0, keep)
    except (OSError, AttributeError, ValueError):
        pass   # not allowed here: the run goes on as before
    return jobs
