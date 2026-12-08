"""Notification delivery (Phase 4): Telegram (one platform bot) + email (SMTP).

Senders are module-level so they can be monkeypatched in tests and never raise into
the request path — they return a structured result dict. `dispatch_event` fans an event
out to an organization's active, subscribed channels.
"""

import logging
import smtplib
import ssl
import uuid
from email.message import EmailMessage
from typing import Any, Dict, List

import httpx
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from backend.app.core.config import settings
from backend.app.models.notification import ChannelType, NotificationChannel

logger = logging.getLogger("sentinel.notifications")


async def send_telegram(chat_id: str, text: str) -> Dict[str, Any]:
    """Send a message via the platform Telegram bot. No-op (skipped) if unconfigured."""
    token = settings.TELEGRAM_BOT_TOKEN
    if not token:
        return {"ok": False, "skipped": "telegram_not_configured"}
    url = f"{settings.TELEGRAM_API_BASE}/bot{token}/sendMessage"
    try:
        async with httpx.AsyncClient(timeout=10) as client:
            r = await client.post(url, json={"chat_id": chat_id, "text": text,
                                             "disable_web_page_preview": True})
        return {"ok": r.status_code == 200, "status": r.status_code}
    except Exception as e:  # never propagate into the request
        logger.warning("telegram send failed: %s", e)
        return {"ok": False, "error": str(e)[:200]}


def _send_email_sync(to_addr: str, subject: str, body: str) -> Dict[str, Any]:
    if not settings.SMTP_HOST:
        return {"ok": False, "skipped": "smtp_not_configured"}
    msg = EmailMessage()
    msg["From"] = settings.SMTP_FROM
    msg["To"] = to_addr
    msg["Subject"] = subject
    msg.set_content(body)
    try:
        with smtplib.SMTP(settings.SMTP_HOST, settings.SMTP_PORT, timeout=15) as s:
            if settings.SMTP_STARTTLS:
                s.starttls(context=ssl.create_default_context())
            if settings.SMTP_USERNAME:
                s.login(settings.SMTP_USERNAME, settings.SMTP_PASSWORD or "")
            s.send_message(msg)
        return {"ok": True}
    except Exception as e:
        logger.warning("smtp send failed: %s", e)
        return {"ok": False, "error": str(e)[:200]}


async def send_email(to_addr: str, subject: str, body: str) -> Dict[str, Any]:
    import asyncio
    return await asyncio.to_thread(_send_email_sync, to_addr, subject, body)


async def send_webhook(url: str, payload: Dict[str, Any]) -> Dict[str, Any]:
    try:
        async with httpx.AsyncClient(timeout=10) as client:
            r = await client.post(url, json=payload)
        return {"ok": 200 <= r.status_code < 300, "status": r.status_code}
    except Exception as e:
        logger.warning("webhook send failed: %s", e)
        return {"ok": False, "error": str(e)[:200]}


async def _deliver(channel: NotificationChannel, subject: str, body: str) -> Dict[str, Any]:
    ctype = (channel.channel_type or "").upper()
    if ctype == ChannelType.TELEGRAM.value:
        return await send_telegram(channel.target, f"{subject}\n\n{body}")
    if ctype == ChannelType.EMAIL.value:
        return await send_email(channel.target, subject, body)
    if ctype == ChannelType.WEBHOOK.value:
        return await send_webhook(channel.target, {"subject": subject, "body": body})
    return {"ok": False, "error": f"unknown channel type {ctype}"}


def _subscribed(channel: NotificationChannel, event: str) -> bool:
    subs = {e.strip() for e in (channel.events or "*").split(",") if e.strip()}
    return "*" in subs or event in subs


async def dispatch_event(db: AsyncSession, organization_id: uuid.UUID, event: str,
                         subject: str, body: str) -> List[Dict[str, Any]]:
    """Fan an event out to an organization's active channels subscribed to it.

    Best-effort: individual delivery failures are captured, never raised.
    """
    rows = (await db.execute(
        select(NotificationChannel).where(
            NotificationChannel.organization_id == organization_id,
            NotificationChannel.is_active == True,  # noqa: E712
        )
    )).scalars().all()
    results: List[Dict[str, Any]] = []
    for ch in rows:
        if not _subscribed(ch, event):
            continue
        res = await _deliver(ch, subject, body)
        results.append({"channel_id": str(ch.id), "type": ch.channel_type, **res})
    return results


__all__ = ["send_telegram", "send_email", "send_webhook", "dispatch_event"]
