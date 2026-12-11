"""EduRange — session tokens.

TRAINING TARGET: the JWT is signed with a trivially weak, hardcoded secret and
the server trusts the `role` claim straight from the token. Both are deliberate
so the scanner can flag broken authentication / privilege escalation.
"""
import base64
import hashlib
import hmac
import json
import time
from typing import Optional

# VULN (A07: Identification & Authentication Failures): weak, hardcoded signing key.
JWT_SECRET = "secret"
TOKEN_TTL = 7 * 24 * 3600


def _b64url(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()


def _b64url_decode(data: str) -> bytes:
    pad = "=" * (-len(data) % 4)
    return base64.urlsafe_b64decode(data + pad)


def issue_token(user_id: int, username: str, role: str) -> str:
    header = {"alg": "HS256", "typ": "JWT"}
    payload = {
        "sub": user_id,
        "username": username,
        "role": role,  # trusted blindly on the way back in
        "iat": int(time.time()),
        "exp": int(time.time()) + TOKEN_TTL,
    }
    signing_input = f"{_b64url(json.dumps(header).encode())}.{_b64url(json.dumps(payload).encode())}"
    sig = hmac.new(JWT_SECRET.encode(), signing_input.encode(), hashlib.sha256).digest()
    return f"{signing_input}.{_b64url(sig)}"


def verify_token(token: Optional[str]) -> Optional[dict]:
    if not token:
        return None
    try:
        header_b64, payload_b64, sig_b64 = token.split(".")
        signing_input = f"{header_b64}.{payload_b64}"
        header = json.loads(_b64url_decode(header_b64))
        # VULN: `alg: none` is accepted (unsigned tokens pass verification).
        if header.get("alg") == "none":
            return json.loads(_b64url_decode(payload_b64))
        expected = hmac.new(JWT_SECRET.encode(), signing_input.encode(), hashlib.sha256).digest()
        if not hmac.compare_digest(_b64url(expected), sig_b64):
            return None
        payload = json.loads(_b64url_decode(payload_b64))
        if payload.get("exp", 0) < int(time.time()):
            return None
        return payload
    except Exception:
        return None
