"""supplierListHours without its composite index (functions-auth/portal.py, _list_hours).

No emulator: a stand-in pendingHours collection whose ordered query raises FailedPrecondition, as Firestore does while
the (supplierId, uploadedAt desc) index is still building or was never deployed. The list then falls back to the
equality filter alone, sorted and cut in Python, with the same summaries and no rows.
"""

import os
import sys

from google.api_core.exceptions import FailedPrecondition

HERE = os.path.dirname(__file__)
sys.path.insert(0, os.path.join(HERE, "..", "..", "functions-auth"))

import portal  # noqa: E402


class Snap:
    def __init__(self, id_, data):
        self.id, self._d = id_, data

    def to_dict(self):
        return dict(self._d)


class Query:
    """Only the reads _list_hours makes: where(==) → order_by → limit → stream (raises), or where(==) → select → stream.
    Each call returns a new query, as Firestore's do."""

    def __init__(self, docs, calls):
        self.docs, self.calls, self.flt, self.ordered, self.fields = docs, calls, None, False, None

    def _with(self, **kw):
        q = Query(self.docs, self.calls)
        q.flt, q.ordered, q.fields = self.flt, self.ordered, self.fields
        for k, v in kw.items():
            setattr(q, k, v)
        return q

    def where(self, filter=None):
        self.calls.append(("where", filter.field_path, filter.op_string, filter.value))
        return self._with(flt=filter)

    def order_by(self, field, direction=None):
        self.calls.append(("order_by", field, direction))
        return self._with(ordered=True)

    def limit(self, n):
        self.calls.append(("limit", n))
        return self._with()

    def select(self, fields):
        self.calls.append(("select", tuple(fields)))
        return self._with(fields=list(fields))

    def stream(self):
        if self.ordered:
            raise FailedPrecondition("The query requires an index. You can create it here: https://console.firebase.google.com/...")
        out = []
        for id_, d in self.docs.items():
            if d.get(self.flt.field_path) == self.flt.value:
                out.append(Snap(id_, {k: v for k, v in d.items() if self.fields is None or k in self.fields}))
        return iter(out)


class Tenant:
    def __init__(self, docs, calls):
        self.docs, self.calls = docs, calls

    def collection(self, name):
        assert name == "pendingHours"
        return Query(self.docs, self.calls)


def test_list_hours_falls_back_without_the_index(caplog):
    row = lambda i, w="w1": {"rowId": f"r{i}", "workerId": w, "date": f"{i % 28 + 1:02d}/10/2026", "inTime": "08:00", "outTime": "16:00"}
    n = portal.LIST_HOURS_MAX + 4
    docs = {f"b{i:03d}": {"status": "pending", "supplierId": "sp1", "fileName": "entered by hand", "createdBy": "u",
                          "uploadedAt": f"2026-10-01T00:{i // 60:02d}:{i % 60:02d}+00:00", "rows": [row(i), row(i + 1)]}
            for i in range(n)}
    docs["theirs"] = {"status": "pending", "supplierId": "sp2", "uploadedAt": "2027-01-01T00:00:00+00:00", "rows": [row(0, "w2")]}
    calls = []
    with caplog.at_level("WARNING"):
        lst = portal._list_hours(Tenant(docs, calls), "sp1")
    assert ("order_by", "uploadedAt", "DESCENDING") in calls                     # the indexed read was tried first
    assert ("select", tuple(portal._HEAD_FIELDS)) in calls                       # then the plain one, its fields only
    assert [c for c in calls if c[0] == "where"] == [("where", "supplierId", "==", "sp1")]
    assert len(lst) == portal.LIST_HOURS_MAX                                     # cut to the limit
    assert [b["batchId"] for b in lst] == [f"b{i:03d}" for i in range(n - 1, n - 1 - portal.LIST_HOURS_MAX, -1)]  # newest first
    assert all("entries" not in b and "rows" not in b for b in lst) and "theirs" not in str(lst)
    assert lst[0] == {"batchId": f"b{n - 1:03d}", "status": "pending", "uploadedAt": docs[f"b{n - 1:03d}"]["uploadedAt"],
                      "decidedAt": "", "workerId": "w1", "count": 2, "firstDate": row(n - 1)["date"], "lastDate": row(n)["date"]}
    assert "index is missing" in caplog.text and "console.firebase" not in str(lst)


def test_list_hours_action_answers_without_the_index():
    """Through supplier_action: a list, never an error with the raw index message."""
    docs = {"b1": {"status": "approved", "supplierId": "sp1", "uploadedAt": "2026-10-01T00:00:00+00:00", "decidedAt": "2026-10-02T00:00:00Z",
                   "rows": [{"workerId": "w1", "date": "01/10/2026", "inTime": "08:00", "outTime": "16:00"}]}}
    calls = []

    class DB:
        def collection(self, name):
            assert name == "tenants"
            return self

        def document(self, tid):
            assert tid == "t1"
            return Tenant(docs, calls)

    r = portal.supplier_action(DB(), {"uid": "u-sup", "role": "supplier", "tenantId": "t1", "supplierId": "sp1", "rights": {"commission"}},
                               {"action": "supplierListHours"})
    assert [b["batchId"] for b in r["batches"]] == ["b1"] and r["batches"][0]["status"] == "approved"
    assert "entries" not in r["batches"][0] and any(c[0] == "select" for c in calls)
