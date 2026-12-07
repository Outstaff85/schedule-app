"""A Word contract template's marks filled in Word (functions/docxfill.py, docs/contracts.md → Word templates): a mark
Word split across runs (proofErr, bookmarks between), in a table cell, a header, a footer and a text box (both of its
copies), a Hebrew line, XML escaped, an empty value, the ₪ rule, the picture marks left for the PDF stage, a typo left
as typed, the same file twice the same bytes, and what is not a .docx refused."""

import io
import os
import sys
import xml.etree.ElementTree as ET
import zipfile

import pytest

sys.path.append(os.path.join(os.path.dirname(__file__), "..", "..", "functions"))  # after functions-auth: its main stays `main`

import contracts  # noqa: E402
import docxfill  # noqa: E402

W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'
NS = (W + ' xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"'
      ' xmlns:w14="http://schemas.microsoft.com/office/word/2010/wordml" mc:Ignorable="w14"')


def body(xml):
    return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:document ' + NS + '><w:body>' + xml + '</w:body></w:document>'


def hdr(tag, xml):
    return '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:' + tag + ' ' + NS + '>' + xml + '</w:' + tag + '>'


def p(*runs, rtl=False):
    ppr = '<w:pPr><w:bidi/><w:jc w:val="right"/></w:pPr>' if rtl else ''
    return '<w:p w14:paraId="1A2B3C4D">' + ppr + ''.join(runs) + '</w:p>'


def r(text, rpr=''):
    return '<w:r>' + (('<w:rPr>' + rpr + '</w:rPr>') if rpr else '') + '<w:t xml:space="preserve">' + text + '</w:t></w:r>'


def docx(document, parts=None):
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("[Content_Types].xml", '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>')
        z.writestr("_rels/.rels", '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>')
        z.writestr("word/document.xml", document)
        for name, xml in (parts or {}).items():
            z.writestr(name, xml)
        z.writestr("word/media/image1.png", b"\x89PNG not touched")
    return out.getvalue()


def part(data, name="word/document.xml"):
    return zipfile.ZipFile(io.BytesIO(data)).read(name).decode("utf-8")


def text_of(xml):
    """Every paragraph's text, in order (ElementTree: the result must still be well-formed XML)."""
    root = ET.fromstring(xml.encode("utf-8"))
    w = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
    return ["".join(t.text or "" for t in para.iter(w + "t")) for para in root.iter(w + "p")]


def fill(data, values, sign_mark="signature"):
    return docxfill.fill_docx(data, values, contracts.word_keep(sign_mark), contracts.MARKS)


def test_a_mark_split_across_runs_with_proof_errors_and_bookmarks_is_filled_in_the_name_s_run():
    doc = body(p(r("Name: "), r("{{"), '<w:proofErr w:type="spellStart"/>', '<w:bookmarkStart w:id="0" w:name="x"/>',
                 r("given", '<w:b/><w:sz w:val="28"/>'), '<w:bookmarkEnd w:id="0"/><w:proofErr w:type="spellEnd"/>', r("}}"), r(" end")))
    out, got = fill(docx(doc), {"given": "Avi"})
    xml = part(out)
    assert got == ["given"] and text_of(xml) == ["Name: Avi end"]
    # the value sits in the run that held the name, with its formatting (bold, size) kept
    assert '<w:rPr><w:b/><w:sz w:val="28"/></w:rPr><w:t xml:space="preserve">Avi</w:t>' in xml
    assert "{{" not in xml and "}}" not in xml and '<w:proofErr w:type="spellStart"/>' in xml  # everything else as it was


