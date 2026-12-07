import hashlib
import hmac
import os
import uuid
from datetime import datetime, timedelta, timezone
from typing import Any, Optional, Union

import jwt
from fastapi import Depends, HTTPException, status
from fastapi.security import OAuth2PasswordBearer
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from backend.app.core.config import settings

oauth2_scheme = OAuth2PasswordBearer(tokenUrl=f"{settings.API_V1_STR}/auth/login", auto_error=False)


API_KEY_PREFIX = "nsk_"


def generate_api_key() -> tuple[str, str, str]:
    """Return (full_key, prefix, hashed_key). The full key is shown to the user once;
    only `prefix` (for lookup) and `hashed_key` (SHA-256) are persisted."""
    import secrets
    prefix = secrets.token_hex(4)  # 8 hex chars, non-secret lookup id
    secret = secrets.token_urlsafe(32)
    full = f"{API_KEY_PREFIX}{prefix}_{secret}"
    return full, prefix, hashlib.sha256(full.encode("utf-8")).hexdigest()


def hash_api_key(full_key: str) -> str:
    return hashlib.sha256(full_key.encode("utf-8")).hexdigest()


def api_key_prefix(full_key: str) -> Optional[str]:
    """Extract the lookup prefix from an nsk_<prefix>_<secret> token."""
    if not full_key.startswith(API_KEY_PREFIX):
        return None
    rest = full_key[len(API_KEY_PREFIX):]
    parts = rest.split("_", 1)
    return parts[0] if parts and parts[0] else None


def _fernet() -> "Fernet":
    """Build a Fernet from a key deterministically derived from SECRET_KEY.

    Used to encrypt tenant-supplied provider secrets (e.g. a bring-your-own Claude
    API key) at rest. The derived key never leaves memory and secrets are never logged.
    """
    import base64
    from cryptography.fernet import Fernet
    digest = hashlib.sha256((settings.SECRET_KEY or "").encode("utf-8")).digest()
    return Fernet(base64.urlsafe_b64encode(digest))


def encrypt_secret(plaintext: str) -> str:
    """Encrypt a secret for storage. Returns a urlsafe token string."""
    if plaintext is None:
        raise ValueError("cannot encrypt None")
    return _fernet().encrypt(plaintext.encode("utf-8")).decode("ascii")


def decrypt_secret(token: Optional[str]) -> Optional[str]:
    """Decrypt a stored secret. Returns None on any failure (never raises/logs the value)."""
    if not token:
        return None
    try:
        return _fernet().decrypt(token.encode("ascii")).decode("utf-8")
    except Exception:
        return None


def get_password_hash(password: str) -> str:
    """Hash a password using PBKDF2-HMAC-SHA256 with 100,000 iterations and a random salt."""
    salt = os.urandom(16)
    key = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, 100_000)
    # Stored as salt_hex:key_hex
    return f"{salt.hex()}:{key.hex()}"


def verify_password(plain_password: str, hashed_password: str) -> bool:
    """Verify a plain password against the stored salt:key hash."""
    try:
        parts = hashed_password.split(":")
        if len(parts) != 2:
            return False
        salt = bytes.fromhex(parts[0])
        expected_key = bytes.fromhex(parts[1])
        calculated_key = hashlib.pbkdf2_hmac("sha256", plain_password.encode("utf-8"), salt, 100_000)
        return hmac.compare_digest(expected_key, calculated_key)
    except Exception:
        return False


def create_access_token(
    subject: Union[str, Any],
    role: str = "VIEWER",
    is_superuser: bool = False,
    claims: Optional[dict] = None,
    expires_delta: Optional[timedelta] = None,
) -> str:
    now_utc = datetime.now(timezone.utc)
    if expires_delta:
        expire = now_utc + expires_delta
    else:
        expire = now_utc + timedelta(minutes=settings.ACCESS_TOKEN_EXPIRE_MINUTES)
    
    # Informational only: authorization is always re-derived from the DB user row
    # and asset grants on every request; these claims are never trusted for access.
    role_upper = role.upper()
    to_encode = {
        "exp": expire,
        "iat": now_utc,
        # Millisecond issue time so session invalidation (logout/disable) is exact
        # even when a new token is issued within the same second.
        "iat_ms": int(now_utc.timestamp() * 1000),
        "jti": str(uuid.uuid4()),
        "role": role_upper,
        "is_superuser": bool(is_superuser),
    }
    if claims:
        to_encode.update(claims)
    # `sub` is always the immutable user ID (never overridable by claims).
    to_encode["sub"] = str(subject)
    encoded_jwt = jwt.encode(to_encode, settings.SECRET_KEY, algorithm=settings.ALGORITHM)
    return encoded_jwt


def decode_access_token(token: str) -> Optional[dict]:
    try:
        payload = jwt.decode(token, settings.SECRET_KEY, algorithms=[settings.ALGORITHM])
        return payload
    except jwt.PyJWTError:
        return None


def token_issued_at_ms(payload: dict) -> Optional[int]:
    """Return issue time in epoch milliseconds (prefers precise iat_ms)."""
    iat_ms = payload.get("iat_ms")
    if isinstance(iat_ms, (int, float)):
        return int(iat_ms)
    iat = payload.get("iat")
    if isinstance(iat, (int, float)):
        return int(iat) * 1000
    return None

