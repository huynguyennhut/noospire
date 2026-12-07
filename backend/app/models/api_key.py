"""Organization-scoped API keys for programmatic access (CI/CD, automation).

A key authenticates as its creating user (`user_id`) bound to a fixed organization
(`organization_id`). Clients present it as `Authorization: Bearer nsk_<prefix>_<secret>`.
Only the SHA-256 `hashed_key` and the non-secret `prefix` are stored; the full key is
returned to the caller exactly once at creation.
"""

import uuid
from datetime import datetime
from typing import Optional

from sqlalchemy import Boolean, String
from sqlalchemy.orm import Mapped, mapped_column

from backend.app.models.base import Base, GUID, TimestampMixin, UTCDateTime

DEFAULT_API_KEY_SCOPES = "assets:read,assets:write,scans:run,reports:read"


class ApiKey(Base, TimestampMixin):
    __tablename__ = "api_keys"

    id: Mapped[uuid.UUID] = mapped_column(GUID(), primary_key=True, default=uuid.uuid4)
    organization_id: Mapped[uuid.UUID] = mapped_column(GUID(), index=True, nullable=False)
    user_id: Mapped[uuid.UUID] = mapped_column(GUID(), index=True, nullable=False)
    name: Mapped[str] = mapped_column(String(128), nullable=False)
    prefix: Mapped[str] = mapped_column(String(16), unique=True, index=True, nullable=False)
    hashed_key: Mapped[str] = mapped_column(String(64), nullable=False)
    scopes: Mapped[str] = mapped_column(String(256), default=DEFAULT_API_KEY_SCOPES, nullable=False)
    is_active: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    last_used_at: Mapped[Optional[datetime]] = mapped_column(UTCDateTime, nullable=True)
    expires_at: Mapped[Optional[datetime]] = mapped_column(UTCDateTime, nullable=True)
    created_by: Mapped[str] = mapped_column(String(128), nullable=False)


__all__ = ["ApiKey", "DEFAULT_API_KEY_SCOPES"]
