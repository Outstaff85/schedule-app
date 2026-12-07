"""A Word contract template's marks filled in Word (docs/contracts.md → Word templates).

A template uploaded as a .docx keeps its .docx beside its PDF (contracts.new_version). At build time every TEXT mark
({{given}}, {{rate}}…) is replaced with its value inside the .docx itself, and only then is the filled file turned into a
PDF (the docx2pdf service): the text reflows as if it had been typed — no gap after a short value, no long mark name
wrapped to the next line of a narrow table cell. The picture marks (the signer's signature, the firm's signature and
stamp) are left as typed, so the PDF stage (contracts.fill) finds them on the converted pages and draws them there.

Pure, no I/O. Only the standard library: the XML parts are edited as text, token by token, so every byte that is not
a filled text node stays exactly as it was (namespace prefixes, mc:Ignorable, rsids…).

- Parts: word/document.xml, word/header*.xml, word/footer*.xml, word/footnotes.xml, word/endnotes.xml. A text box
  lives inside them; its mc:Choice and mc:Fallback copies are both filled, so they stay the same.
- A mark is found in its paragraph's joined text (every <w:t> of the paragraph, in order), so a mark Word split across
  runs — with proofErr, bookmarks, language tags or rsids between its pieces — is still found. The value goes into the
  text node that holds the first letter of the mark's name (the run the person formatted: its bold, size, font and
  right-to-left are kept); the mark's other characters are removed from the nodes they were in. A paragraph of a text
  box (nested inside a run of another paragraph) is its own paragraph. Tracked deletions (w:delText), field codes
  (w:instrText) and math (m:t) are not text.
- Values: written in logical order (Word and LibreOffice lay Hebrew out right to left by themselves, as typed text);
  a line break becomes a space; braces pairs are removed, so a value can never be found again as a mark; an empty
  value leaves nothing. XML is escaped.
- The ₪ rule (the same as contracts._shekel_beside at the PDF stage): a value drops its own ₪ when the text right
  beside the mark (at most two spaces away, on either side, on the same line) already is ₪ — so the line never reads
  "40 ₪ ₪". A tab, a line break or a carriage return (w:tab, w:ptab, w:br, w:cr) stops the look: a ₪ in another column
  or on the line before is not beside the mark, as at the PDF stage.
- Hebrew in a Latin-typed run: a value with Hebrew letters is laid out with the run's complex-script properties, which
  Word often leaves out of a run typed in Latin letters (the mark's own). When the value has Hebrew letters, the run
  gains the ones it lacks from its own Latin ones — w:szCs from w:sz, w:bCs from w:b, w:iCs from w:i — and the font
  (w:rFonts w:cs) from the nearest run before it in the paragraph that names one (the label typed in Hebrew), so the
  value looks like the text around it.
"""

import io
import re
import zipfile

MAX_DOCX = 20 * 1024 * 1024          # the docx2pdf service's own limit
MAX_UNZIPPED = 100 * 1024 * 1024     # every member unpacked, together (a zip bomb is refused)
MARK_RE = re.compile(r"\{\{([A-Za-z0-9_]+)\}\}")  # contracts.MARK_RE
SHEKEL = "₪"
SPACES = (" ", " ")
PART_RE = re.compile(r"^word/(document|header\d*|footer\d*|footnotes|endnotes)\.xml$")

E_BAD_DOCX = "This Word file could not be read"

_TOKEN = re.compile(r"<[^>]*>|[^<]+")
_P_OPEN = re.compile(r"^<w:p(\s[^>]*)?>$")
_P_CLOSE = "</w:p>"
_T_OPEN = re.compile(r"^<w:t(\s[^>]*)?>$")
_T_CLOSE = "</w:t>"
_ENTITY = re.compile(r"&(#x[0-9A-Fa-f]+|#[0-9]+|amp|lt|gt|quot|apos);")
_NAMED = {"amp": "&", "lt": "<", "gt": ">", "quot": '"', "apos": "'"}
_BREAK = re.compile(r"^<w:(tab|ptab|br|cr)(\s[^>]*)?/>$")  # inside a run; a tab stop (w:tabs/w:tab) has w:val
_R_OPEN = re.compile(r"^<w:r(\s[^>]*)?>")  # a run's opening tag (with what an earlier value appended to it)
_HEBREW = re.compile(r"[\u0590-\u05FF]")
_RFONTS = re.compile(r"^<w:rFonts(\s[^>]*)?/?>$")
_CS_FONT = re.compile(r"\sw:cs(?:theme)?=(\"[^\"]*\"|'[^']*')")  # an explicit or a theme complex-script font
_BAD_XML_CHARS = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f￾￿]")


def is_docx(data):
    """A .docx is a zip with word/document.xml (services/docx2pdf/convert.py is_docx — the same check)."""
    if not data or data[:2] != b"PK":
        return False
    try:
        return "word/document.xml" in zipfile.ZipFile(io.BytesIO(data)).namelist()
    except (zipfile.BadZipFile, ValueError):
        return False


