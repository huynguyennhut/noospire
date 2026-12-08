"""Organization-level assessment orchestration (daily scan + daily report).

A business owner turns on "daily assessment" once; every day at their chosen hour the
scheduler enqueues one scan per site using the engines enabled for that site, and when
those scans finish it generates a report per site and notifies the organization's
channels (Telegram / email / webhook) with a plain-language summary.

Safety: scans go through `enqueue_asset_scan`, which applies the same gates as a manual
scan (emergency stop, SSRF egress, active-scan ownership). Only adapter engines the owner
enabled run here; engines whose worker wiring is staged are never claimed as having run.
State lives in `Organization.settings["daily_assessment"]`:
    {"enabled": bool, "hour_utc": 0-23, "last_run_on": "YYYY-MM-DD",
     "last_run_scan_ids": [...], "last_report_on": "YYYY-MM-DD"}
"""
from __future__ import annotations

import logging
import uuid
from datetime import datetime, timedelta, timezone
from typing import Optional

from fastapi import HTTPException
from sqlalchemy import func, select

from backend.app.core.database import AsyncSessionLocal
from backend.app.models.asset import Asset
from backend.app.models.finding import NormalizedFinding
from backend.app.models.organization import Organization, OrgStatus
from backend.app.models.scan import Scan

log = logging.getLogger("sentinel.org_assessment")

SETTING_KEY = "daily_assessment"
# Adapter engines the scan worker can execute today (see core/dispatcher.py).
SCAN_ADAPTER_ENGINES = ("nuclei", "zap", "trivy")
ACTIVE_SCAN_STATES = ("PENDING", "QUEUED", "INITIALIZING", "RUNNING", "COMPLETING")
TERMINAL_SCAN_STATES = ("COMPLETED", "FAILED", "CANCELLED")
# A daily report waits for its scans, but never longer than this.
REPORT_WAIT_LIMIT = timedelta(hours=3)
OPEN_FINDING_STATES = ("NEW", "NEEDS_TRIAGE", "CONFIRMED", "ASSIGNED", "IN_PROGRESS", "REOPENED",
                       "FIXED_PENDING_RETEST")


def enabled_engines(asset: Asset) -> list[str]:
    """Engines the owner enabled for this asset (catalog defaults when never configured)."""
    policy = asset.assessment_policy or {}
    if isinstance(policy.get("engines"), list):
        return [str(e) for e in policy["engines"]]
    from backend.app.engines.catalog import ENGINE_CATALOG
    return [e.id for e in ENGINE_CATALOG if e.default_enabled and not e.requires_ownership]


def scan_engine_for(asset: Asset) -> Optional[str]:
    """The scan-worker engine string for this asset, or None when no runnable engine is on."""
    on = set(enabled_engines(asset))
    picked = [e for e in SCAN_ADAPTER_ENGINES if e in on]
    return ",".join(picked) if picked else None


def get_schedule(org: Organization) -> dict:
    cfg = dict((org.settings or {}).get(SETTING_KEY) or {})
    cfg.setdefault("enabled", False)
    cfg.setdefault("hour_utc", 1)  # 08:00 in Vietnam (UTC+7)
    return cfg


def _store(org: Organization, cfg: dict) -> None:
    # Reassign so the JSON column is marked dirty.
    org.settings = {**(org.settings or {}), SETTING_KEY: cfg}


async def run_asset_scan(db, asset: Asset, trigger: str = "manual") -> Scan:
    """Enqueue one scan for an asset with its enabled engines. Raises HTTPException(409/4xx)."""
    from backend.app.api.scans import enqueue_asset_scan
    from backend.app.core.inventory_reconciliation import execution_block_reasons
    from backend.app.schemas.common import ScanProfile

    blocks = await execution_block_reasons(db, [asset])
    if blocks:
        raise HTTPException(status_code=409, detail=f"{blocks[str(asset.id)]}: this site cannot be scanned.")

    engine = scan_engine_for(asset)
    if engine is None:
        raise HTTPException(status_code=409, detail="No scan engine is enabled for this site. "
                                                     "Turn on Nuclei or OWASP ZAP in its engine settings.")
    busy = (await db.execute(select(func.count()).select_from(Scan).where(
        Scan.asset_id == asset.id, Scan.status.in_(ACTIVE_SCAN_STATES)))).scalar() or 0
    if busy:
        raise HTTPException(status_code=409, detail="A scan for this site is already queued or running.")
    scan = await enqueue_asset_scan(db, asset, profile=ScanProfile.DAILY_SECURITY, engine=engine)
    log.info("scan %s enqueued for asset %s (engine=%s, trigger=%s)", scan.id, asset.id, engine, trigger)
    return scan


