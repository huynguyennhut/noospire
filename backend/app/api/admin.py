"""Platform control-plane (admin.noospire): manage organizations across the estate.

Restricted to the platform super-admin (the instance sole owner). This is the
operator surface for onboarding review: approve / reject / suspend organizations and
inspect their activity. Organization-scoped administration lives in `orgs.py`.
"""

import uuid
from datetime import datetime, timezone
from typing import Any, List, Optional

from fastapi import APIRouter, Depends, HTTPException, Query, status
from pydantic import BaseModel, Field
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from backend.app.api.deps import require_owner
from backend.app.core.database import get_db
from backend.app.models.asset import Asset
from backend.app.models.base import AdminAuditLog
from backend.app.models.finding import NormalizedFinding
from backend.app.models.organization import Organization, OrganizationMembership, OrgStatus
from backend.app.models.scan import Scan
from backend.app.models.user import User

router = APIRouter(prefix="/admin", tags=["Platform Admin"])

_TRANSITIONS = {
    "approve": OrgStatus.ACTIVE.value,
    "reject": OrgStatus.REJECTED.value,
    "suspend": OrgStatus.SUSPENDED.value,
    "reactivate": OrgStatus.ACTIVE.value,
}


class ReviewRequest(BaseModel):
    note: Optional[str] = Field(default=None, max_length=1024)


class OrgAdminView(BaseModel):
    id: str
    name: str
    slug: str
    status: str
    plan: str
    profile: dict
    members: int
    assets: int
    reviewed_by: Optional[str] = None
    reviewed_at: Optional[str] = None
    review_note: Optional[str] = None
    created_at: Optional[str] = None


async def _org_view(db: AsyncSession, org: Organization) -> OrgAdminView:
    members = (await db.execute(
        select(func.count()).select_from(OrganizationMembership)
        .where(OrganizationMembership.organization_id == org.id))).scalar() or 0
    assets = (await db.execute(
        select(func.count()).select_from(Asset)
        .where(Asset.organization_id == org.id))).scalar() or 0
    return OrgAdminView(
        id=str(org.id), name=org.name, slug=org.slug, status=org.status, plan=org.plan,
        profile=org.profile or {}, members=members, assets=assets,
        reviewed_by=org.reviewed_by,
        reviewed_at=org.reviewed_at.isoformat() if org.reviewed_at else None,
        review_note=org.review_note,
        created_at=org.created_at.isoformat() if org.created_at else None,
    )


@router.get("/overview")
async def platform_overview(
    current_user: User = Depends(require_owner),
    db: AsyncSession = Depends(get_db),
) -> Any:
    """Estate-wide counts for the platform operator."""
    by_status = {s.value: 0 for s in OrgStatus}
    rows = await db.execute(select(Organization.status, func.count()).group_by(Organization.status))
    for st, n in rows.all():
        by_status[(st or "").upper()] = n
    totals = {
        "organizations": (await db.execute(select(func.count()).select_from(Organization))).scalar() or 0,
        "assets": (await db.execute(select(func.count()).select_from(Asset))).scalar() or 0,
        "scans": (await db.execute(select(func.count()).select_from(Scan))).scalar() or 0,
        "findings": (await db.execute(select(func.count()).select_from(NormalizedFinding))).scalar() or 0,
        "users": (await db.execute(select(func.count()).select_from(User))).scalar() or 0,
    }
    return {"organizations_by_status": by_status, "totals": totals,
            "pending_approval": by_status.get(OrgStatus.PENDING_APPROVAL.value, 0)}


@router.get("/orgs", response_model=List[OrgAdminView])
async def list_orgs(
    org_status: Optional[str] = Query(default=None, alias="status"),
    current_user: User = Depends(require_owner),
    db: AsyncSession = Depends(get_db),
) -> Any:
    """List organizations, optionally filtered by status (e.g. PENDING_APPROVAL)."""
    stmt = select(Organization).order_by(Organization.created_at.desc())
    if org_status:
        stmt = stmt.where(Organization.status == org_status.strip().upper())
    orgs = (await db.execute(stmt)).scalars().all()
    return [await _org_view(db, o) for o in orgs]


@router.get("/orgs/{org_id}", response_model=OrgAdminView)
async def get_org(
    org_id: uuid.UUID,
    current_user: User = Depends(require_owner),
    db: AsyncSession = Depends(get_db),
) -> Any:
    org = await db.get(Organization, org_id)
    if org is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Organization not found")
    return await _org_view(db, org)


@router.post("/orgs/{org_id}/{action}", response_model=OrgAdminView)
async def review_org(
    org_id: uuid.UUID,
    action: str,
    payload: ReviewRequest = ReviewRequest(),
    current_user: User = Depends(require_owner),
    db: AsyncSession = Depends(get_db),
) -> Any:
    """Approve / reject / suspend / reactivate an organization."""
    new_status = _TRANSITIONS.get(action.lower())
    if new_status is None:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST,
                            detail=f"Unknown action. Use one of: {', '.join(_TRANSITIONS)}")
    org = await db.get(Organization, org_id)
    if org is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Organization not found")
    org.status = new_status
    org.reviewed_by = current_user.username
    org.reviewed_at = datetime.now(timezone.utc)
    org.review_note = payload.note
    db.add(AdminAuditLog(
        user_id=str(current_user.id), username=current_user.username,
        action=f"ORG_{action.upper()}", details=f"org={org_id} -> {new_status}; note={payload.note or ''}"[:1024],
        ip_address="local",
    ))
    await db.commit()
    await db.refresh(org)
    return await _org_view(db, org)


@router.get("/orgs/{org_id}/activity")
async def org_activity(
    org_id: uuid.UUID,
    limit: int = Query(default=25, ge=1, le=200),
    current_user: User = Depends(require_owner),
    db: AsyncSession = Depends(get_db),
) -> Any:
    """Recent scans and members for an organization (operator visibility)."""
    org = await db.get(Organization, org_id)
    if org is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Organization not found")
    scans = (await db.execute(
        select(Scan.id, Scan.engine, Scan.status, Scan.created_at, Scan.target_locator)
        .join(Asset, Asset.id == Scan.asset_id)
        .where(Asset.organization_id == org_id)
        .order_by(Scan.created_at.desc()).limit(limit)
    )).all()
    members = (await db.execute(
        select(User.username, User.email, OrganizationMembership.role)
        .join(OrganizationMembership, OrganizationMembership.user_id == User.id)
        .where(OrganizationMembership.organization_id == org_id)
    )).all()
    return {
        "organization": {"id": str(org.id), "name": org.name, "status": org.status},
        "members": [{"username": u, "email": e, "role": (r or "").upper()} for u, e, r in members],
        "recent_scans": [
            {"id": str(sid), "engine": eng, "status": st,
             "created_at": ca.isoformat() if ca else None, "target": tl}
            for sid, eng, st, ca, tl in scans
        ],
    }


__all__ = ["router"]
