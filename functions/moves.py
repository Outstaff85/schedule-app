"""A status moved only while it still holds, for every signing (signing.py, transfer.py, client_signing.py)."""


def _guard_ok(snap, guard):
    return guard is None or guard[1](snap.to_dict() if snap.exists else None)


def move(db, ref, check, fields, guard=None):
    """ref updated with fields only while check(its data) still holds, read and written in one transaction (two calls at
    once — a double tap, two tabs, a send while the client signs — never both pass) → the data as it was, or None.
    guard: (another ref, check(its data or None)) read in the same transaction — the move happens only while it holds too
    (a signing on a template version's file only while the template is not being deleted, documents plan N3).
    A store without transactions (the tests' stand-in) does the same checks and write in a row."""
    def step(get, get_guard, put):
        if guard is not None and not _guard_ok(get_guard(), guard):
            return None
        snap = get()
        cur = snap.to_dict() if snap.exists else None
        if not cur or not check(cur):
            return None
        put(fields)
        return cur
    if not hasattr(db, "transaction"):
        return step(ref.get, lambda: guard[0].get(), ref.update)
    from firebase_admin import firestore

    @firestore.transactional
    def go(tx):
        return step(lambda: ref.get(transaction=tx), lambda: guard[0].get(transaction=tx), lambda f: tx.update(ref, f))
    return go(db.transaction())


def create(db, ref, data, guard):
    """ref written with data only while guard (another ref, check(its data or None)) holds, read and written in one
    transaction → True, or False when the guard failed (a send on a template version's file only while the template is
    not being deleted, documents plan N3)."""
    def step(get_guard, put):
        if not _guard_ok(get_guard(), guard):
            return False
        put(data)
        return True
    if not hasattr(db, "transaction"):
        return step(lambda: guard[0].get(), ref.set)
    from firebase_admin import firestore

    @firestore.transactional
    def go(tx):
        return step(lambda: guard[0].get(transaction=tx), lambda d: tx.set(ref, d))
    return go(db.transaction())
