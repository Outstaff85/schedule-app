"""The sign-in gate of the functions/ codebase's functions (functions/gate.py `claims_of`):
only a manager-side login with a valid ID token passes."""
import importlib.util
import pathlib

_spec = importlib.util.spec_from_file_location("gate", pathlib.Path(__file__).resolve().parents[2] / "functions" / "gate.py")
gate = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(gate)


def verify_as(claims):
    def verify(token):
        assert token == "good-token"
        return claims
    return verify


def bad_token(token):
    raise ValueError("Token expired")


def test_no_token_is_turned_away():
    assert gate.claims_of({}, verify_as({"role": "superadmin"})) == (401, gate.E_SESSION, None)
    assert gate.claims_of({"Authorization": "Basic abc"}, verify_as({"role": "superadmin"})) == (401, gate.E_SESSION, None)
    assert not hasattr(gate, "check")  # the old two-value gate of fill_form_101's build is gone (documents plan N6)


def test_a_bad_or_revoked_token_is_turned_away():
    assert gate.claims_of({"Authorization": "Bearer nope"}, bad_token) == (401, gate.E_SESSION, None)


def test_manager_side_logins_pass():
    for role in ("superadmin", "tenant_admin", "staff", "hr"):
        assert gate.claims_of({"Authorization": "Bearer good-token"}, verify_as({"role": role})) == (None, None, {"role": role}), role


def test_supplier_client_and_roleless_logins_are_refused():
    for claims in ({"role": "supplier"}, {"role": "client"}, {}, None):
        assert gate.claims_of({"Authorization": "Bearer good-token"}, verify_as(claims)) == (403, gate.E_ROLE, None), claims


def test_scan_feedback_lets_a_supplier_in_only_for_a_scans_writes():
    # owner, 2026-12-17: a supplier's scans send the training data like a manager's — only the writes a scan makes
    sup = {"role": "supplier", "tenantId": "t1", "supplierId": "sp1", "rt": ["workers", "commission"]}
    h = {"Authorization": "Bearer good-token"}
    for action in ("add", "document", "attempt", "attemptOutcome"):
        assert gate.scan_claims_of(h, verify_as(sup), action) == (None, None, sup), action
    for action in ("stats", "settings", "setSettings", "mode", "deleteLoop", "usage", None, "", "Add"):
        assert gate.scan_claims_of(h, verify_as(sup), action) == (403, gate.E_ROLE, None), action
    # without the Workers tick, its supplier or its firm: no
    for claims in (dict(sup, rt=["commission"]), dict(sup, rt=None), {k: v for k, v in sup.items() if k != "supplierId"},
                   {k: v for k, v in sup.items() if k != "tenantId"}):
        assert gate.scan_claims_of(h, verify_as(claims), "add") == (403, gate.E_ROLE, None), claims
    # a client never; a manager-side login for every action as before; a bad token
    assert gate.scan_claims_of(h, verify_as({"role": "client", "tenantId": "t1", "rt": ["workers"]}), "add")[0] == 403
    for role in ("superadmin", "tenant_admin", "staff", "hr"):
        assert gate.scan_claims_of(h, verify_as({"role": role}), "stats") == (None, None, {"role": role})
    assert gate.scan_claims_of({"Authorization": "Bearer nope"}, bad_token, "add") == (401, gate.E_SESSION, None)
    assert gate.scan_claims_of({}, verify_as(sup), "add") == (401, gate.E_SESSION, None)
    # every other function of functions/ still takes manager logins only
    assert gate.claims_of(h, verify_as(sup)) == (403, gate.E_ROLE, None)
