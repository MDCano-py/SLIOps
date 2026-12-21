import base64
import hashlib
import hmac
import secrets
import time
from urllib.parse import urlencode

import httpx
import jwt
from starlette.responses import RedirectResponse

from app.core.validation import fail  # noqa: E402


def b64(v):
    return base64.urlsafe_b64encode(v).decode().rstrip("=")


class Identity:
    def __init__(self, config):
        self.c = config

    def signed(self, data, ttl):
        return jwt.encode({**data, "exp": int(time.time()) + ttl}, self.c["secret"], algorithm="HS256")

    def read(self, value):
        try:
            return jwt.decode(value, self.c["secret"], algorithms=["HS256"], options={"require": ["exp"]})
        except Exception:
            return None

    def get(self, request):
        if request.cookies.get("__Host-sliops-signed-out") == "1":
            fail(401, "Signed out. Sign in explicitly to continue.")
        if self.c["mode"] == "header":
            # Trusted gateway MUST strip client-supplied identity headers and inject its own.
            supplied = request.headers.get("x-authbridge-secret", "")
            if not hmac.compare_digest(supplied, self.c["bridge_secret"]):
                fail(401, "Authenticated gateway required")
            email = request.headers.get("x-authbridge-email", "").strip().lower()
            return {"email": email, "name": request.headers.get("x-authbridge-name", email), "sub": None}
        data = self.read(request.cookies.get("__Host-sliops-session", ""))
        if not data:
            fail(401, "Sign in required")
        return data

    @staticmethod
    def return_route(value):
        # Never redirect to another origin or an arbitrary path. Hash routes are local only.
        if not isinstance(value, str) or len(value) > 512 or not value.startswith("/#/"):
            return "/"
        if any(ord(c) < 33 or ord(c) > 126 or c == "\\" for c in value):
            return "/"
        return value

    def login(self, return_to="/"):
        return_to = self.return_route(return_to)
        if self.c["mode"] == "header":
            out = RedirectResponse(return_to)
            out.delete_cookie("__Host-sliops-signed-out", path="/", secure=True, httponly=True, samesite="lax")
            return out
        state = secrets.token_urlsafe(32)
        verifier = secrets.token_urlsafe(64)
        nonce = secrets.token_urlsafe(32)
        url = (
            self.c["authorize"]
            + "?"
            + urlencode(
                {
                    "client_id": self.c["client"],
                    "redirect_uri": self.c["redirect"],
                    "response_type": "code",
                    "scope": "openid profile email",
                    "state": state,
                    "nonce": nonce,
                    "code_challenge": b64(hashlib.sha256(verifier.encode()).digest()),
                    "code_challenge_method": "S256",
                }
            )
        )
        res = RedirectResponse(url)
        res.set_cookie(
            "__Host-sliops-state",
            self.signed({"state": state, "nonce": nonce, "verifier": verifier, "return_to": return_to}, 600),
            secure=True,
            httponly=True,
            samesite="lax",
            path="/",
        )
        return res

    def callback(self, request, code, state):
        if self.c["mode"] != "oidc":
            fail(404, "OIDC not enabled")
        cookie = self.read(request.cookies.get("__Host-sliops-state", ""))
        if not cookie or not hmac.compare_digest(cookie["state"], state):
            fail(400, "Invalid sign-in state")
        try:
            res = httpx.post(
                self.c["token"],
                data={
                    "grant_type": "authorization_code",
                    "code": code,
                    "redirect_uri": self.c["redirect"],
                    "client_id": self.c["client"],
                    "client_secret": self.c["client_secret"],
                    "code_verifier": cookie["verifier"],
                },
                timeout=12,
            )
            res.raise_for_status()
            token = res.json()["id_token"]
            key = jwt.PyJWKClient(self.c["jwks"], timeout=10).get_signing_key_from_jwt(token).key
            claims = jwt.decode(
                token,
                key,
                algorithms=["RS256"],
                issuer=self.c["issuer"],
                audience=self.c["client"],
                options={"require": ["exp", "iss", "aud", "sub", "nonce", "iat"]},
            )
            if claims["nonce"] != cookie["nonce"]:
                raise ValueError("nonce")
            email = str(claims.get("email") or claims.get("preferred_username") or "").lower().strip()
            if claims.get("email_verified") is False:
                raise ValueError("unverified email")
        except Exception:
            fail(401, "Identity verification failed")
        out = RedirectResponse(self.return_route(cookie.get("return_to")))
        out.delete_cookie("__Host-sliops-state", path="/", secure=True, httponly=True, samesite="lax")
        out.delete_cookie("__Host-sliops-signed-out", path="/", secure=True, httponly=True, samesite="lax")
        out.set_cookie(
            "__Host-sliops-session",
            self.signed({"email": email, "sub": claims["sub"], "name": claims.get("name", email)}, 8 * 3600),
            secure=True,
            httponly=True,
            samesite="lax",
            path="/",
        )
        return out
