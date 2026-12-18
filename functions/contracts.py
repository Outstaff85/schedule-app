"""Contract templates (docs/contracts.md → Contract templates, D2).

A firm's contract is a PDF with marks typed in its text — {{given}}, {{id}},
{{signature}}… (MARKS). On upload the PDF is made light (light(): only the
letters each font needs, pictures at 200 dpi JPEG, PDF/A extras and anything
unused dropped) and checked against the original (every page looks the same
at 100 dpi, every mark is still found); only the light one is kept. Filling
(fill()) whites out each mark and writes its value in its place — Hebrew right
to left (python-bidi, the Heebo font, as Form 101), shrunk to fit the mark's
width —, the signature a picture fitted above the mark; the firm's signature and
stamp (seal.py) at their marks and, when the template has it ticked, at the bottom
right of every page — the signature first, the stamp over it. A page that is only a
picture (a scan) has no text: its marks are placed by hand (`placed`: page,
x, y, w, h in PDF points from the page's top left) and filled the same way.
A template is for a worker (`kind` absent or 'worker') or for a client ('client',
client_signing.py — signed at {{client_signature}}); a worker's or a client's own
template carries its id and is listed only with it.

The server side of Admin → Contract templates is run(): every action of the
`contracts` function (functions/main.py), with the Firestore client, the
Storage bucket and the caller's verified claims. A firm sees only its own
templates: tenants/<t>/contractTemplates/<id> (no client reads or writes it —
firestore.rules grant nothing) and the file at tenants/<t>/contracts/<id>/v<n>.pdf (the files saved before the
versions: <ms>.pdf).

Versions (docs/documents-plan.md → S3): every save writes a version, never changed and never deleted —
tenants/<t>/contractTemplates/<id>/versions/<n> {fileId, sha256, size, pages, placed, marks, unknown, pictures,
createdAt, createdBy}, <n> taken with create() (two saves at once get two numbers) and its file uploaded only where
none is (if_generation_match=0). A new version leaves the old one's file; the template record keeps the current
`version` and `fileId`. Delete (owner, 2026-11-03): a template no one signed on goes for real, with its versions and
files; one someone signed on (signed_on) is soft — `deletedAt`, `isDefault: false`, the record and every version's file
kept, the `deletedAt` filters hiding it everywhere. `signedCount` counts the contracts signed on it (count_signed).
A send signs on its version's own file (version_of; documents plan N3) — no copy per send.

Word templates (docs/contracts.md → Word templates): a .docx is turned into a PDF at upload by the docx2pdf service
(convert_docx, with the admin's own token) for the preview, the marks and the hand-placed marks, and kept beside it per
version (v<n>.docx, docxFileId / docxSha256 on the version and the record). A build on it fills the marks in the .docx
(docxfill.py) and converts the filled file with the functions' own identity (server_convert), then fill() draws the
pictures on that PDF (fill_template). A failure of the service is ConvertUnavailable (E_CONVERT_BUSY: try again).
"""

import base64
import hashlib
import io
import re
import time
import uuid

import pymupdf
from bidi.algorithm import get_display

# The marks (docs/contracts.md → The marks), in the order the upload lists them.
WORKER_MARKS = ("given", "surname", "full_name", "id", "id_type", "id_expiry", "dob", "sex", "marital",
                "phone", "email", "address", "city", "full_address", "health_fund")
WORK_MARKS = ("start_date", "end_date", "contract_months", "site", "supplier", "schedule", "job")
PAY_MARKS = ("rate", "pay_mode", "ot_rate", "shabbat_rate", "travel", "bank")
FIRM_MARKS = ("company", "company_no", "company_address", "company_phone", "company_email", "deductions_file")
# The firm's signature and stamp (seal.py): pictures, drawn at their marks — the signature first, the stamp over it.
SEAL_MARKS = ("company_signature", "stamp")
TERMS_MARKS = ("terms_1", "terms_2", "terms_3", "terms_4", "terms_5")
SIGN_MARKS = ("signature", "sign_date", "today")
# A client's contract (client_signing.py): the client's own details, its signature and signing date…
CLIENT_MARKS = ("client_name", "client_company_no", "client_address", "client_phone", "client_email", "client_signer",
                "client_signer_role", "client_signature", "client_sign_date")
# …and what the client pays — filled only from a login that sees client billing (signing.may_see_billing).
CLIENT_BILL_MARKS = ("client_rate", "client_pay_mode", "client_ot_rate", "client_shabbat_rate")
MARKS = WORKER_MARKS + WORK_MARKS + PAY_MARKS + FIRM_MARKS + SEAL_MARKS + TERMS_MARKS + SIGN_MARKS + CLIENT_MARKS + CLIENT_BILL_MARKS
# A template is for a worker (absent: every template saved before the kind) or for a client.
KINDS = ("worker", "client")
MARK_RE = re.compile(r"\{\{([A-Za-z0-9_]+)\}\}")
# In a Hebrew line a PDF may keep its text in visual order: the braces come out mirrored.
MIRROR_RE = re.compile(r"\}\}([A-Za-z0-9_]+)\{\{")
HEBREW_RE = re.compile(r"[֐-׿]")

# Made-up values for the sample PDF the admin sees on upload.
SAMPLE_VALUES = {
    "given": "ישראל", "surname": "ישראלי", "full_name": "ישראל ישראלי", "id": "123456782", "id_type": "ת.ז.",
    "id_expiry": "01/01/2030", "dob": "01/01/1990", "sex": "זכר", "marital": "נשוי/אה", "phone": "050-1234567", "email": "worker@example.com",
    "address": "הרצל 1", "city": "חיפה", "full_address": "הרצל 1, חיפה", "health_fund": "כללית",
    "start_date": "01/01/2026", "end_date": "01/01/2027", "contract_months": "12", "site": "אתר לדוגמה",
    "supplier": "ספק לדוגמה", "schedule": "א׳–ה׳ 08:00–17:00", "job": "ניקיון", "rate": "40 ₪", "pay_mode": "שעתי",
    "ot_rate": "50 ₪", "shabbat_rate": "60 ₪", "travel": "22 ₪ ליום", "bank": "לאומי 10, סניף 800, חשבון 123456",
    "company": "חברה לדוגמה בע״מ", "company_no": "512345678", "company_address": "הנמל 5, חיפה", "company_phone": "04-1234567", "company_email": "office@example.com",
    "deductions_file": "912345678", "terms_1": "תנאי מיוחד 1", "terms_2": "תנאי מיוחד 2", "terms_3": "תנאי מיוחד 3",
    "terms_4": "תנאי מיוחד 4", "terms_5": "תנאי מיוחד 5", "sign_date": "01/01/2026", "today": "01/01/2026",
    "client_name": "לקוח לדוגמה בע״מ", "client_company_no": "512345678", "client_address": "התעשייה 3, חיפה",
    "client_phone": "04-7654321", "client_email": "office@example.co.il", "client_signer": "משה כהן",
    "client_signer_role": "מנכ״ל", "client_sign_date": "01/01/2026", "client_rate": "55 ₪", "client_pay_mode": "שעתי לפי חוק",
    "client_ot_rate": "70 ₪", "client_shabbat_rate": "85 ₪",
}


def kind_of(t):
    """A template's kind: 'client', or 'worker' (also a template saved before the kind)."""
    return "client" if (t or {}).get("kind") == "client" else "worker"


def sign_mark_of(kind):
    """The signer's own signature mark: {{client_signature}} in a client's contract, {{signature}} in a worker's."""
    return "client_signature" if kind == "client" else "signature"

FONT_NAME = "Heebo"
MIN_SHRINK = 0.7        # a long value is shrunk to fit its place, to 70 % of the text's size at most
LIGHT_DPI = 200         # pictures in a light template
CHECK_DPI = 100         # the light one is compared with the original at this resolution
CHECK_MEAN = 6.0        # mean difference per channel (0..255) allowed for a page with no picture
CHECK_MEAN_PICTURE = 14.0  # …and for a page with a picture (shrunk to 200 dpi)
HEAVY_BYTES = 1024 * 1024  # a light template still over this goes to Admin → Errors
MAX_UPLOAD = 25 * 1024 * 1024
MAX_PAGES = 30
PREVIEW_DPI = 60

E_NOT_PDF = "This file is not a PDF"
E_TOO_BIG = "The file is too big (25 MB at most)"
E_TOO_MANY_PAGES = "The contract has too many pages (30 at most)"
E_CHECK = "The light copy does not look like the original"
E_MARKS_LOST = "A mark was lost when the file was made light"


