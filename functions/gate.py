"""The sign-in gate of the `functions/` codebase's functions (scan_feedback, contract_templates, sign_documents,
worker_docs — docs/backend.md): a request carries the caller's Firebase ID
token ("Authorization: Bearer <ID token>", as the europe-west3 functions take
it), and only a manager-side login passes — a super-admin, a firm's owner,
staff or HR. A supplier or client login, a missing, bad or revoked token: no.
The warm-up ping ({"ping": true}) needs none: it reads and returns nothing.
scan_feedback alone also lets a supplier login send its own scans' training data (scan_claims_of below).
Kept apart from main.py so it is tested without that module's image and PDF
libraries (tests/auth/test_scan_gate.py)."""

E_SESSION = "Session expired or invalid — please sign in again"
E_ROLE = "This login may not use the scanner"
MANAGER_ROLES = ("superadmin", "tenant_admin", "staff", "hr")


def _verified(headers, verify):
    """(None, None, the token's claims) or (401, E_SESSION, None) — no role checked yet."""
    header = (headers.get("Authorization") if headers else "") or ""
    token = header[7:] if header.startswith("Bearer ") else ""
    if not token:
        return 401, E_SESSION, None
    try:
        return None, None, verify(token)
    except Exception:
        return 401, E_SESSION, None


def claims_of(headers, verify):
    """(None, None, claims) for a manager-side login, else (status, error text, None).
    verify(token) returns the token's claims or raises."""
    status, error, claims = _verified(headers, verify)
    if status:
        return status, error, None
    if not isinstance(claims, dict) or claims.get("role") not in MANAGER_ROLES:
        return 403, E_ROLE, None
    return None, None, claims


# A supplier's scan of its own workers (owner, 2026-12-17; docs/portals.md → Workers → The scan): the same scanner as
# a manager's, so its training data goes to scan_feedback too — but only the writes a scan makes (the pages' examples,
# the full document after the save, the attempts and their later outcome), never a read, a list, the stats or the
# super-admin's settings. Only a supplier login of a firm, with its supplier and the Workers tick (the scan is that
# tab's), passes; main.py then lets it name only its own workers.
SUPPLIER_SCAN_ACTIONS = ("add", "document", "attempt", "attemptOutcome")


def scan_claims_of(headers, verify, action):
    """claims_of for scan_feedback: a manager-side login for every action, a supplier login (its firm, its supplier,
    the Workers right — claim rt) only for SUPPLIER_SCAN_ACTIONS; anyone else as claims_of says."""
    status, error, claims = _verified(headers, verify)
    if status:
        return status, error, None
    if isinstance(claims, dict) and claims.get("role") in MANAGER_ROLES:
        return None, None, claims
    rt = claims.get("rt") if isinstance(claims, dict) else None
    if (isinstance(claims, dict) and claims.get("role") == "supplier" and claims.get("tenantId") and claims.get("supplierId")
            and isinstance(rt, list) and "workers" in rt and action in SUPPLIER_SCAN_ACTIONS):
        return None, None, claims
    return 403, E_ROLE, None
