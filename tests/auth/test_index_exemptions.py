"""The single-field index exemptions of firestore.indexes.json (docs/backend.md → Indexes): a large map or list field
no query reads is kept out of Firestore's automatic indexes ("indexes": []). A query on an exempted field would fail
in production ("requires an index") while the emulators, which need no index, pass it — so every query in the code is
checked here against the list."""
import json
import pathlib
import re

ROOT = pathlib.Path(__file__).resolve().parents[2]
EXEMPT = {
    ("workers", "schedule"), ("workers", "dateShifts"), ("workers", "dayOverrides"), ("workers", "clientRates"),
    ("workers", "docs"), ("workers", "scanPages"), ("punches", "gpsWarnings"), ("errors", "stack"), ("timings", "details"),
}
# a field named in a filter or an order: where('f' / orderBy('f' / FieldFilter("f" / order_by("f" / .where("f"
QUERY = re.compile(r"""(?:\bwhere|\borderBy|\bFieldFilter|\border_by)\(\s*(?:filter=)?(?:FieldFilter\()?\s*['"]([A-Za-z_.]+)['"]""")


def _overrides():
    d = json.loads((ROOT / "firestore.indexes.json").read_text(encoding="utf-8"))
    return {(o["collectionGroup"], o["fieldPath"]): o for o in d.get("fieldOverrides", [])}


def _query_fields():
    out = {}
    for base in ("src", "functions", "functions-auth", "scripts"):
        for f in (ROOT / base).rglob("*"):
            if f.suffix not in (".ts", ".tsx", ".py", ".js", ".mjs") or "node_modules" in f.parts or "venv" in f.parts:
                continue
            for m in QUERY.finditer(f.read_text(encoding="utf-8", errors="ignore")):
                out.setdefault(m.group(1).split(".")[0], []).append(str(f.relative_to(ROOT)))
    return out


def test_every_exemption_is_in_the_file_with_no_index():
    ov = _overrides()
    for key in EXEMPT:
        assert key in ov, key
        assert ov[key]["indexes"] == [] and ov[key].get("ttl") is False, key


def test_no_query_reads_an_exempted_field():
    fields = _query_fields()
    # the control: the search finds the fields the code does query
    for known in ("ts", "workerId", "token", "docKeys", "when"):
        assert known in fields, known
    for _, field in EXEMPT:
        assert field not in fields, f"{field} is queried in {fields.get(field)} — its index exemption must go"


def test_the_queried_fields_keep_their_indexes():
    # an exemption never names a field a query reads (token, docKeys keep their own overrides with indexes)
    ov = _overrides()
    fields = _query_fields()
    for (group, field), o in ov.items():
        if o.get("indexes") == [] and not o.get("ttl"):
            assert field not in fields, (group, field)
