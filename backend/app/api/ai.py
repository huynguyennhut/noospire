"""AI assistant assessor endpoints (Phase 5).

Runs an advisory AI risk assessment over an asset's verified findings and stores the
result. Organization isolation is enforced through the single `AccessScope` seam
(`get_scope` + `scope.require`), exactly like every other tenant endpoint. The
assessor is read-only with respect to findings and records an explicit COVERAGE_GAP
when no provider key is configured — never a fabricated PASS.
"""

import uuid
from typing import Any, List, Optional

from fastapi import APIRouter, Depends, HTTPException, Query, status
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from backend.app.api.deps import AccessScope, get_scope
from backend.app.core.ai_assistant import assess, build_findings_payload, resolve_key
from backend.app.core.database import get_db
from backend.app.models.ai_assessment import AiAssessment
from backend.app.models.asset import Asset
from backend.app.models.finding import NormalizedFinding
from backend.app.models.organization import Organization

router = APIRouter(prefix="/ai", tags=["AI Assistant"])


async def _resolve_org_settings(db: AsyncSession, scope: AccessScope, asset: Asset) -> Optional[dict]:
    org_id = scope.organization_id or asset.organization_id
    if org_id is None:
        return None
    return (await db.execute(
        select(Organization.settings).where(Organization.id == org_id)
    )).scalar()


@router.post("/assets/{asset_id}/assess", status_code=status.HTTP_201_CREATED)
async def assess_asset(
    asset_id: uuid.UUID,
    scan_id: Optional[uuid.UUID] = Query(default=None, description="Optional scan to scope findings"),
    scope: AccessScope = Depends(get_scope),
    db: AsyncSession = Depends(get_db),
) -> Any:
    """Run an AI risk assessment over the asset's open findings and store the result."""
    scope.require(asset_id, "READ")
    if not (scope.platform_admin or scope.org_active):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN,
                            detail="Organization is pending approval or suspended.")
    asset = await db.get(Asset, asset_id)
    if asset is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Not found")

    stmt = select(NormalizedFinding).where(NormalizedFinding.asset_id == asset_id)
    if scan_id is not None:
        stmt = stmt.where(NormalizedFinding.scan_id == scan_id)
    findings = (await db.execute(stmt.order_by(NormalizedFinding.severity))).scalars().all()

    org_settings = await _resolve_org_settings(db, scope, asset)
    api_key, key_source = resolve_key(org_settings)
    payload = build_findings_payload(list(findings), f"{asset.name} ({asset.target_locator})")

    out = await assess(api_key, key_source, payload)
    record = AiAssessment(
        organization_id=scope.organization_id or asset.organization_id,
        asset_id=asset_id,
        scan_id=scan_id,
        provider=out["provider"],
        model=out["model"],
        key_source=out["key_source"],
        status=out["status"],
        findings_analyzed=len(findings),
        risk_rating=out.get("risk_rating"),
        summary=out.get("summary") or "",
        result=out.get("result") or {},
        usage=out.get("usage") or {},
        error=out.get("error"),
        created_by=scope.user.username,
    )
    db.add(record)
    await db.commit()
    await db.refresh(record)
    return record.to_dict()


@router.get("/assets/{asset_id}/assessments", response_model=List[dict])
async def list_assessments(
    asset_id: uuid.UUID,
    scope: AccessScope = Depends(get_scope),
    db: AsyncSession = Depends(get_db),
) -> Any:
    """List stored AI assessments for an asset (most recent first)."""
    scope.require(asset_id, "READ")
    rows = (await db.execute(
        select(AiAssessment).where(AiAssessment.asset_id == asset_id)
        .order_by(AiAssessment.created_at.desc())
    )).scalars().all()
    return [r.to_dict() for r in rows]


@router.get("/assessments/{assessment_id}", response_model=dict)
async def get_assessment(
    assessment_id: uuid.UUID,
    scope: AccessScope = Depends(get_scope),
    db: AsyncSession = Depends(get_db),
) -> Any:
    """Retrieve a single AI assessment, enforcing asset-level scope."""
    rec = await db.get(AiAssessment, assessment_id)
    if rec is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Not found")
    scope.require(rec.asset_id, "READ")
    return rec.to_dict()


__all__ = ["router"]