def _open(data):
    try:
        doc = pymupdf.open(stream=data, filetype="pdf")
    except Exception:
        raise ValueError(E_NOT_PDF)
    if not doc.is_pdf or doc.page_count == 0:
        raise ValueError(E_NOT_PDF)
    if doc.needs_pass:
        raise ValueError(E_NOT_PDF)
    return doc


# ---- marks -------------------------------------------------------------------

def _chars(page):
    """The page's characters with their boxes."""
    out = []
    for b in page.get_text("rawdict")["blocks"]:
        for line in b.get("lines", []):
            for span in line["spans"]:
                for ch in span["chars"]:
                    out.append((ch["c"], pymupdf.Rect(ch["bbox"])))
    return out


def _braces(chars, rect, side):
    """The rect of the two braces next to a mark's name on one side, or None. Spaces between are
    allowed (a Hebrew line may come out with its braces mirrored and apart from the name)."""
    h = rect.height or 10
    near = [(c, r) for c, r in chars
            if r.y1 > rect.y0 + h * 0.2 and r.y0 < rect.y1 - h * 0.2
            and ((side < 0 and r.x1 <= rect.x0 + 0.5 and r.x0 >= rect.x0 - 4 * h)
                 or (side > 0 and r.x0 >= rect.x1 - 0.5 and r.x1 <= rect.x1 + 4 * h))]
    near.sort(key=lambda cr: (rect.x0 - cr[1].x1) if side < 0 else (cr[1].x0 - rect.x1))
    got = []
    for c, r in near:
        if c in "{}":
            got.append(r)
            if len(got) == 2:
                return got[0] | got[1]
        elif not c.isspace():
            return None
    return None


def find_marks(doc):
    """Every mark in the PDF's text → (found, unknown): found = [{mark, page, rect, size, rtl}],
    unknown = the names in double braces that are not marks (a typo). A mark is its name with two
    braces on each side, whatever their direction: in a Hebrew line a PDF may keep its text in
    visual order, and the braces come out mirrored (the name in Latin letters stays as typed)."""
    found, unknown = [], []
    for pno, page in enumerate(doc):
        text = re.sub(r"\s*\n\s*", "", page.get_text())
        names = []
        for m in list(MARK_RE.finditer(text)) + list(MIRROR_RE.finditer(text)):
            n = m.group(1)
            if n not in names:
                names.append(n)
        # A Hebrew line may come out with its letters interleaved (LibreOffice's PDF): every known
        # mark whose name is in the text is a candidate; the braces around it decide (_braces).
        if "{" in text or "}" in text:
            names += [n for n in MARKS if n in text and n not in names]
        chars = None
        for name in names:
            if name not in MARKS:
                if name not in unknown:
                    unknown.append(name)
                continue
            chars = chars if chars is not None else _chars(page)
            seen = []
            for r in page.search_for(name):
                left, right = _braces(chars, r, -1), _braces(chars, r, 1)
                if not left or not right:
                    continue
                full = r | left | right
                if any(abs(full.x0 - q.x0) < 1 and abs(full.y0 - q.y0) < 1 for q in seen):
                    continue
                seen.append(full)
                size, rtl = _span_at(page, full)
                found.append({"mark": name, "page": pno, "rect": [round(full.x0, 2), round(full.y0, 2), round(full.x1, 2), round(full.y1, 2)],
                              "size": size, "rtl": rtl})
    found.sort(key=lambda f: (f["page"], f["rect"][1], f["rect"][0]))
    return found, unknown


def _span_at(page, rect):
    """The font size of the text at the mark, and whether its line is Hebrew (right to left)."""
    size, rtl = round(rect.height * 0.8, 1), False
    try:
        for b in page.get_text("dict", clip=pymupdf.Rect(rect.x0 - 2000, rect.y0, rect.x1 + 2000, rect.y1))["blocks"]:
            for line in b.get("lines", []):
                lr = pymupdf.Rect(line["bbox"])
                if lr.y1 < rect.y0 or lr.y0 > rect.y1:
                    continue
                txt = "".join(s["text"] for s in line["spans"])
                if HEBREW_RE.search(txt):
                    rtl = True
                for s in line["spans"]:
                    if "{{" in s["text"] or pymupdf.Rect(s["bbox"]).intersects(rect):
                        size = round(s["size"], 1)
    except Exception:
        pass
    return size, rtl


def picture_pages(doc):
    """The pages that are only a picture (a scan, Print to PDF): no text, an image on most of the page."""
    out = []
    for pno, page in enumerate(doc):
        if page.get_text().strip():
            continue
        area = abs(page.rect)
        covered = 0.0
        for info in page.get_image_info():
            covered += abs(pymupdf.Rect(info["bbox"]) & page.rect)
        if area and covered / area > 0.5:
            out.append(pno)
    return out


# ---- making it light -----------------------------------------------------------

def _save(doc):
    return doc.tobytes(garbage=4, deflate=True, clean=True, deflate_images=True, deflate_fonts=True)


def light(data):
    """The firm's standard light template from an uploaded PDF → (light bytes, info).
    Raises ValueError with the reason when it can't be made light safely."""
    if len(data) > MAX_UPLOAD:
        raise ValueError(E_TOO_BIG)
    orig = _open(data)
    if orig.page_count > MAX_PAGES:
        raise ValueError(E_TOO_MANY_PAGES)
    marks_before, unknown = find_marks(orig)
    pictures = picture_pages(orig)
    doc = _open(data)
    doc.subset_fonts()
    doc.rewrite_images(dpi_threshold=LIGHT_DPI + 10, dpi_target=LIGHT_DPI, quality=80, lossy=True, lossless=True, bitonal=False)
    try:
        doc.del_xml_metadata()
    except Exception:
        pass
    out = _save(doc)
    if len(out) >= len(data):  # nothing to win: the cleaned original as it was
        out = _save(_open(data))
        if len(out) >= len(data):
            out = data
    lit = _open(out)
    marks_after, _ = find_marks(lit)
    if sorted((m["mark"], m["page"]) for m in marks_after) != sorted((m["mark"], m["page"]) for m in marks_before):
        raise ValueError(E_MARKS_LOST)
    ok, worst = same_look(orig, lit)
    if not ok:
        raise ValueError(E_CHECK + " (page " + str(worst + 1) + ")")
    reasons = []
    if len(out) > HEAVY_BYTES:
        if pictures:
            reasons.append("pages that are pictures")
        if any(f[1] != "n/a" and "+" not in str(f[3]) for p in lit for f in p.get_fonts()):
            reasons.append("whole fonts")
        if any(lit.extract_image(i[0]).get("width", 0) > 2500 for p in lit for i in p.get_images()):
            reasons.append("big pictures")
    return out, {"origSize": len(data), "lightSize": len(out), "pages": lit.page_count, "pictures": pictures,
                 "found": marks_after, "unknown": unknown, "heavy": len(out) > HEAVY_BYTES, "heavyReasons": reasons}


def same_look(a, b):
    """Every page rendered at CHECK_DPI looks the same → (ok, the worst page)."""
    from PIL import Image, ImageChops, ImageStat
    if a.page_count != b.page_count:
        return False, 0
    for pno in range(a.page_count):
        pa, pb = a[pno].get_pixmap(dpi=CHECK_DPI, alpha=False), b[pno].get_pixmap(dpi=CHECK_DPI, alpha=False)
        if (pa.width, pa.height) != (pb.width, pb.height):
            return False, pno
        ia = Image.frombytes("RGB", (pa.width, pa.height), pa.samples)
        ib = Image.frombytes("RGB", (pb.width, pb.height), pb.samples)
        mean = sum(ImageStat.Stat(ImageChops.difference(ia, ib)).mean) / 3
        limit = CHECK_MEAN_PICTURE if a[pno].get_images() else CHECK_MEAN
        if mean > limit:
            return False, pno
    return True, -1


def previews(doc, dpi=PREVIEW_DPI):
    """Each page as a small PNG (placing marks by hand), with its size in points."""
    out = []
    for page in doc:
        pix = page.get_pixmap(dpi=dpi, alpha=False)
        out.append({"w": round(page.rect.width, 2), "h": round(page.rect.height, 2),
                    "png": base64.b64encode(pix.tobytes("png")).decode()})
    return out


# ---- filling ---------------------------------------------------------------------

def _font():
    import pathlib
    return pathlib.Path(__file__).parent / "assets" / "heebo-hebrew.ttf"


