"""Per-organization notification channels (Phase 4).

An organization connects channels (Telegram chat, email address, webhook URL) and
subscribes them to events (scan completion, report ready, critical finding). Telegram
uses ONE platform bot (SENTINEL_TELEGRAM_BOT_TOKEN); each org only stores its chat_id.
"""

import uuid
from enum import Enum

from sqlalchemy import Boolean, String
from sqlalchemy.orm import Mapped, mapped_column

from backend.app.models.base import Base, GUID, TimestampMixin


class ChannelType(str, Enum):
    TELEGRAM = "TELEGRAM"
    EMAIL = "EMAIL"
    WEBHOOK = "WEBHOOK"


# Event keys a channel may subscribe to. "*" means all.
NOTIFY_EVENTS = ("scan.completed", "scan.failed", "report.ready", "finding.critical")


class NotificationChannel(Base, TimestampMixin):
    __tablename__ = "notification_channels"

    id: Mapped[uuid.UUID] = mapped_column(GUID(), primary_key=True, default=uuid.uuid4)
    organization_id: Mapped[uuid.UUID] = mapped_column(GUID(), index=True, nullable=False)
    channel_type: Mapped[str] = mapped_column(String(16), nullable=False)
    # Destination: Telegram chat_id, email address, or webhook URL.
    target: Mapped[str] = mapped_column(String(512), nullable=False)
    name: Mapped[str] = mapped_column(String(128), default="", nullable=False)
    # Comma-separated subscribed events, or "*" for all.
    events: Mapped[str] = mapped_column(String(256), default="*", nullable=False)
    is_active: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    created_by: Mapped[str] = mapped_column(String(128), default="", nullable=False)


__all__ = ["NotificationChannel", "ChannelType", "NOTIFY_EVENTS"]