async def run_org_assessment(db, org_id: uuid.UUID, trigger: str = "manual") -> dict:
    """Enqueue a scan for every site of the organization. Never raises for a single site."""
    org = await db.get(Organization, org_id)
    if org is None:
        raise HTTPException(status_code=404, detail="Organization not found")
    if (org.status or "").upper() != OrgStatus.ACTIVE.value:
        raise HTTPException(status_code=403, detail="Organization is not active.")
    assets = (await db.execute(select(Asset).where(Asset.organization_id == org_id)
                               .order_by(Asset.created_at))).scalars().all()
    started, skipped = [], []
    for asset in assets:
        try:
            scan = await run_asset_scan(db, asset, trigger=trigger)
            started.append({"asset_id": str(asset.id), "asset": asset.name, "scan_id": str(scan.id),
                            "engine": scan.engine})
        except HTTPException as exc:
            skipped.append({"asset_id": str(asset.id), "asset": asset.name, "reason": str(exc.detail)})
        except Exception as exc:  # pragma: no cover - defensive
            log.exception("org assessment: asset %s failed", asset.id)
            skipped.append({"asset_id": str(asset.id), "asset": asset.name, "reason": type(exc).__name__})
    return {"organization_id": str(org_id), "trigger": trigger, "sites": len(assets),
            "started": started, "skipped": skipped}


async def open_severity_counts(db, org_id: uuid.UUID) -> dict:
    rows = await db.execute(
        select(NormalizedFinding.severity, func.count())
        .join(Asset, Asset.id == NormalizedFinding.asset_id)
        .where(Asset.organization_id == org_id, NormalizedFinding.status.in_(OPEN_FINDING_STATES))
        .group_by(NormalizedFinding.severity))
    counts = {"CRITICAL": 0, "HIGH": 0, "MEDIUM": 0, "LOW": 0, "INFO": 0}
    for sev, n in rows.all():
        counts[(sev or "INFO").upper()] = n
    return counts


async def _daily_report(db, org: Organization, cfg: dict) -> int:
    """Generate one report per site scanned today and notify the org once. Returns count."""
    from backend.app.core.notifications import dispatch_event
    from backend.app.reporting.generator import ReportGenerator

    scan_ids = [uuid.UUID(s) for s in cfg.get("last_run_scan_ids", [])]
    scans = (await db.execute(select(Scan).where(Scan.id.in_(scan_ids)))).scalars().all() if scan_ids else []
    made = 0
    for scan in scans:
        if scan.status != "COMPLETED":
            continue
        try:
            await ReportGenerator().generate(db=db, title=None, report_type="executive",
                                             asset_id=scan.asset_id, scan_id=scan.id,
                                             batch_id=None, formats=["html", "json"],
                                             created_by="daily-assessment")
            made += 1
        except Exception:
            log.exception("daily report failed for scan %s", scan.id)
    counts = await open_severity_counts(db, org.id)
    failed = sum(1 for s in scans if s.status in ("FAILED", "CANCELLED"))
    body = (f"Sites scanned: {len(scans) - failed}/{len(scans)} · Reports: {made}\n"
            f"Open findings — critical {counts['CRITICAL']}, high {counts['HIGH']}, "
            f"medium {counts['MEDIUM']}, low {counts['LOW']}.")
    if failed:
        body += f"\n{failed} scan(s) did not finish; they will run again tomorrow."
    try:
        await dispatch_event(db, org.id, "report.ready", f"Daily security report — {org.name}", body)
    except Exception:
        log.exception("daily report notification failed for org %s", org.id)
    return made


async def tick_daily(now: Optional[datetime] = None) -> dict:
    """Scheduler hook: start due daily runs and send reports for finished ones."""
    now = now or datetime.now(timezone.utc)
    today = now.date().isoformat()
    out = {"runs": 0, "reports": 0}
    async with AsyncSessionLocal() as db:
        orgs = (await db.execute(select(Organization).where(
            Organization.status == OrgStatus.ACTIVE.value))).scalars().all()
        for org in orgs:
            cfg = get_schedule(org)
            if not cfg.get("enabled"):
                continue
            try:
                if cfg.get("last_run_on") != today and now.hour >= int(cfg.get("hour_utc", 1)):
                    result = await run_org_assessment(db, org.id, trigger="daily")
                    cfg.update(last_run_on=today, last_run_at=now.isoformat(),
                               last_run_scan_ids=[s["scan_id"] for s in result["started"]])
                    _store(org, cfg)
                    await db.commit()
                    out["runs"] += 1
                    continue
                if cfg.get("last_run_on") == today and cfg.get("last_report_on") != today:
                    ids = [uuid.UUID(s) for s in cfg.get("last_run_scan_ids", [])]
                    pending = (await db.execute(select(func.count()).select_from(Scan).where(
                        Scan.id.in_(ids), Scan.status.in_(ACTIVE_SCAN_STATES)))).scalar() if ids else 0
                    started_at = datetime.fromisoformat(cfg.get("last_run_at") or now.isoformat())
                    if pending and now - started_at < REPORT_WAIT_LIMIT:
                        continue
                    await _daily_report(db, org, cfg)
                    cfg.update(last_report_on=today)
                    _store(org, cfg)
                    await db.commit()
                    out["reports"] += 1
            except Exception:
                await db.rollback()
                log.exception("daily assessment tick failed for org %s", org.id)
    return out