def _fit(font, text, size, width):
    least = size * MIN_SHRINK
    while size > least and font.text_length(text, fontsize=size) > width:
        size = max(least, round(size - 0.25, 2))
    return size


def _room(chars, rect, rtl):
    """The mark's place: its own width and the blank after it in the line's direction (up to the
    next letter, or 200 pt) — the template leaves room for a long value with spaces after the mark."""
    h = rect.height or 10
    line = [r for c, r in chars if not c.isspace() and r.y1 > rect.y0 + h * 0.2 and r.y0 < rect.y1 - h * 0.2]
    if rtl:
        nxt = [r.x1 for r in line if r.x1 <= rect.x0 + 0.5]
        return max(rect.width, rect.x1 - max(nxt + [rect.x0 - 200]) - 2)
    nxt = [r.x0 for r in line if r.x0 >= rect.x1 - 0.5]
    return max(rect.width, min(nxt + [rect.x1 + 200]) - rect.x0 - 2)


def _shekel_beside(chars, rect):
    """True when the template already writes ₪ right beside the mark (on either side, on its line): then a money
    value is drawn without its own ₪, so the line does not read "40 ₪ ₪" (owner, 2026-12-07)."""
    h = rect.height or 10
    near = h * 1.5
    return any(c == "₪" and not rect.contains(pymupdf.Point((r.x0 + r.x1) / 2, (r.y0 + r.y1) / 2)) and r.y1 > rect.y0 + h * 0.2 and r.y0 < rect.y1 - h * 0.2
               and (rect.x0 - near <= r.x1 <= rect.x0 + 0.5 or rect.x1 - 0.5 <= r.x0 <= rect.x1 + near) for c, r in chars)


def _draw_value(page, font, rect, value, size, rtl, room=None):
    value = str(value or "").replace("\n", " ").strip()
    if not value:
        return
    disp = get_display(value) if HEBREW_RE.search(value) else value
    size = _fit(font, disp, size, room or rect.width)
    tw = font.text_length(disp, fontsize=size)
    x = rect.x1 - tw if rtl else rect.x0
    y = rect.y1 - (rect.height - font.ascender * size) / 2 - (rect.height * 0.12)
    page.insert_text((x, y), disp, fontname=FONT_NAME, fontsize=size, color=(0, 0, 0))


def _put(page, rect, png, cache, key, keep=True, rotate=0):
    """A picture drawn in rect; the file keeps each picture once (cache: key → its xref, reused on every page)."""
    if cache.get(key):
        page.insert_image(rect, xref=cache[key], keep_proportion=keep, rotate=rotate)
    else:
        cache[key] = page.insert_image(rect, stream=png, keep_proportion=keep, rotate=rotate)


# Every picture a contract draws (a signature, the firm's signature, the stamp) is this much larger than it was (owner, 2026-12-07).
GROW = 7.0
# …and then 15% larger again (owner, 2026-12-07).
SCALE = 1.15
# A stamp is fitted into a box this many times wider than tall: a round stamp keeps its square, a wide one (a firm's name
# and number in a frame) gets the width it needs instead of shrinking into a square (owner, 2026-12-07).
STAMP_WIDE = 1.6
# …and every firm's signature and stamp 2% smaller, at the marks and at the bottom right alike (owner, 2026-12-09).
SEAL_SHRINK = 0.98


def _sign_box(rect, rtl, shrink=1.0):
    """The box a signature fills above its mark: three lines high (+ GROW, then × SCALE, × shrink — the firm's signature
    SEAL_SHRINK), at least 2.5 times as wide; anchored right in a Hebrew line."""
    h = (max(rect.height * 3, 30) + GROW) * SCALE * shrink
    w = max(rect.width, h * 2.5)
    return pymupdf.Rect(rect.x1 - w, rect.y1 - h, rect.x1, rect.y1) if rtl else pymupdf.Rect(rect.x0, rect.y1 - h, rect.x0 + w, rect.y1)


def _draw_signature(page, rect, png, rtl, cache=None, key="signer"):
    _put(page, _sign_box(rect, rtl), png, cache if cache is not None else {}, key)


def _stamp_side(rect):
    """A {{stamp}}'s height: 56–110 pt (five times the mark's height), + GROW, × SCALE, × SEAL_SHRINK."""
    return (min(110.0, max(56.0, rect.height * 5)) + GROW) * SCALE * SEAL_SHRINK


def _draw_stamp(page, rect, png, cache):
    """{{stamp}}: _stamp_side high and up to STAMP_WIDE times as wide, centred on the mark; the stamp keeps its proportion inside."""
    side = _stamp_side(rect)
    half_w = side * STAMP_WIDE / 2
    cx, cy = (rect.x0 + rect.x1) / 2, (rect.y0 + rect.y1) / 2
    _put(page, pymupdf.Rect(cx - half_w, cy - side / 2, cx + half_w, cy + side / 2), png, cache, "stamp")


def _png_size(png):
    from PIL import Image
    with Image.open(io.BytesIO(png)) as im:
        return im.size


def _fit_bottom_right(box, size):
    """The picture fitted into box keeping its proportion, aligned to the box's bottom right."""
    w, h = size
    if not w or not h:
        return box
    k = min(box.width / w, box.height / h)
    return pymupdf.Rect(box.x1 - w * k, box.y1 - h * k, box.x1, box.y1)


def seal_like(items):
    """The size the firm's signature and stamp are drawn at by the document's own marks — the first {{company_signature}}
    and {{stamp}} found ({"signature": (w, h), "stamp": side}) — so the every-page seal is drawn the same size
    (owner, 2026-12-09: the two seals on a page one size, the marks' smaller one); a mark the document lacks is left out."""
    like = {}
    for it in items:
        r = pymupdf.Rect(it["rect"])
        if it["mark"] == "company_signature" and "signature" not in like:
            box = _sign_box(r, it.get("rtl", True), SEAL_SHRINK)
            like["signature"] = (box.width, box.height)
        elif it["mark"] == "stamp" and "stamp" not in like:
            like["stamp"] = _stamp_side(r)
    return like


def seal_boxes(page, like=None):
    """Where the every-page seal goes, in what the reader sees (page.rect: rotation taken into account) →
    (the firm's signature box, the stamp box), bottom right. Each is the size its mark draws it at in this document
    (`seal_like`); without such a mark, the size the smallest mark draws (a signature 30 pt + GROW high, 2.5 times as wide;
    a stamp 56 pt + GROW high), × SCALE × SEAL_SHRINK, scaled with the page (k = its short side / 595, 0.6–1.6).
    The signature's bottom right 30 pt left of the margin, the stamp centred on its height, over its right part
    (its right edge 10 pt from the margin; a wide stamp grows to the left)."""
    like = like or {}
    W, H = page.rect.width, page.rect.height
    k = min(1.6, max(0.6, min(W, H) / 595))
    R, B = W - 28 * k, H - 22 * k
    if "signature" in like:
        sw, sh = like["signature"]
    else:
        sh = (30 + GROW) * SCALE * SEAL_SHRINK * k
        sw = sh * 2.5
    side = like.get("stamp") or (56 + GROW) * SCALE * SEAL_SHRINK * k
    cy = B - sh / 2
    right = R - 10 * k
    return (pymupdf.Rect(R - 30 * k - sw, B - sh, R - 30 * k, B),
            pymupdf.Rect(right - side * STAMP_WIDE, cy - side / 2, right, cy + side / 2))


def _seal_page(page, seal, cache, sizes, like=None):
    """The firm's signature and then its stamp over it, bottom right of the page as the reader sees it, each the size
    its mark draws it at (`like`, `seal_like`)."""
    sig_box, stamp_box = seal_boxes(page, like)
    for key, box in (("company_signature", sig_box), ("stamp", stamp_box)):
        png = seal.get("signature" if key == "company_signature" else "stamp")
        if not png:
            continue
        if key not in sizes:
            sizes[key] = _png_size(png)
        fitted = _fit_bottom_right(box, sizes[key]) if key == "company_signature" else _fit_right_middle(box, sizes[key])
        # page.rect is what the reader sees; the picture goes in the page's own (unrotated) space, turned with the page
        _put(page, fitted * page.derotation_matrix, png, cache, key, keep=False, rotate=page.rotation)


def _fit_right_middle(box, size):
    """The picture fitted into box keeping its proportion, at the box's right edge, centred up and down: the stamp's box
    is wider than tall (STAMP_WIDE), and a round stamp keeps its old place over the signature's right part."""
    w, h = size
    if not w or not h:
        return box
    k = min(box.width / w, box.height / h)
    cy = (box.y0 + box.y1) / 2
    return pymupdf.Rect(box.x1 - w * k, cy - h * k / 2, box.x1, cy + h * k / 2)


