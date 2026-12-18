"""The docx2pdf service (services/docx2pdf, docs/contracts.md → Word templates): a Word file with marks
becomes a PDF whose marks the contract templates find (Hebrew right to left), each conversion with
its own LibreOffice profile; only a firm's admin, the super-admin or the functions' own service account may call it;
a Word template filled in Word keeps each value on its label's line, without a gap (docs/contracts.md → Word templates)."""

import io
import os
import sys
import zipfile

sys.path.append(os.path.join(os.path.dirname(__file__), "..", "..", "services", "docx2pdf"))
sys.path.append(os.path.join(os.path.dirname(__file__), "..", "..", "functions"))
sys.path.insert(0, os.path.dirname(__file__))

import pymupdf  # noqa: E402
import convert  # noqa: E402
import contracts  # noqa: E402

DOC = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
<w:p><w:pPr><w:bidi/><w:jc w:val="right"/></w:pPr><w:r><w:rPr><w:rtl/></w:rPr><w:t xml:space="preserve">אני {{full_name}} ת.ז. {{id}} מסכים לתנאים</w:t></w:r></w:p>
<w:p><w:r><w:t xml:space="preserve">Signature: {{signature}}   Date: {{sign_date}}</w:t></w:r></w:p>
</w:body></w:document>"""


def docx():
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w") as z:
        z.writestr("[Content_Types].xml", '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
                   '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>'
                   '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>')
        z.writestr("_rels/.rels", '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                   '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>')
        z.writestr("word/document.xml", DOC)
    return out.getvalue()


def test_a_word_file_becomes_a_pdf_with_its_marks():
    pdf = convert.convert(docx())
    found, unknown = contracts.find_marks(pymupdf.open(stream=pdf))
    assert sorted(f["mark"] for f in found) == ["full_name", "id", "sign_date", "signature"] and not unknown
    assert any(f["rtl"] for f in found if f["mark"] == "full_name")
    filled = contracts.fill(pdf, {"full_name": "ישראל ישראלי", "id": "123456782", "sign_date": "01/01/2026"})
    assert "123456782" in pymupdf.open(stream=filled)[0].get_text()


def test_not_a_word_file_refused():
    for bad in (b"%PDF-1.4", b"PK\x03\x04garbage", b""):
        try:
            convert.convert(bad)
            assert False
        except convert.ConvertError as e:
            assert "Word" in str(e)


def test_each_conversion_its_own_profile():
    calls = []

    def run(cmd, **kw):
        calls.append(cmd)
        open(os.path.join(cmd[cmd.index("--outdir") + 1], "in.pdf"), "wb").write(b"%PDF-1.4 x")
    convert.convert(docx(), run=run)
    convert.convert(docx(), run=run)
    profiles = [c[1] for c in calls]
    assert all(p.startswith("-env:UserInstallation=file://") for p in profiles) and profiles[0] != profiles[1]


def test_check_rules():
    import importlib.util
    spec = importlib.util.spec_from_file_location("docx2pdf_main", os.path.join(os.path.dirname(__file__), "..", "..", "services", "docx2pdf", "main.py"))
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)
    ok = lambda role: (lambda t: {"role": role, "tenantId": "t1"})
    assert m.check({"Authorization": "Bearer x"}, ok("tenant_admin")) == (None, {"role": "tenant_admin", "tenantId": "t1"})
    assert m.check({"Authorization": "Bearer x"}, ok("staff"))[0] == 403
    assert m.check({}, ok("tenant_admin"))[0] == 401
    assert m.check({"Authorization": "Bearer x"}, lambda t: (_ for _ in ()).throw(ValueError()))[0] == 401


def test_prepare_takes_a_word_file_through_the_service():
    from test_contracts import Bucket, Db, OWNER, _b64
    import base64 as b64
    db, bucket = Db(), Bucket()
    r = contracts.run(db, bucket, OWNER, {"action": "prepare", "docxBase64": _b64(docx()), "name": "Word"}, docx=convert.convert)
    assert r["ok"] and "full_name" in r["marks"] and b64.b64decode(r["lightBase64"])[:4] == b"%PDF"
    # without the service (its address not written yet): refused with the way out, and an Admin → Errors entry
    r = contracts.run(db, bucket, OWNER, {"action": "prepare", "docxBase64": _b64(docx()), "name": "Word"})
    assert r == {"error": contracts.E_NO_DOCX} and any("Word" in d.get("message", "") for p, d in db.data.items() if p[0] == "errors")


def _service():
    import importlib.util
    spec = importlib.util.spec_from_file_location("docx2pdf_main", os.path.join(os.path.dirname(__file__), "..", "..", "services", "docx2pdf", "main.py"))
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)
    return m


def test_the_service_admits_the_functions_own_identity_and_refuses_everyone_else():
    m = _service()
    aud, sa = "https://docx2pdf-x.run.app", "123-compute@developer.gserviceaccount.com"
    not_firebase = lambda t: (_ for _ in ()).throw(ValueError("not a Firebase token"))

    def google(claims):
        return lambda token, audience: dict(claims, aud=claims.get("aud", audience)) if audience == aud else (_ for _ in ()).throw(ValueError())
    good = {"iss": "https://accounts.google.com", "email": sa, "email_verified": True, "aud": aud}
    h = {"Authorization": "Bearer g"}
    assert m.check(h, not_firebase, google(good), aud, [sa]) == (None, {"role": "server", "email": sa})
    assert m.check(h, not_firebase, google(dict(good, email="other@x.iam.gserviceaccount.com")), aud, [sa])[0] == 403
    assert m.check(h, not_firebase, google(dict(good, email_verified=False)), aud, [sa])[0] == 403
    assert m.check(h, not_firebase, google(dict(good, aud="https://elsewhere.run.app")), aud, [sa])[0] == 403
    assert m.check(h, not_firebase, google(dict(good, iss="https://evil.example")), aud, [sa])[0] == 403
    assert m.check(h, not_firebase, google(good), "https://elsewhere.run.app", [sa])[0] == 401  # made for another address
    assert m.check(h, not_firebase, google(good), aud, [])[0] == 401  # no invoker set: no one but the admins
    # a Firebase token keeps its old rules: an admin in, staff, hr or a worker out — never taken for the server
    fb = lambda role: (lambda t: {"role": role, "tenantId": "t1"})
    assert m.check(h, fb("tenant_admin"), google(good), aud, [sa])[0] is None
    for role in ("staff", "hr", None):
        assert m.check(h, fb(role), google(good), aud, [sa])[0] == 403
    assert m.check({}, not_firebase, google(good), aud, [sa])[0] == 401


TABLE_DOC = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
<w:tbl><w:tblPr><w:bidiVisual/><w:tblW w:w="5000" w:type="dxa"/><w:tblLayout w:type="fixed"/></w:tblPr><w:tblGrid><w:gridCol w:w="1300"/><w:gridCol w:w="1900"/></w:tblGrid>
<w:tr><w:tc><w:tcPr><w:tcW w:w="1300" w:type="dxa"/></w:tcPr><w:p><w:pPr><w:bidi/></w:pPr><w:r><w:rPr><w:rtl/></w:rPr><w:t>כתובת:</w:t></w:r></w:p></w:tc>
<w:tc><w:tcPr><w:tcW w:w="1900" w:type="dxa"/></w:tcPr><w:p><w:pPr><w:bidi/></w:pPr><w:r><w:t>{{company_address}}</w:t></w:r></w:p></w:tc></w:tr>
</w:tbl>
<w:p><w:pPr><w:bidi/></w:pPr><w:r><w:rPr><w:rtl/></w:rPr><w:t xml:space="preserve">שכר: </w:t></w:r><w:r><w:t>{{rate}}</w:t></w:r><w:r><w:rPr><w:rtl/></w:rPr><w:t>₪ברוטו</w:t></w:r></w:p>
<w:p><w:r><w:t xml:space="preserve">Signature: {{signature}}</w:t></w:r></w:p>
</w:body></w:document>"""