def test_marks_in_a_table_cell_a_header_a_footer_and_both_copies_of_a_text_box():
    cell = '<w:tbl><w:tr><w:tc><w:tcPr><w:tcW w:w="1200"/></w:tcPr>' + p(r("כתובת:"), rtl=True) + '</w:tc><w:tc>' + p(r("{{company_address}}"), rtl=True) + '</w:tc></w:tr></w:tbl>'
    box = p(r("box: ") + '<w:r><mc:AlternateContent><mc:Choice Requires="wps"><w:drawing><wps:txbx><w:txbxContent>' + p(r("{{company_email}}"))
            + '</w:txbxContent></wps:txbx></w:drawing></mc:Choice><mc:Fallback><w:pict><w:txbxContent>' + p(r("{{company_email}}"))
            + '</w:txbxContent></w:pict></mc:Fallback></mc:AlternateContent></w:r>' + r(" after"))
    data = docx(body(cell + box), {"word/header1.xml": hdr("hdr", p(r("{{company}}"))), "word/footer2.xml": hdr("ftr", p(r("Page of {{company_no}}")))})
    out, got = fill(data, {"company_address": "הנמל 5, חיפה", "company_email": "a@b.co", "company": "Firm Ltd", "company_no": "512345678"})
    assert sorted(got) == ["company", "company_address", "company_email", "company_email", "company_no"]
    t = text_of(part(out))
    # each copy of the box is its own paragraph (filled once each); ElementTree reads the outer one with the box inside it
    assert "הנמל 5, חיפה" in t and t.count("a@b.co") == 2 and "box: a@b.coa@b.co after" in t
    assert text_of(part(out, "word/header1.xml")) == ["Firm Ltd"] and text_of(part(out, "word/footer2.xml")) == ["Page of 512345678"]


def test_hebrew_is_written_in_logical_order_and_keeps_its_spaces():
    out, _ = fill(docx(body(p(r("אני "), r("{{full_name}}", "<w:rtl/>"), r(" מסכים"), rtl=True))), {"full_name": "ישראל ישראלי"})
    xml = part(out)
    assert text_of(xml) == ["אני ישראל ישראלי מסכים"]
    assert '<w:rPr><w:rtl/></w:rPr><w:t xml:space="preserve">ישראל ישראלי</w:t>' in xml


def test_a_value_is_escaped_and_the_part_stays_well_formed():
    data = docx(body(p('<w:r><w:t>{{company}}</w:t></w:r>')))  # no xml:space: it is added to the changed node
    out, _ = fill(data, {"company": 'A & B <Ltd> "q"\nline two {{given}}'})
    xml = part(out)
    assert text_of(xml) == ['A & B <Ltd> "q" line two given'] and "&amp;" in xml and "&lt;Ltd&gt;" in xml
    assert '<w:t xml:space="preserve">' in xml


def test_an_empty_value_leaves_nothing_and_a_known_mark_without_a_value_is_emptied():
    out, _ = fill(docx(body(p(r("A{{supplier}}B")) + p(r("C {{site}} D")))), {"supplier": ""})
    assert text_of(part(out)) == ["AB", "C  D"]


def test_the_shekel_rule_as_at_the_pdf_stage():
    data = docx(body(p(r("{{rate}}₪ברוטו"), rtl=True) + p(r("₪ "), r("{{ot_rate}}")) + p(r("Travel {{travel}} per day"))))
    out, _ = fill(data, {"rate": "40 ₪", "ot_rate": "50 ₪", "travel": "22 ₪"})
    assert text_of(part(out)) == ["40₪ברוטו", "₪ 50", "Travel 22 ₪ per day"]


def test_the_shekel_rule_stops_at_a_tab_or_a_line_break():
    """A ₪ ending the line before (Shift+Enter: w:br), or in another column (w:tab), is not beside the mark: the value
    keeps its own ₪, as the PDF stage looks only on the mark's own line. A tab stop of the paragraph is no tab."""
    tabs = '<w:pPr><w:tabs><w:tab w:val="left" w:pos="2000"/></w:tabs></w:pPr>'
    br = p(r('סה"כ ₪'), '<w:r><w:br/></w:r>', r("{{rate}}"), rtl=True)
    tab = p(r("{{ot_rate}}"), '<w:r><w:tab/></w:r>', r("₪ total"))
    stop = '<w:p>' + tabs + r("₪ ") + r("{{travel}}") + '</w:p>'  # only a tab stop defined: still beside
    out, _ = fill(docx(body(br + tab + stop)), {"rate": "40 ₪", "ot_rate": "50 ₪", "travel": "22 ₪"})
    assert text_of(part(out)) == ['סה"כ ₪40 ₪', "50 ₪₪ total", "₪ 22"]