def _fit_centre(box, size):
    w, h = size
    if not w or not h:
        return box
    k = min(box.width / w, box.height / h)
    cx, cy = (box.x0 + box.x1) / 2, (box.y0 + box.y1) / 2
    return pymupdf.Rect(cx - w * k / 2, cy - h * k / 2, cx + w * k / 2, cy + h * k / 2)


# Marks that are pictures, never text.
PICTURE_MARKS = ("signature", "company_signature", "stamp")


def fill(template, values, placed=None, signature=None, seal=None, sign_mark="signature"):
    """The template filled → PDF bytes. values: {mark: text}; signature: the signer's PNG or None
    (its mark, sign_mark, is left blank); placed: the marks placed by hand; seal: the firm's pictures
    {"signature": PNG | None, "stamp": PNG | None, "every_page": bool} or None. A missing picture draws
    nothing and its mark is left blank, like an empty value. On each page, after the values: the signer's
    signature, every {{company_signature}}, every {{stamp}}, then (every_page) the bottom-right seal —
    so a stamp always lies over a signature."""
    seal = seal or {}
    cache, sizes = {}, {}
    doc = _open(template)
    found, _ = find_marks(doc)
    font = pymupdf.Font(fontfile=str(_font()))
    by_page = {}
    for f in found:
        by_page.setdefault(f["page"], []).append(dict(f, hand=False))
    for p in placed or []:
        try:
            pno, x, y, w, h = int(p["page"]), float(p["x"]), float(p["y"]), float(p["w"]), float(p["h"])
        except (KeyError, TypeError, ValueError):
            continue
        if p.get("mark") not in MARKS or not (0 <= pno < doc.page_count) or w <= 0 or h <= 0:
            continue
        by_page.setdefault(pno, []).append({"mark": p["mark"], "page": pno, "rect": [x, y, x + w, y + h],
                                            "size": round(min(h * 0.8, 14), 1), "rtl": bool(p.get("rtl", True)), "hand": True})
    for pno, items in by_page.items():
        page = doc[pno]
        typed = [it for it in items if not it["hand"]]
        chars = _chars(page) if typed else []
        marks = [pymupdf.Rect(it["rect"]) for it in typed]
        # the blank after each mark, measured with the marks themselves taken out of the line
        rest = [(c, r) for c, r in chars if not any(r.intersects(m) for m in marks)]
        for it in items:
            it["room"] = _room(rest, pymupdf.Rect(it["rect"]), it["rtl"]) if not it["hand"] else None
            it["shekel"] = _shekel_beside(chars, pymupdf.Rect(it["rect"]))  # all the chars: a ₪ glued to the braces touches the mark
        for it in typed:
            r = pymupdf.Rect(it["rect"])
            page.add_redact_annot(pymupdf.Rect(r.x0 + 0.4, r.y0, r.x1 - 0.4, r.y1), fill=(1, 1, 1))
        if typed:
            page.apply_redactions(images=pymupdf.PDF_REDACT_IMAGE_NONE, graphics=pymupdf.PDF_REDACT_LINE_ART_NONE)
        page.insert_font(fontfile=str(_font()), fontname=FONT_NAME)
        pictures = set(PICTURE_MARKS) | {sign_mark}
        for it in items:
            if it["mark"] not in pictures:
                value = values.get(it["mark"], "")
                if it["shekel"]:
                    value = str(value or "").replace("₪", "").strip()
                _draw_value(page, font, pymupdf.Rect(it["rect"]), value, it["size"], it["rtl"], it["room"])
        if signature:
            for it in items:
                if it["mark"] == sign_mark:
                    _draw_signature(page, pymupdf.Rect(it["rect"]), signature, it["rtl"], cache)
        if seal.get("signature"):
            for it in items:
                if it["mark"] == "company_signature":
                    _put(page, _sign_box(pymupdf.Rect(it["rect"]), it["rtl"], SEAL_SHRINK), seal["signature"], cache, "company_signature")
        if seal.get("stamp"):
            for it in items:
                if it["mark"] == "stamp":
                    _draw_stamp(page, pymupdf.Rect(it["rect"]), seal["stamp"], cache)
    if seal.get("every_page") and (seal.get("signature") or seal.get("stamp")):
        like = seal_like([it for pno in sorted(by_page) for it in by_page[pno]])
        for page in doc:
            _seal_page(page, seal, cache, sizes, like)
    doc.subset_fonts()
    return _save(doc)


def sample_signature():
    """A made-up signature for the sample: a blue stroke on a transparent PNG, as the signature pad draws."""
    import math
    from PIL import Image, ImageDraw
    im = Image.new("RGBA", (300, 90), (0, 0, 0, 0))
    ImageDraw.Draw(im).line([(10 + x, 45 + 22 * math.sin(x / 18)) for x in range(0, 280, 4)], fill=(20, 40, 160, 255), width=4)
    out = io.BytesIO()
    im.save(out, "PNG")
    return out.getvalue()


def sample_company_signature():
    """A made-up firm's signature for the sample: a dark loop and stroke."""
    import math
    from PIL import Image, ImageDraw
    im = Image.new("RGBA", (360, 140), (0, 0, 0, 0))
    d = ImageDraw.Draw(im)
    d.line([(20 + t * 3.2, 80 - 40 * math.sin(t / 9) * math.exp(-t / 120)) for t in range(0, 100)], fill=(25, 25, 45, 255), width=5)
    d.line([(60, 110), (330, 95)], fill=(25, 25, 45, 255), width=4)
    out = io.BytesIO()
    im.save(out, "PNG")
    return out.getvalue()


def sample_stamp():
    """A made-up stamp for the sample: a blue double ring with "חותמת לדוגמה"."""
    from PIL import Image, ImageDraw, ImageFont
    im = Image.new("RGBA", (300, 300), (0, 0, 0, 0))
    d = ImageDraw.Draw(im)
    blue = (30, 60, 170, 230)
    d.ellipse((8, 8, 292, 292), outline=blue, width=8)
    d.ellipse((34, 34, 266, 266), outline=blue, width=4)
    try:
        font = ImageFont.truetype(str(_font()), 34)
    except Exception:
        font = ImageFont.load_default()
    for text, y in (("חותמת", 120), ("לדוגמה", 165)):
        disp = get_display(text)
        w = d.textlength(disp, font=font)
        d.text((150 - w / 2, y - 20), disp, fill=blue, font=font)
    out = io.BytesIO()
    im.save(out, "PNG")
    return out.getvalue()


def seal_every_page(d):
    """A template's (or a request body's) every-page seal: on unless its `sealEveryPage` is an explicit false — a template
    saved before the tick, with no field, is on too (owner, 2026-10-27)."""
    return (d or {}).get("sealEveryPage") is not False


def sample_seal(db, bucket, tenant, every_page, real_ok=True):
    """The seal of a sample: the firm's real pictures when it has uploaded either one — only those, a missing one drawn as
    nothing, as a real contract draws it (owner, 2026-12-18: no made-up signature beside a real stamp) — else the made-up
    ones, so the admin sees the placement. real_ok False (a caller that may not handle them: seal.may_firm_sign) → always
    the made-up ones."""
    import seal as seal_mod
    real = {}
    if real_ok:
        try:
            real = seal_mod.load(db, bucket, tenant)
        except Exception:
            real = {}
    if real.get("signature") or real.get("stamp"):
        return {"signature": real.get("signature"), "stamp": real.get("stamp"), "every_page": bool(every_page)}
    return {"signature": sample_company_signature(), "stamp": sample_stamp(), "every_page": bool(every_page)}


# ---- the function's actions (Admin → Contract templates) ---------------------

MANAGE_ROLES = ("superadmin", "tenant_admin")
E_NO_RIGHT = "Only the firm's admin manages contract templates"
E_NO_FIRM = "No firm"
E_NOT_FOUND = "Template not found"
E_KIND = "A template is for a worker or for a client"


def _now():
    return time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime())


def _b64(s):
    try:
        return base64.b64decode(str(s or "").split(",")[-1], validate=False)
    except Exception:
        return b""


def _clean(s, n=80):
    return re.sub(r"[\u0000-\u001f]", " ", str(s or "")).strip()[:n]