def _unescape(s):
    def one(m):
        e = m.group(1)
        if e.startswith("#x"):
            return chr(int(e[2:], 16))
        if e.startswith("#"):
            return chr(int(e[1:]))
        return _NAMED[e]
    return _ENTITY.sub(one, s)


def _escape(s):
    return s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


def clean_value(v):
    """A value as written into the .docx: one line, no braces pairs (never a mark again), no character XML forbids."""
    s = str(v if v is not None else "")
    s = s.replace("\r\n", " ").replace("\n", " ").replace("\r", " ").replace("\t", " ")
    s = _BAD_XML_CHARS.sub("", s)
    prev = None
    while prev != s:
        prev, s = s, s.replace("{{", "").replace("}}", "")
    return s.strip()


def _beside_shekel(text, s, e, seps=()):
    """The text right before s or right after e (at most two spaces away, on the same line) is ₪. seps: the offsets of
    the paragraph's tabs and line breaks (a separator at offset i stands between text[i-1] and text[i])."""
    seps = set(seps)
    lo = max([i for i in seps if i <= s], default=0)
    hi = min([i for i in seps if i >= e], default=len(text))
    before, k = text[lo:s], 0
    while k < 2 and before.endswith(SPACES):
        before, k = before[:-1], k + 1
    after, k = text[e:hi], 0
    while k < 2 and after.startswith(SPACES):
        after, k = after[1:], k + 1
    return before.endswith(SHEKEL) or after.startswith(SHEKEL)


def _with_preserve(tag):
    """A <w:t …> opening tag that keeps its spaces (xml:space="preserve"), its other attributes as they were."""
    if 'xml:space="preserve"' in tag or "xml:space='preserve'" in tag:
        return tag
    tag = re.sub(r"\sxml:space=(\"[^\"]*\"|'[^']*')", "", tag)
    return tag[:-1] + ' xml:space="preserve">'


def _rpr_span(tokens, run):
    """The run's <w:rPr> … </w:rPr> token indexes (None when it has none)."""
    if run + 1 < len(tokens) and re.match(r"^<w:rPr(\s[^>]*)?>$", tokens[run + 1]):
        for j in range(run + 2, len(tokens)):
            if tokens[j] == "</w:rPr>":
                return run + 1, j
    return None


def _cs_font_before(tokens, p_open, run):
    """The complex-script font (w:rFonts w:cs) of the nearest run before `run` in the paragraph that names one."""
    for j in range(run - 1, p_open, -1):
        if _RFONTS.match(tokens[j]):
            m = re.search(r"\sw:cs=(\"[^\"]*\"|'[^']*')", tokens[j])
            if m:
                return m.group(1)[1:-1]
    return None


def _complex_script(tokens, p_open, at):
    """The run of the text node at `at` gets the complex-script properties it lacks, from its own Latin ones (szCs ← sz,
    bCs ← b, iCs ← i) and the font from the run before it that names one — a Hebrew value then looks like its label."""
    run = next((j for j in range(at - 1, p_open, -1) if _R_OPEN.match(tokens[j])), None)
    if run is None or "<w:rPr>" in tokens[run]:  # none, or its properties already written by an earlier value
        return
    span = _rpr_span(tokens, run)
    font = None
    if span is None or not any("<w:rFonts" in tokens[j] and _CS_FONT.search(tokens[j]) for j in range(span[0] + 1, span[1])):
        font = _cs_font_before(tokens, p_open, run)
    if span is None:
        if font:
            tokens[run] += '<w:rPr><w:rFonts w:cs="' + font + '"/></w:rPr>'
        return
    a, b = span
    inner = range(a + 1, b)
    for name in ("b", "i", "sz"):
        latin = next((j for j in inner if re.match(r"^<w:" + name + r"(\s[^>]*)?/>$", tokens[j])), None)
        has_cs = any(re.match(r"^<w:" + name + r"Cs(\s[^>]*)?/>$", tokens[j]) for j in inner)
        if latin is not None and not has_cs:
            tokens[latin] += "<w:" + name + "Cs" + tokens[latin][len("<w:" + name):]
    if font:
        rf = next((j for j in inner if _RFONTS.match(tokens[j])), None)
        if rf is not None:
            t = tokens[rf]
            cut = -2 if t.endswith("/>") else -1
            tokens[rf] = t[:cut] + ' w:cs="' + font + '"' + t[cut:]
        else:  # w:rFonts comes right after w:rStyle (the schema's order)
            st = next((j for j in inner if tokens[j].startswith("<w:rStyle")), None)
            pos = st if st is not None else a
            tokens[pos] += '<w:rFonts w:cs="' + font + '"/>'