def test_a_word_template_filled_in_word_has_no_gaps_and_keeps_values_beside_their_labels():
    """The owner's case (2026-12-07): a value shorter than its mark left a gap, a long mark wrapped in a narrow cell. With
    the fill in Word (real LibreOffice here): the address on its label's line, the rate right before ₪, the signature drawn."""
    import base64 as b64
    src = io.BytesIO()
    with zipfile.ZipFile(io.BytesIO(docx())) as z, zipfile.ZipFile(src, "w") as out:
        for n in z.namelist():
            out.writestr(n, TABLE_DOC if n == "word/document.xml" else z.read(n))
    contracts.set_converter(convert.convert)
    try:
        pdf = convert.convert(src.getvalue())
        filled = contracts.fill_template(pdf, {"company_address": "הנמל 5, חיפה", "rate": "40 ₪"}, None,
                                         b64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="),
                                         docx=src.getvalue(), convert=convert.convert)
    finally:
        contracts.set_converter(None)
    page = pymupdf.open(stream=filled)[0]
    text = page.get_text()
    assert "{{" not in text and "}}" not in text and len(page.get_images()) == 1
    words = page.get_text("words")
    label = next(w for w in words if "כתובת" in w[4] or "תבותכ" in w[4])
    five = next(w for w in words if w[4].strip(",") == "5")
    assert abs((five[1] + five[3]) / 2 - (label[1] + label[3]) / 2) < 4, (label, five)  # the same line as its label
    forty = next(w for w in words if "40" in w[4])
    assert text.count("₪") == 1  # the template's own; the value's dropped (the ₪ rule)
    # "₪ברוטו" follows 40 without a blank (the owner's "40      ₪ברוטו"): measured between 40 and the word holding the ₪
    # itself — not the nearest word on either side, which would be the label "שכר:" one space away and hide a gap
    if "₪" in forty[4]:
        return  # one word: nothing between them
    shekel = next(w for w in words if "₪" in w[4])
    assert abs((shekel[1] + shekel[3]) / 2 - (forty[1] + forty[3]) / 2) < 4, (forty, shekel)  # the same line
    gap = max(shekel[0] - forty[2], forty[0] - shekel[2], 0)  # the blank between the two boxes, whichever side
    assert gap < 4, (forty, shekel)


