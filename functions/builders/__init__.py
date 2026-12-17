"""The PDF builders (docs/documents-plan.md → S1). A builder version gives the same bytes from the same inputs, for good:
`*_b1.py` are frozen copies — never edited, never wrappers around live code, so a later edit of contracts.py or
idsheet.py cannot change what b1 builds. A change is a new version: new files (`*_b2.py`), a new entry in BUILDERS and
LOCKED, BUILDER_VERSION moved on. The guard is the golden output hashes (tests/auth/builder_golden.json, from CI only),
compared on CI, on the Cloud Functions image and on production after each deploy (selftest.py).

The template and the font are fixed too, by their hashes, checked here at import: a Form 101 template is a new file
beside the old ones (assets/form101/v<n>.pdf) with a new entry in FORM101_TEMPLATES."""

import hashlib
import pathlib

BUILDER_VERSION = "b5"

_ASSETS = pathlib.Path(__file__).resolve().parent.parent / "assets"
FORM101_TEMPLATES = {"v1": "83f60ef6066dd4fb49b3075e187867f7858f7bfc13b8329355aae44985545b56", "v2": "3822363ebfb39d32a6648432021b7fd0d0464eb1b0a2a99b44accab6b119dabf",
                     "v3": "0c7fb5afcdde6b2f28cb24441f2cb72e47da41cc1a1f5b7cd3a2da71f71f517f"}
FONT_SHA256 = "95549e378d1f97fc12c070177dd4dc9770304fd34f1f525ccf82658c72ac67df"

# What goes into a builder's bytes, as functions/requirements.lock pins it (mupdf: pymupdf.VersionFitz, pymupdf: VersionBind).
# Pillow stays because the signature and any page that is not a stored JPEG go through it. A new version of one of
# these is a new builder version (tests/auth/test_builder_determinism.py).
LOCKED = {v: {"pymupdf": "2.0", "mupdf": "1.28.5", "python-bidi": "0.6.12", "pillow": "13.0.0"} for v in ("b1", "b2", "b3", "b4", "b5")}


def _sha256(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def check_assets():
    """Raises when the template or the font is not the file a builder was frozen with."""
    for version, want in FORM101_TEMPLATES.items():
        if _sha256(_ASSETS / "form101" / f"{version}.pdf") != want:
            raise RuntimeError(f"The Form 101 template {version} is not the frozen file")
    if _sha256(_ASSETS / "heebo-hebrew.ttf") != FONT_SHA256:
        raise RuntimeError("The font is not the frozen file")


check_assets()

from . import contract_b1, form101_b1, form101_b2, form101_b3, form101_b4, form101_b5, sheets_b1, sheets_b2, sheets_b3, sheets_b4  # noqa: E402  (after the check: they read the files checked above)

# A version is a set of frozen files. b2 changed only the attached sheet's words, so its contract is b1's file: a part's
# `builder` always names the version, and this table says which files that was.
BUILDERS = {
    "b1": {"form101": form101_b1.build_form101_pdf, "contract": contract_b1.fill, "sheet": sheets_b1.sheet_pdf},
    "b2": {"form101": form101_b2.build_form101_pdf, "contract": contract_b1.fill, "sheet": sheets_b2.sheet_pdf},
    # b3 (owner, 2026-12-07): a passport's second page on the sheet beside the first, and the template v2 (the owner's
    # placing of the fields, the signature in its `sign` field); the contract as b2
    "b3": {"form101": form101_b3.build_form101_pdf, "contract": contract_b1.fill, "sheet": sheets_b3.sheet_pdf},
    # b4 (owner, 2026-12-10): the template v3 (three fields moved a little); the sheet and the contract as b3
    "b4": {"form101": form101_b4.build_form101_pdf, "contract": contract_b1.fill, "sheet": sheets_b3.sheet_pdf},
    # b5 (owner, 2026-12-17): the worker's visa attached after every other page (kind `visa`); the template v3 and the contract as b4
    "b5": {"form101": form101_b5.build_form101_pdf, "contract": contract_b1.fill, "sheet": sheets_b4.sheet_pdf},
}

# The versions that attach the worker's visa (an extraPages entry of kind `visa`): an older one is never given one.
TAKES_VISA = ("b5",)


def takes_visa(version):
    """Whether Form 101 built with this version attaches the worker's visa."""
    return version in TAKES_VISA


def sheet_lang(value):
    """The language of a signing's sheet: Hebrew or English, the app's others reading English; None when the page sent
    none (an open page from before b2: it stays on b1's Hebrew)."""
    if not value or not isinstance(value, str):
        return None
    return sheets_b4.lang_of(value)


def build_form101(p, *args, **kw):
    """Form 101 by the version its payload names (`builder`, never printed nor hashed), the current one otherwise."""
    version = p.get("builder") or BUILDER_VERSION
    p = {k: v for k, v in p.items() if k != "builder"}
    if not takes_visa(version) and p.get("extraPages"):  # a version before the visa is never given one
        p["extraPages"] = [e for e in p["extraPages"] if not (isinstance(e, dict) and e.get("kind") == "visa")]
    return BUILDERS[version]["form101"](p, *args, **kw)