def fill_part(xml, values, keep, replaced, marks=None):
    """One XML part filled → the new text (the same object when nothing was replaced). marks: the names that are marks
    (the keys of values when None); a known mark missing from values is emptied, a name that is no mark left as typed."""
    marks = set(values) if marks is None else set(marks)
    tokens = _TOKEN.findall(xml)
    stack = []          # open paragraphs: [open_idx, text nodes [open_idx, text_idx, text, start], break offsets]
    done = []           # closed paragraphs
    in_t = None         # the text node being read

    def length(para):
        nodes = para[1]
        return (nodes[-1][3] + len(nodes[-1][2])) if nodes else 0

    for i, tok in enumerate(tokens):
        if tok[0] == "<":
            if in_t is not None:
                if tok == _T_CLOSE:
                    in_t = None
                continue
            if _P_OPEN.match(tok) and not tok.endswith("/>"):
                stack.append([i, [], []])
            elif tok == _P_CLOSE:
                if stack:
                    done.append(stack.pop())
            elif _T_OPEN.match(tok) and not tok.endswith("/>") and stack:
                para = stack[-1]
                in_t = [i, None, "", length(para)]
                para[1].append(in_t)
            elif stack and _BREAK.match(tok) and "w:val=" not in tok:
                stack[-1][2].append(length(stack[-1]))
        elif in_t is not None:
            in_t[1] = i
            in_t[2] = _unescape(tok)
    done.extend(stack)  # a paragraph never closed (a broken part): its text still counts

    changed = False
    for p_open, para, seps in done:
        if not para:
            continue
        text = "".join(n[2] for n in para)
        if "{{" not in text:
            continue
        hits = []  # (s, e, value)
        for m in MARK_RE.finditer(text):
            name = m.group(1)
            if name not in marks or name in keep:
                continue
            v = clean_value(values.get(name))
            if v and SHEKEL in v and _beside_shekel(text, m.start(), m.end(), seps):
                v = v.replace(SHEKEL, "").strip()
            hits.append((m.start(), m.end(), v))
            replaced.append(name)
        if not hits:
            continue
        changed = True
        for node in para:
            start, t = node[3], node[2]
            end = start + len(t)
            touched = [h for h in hits if h[0] < end and h[1] > start]
            if not touched:
                continue
            out = []
            for j, ch in enumerate(t):
                g = start + j
                h = next((h for h in touched if h[0] <= g < h[1]), None)
                if h is None:
                    out.append(ch)
                elif g == h[0] + 2:  # the first letter of the mark's name: its value goes here
                    out.append(h[2])
            new = "".join(out)
            tokens[node[0]] = _with_preserve(tokens[node[0]]) + _escape(new)
            if node[1] is not None:
                tokens[node[1]] = ""
            if any(start <= h[0] + 2 < end and _HEBREW.search(h[2]) for h in touched):
                _complex_script(tokens, p_open, node[0])
    return "".join(tokens) if changed else xml


def _decode(raw):
    if raw[:2] in (b"\xff\xfe", b"\xfe\xff"):
        return raw.decode("utf-16"), "utf-16"
    if raw[:3] == b"\xef\xbb\xbf":
        return raw[3:].decode("utf-8"), "utf-8-sig"
    return raw.decode("utf-8"), "utf-8"


def _encode(text, how):
    if how == "utf-8-sig":
        return b"\xef\xbb\xbf" + text.encode("utf-8")
    return text.encode(how)


def fill_docx(data, values, keep=(), marks=None):
    """The .docx with its text marks replaced → (bytes, the marks replaced, in order). values: {mark: text}; marks: the
    names that are marks (contracts.MARKS; the keys of values when None) — a mark missing from values is emptied, as at
    the PDF stage, and a name in braces that is no mark (a typo) is left as typed. keep: the picture marks, left as
    typed for the PDF stage. Raises ValueError (E_BAD_DOCX) for what is not a .docx, too big, or unreadable."""
    if not isinstance(data, (bytes, bytearray)) or len(data) > MAX_DOCX or not is_docx(bytes(data)):
        raise ValueError(E_BAD_DOCX)
    keep = set(keep or ())
    replaced = []
    try:
        zin = zipfile.ZipFile(io.BytesIO(bytes(data)))
        infos = zin.infolist()
        if sum(i.file_size for i in infos) > MAX_UNZIPPED:
            raise ValueError(E_BAD_DOCX)
        new = {}
        for info in infos:
            if not PART_RE.match(info.filename):
                continue
            raw = zin.read(info)
            text, how = _decode(raw)
            out = fill_part(text, values, keep, replaced, marks)
            if out is not text:
                new[info.filename] = _encode(out, how)
        if not new:
            return bytes(data), replaced
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as zout:
            for info in infos:
                body = new[info.filename] if info.filename in new else zin.read(info)
                zi = zipfile.ZipInfo(info.filename, date_time=info.date_time)
                zi.compress_type = info.compress_type
                zi.external_attr = info.external_attr
                zi.create_system = info.create_system
                zout.writestr(zi, body)
        return buf.getvalue(), replaced
    except ValueError:
        raise
    except Exception as e:  # a broken zip member, a part that is not text
        raise ValueError(E_BAD_DOCX) from e
