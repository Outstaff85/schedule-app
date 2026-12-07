"""The docx2pdf Cloud Run service (docs/contracts.md → Word templates, D7): POST {"docxBase64"} → {"pdfBase64"}.

Who may call it (check): a firm's admin or the super-admin with their own Firebase ID token (the upload of a template
in Admin → Contract templates; the firm is the token's), and the functions themselves — a contract built from a Word
template at signing, often on a worker's or a client's token page with no admin login — with a Google ID token of
their own service account, made for this service's address (its audience) and naming an account in ALLOWED_INVOKERS
(written by the deploy). Everyone else is refused. It keeps nothing.
Deployed with concurrency 1, cpu 1, max-instances 10 (.github/workflows/deploy-docx2pdf.yml)."""

import base64
import json
import os

import firebase_admin
from firebase_admin import auth
from flask import Flask, request

from convert import ConvertError, convert

app = Flask(__name__)
ALLOWED = ("superadmin", "tenant_admin")
GOOGLE_ISSUERS = ("accounts.google.com", "https://accounts.google.com")


def allowed_invokers():
    """The service accounts the functions run as (the deploy writes ALLOWED_INVOKERS, comma-separated)."""
    return {e.strip().lower() for e in os.environ.get("ALLOWED_INVOKERS", "").split(",") if e.strip()}


def verify_google_token(token, audience):
    """A Google-signed ID token for this service's address → its claims (raises when it is not one)."""
    import google.auth.transport.requests
    import google.oauth2.id_token
    return google.oauth2.id_token.verify_oauth2_token(token, google.auth.transport.requests.Request(), audience)
CORS = {"Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "POST", "Access-Control-Allow-Headers": "Authorization, Content-Type"}


def reply(obj, status=200):
    return app.response_class(json.dumps(obj), status=status, mimetype="application/json", headers=CORS)


def check(headers, verify, verify_google=None, audience="", invokers=None):
    """(None, claims) for a firm's admin or the super-admin (a Firebase ID token), or for the functions' own service
    account (a Google ID token for `audience`, its email verified and in `invokers` — claims {role: 'server', email});
    else (status, error)."""
    h = headers.get("Authorization") or ""
    token = h[7:] if h.startswith("Bearer ") else ""
    if not token:
        return 401, "Session expired or invalid — please sign in again"
    try:
        claims = verify(token)
    except Exception:
        claims = None
    if claims is None:
        invokers = allowed_invokers() if invokers is None else {str(e).lower() for e in invokers}
        if verify_google is None or not audience or not invokers:
            return 401, "Session expired or invalid — please sign in again"
        try:
            g = verify_google(token, audience) or {}
        except Exception:
            return 401, "Session expired or invalid — please sign in again"
        email = str(g.get("email") or "").lower()
        if g.get("iss") not in GOOGLE_ISSUERS or g.get("aud") != audience or not g.get("email_verified") or email not in invokers:
            return 403, "Only the firm's admin uploads contract templates"
        return None, {"role": "server", "email": str(g.get("email"))}
    if claims.get("role") not in ALLOWED:
        return 403, "Only the firm's admin uploads contract templates"
    return None, claims


@app.route("/", methods=["POST", "OPTIONS"])
def handle():
    if request.method == "OPTIONS":
        return reply({})
    body = request.get_json(silent=True, force=True) or {}
    if body.get("ping") is True:
        return reply({"ok": True, "warm": True})
    if not firebase_admin._apps:
        firebase_admin.initialize_app()
    # the audience the functions' token was made for: this service's own address (Cloud Run serves it over https)
    audience = "https://" + (request.headers.get("Host") or "").split(",")[0].strip()
    status, info = check(request.headers, lambda t: auth.verify_id_token(t, check_revoked=True), verify_google_token, audience)
    if status:
        return reply({"error": info}, status)
    if info.get("role") == "tenant_admin" and not info.get("tenantId"):
        return reply({"error": "No firm"}, 403)
    try:
        pdf = convert(base64.b64decode(str(body.get("docxBase64") or "").split(",")[-1] or b""))
    except ConvertError as e:
        return reply({"error": str(e)}, 400)
    return reply({"ok": True, "pdfBase64": base64.b64encode(pdf).decode()})


if __name__ == "__main__":
    app.run(host="0.0.0.0", port=int(os.environ.get("PORT", "8080")))