def _placed(lst):
    out = []
    for p in (lst if isinstance(lst, list) else [])[:200]:
        try:
            out.append({"mark": str(p["mark"]), "page": int(p["page"]), "x": round(float(p["x"]), 2), "y": round(float(p["y"]), 2),
                        "w": round(float(p["w"]), 2), "h": round(float(p["h"]), 2), "rtl": bool(p.get("rtl", True))})
        except (KeyError, TypeError, ValueError):
            continue
    return [p for p in out if p["mark"] in MARKS and p["w"] > 0 and p["h"] > 0]


def _public(doc_id, d):
    keys = ("name", "category", "isDefault", "size", "origSize", "pages", "createdAt", "updatedAt", "version",
            "marks", "unknown", "placed", "workerId", "clientId", "signedCount", "pictures")
    # hasDocx: the current version keeps its .docx (filled in Word); fromWord: made from a Word file — one saved before
    # the .docx was kept shows a note in Admin → Contract templates (upload it once again)
    return dict({k: d.get(k) for k in keys if k in d}, id=doc_id, kind=kind_of(d), sealEveryPage=seal_every_page(d),
                hasDocx=bool(d.get("docxFileId")), fromWord=bool(d.get("docxFileId")) or d.get("source") == "word")


def made_by_word(pdf):
    """A PDF that Word or LibreOffice made (its producer or creator says so): a template saved before the .docx was kept."""
    try:
        meta = _open(pdf).metadata or {}
    except Exception:
        return False
    who = (str(meta.get("producer") or "") + " " + str(meta.get("creator") or "")).lower()
    return "libreoffice" in who or "word" in who


def _learn_source(col, bucket, tid, x):
    """A template saved before `source` was written: from its PDF's producer, once (written back). Never stops the list."""
    try:
        b = bucket.blob(str(x.get("fileId") or ""))
        src = "word" if x.get("fileId") and b.exists() and made_by_word(b.download_as_bytes()) else "pdf"
        col.document(tid).update({"source": src})
        return dict(x, source=src)
    except Exception:
        return x


def _firm_of_kind(x, kind):
    """A firm template (not a worker's or a client's own, not deleted) of this kind."""
    x = x or {}
    return not x.get("deletedAt") and not x.get("workerId") and not x.get("clientId") and kind_of(x) == kind


def log_error(db, tenant_id, message, source):
    """An entry in Admin → Errors (the `errors` collection the app's telemetry writes)."""
    db.collection("errors").add({"when": _now(), "page": "contracts", "role": "server", "worker": "",
                                 "message": str(message)[:500], "source": str(source)[:300], "stack": "", "tenantId": tenant_id or ""})


def _sizes(a, b):
    kb = lambda n: (str(round(n / 1024 / 1024, 1)) + " MB") if n >= 1024 * 1024 else (str(max(1, round(n / 1024))) + " KB")
    return kb(a) + " → " + kb(b)


E_NO_DOCX = "Word files can't be converted yet — in Word, save it as PDF and upload that"
E_BAD_DOCX = "This Word file could not be read"
E_CONVERT_BUSY = "The contract could not be made right now — try again in a minute"
DOCX_TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
MAX_DOCX = 20 * 1024 * 1024  # the docx2pdf service's own limit


class ConvertUnavailable(RuntimeError):
    """The docx2pdf service did not make the PDF now (not reached, busy, refused us, too slow). Not a ValueError on
    purpose: it is no judgment on the template — signing.problem does not call the contract broken, and the request
    stays as it was, retryable (E_CONVERT_BUSY)."""


URL_TTL_S = 10 * 60
_url_hit = None  # (the Firestore client it was read from, the address, the time it is used until)
_url_lock = __import__("threading").Lock()


def docx_service_url(db):
    """The docx2pdf Cloud Run service's address, written by its deploy (appConfig/docx2pdf.url); '' until then. Kept in
    the process for URL_TTL_S once found (a Word build or upload no longer reads Firestore for it each time; a redeploy
    that moves it is seen within the TTL); '' is never kept, so the first deploy is seen on the next call."""
    global _url_hit
    now = time.time()
    with _url_lock:
        hit = _url_hit
    if hit and hit[0] is db and now < hit[2]:
        return hit[1]
    try:
        url = str((db.collection("appConfig").document("docx2pdf").get().to_dict() or {}).get("url") or "")
    except Exception:
        return ""
    if url:
        with _url_lock:
            _url_hit = (db, url, now + URL_TTL_S)
    return url


_tokens = {}  # audience → (ID token, the time it is used until): the functions' own identity, reused for 50 minutes at most
_tokens_lock = __import__("threading").Lock()
TOKEN_TTL_S = 50 * 60
TOKEN_MARGIN_S = 5 * 60  # a token is not reused in the last 5 minutes before its own expiry (exp)


def _token_exp(token):
    """The ID token's own expiry (its exp claim, seconds), or None when it cannot be read. Read only, not verified:
    it only bounds how long this process reuses a token it fetched itself."""
    import json as _json
    try:
        part = token.split(".")[1]
        return float(_json.loads(base64.urlsafe_b64decode(part + "=" * (-len(part) % 4)).decode("utf-8"))["exp"])
    except Exception:
        return None


def _drop_token(audience):
    """Forget the cached token for this audience (the service refused it): the next call fetches a new one."""
    with _tokens_lock:
        _tokens.pop(audience, None)


METADATA_IDENTITY = "http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity"


def _server_id_token(audience):
    """An ID token of the functions' own service account for the docx2pdf service's address (its audience): from the
    metadata server on Google Cloud, else (a PC with a key file) google.oauth2.id_token. Cached per audience for
    TOKEN_TTL_S at most and never past its own exp less TOKEN_MARGIN_S (the metadata server may hand back a token it made
    earlier); dropped when the service refuses it (convert_docx). Never logged."""
    import urllib.parse
    import urllib.request
    now = time.time()
    with _tokens_lock:
        hit = _tokens.get(audience)
        if hit and now < hit[1]:
            return hit[0]
    try:
        req = urllib.request.Request(METADATA_IDENTITY + "?" + urllib.parse.urlencode({"audience": audience, "format": "full"}),
                                     headers={"Metadata-Flavor": "Google"})
        with urllib.request.urlopen(req, timeout=5) as r:
            token = r.read().decode("utf-8").strip()
    except Exception:
        try:
            import google.auth.transport.requests
            import google.oauth2.id_token
            token = google.oauth2.id_token.fetch_id_token(google.auth.transport.requests.Request(), audience)
        except Exception as e:
            raise ConvertUnavailable("no identity for the docx2pdf service: " + type(e).__name__) from None
    until = now + TOKEN_TTL_S
    exp = _token_exp(token)
    if exp is not None:
        until = min(until, exp - TOKEN_MARGIN_S)
    if until > now:
        with _tokens_lock:
            _tokens[audience] = (token, until)
    return token


CONVERT_TRIES = 3
CONVERT_BACKOFF_S = (1, 3)
CONVERT_TIMEOUT_S = 60
CONVERT_DEADLINE_S = 100
RETRY_STATUS = (401, 403, 429, 500, 502, 503, 504)  # 401/403: the service not yet letting the functions in (deploy order)