def test_a_hebrew_value_in_a_latin_run_gets_the_complex_script_properties_it_lacks():
    label = r("תשלום: ", '<w:rFonts w:cs="David"/><w:rtl/>')
    mark = r("{{pay_mode}}", '<w:rFonts w:ascii="Arial" w:hAnsi="Arial"/><w:b/><w:i/><w:sz w:val="24"/>')
    out, _ = fill(docx(body(p(label, mark, rtl=True))), {"pay_mode": "שעתי"})
    xml = part(out)
    assert text_of(xml) == ["תשלום: שעתי"]
    assert ('<w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial" w:cs="David"/><w:b/><w:bCs/><w:i/><w:iCs/><w:sz w:val="24"/>'
            '<w:szCs w:val="24"/></w:rPr><w:t xml:space="preserve">שעתי</w:t>') in xml
    # what the run already has is kept; a Latin value changes nothing; a run with no properties gets only the font
    own = r("{{given}}", '<w:rFonts w:cs="Miriam"/><w:b/><w:bCs w:val="0"/>')
    out, _ = fill(docx(body(p(label, own) + p(label, r("{{surname}}", "<w:b/>")) + p(label, r("{{site}}")))),
                  {"given": "דנה", "surname": "Levi", "site": "חיפה"})
    xml = part(out)
    assert '<w:rPr><w:rFonts w:cs="Miriam"/><w:b/><w:bCs w:val="0"/></w:rPr><w:t xml:space="preserve">דנה</w:t>' in xml
    assert '<w:rPr><w:b/></w:rPr><w:t xml:space="preserve">Levi</w:t>' in xml
    assert '<w:r><w:rPr><w:rFonts w:cs="David"/></w:rPr><w:t xml:space="preserve">חיפה</w:t>' in xml
    ET.fromstring(xml.encode("utf-8"))


def test_picture_marks_are_left_for_the_pdf_stage_the_other_signer_s_emptied():
    data = docx(body(p(r("W {{signature}} C {{client_signature}} F {{company_signature}} S {{stamp}}"))))
    worker, _ = fill(data, {})
    assert text_of(part(worker)) == ["W {{signature}} C  F {{company_signature}} S {{stamp}}"]
    client, _ = fill(data, {}, sign_mark="client_signature")
    assert text_of(part(client)) == ["W  C {{client_signature}} F {{company_signature}} S {{stamp}}"]


def test_a_typo_stays_and_a_value_can_never_become_a_mark():
    out, got = fill(docx(body(p(r("{{tpyo}} {{given}}")))), {"given": "{{id}}x{{{"})
    assert text_of(part(out)) == ["{{tpyo}} idx{"] and got == ["given"]


def test_the_same_file_twice_gives_the_same_bytes_and_the_other_members_unchanged():
    data = docx(body(p(r("{{given}}"))))
    a, _ = fill(data, {"given": "Avi"})
    b, _ = fill(data, {"given": "Avi"})
    assert a == b
    za, zo = zipfile.ZipFile(io.BytesIO(a)), zipfile.ZipFile(io.BytesIO(data))
    assert za.namelist() == zo.namelist()
    for n in zo.namelist():
        if n != "word/document.xml":
            assert za.read(n) == zo.read(n)
            assert za.getinfo(n).date_time == zo.getinfo(n).date_time
    # nothing to fill: the file as it came
    plain = docx(body(p(r("no marks"))))
    same, got = fill(plain, {"given": "x"})
    assert got == [] and same == plain


def test_what_is_not_a_docx_is_refused():
    for bad in (b"%PDF-1.4", b"PK\x03\x04garbage", b"", b"x" * 10):
        with pytest.raises(ValueError, match="could not be read"):
            docxfill.fill_docx(bad, {})
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w") as z:
        z.writestr("word/other.xml", "<x/>")
    with pytest.raises(ValueError):
        docxfill.fill_docx(out.getvalue(), {})


def test_a_zip_bomb_is_refused(monkeypatch):
    monkeypatch.setattr(docxfill, "MAX_UNZIPPED", 1000)
    with pytest.raises(ValueError):
        docxfill.fill_docx(docx(body(p(r("x" * 5000)))), {})
