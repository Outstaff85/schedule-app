"""A small in-memory Firestore for the functions tests that need no emulator (test_portal_reads.py,
test_hours_reads.py): documents, collection and collection-group queries with FieldFilters (==, in, array_contains,
array_contains_any, <, <=, >, >=; a value of another type, or a missing field, never matches — as Firestore runs
them), select() and get_all(field_paths) projections, limit(), create() refusing a stored id with Conflict.

Every read is written down in db.log, so a test sees what a function asked the store for:
  ("get", "a/b/c")                                 one document read
  ("stream", "a/b" | "group:x", filters, fields, limit, rows)   one query, its rows read
  ("get_all", ("a/b/c", ...), fields)              one batched read
  ("create", "a/b/c")
`missing` names the composite indexes not built yet: a query whose filtered fields (in order) are one of them raises
FailedPrecondition, as Firestore does while an index builds. `project=False` hands back whole documents whatever a
read selects (the tests compare the two)."""

from google.api_core.exceptions import Conflict, FailedPrecondition


class Snap:
    def __init__(self, ref, data, fields=None):
        self.reference, self.id = ref, ref.id
        self._d = None if data is None else ({k: v for k, v in data.items() if k in fields} if fields is not None else dict(data))

    @property
    def exists(self):
        return self._d is not None

    def to_dict(self):
        return dict(self._d) if self._d is not None else None


class Doc:
    def __init__(self, db, path):
        self.db, self._p, self.id = db, tuple(path), path[-1]

    @property
    def path(self):
        return "/".join(self._p)

    @property
    def parent(self):
        return Coll(self.db, self._p[:-1])

    def get(self, transaction=None):
        self.db.log.append(("get", self.path))
        return Snap(self, self.db.data.get(self._p))

    def set(self, d, merge=False):
        if merge and self._p in self.db.data:
            self.db.data[self._p] = dict(self.db.data[self._p], **d)
        else:
            self.db.data[self._p] = dict(d)

    def update(self, d):
        self.db.data[self._p].update(d)

    def delete(self):
        self.db.data.pop(self._p, None)

    def create(self, d):
        self.db.log.append(("create", self.path))
        if self._p in self.db.data:
            raise Conflict("Document already exists")
        self.db.data[self._p] = dict(d)

    def collection(self, name):
        return Coll(self.db, self._p + (name,))


def _same(a, b):
    return type(a) is type(b) or (isinstance(a, (int, float)) and isinstance(b, (int, float))
                                  and not isinstance(a, bool) and not isinstance(b, bool))


def _match(d, field, op, val):
    if field not in d:
        return False
    v = d[field]
    if op == "==":
        return _same(v, val) and v == val
    if op == "in":
        return any(_same(v, x) and v == x for x in val)
    if op == "array_contains":
        return isinstance(v, list) and any(_same(x, val) and x == val for x in v)
    if op == "array_contains_any":
        return isinstance(v, list) and any(_same(x, y) and x == y for x in v for y in val)
    if not _same(v, val):
        return False
    return {"<": v < val, "<=": v <= val, ">": v > val, ">=": v >= val}[op]


class Query:
    def __init__(self, db, path, group=None, filters=(), fields=None, n=None):
        self.db, self.path, self.group, self.filters, self.fields, self.n = db, path, group, tuple(filters), fields, n

    def _with(self, **kw):
        a = dict(db=self.db, path=self.path, group=self.group, filters=self.filters, fields=self.fields, n=self.n)
        a.update(kw)
        return Query(**a)

    def where(self, filter=None):
        assert filter.op_string != "in" or len(filter.value) <= 30, "'in' takes up to 30 values"
        assert filter.op_string != "array_contains_any" or len(filter.value) <= 30, "array-contains-any takes up to 30 values"
        return self._with(filters=self.filters + ((filter.field_path, filter.op_string, filter.value),))

    def select(self, fields):
        return self._with(fields=tuple(fields))

    def limit(self, n):
        return self._with(n=n)

    def order_by(self, *a, **k):
        return self

    def stream(self):
        names = tuple(dict.fromkeys(f[0] for f in self.filters))
        if names in self.db.missing:
            raise FailedPrecondition("The query requires an index.")
        rows = []
        for p, d in self.db.data.items():
            if self.group is not None:
                if len(p) < 2 or p[-2] != self.group:
                    continue
            elif p[:-1] != self.path:
                continue
            if all(_match(d, *f) for f in self.filters):
                rows.append((p, d))
        rng = next((f[0] for f in self.filters if f[1] in ("<", "<=", ">", ">=")), None)
        rows.sort(key=lambda x: ((x[1].get(rng),) if rng else ()) + (x[0][-1],))
        if self.n is not None:
            rows = rows[:self.n]
        where = ("group:" + self.group) if self.group is not None else "/".join(self.path)
        self.db.log.append(("stream", where, self.filters, self.fields, self.n, len(rows)))
        fields = self.fields if self.db.project else None
        return iter([Snap(Doc(self.db, p), d, fields) for p, d in rows])


class Coll(Query):
    def __init__(self, db, path):
        super().__init__(db, tuple(path))
        self.id = path[-1]

    @property
    def parent(self):
        return Doc(self.db, self.path[:-1]) if len(self.path) > 1 else None

    def document(self, id=None):
        assert id is None or (isinstance(id, str) and id and "/" not in id), id
        return Doc(self.db, self.path + (id or f"auto{len(self.db.data)}",))

    def add(self, d):
        self.document().set(d)


class FakeDb:
    def __init__(self, missing=(), project=True):
        self.data, self.log, self.missing, self.project = {}, [], set(missing), project

    def collection(self, name):
        return Coll(self, (name,))

    def collection_group(self, name):
        return Query(self, None, group=name)

    def get_all(self, refs, field_paths=None, transaction=None):
        refs = list(refs)
        self.log.append(("get_all", tuple(r.path for r in refs), tuple(field_paths) if field_paths is not None else None))
        fields = tuple(field_paths) if (field_paths is not None and self.project) else None
        # Firestore hands them back in any order: the reverse here, so a caller that relies on the order is caught.
        return iter([Snap(r, self.data.get(r._p), fields) for r in reversed(refs)])

    def put(self, path, d):
        self.data[tuple(path.split("/"))] = dict(d)

    def doc(self, path):
        return self.data.get(tuple(path.split("/")))

    def reads(self, kind=None):
        return [x for x in self.log if kind is None or x[0] == kind]