def test_each_conversion_starts_from_its_own_copy_of_the_seed_profile(tmp_path, monkeypatch):
    """perf review signing-contracts-7: a conversion copies the image's seed profile (LO_PROFILE_SEED) into its own
    folder — LibreOffice does not make a fresh one, and no two conversions share one; with no seed, a fresh one."""
    seed = tmp_path / "seed"
    (seed / "user").mkdir(parents=True)
    (seed / "user" / "registrymodifications.xcu").write_text("<x/>")
    monkeypatch.setattr(convert, "PROFILE_SEED", str(seed))
    seen = []

    def run(cmd, **kw):
        prof = cmd[1].split("file://", 1)[1]
        seen.append((prof, os.path.isfile(os.path.join(prof, "user", "registrymodifications.xcu"))))
        open(os.path.join(cmd[cmd.index("--outdir") + 1], "in.pdf"), "wb").write(b"%PDF-1.4 x")
    convert.convert(docx(), run=run)
    convert.convert(docx(), run=run)
    assert [ok for _p, ok in seen] == [True, True] and seen[0][0] != seen[1][0]
    assert (seed / "user" / "registrymodifications.xcu").read_text() == "<x/>"   # the seed itself never changes
    monkeypatch.setattr(convert, "PROFILE_SEED", str(tmp_path / "none"))
    seen.clear()
    convert.convert(docx(), run=run)
    assert seen[0][1] is False


def test_a_conversion_from_a_real_seed_profile():
    """The seed profile LibreOffice makes (as the Dockerfile does) converts a Word file."""
    import shutil
    import subprocess
    import tempfile
    if not shutil.which(convert.SOFFICE):
        import pytest
        pytest.skip("no LibreOffice")
    seed = tempfile.mkdtemp(prefix="lo-seed-")
    try:
        subprocess.run([convert.SOFFICE, "-env:UserInstallation=file://" + seed, "--headless", "--norestore", "--nolockcheck",
                        "--terminate_after_init"], check=False, timeout=120, capture_output=True)
        old = convert.PROFILE_SEED
        convert.PROFILE_SEED = seed
        try:
            pdf = convert.convert(docx())
        finally:
            convert.PROFILE_SEED = old
        assert pdf[:4] == b"%PDF"
    finally:
        shutil.rmtree(seed, ignore_errors=True)