def _post(url, data, authorization, timeout):
    """One call of the service → (HTTP status, its JSON answer or None)."""
    import json as _json
    import urllib.error
    import urllib.request
    req = urllib.request.Request(url, data=_json.dumps({"docxBase64": base64.b64encode(data).decode()}).encode(),
                                 headers={"Content-Type": "application/json", "Authorization": authorization or ""}, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, _json.loads(r.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        try:
            return e.code, _json.loads(e.read().decode("utf-8"))
        except Exception:
            return e.code, None


def convert_docx(db, data, authorization=None, post=None, sleep=time.sleep, token=None):
    """A .docx to PDF through the docx2pdf service (D7).

    With `authorization` (an admin's upload, sample or file sample in Admin → Contract templates): the caller's own ID
    token is forwarded, one call, and every failure is a ValueError with the reason (E_NO_DOCX before the service is
    deployed) — as before.

    Without it (a build: a worker's or a client's signing, a move — often on a token page, with no admin login): the
    functions' own service identity (_server_id_token), which the service admits by its ALLOWED_INVOKERS. Up to
    CONVERT_TRIES calls (1 s, then 3 s apart) on a busy or unreachable service, each CONVERT_TIMEOUT_S, all within
    CONVERT_DEADLINE_S; still nothing → ConvertUnavailable (E_CONVERT_BUSY: try again). The service's own refusal of
    the file (HTTP 400: LibreOffice could not convert it) is a ValueError — the template is broken.
    post / sleep / token: stand-ins for the tests."""
    url = docx_service_url(db)
    post = post or _post
    if authorization is not None:
        if not url:
            raise ValueError(E_NO_DOCX)
        try:
            status, out = post(url, data, authorization, 110)
        except Exception as e:
            raise ValueError("Converting the Word file failed: " + str(e)[:200])
        out = out or {}
        if not out.get("ok"):
            raise ValueError(out.get("error") or "Converting the Word file failed")
        return base64.b64decode(out["pdfBase64"])
    if not url:
        raise ConvertUnavailable("the docx2pdf service's address is not written")
    start, why = time.monotonic(), ""
    for attempt in range(CONVERT_TRIES):
        if attempt:
            pause = CONVERT_BACKOFF_S[min(attempt - 1, len(CONVERT_BACKOFF_S) - 1)]
            if time.monotonic() - start + pause >= CONVERT_DEADLINE_S:
                break
            sleep(pause)
        left = CONVERT_DEADLINE_S - (time.monotonic() - start)
        if left <= 1:
            break
        audience = url.rstrip("/")  # the audience: the service's own address
        try:
            bearer = "Bearer " + (token or _server_id_token)(audience)
            status, out = post(url, data, bearer, min(CONVERT_TIMEOUT_S, left))
        except ConvertUnavailable as e:
            why = str(e)
            continue
        except Exception as e:  # not reached, timed out
            why = type(e).__name__ + ": " + str(e)[:120]
            continue
        out = out or {}
        if status == 200 and out.get("ok") and out.get("pdfBase64"):
            return base64.b64decode(out["pdfBase64"])
        if status in (401, 403):  # the token refused (expired, or the service not yet letting the functions in): a new one next
            _drop_token(audience)
        reason = str(out.get("error") or "")
        if status == 400 and "too long" not in reason:
            raise ValueError("The Word template could not be converted: " + reason[:200])
        why = "HTTP " + str(status) + (" " + reason[:120] if reason else "")
        if status not in RETRY_STATUS and status != 400:
            break
    raise ConvertUnavailable("the docx2pdf service did not convert: " + why)


# The functions' own converter for the builds (a .docx → PDF bytes): None = the docx2pdf service with the functions'
# identity. The tests and the browser tests' server set a stand-in (set_converter).
_converter = None


def set_converter(fn):
    global _converter
    _converter = fn


def server_convert(db, data):
    """A build's conversion: the stand-in when one is set, else the service with the functions' own identity."""
    return (_converter or (lambda d: convert_docx(db, d)))(data)


# The PDFs made from filled .docx files, by the filled file's sha256, in this process only: the send's dry run, the
# worker's views, the sign gate and the build that follows convert the same filled file once on an instance.
_pdf_cache = __import__("collections").OrderedDict()
_pdf_cache_lock = __import__("threading").Lock()
CACHE_ITEMS = 8
CACHE_BYTES = 40 * 1024 * 1024


def _cached_convert(filled, convert):
    key = hashlib.sha256(filled).hexdigest()
    with _pdf_cache_lock:
        if key in _pdf_cache:
            _pdf_cache.move_to_end(key)
            return _pdf_cache[key]
    pdf = convert(filled)
    with _pdf_cache_lock:
        _pdf_cache[key] = pdf
        _pdf_cache.move_to_end(key)
        while len(_pdf_cache) > CACHE_ITEMS or (len(_pdf_cache) > 1 and sum(len(v) for v in _pdf_cache.values()) > CACHE_BYTES):
            _pdf_cache.popitem(last=False)
    return pdf


def word_keep(sign_mark="signature"):
    """The marks a Word fill leaves as typed: the pictures the PDF stage draws — the signer's own signature mark and the
    firm's signature and stamp. Every other mark is text; a picture mark of the other signer ({{signature}} in a
    client's contract, {{client_signature}} in a worker's) is emptied, as the PDF stage leaves it blank."""
    return {sign_mark} | set(SEAL_MARKS)


def fill_template(pdf, values, placed=None, signature=None, seal=None, sign_mark="signature", docx=None, convert=None):
    """A contract filled → PDF bytes. Without a .docx: fill(pdf, …), exactly as always. With the template's .docx (a Word
    template, docs/contracts.md → Word templates): its text marks filled in Word (docxfill.fill_docx; the ₪ rule; the
    picture marks left), turned into a PDF (convert — the docx2pdf service; the same filled file converted once per
    process), then fill() on that PDF with the same values: it draws the signature, the firm's signature and stamp at
    their marks, the every-page seal and the marks placed by hand (a text mark the Word fill could not reach is still
    filled the PDF way). A ValueError for a .docx that cannot be read; ConvertUnavailable when the service did not
    answer."""
    if not docx:
        return fill(pdf, values, placed, signature, seal=seal, sign_mark=sign_mark)
    import docxfill
    filled, _ = docxfill.fill_docx(docx, values or {}, word_keep(sign_mark), MARKS)
    out = _cached_convert(filled, convert)
    return fill(out, values, placed, signature, seal=seal, sign_mark=sign_mark)


class _Early:
    """A conversion started on a thread of its own; wait() blocks until it is done (its result, or its error, is left
    to the cache — the caller converts again through fill_template only when it failed)."""
    def __init__(self, fn):
        import threading
        self._t = threading.Thread(target=self._run, args=(fn,), daemon=True)
        self._t.start()

    @staticmethod
    def _run(fn):
        try:
            fn()
        except Exception:
            pass

    def wait(self):
        self._t.join()


def _convert_sample_early(docx, sign_mark, convert):
    """The sample of a Word upload (SAMPLE_VALUES filled in Word, as fill_template fills it) converted on a thread while
    the file itself is converted (perf: one conversion's wall time per upload): it lands in _cached_convert's cache, so
    the sample's fill_template converts nothing. → an _Early to wait for."""
    import docxfill

    def go():
        filled, _ = docxfill.fill_docx(docx, SAMPLE_VALUES, word_keep(sign_mark), MARKS)
        _cached_convert(filled, convert)
    return _Early(go)


def check_docx(data):
    """A .docx kept with a template must be one the build can fill: a Word file, 20 MB at most, its parts readable."""
    import docxfill
    if not data or len(data) > MAX_DOCX or not docxfill.is_docx(data):
        raise ValueError(E_BAD_DOCX)
    try:
        docxfill.fill_docx(data, SAMPLE_VALUES, word_keep(), MARKS)
    except ValueError:
        raise ValueError(E_BAD_DOCX)


def new_version(ref, bucket, tenant, tid, data, n, rec, now, uid, tries=20, docx=None):
    """Writes version n (or the next free one) of template tid: its record with create() — two saves at once never
    get the same number — then its file, uploaded only where none is, and, for a Word template, its .docx beside it
    (v<n>.docx, its sha256 on the version: the build fills the marks in it). Returns (n, the PDF's path, the .docx's
    path or None). An upload that fails leaves nothing: what was uploaded and the version record are removed."""
    sha = hashlib.sha256(data).hexdigest()
    docx_sha = hashlib.sha256(docx).hexdigest() if docx else None
    for _ in range(tries):
        vref = ref.collection("versions").document(str(n))
        path = f"tenants/{tenant}/contracts/{tid}/v{n}.pdf"
        dpath = f"tenants/{tenant}/contracts/{tid}/v{n}.docx" if docx else None
        extra = {"docxFileId": dpath, "docxSha256": docx_sha} if docx else {}
        try:
            vref.create(dict(rec, fileId=path, sha256=sha, createdAt=now, createdBy=uid, **extra))
        except Exception as e:  # taken (AlreadyExists): the next number
            if "exist" not in str(e).lower() and type(e).__name__ not in ("AlreadyExists", "Conflict"):
                raise
            n += 1
            continue
        up = []
        try:
            bucket.blob(path).upload_from_string(data, content_type="application/pdf", if_generation_match=0)
            up.append(path)
            if docx:
                bucket.blob(dpath).upload_from_string(docx, content_type=DOCX_TYPE, if_generation_match=0)
                up.append(dpath)
        except Exception:
            for p in up:  # nothing half-stored: this version's own files go with its record
                try:
                    bucket.blob(p).delete()
                except Exception:
                    pass
            vref.delete()  # its number is free again; nothing points at a missing file
            raise
        return n, path, dpath
    raise RuntimeError("No free version number")


def version_files(db, tenant, template_id, tpl):
    """The files a send signs on (documents plan N3): the template's current version, `versions/<n>` → {path, sha256,
    docxPath, docxSha256} — the PDF, and for a Word template its .docx (None for a PDF template and a Word template
    saved before the .docx was kept). A template saved before the versions has no version record: its record's
    `fileId` (sha256 None). The send points at these files, never a copy: a version's files are never replaced, and
    kept while anyone signed on them (signed_on)."""
    n = int(tpl.get("version") or 1)
    v = (db.collection("tenants").document(tenant).collection("contractTemplates").document(str(template_id))
         .collection("versions").document(str(n)).get())
    vd = (v.to_dict() or {}) if v.exists else None
    src = vd if vd is not None else tpl
    return {"path": (vd or {}).get("fileId") or tpl.get("fileId"), "sha256": (vd or {}).get("sha256") or None,
            "docxPath": src.get("docxFileId") or None, "docxSha256": src.get("docxSha256") or None}


def version_of(db, tenant, template_id, tpl):
    """version_files' PDF alone → (its path, its sha256 or None)."""
    f = version_files(db, tenant, template_id, tpl)
    return f["path"], f["sha256"]


def live_guard(db, tenant, template_id, path):
    """A guard for moves.move / moves.create (documents plan N3): a send or a signature on a template version's own file
    is written only while its template is there and not deleted — read in the same transaction as the write, and the
    delete marks `deletedAt` before it looks (signed_on) and removes any file, so a send or signature never lands on a
    file the delete is about to remove. None for a request with its own copy of the template (one sent before N3)."""
    if not template_id or not str(path or "").startswith(f"tenants/{tenant}/contracts/"):
        return None
    ref = db.collection("tenants").document(tenant).collection("contractTemplates").document(str(template_id))
    return ref, lambda d: bool(d) and not d.get("deletedAt")


def signed_on(db, tenant, template_id):
    """Has anyone signed on this template — a worker's or a client's signing, signing or signed, or a worker's move into
    this firm signed on it? (Its delete is then soft: the version files a signature was given on are kept — a signing
    points at them, documents plan N3.)"""
    from google.cloud.firestore_v1.base_query import FieldFilter
    t = db.collection("tenants").document(tenant)
    for coll in ("signRequests", "clientSignRequests"):   # only this template's (one field's equality: an automatic index)
        for r in t.collection(coll).where(filter=FieldFilter("templateId", "==", template_id)).stream():
            x = r.to_dict() or {}
            # also a signing withdrawn once stuck with its contract built: that contract was signed on this file
            if x.get("templateId") == template_id and (x.get("status") in ("signing", "signed") or "contract" in (x.get("parts") or {})):
                return True
    for r in db.collection("transferRequests").where(filter=FieldFilter("toTenant", "==", tenant)).stream():  # this firm's moves in
        x = r.to_dict() or {}
        if (x.get("toTenant") == tenant and x.get("status") in ("signing", "done")
                and (x.get("frozen") or {}).get("templateId") == template_id):
            return True
    return int((t.collection("contractTemplates").document(template_id).get().to_dict() or {}).get("signedCount") or 0) > 0


def count_signed(db, tenant, template_id):
    """One more contract signed on the template (its `signedCount`, shown in Admin → Contract templates).
    Written as Firestore's own `Increment(1)`, never a value read first, so two builds at once count two.
    A count only: a failure here never stops a signing."""
    if not template_id:
        return
    try:
        from google.cloud.firestore import Increment
        ref = db.collection("tenants").document(tenant).collection("contractTemplates").document(str(template_id))
        ref.update({"signedCount": Increment(1)})  # a template gone for real: NotFound, nothing written
    except Exception:
        pass


def run(db, bucket, claims, body, authorization="", docx=None):
    """One action of the `contract_templates` function. claims: the caller's verified token claims;
    authorization: the caller's own "Bearer <ID token>", forwarded to the docx2pdf service for a Word file
    (docx: a stand-in converter for the tests — it then makes every conversion of this call)."""
    action = str(body.get("action") or "")
    role = claims.get("role")
    tenant = body.get("asTenantId") if role == "superadmin" else claims.get("tenantId")
    if not tenant or "/" in str(tenant):
        return {"error": E_NO_FIRM}
    col = db.collection("tenants").document(tenant).collection("contractTemplates")
    manage = role in MANAGE_ROLES

    def admin_convert(d):  # an upload's conversion: the admin's own token, as the service has always taken it
        return (docx or (lambda x: convert_docx(db, x, authorization or "")))(d)

    import seal as seal_mod
    if action in seal_mod.ACTIONS:  # the firm's signature and stamp (seal.py)
        return seal_mod.run(db, bucket, claims, body, tenant)

    if action == "list":
        # {kind?: 'worker' (the default: a caller that sends none never sees a client's template) | 'client' | 'all',
        #  workerId?, clientId?} — a worker's or a client's own template is listed only with its id
        want = str(body.get("kind") or "worker")
        rows = []
        for d in col.stream():
            x = d.to_dict() or {}
            if x.get("deletedAt"):
                continue
            if want != "all" and kind_of(x) != want:
                continue
            wid = body.get("workerId")
            if x.get("workerId") and x.get("workerId") != wid:
                continue
            if x.get("clientId") and x.get("clientId") != body.get("clientId"):
                continue
            if manage and not x.get("source") and not x.get("docxFileId"):
                x = _learn_source(col, bucket, d.id, x)
            rows.append(_public(d.id, x))
        rows.sort(key=lambda r: (str(r.get("category") or ""), str(r.get("name") or "")))
        rec = seal_mod.record(db, tenant)
        return {"ok": True, "templates": rows, "canManage": manage, "canFirmSign": seal_mod.may_firm_sign(claims),
                "seal": {"hasStamp": bool(rec.get("stamp")), "hasSignature": bool(rec.get("signature"))}}

    if action == "file":
        snap = col.document(str(body.get("id") or "")).get()
        if not snap.exists or (snap.to_dict() or {}).get("deletedAt"):
            return {"error": E_NOT_FOUND}
        d = snap.to_dict()
        data = bucket.blob(d["fileId"]).download_as_bytes()
        if body.get("sample"):
            word = None
            if d.get("docxFileId"):  # a Word template: its sample filled in Word, as its contracts are
                b = bucket.blob(d["docxFileId"])
                word = b.download_as_bytes() if b.exists() else b""
                if not word or (d.get("docxSha256") and hashlib.sha256(word).hexdigest() != d["docxSha256"]):
                    return {"error": E_BAD_DOCX}
            # an admin's own token reaches the service; any other manager login's sample goes as the functions' own identity
            conv = admin_convert if manage else (docx or (lambda x: server_convert(db, x)))
            try:
                data = fill_template(data, SAMPLE_VALUES, d.get("placed"), sample_signature(),
                                     seal=sample_seal(db, bucket, tenant, seal_every_page(d), real_ok=manage or seal_mod.may_firm_sign(claims)),
                                     sign_mark=sign_mark_of(kind_of(d)), docx=word, convert=conv)
            except ConvertUnavailable:
                return {"error": E_CONVERT_BUSY}
        return {"ok": True, "pdfBase64": base64.b64encode(data).decode(), "name": d.get("name")}

    if not manage:
        return {"error": E_NO_RIGHT}

    if action == "prepare":
        data = _b64(body.get("pdfBase64"))
        name = _clean(body.get("name"), 120) or "contract"
        raw = None
        early = None  # a Word file's sample, converted beside the file itself (two conversions at once, not in a row)
        try:
            if body.get("docxBase64"):  # a Word file (D7): turned into a PDF first, then the same way
                raw = _b64(body.get("docxBase64"))
                early = _convert_sample_early(raw, sign_mark_of(kind_of(body)), admin_convert)
                data = admin_convert(raw)
            out, info = light(data)
        except ValueError as e:
            log_error(db, tenant, "Contract template not made light: " + str(e) + " — " + name + " (" + _sizes(len(data), len(data)) + ")",
                      "contracts.prepare")
            return {"error": str(e)}
        if info["heavy"]:
            log_error(db, tenant, "Heavy contract template: " + name + " (" + _sizes(info["origSize"], info["lightSize"]) + ")"
                      + (" — " + ", ".join(info["heavyReasons"]) if info["heavyReasons"] else ""), "contracts.prepare")
        doc = _open(out)
        placed = _placed(body.get("placed"))
        # a Word file's sample is filled in Word, as its contracts will be (the .docx is kept with it on save); its
        # conversion was started beside the file's (early): fill_template finds it in the cache
        if early is not None:
            early.wait()
        try:
            sample = fill_template(out, SAMPLE_VALUES, placed, sample_signature(), seal=sample_seal(db, bucket, tenant, seal_every_page(body)),
                                   sign_mark=sign_mark_of(kind_of(body)), docx=raw, convert=admin_convert)
        except ValueError as e:
            if raw is None:
                raise
            log_error(db, tenant, "Contract template's Word sample not made: " + str(e) + " — " + name, "contracts.prepare")
            return {"error": str(e)}
        return {"ok": True, "lightBase64": base64.b64encode(out).decode(), "sampleBase64": base64.b64encode(sample).decode(),
                "origSize": info["origSize"], "lightSize": info["lightSize"], "pictures": info["pictures"],
                "marks": sorted({f["mark"] for f in info["found"]}, key=MARKS.index), "unknown": info["unknown"],
                "pages": previews(doc), "heavy": info["heavy"], "word": raw is not None}

    if action == "sample":
        data = _b64(body.get("pdfBase64"))
        _open(data)
        word = _b64(body.get("docxBase64")) if body.get("docxBase64") else None  # a Word file: filled in Word, as on save
        try:
            sample = fill_template(data, SAMPLE_VALUES, _placed(body.get("placed")), sample_signature(),
                                   seal=sample_seal(db, bucket, tenant, seal_every_page(body)), sign_mark=sign_mark_of(kind_of(body)),
                                   docx=word, convert=admin_convert)
        except ValueError as e:
            if word is None:
                raise
            return {"error": str(e)}
        return {"ok": True, "sampleBase64": base64.b64encode(sample).decode()}

    if action == "save":
        data = _b64(body.get("pdfBase64"))
        if len(data) > MAX_UPLOAD:
            return {"error": E_TOO_BIG}
        try:
            doc = _open(data)
        except ValueError as e:
            return {"error": str(e)}
        found, unknown = find_marks(doc)
        word = _b64(body.get("docxBase64")) if body.get("docxBase64") else None
        if word is not None:  # a Word template keeps its .docx: the build fills its marks in Word
            try:
                check_docx(word)
            except ValueError as e:
                return {"error": str(e)}
        placed = _placed(body.get("placed"))
        name = _clean(body.get("name"), 120) or "contract"
        category = _clean(body.get("category"), 60)
        worker_id = _clean(body.get("workerId"), 80) or None
        client_id = _clean(body.get("clientId"), 80) or None
        kind = str(body.get("kind") or ("client" if client_id else "worker"))
        if kind not in KINDS or (kind == "client" and worker_id) or (kind == "worker" and client_id):
            return {"error": E_KIND}
        replace = str(body.get("replaceId") or "")
        now = _now()
        if replace:
            ref = col.document(replace)
            snap = ref.get()
            if not snap.exists or (snap.to_dict() or {}).get("deletedAt"):
                return {"error": E_NOT_FOUND}
            old = snap.to_dict()
            tid = replace
        else:
            tid = uuid.uuid4().hex[:20]
            ref = col.document(tid)
            old = None
        now_rec = {"size": len(data), "pages": doc.page_count,
                   "marks": sorted({f["mark"] for f in found} | {p["mark"] for p in placed}, key=MARKS.index),
                   "unknown": unknown, "placed": placed, "pictures": picture_pages(doc)}
        n, path, dpath = new_version(ref, bucket, tenant, tid, data, int((old or {}).get("version") or 0) + 1, now_rec, now,
                                     claims.get("uid", ""), docx=word)
        rec = dict(now_rec, name=name if not old or body.get("name") else old.get("name"), fileId=path,
                   origSize=int(body.get("origSize") or len(data)), updatedAt=now, version=n,
                   # the current version's .docx (a PDF replacing a Word file: none), and where the file came from
                   docxFileId=dpath, docxSha256=hashlib.sha256(word).hexdigest() if word else None,
                   source="word" if word else "pdf")
        if old:
            if "sealEveryPage" in body:  # a new version keeps the old one's tick unless it sends its own
                rec["sealEveryPage"] = bool(body.get("sealEveryPage"))
            cur = (ref.get().to_dict() or {})
            if int(cur.get("version") or 0) > n:  # a save at the same moment took a later number: it stays the current one
                for k in ("version", "fileId", "docxFileId", "docxSha256", "source"):
                    rec.pop(k)
            ref.update(rec)  # the old version's file is kept (versions/<n-1>)
        else:
            # the first firm template of a category is its default — within its kind (a worker's and a client's are apart)
            same = [d for d in col.stream() if _firm_of_kind(d.to_dict(), kind) and (d.to_dict() or {}).get("category", "") == category]
            rec.update({"category": category, "isDefault": not worker_id and not client_id and not same, "createdAt": now,
                        "workerId": worker_id, "clientId": client_id, "kind": kind, "signedCount": 0, "createdBy": claims.get("uid", ""),
                        # the firm's signature and stamp on every page: on unless the upload unticked it
                        "sealEveryPage": seal_every_page(body)})
            ref.set(rec)
        return {"ok": True, "template": _public(tid, ref.get().to_dict())}

    ref = col.document(str(body.get("id") or ""))
    snap = ref.get()
    if not snap.exists:
        return {"error": E_NOT_FOUND}
    d = snap.to_dict() or {}

    if action == "update":
        if d.get("deletedAt"):
            return {"error": E_NOT_FOUND}
        ch = {"updatedAt": _now()}
        if "name" in body and _clean(body.get("name"), 120):
            ch["name"] = _clean(body.get("name"), 120)
        if "category" in body:
            ch["category"] = _clean(body.get("category"), 60)
            if ch["category"] != d.get("category", ""):
                ch["isDefault"] = False
        if "sealEveryPage" in body:
            ch["sealEveryPage"] = bool(body.get("sealEveryPage"))
        if body.get("isDefault") is True and not d.get("workerId") and not d.get("clientId"):
            cat = ch.get("category", d.get("category", ""))
            for o in col.stream():
                x = o.to_dict() or {}
                if o.id != snap.id and x.get("isDefault") and x.get("category", "") == cat and _firm_of_kind(x, kind_of(d)):
                    col.document(o.id).update({"isDefault": False})
            ch["isDefault"] = True
        ref.update(ch)
        return {"ok": True, "template": _public(snap.id, ref.get().to_dict())}

    if action == "delete":
        # The Undo snack has already run out (owner, 2026-11-03). A template no one signed on goes for real: its record,
        # its versions and their files. One someone signed on is kept, soft (documents plan S3): hidden everywhere by
        # `deletedAt`, never sent again, its versions and files kept. A default passes to another of its category.
        if d.get("deletedAt"):
            return {"ok": True}
        # Marked deleted first: a send or a signature on its files is written only while it is not (live_guard, in the
        # same transaction), so none lands after signed_on below has looked, on a file about to be removed (N3).
        ref.update({"deletedAt": _now(), "deletedBy": claims.get("uid", ""), "isDefault": False})
        # Then the sends still waiting for a signature on it are withdrawn (the worker or the client needs sending
        # again), each only while it still waits (moves.move): a signature at this moment either loses to the withdraw
        # or is `signing` before signed_on looks — so a file a signing points at (N3) is never deleted under it.
        from moves import move
        reqs = db.collection("tenants").document(tenant).collection("signRequests")
        for r in reqs.stream():
            x = r.to_dict() or {}
            if x.get("templateId") == snap.id and x.get("status") == "sent":
                move(db, reqs.document(r.id), lambda y: y.get("status") == "sent", {"status": "withdrawn", "withdrawnWhy": "template deleted"})
        import client_signing
        client_signing.withdraw_on_template(db, tenant, snap.id)
        if not signed_on(db, tenant, snap.id):
            for v in ref.collection("versions").stream():
                for f in ((v.to_dict() or {}).get("fileId"), (v.to_dict() or {}).get("docxFileId")):
                    if f and bucket.blob(f).exists():
                        bucket.blob(f).delete()
                ref.collection("versions").document(v.id).delete()
            for f in (d.get("fileId"), d.get("docxFileId")):
                if f and bucket.blob(f).exists():
                    bucket.blob(f).delete()
            ref.delete()
        if d.get("isDefault") and not d.get("workerId") and not d.get("clientId"):
            for o in col.stream():
                x = o.to_dict() or {}
                if _firm_of_kind(x, kind_of(d)) and x.get("category", "") == d.get("category", ""):
                    col.document(o.id).update({"isDefault": True})
                    break
        return {"ok": True}

    return {"error": "Unknown action"}
