"""Organization (tenant) management: list my orgs, create orgs, manage members.

Access is organization-scoped: a user sees only the organizations they belong to,
and only OWNER/ADMIN of an organization may create members within it. The instance
sole owner (platform super-admin) may list and administer any organization.
"""

import uuid
from typing import Any, List, Optional

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, Field
from sqlalchemy import or_, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from backend.app.api.auth import _slugify
from backend.app.api.deps import (
    _ORG_ADMIN_ROLES,
    AccessScope,
    get_current_active_user,
    get_scope,
    is_sole_owner,
)
from backend.app.core.config import settings
from backend.app.core.database import get_db
from backend.app.core.notifications import dispatch_event, _deliver
from backend.app.core.security import encrypt_secret, generate_api_key, get_password_hash
from backend.app.core.ai_assistant import ORG_KEY_SETTING, resolve_key
from backend.app.models.api_key import ApiKey, DEFAULT_API_KEY_SCOPES
from backend.app.models.notification import ChannelType, NotificationChannel
from backend.app.models.base import AdminAuditLog
from backend.app.models.organization import Organization, OrganizationMembership, OrgStatus
from backend.app.models.user import User, UserRole

router = APIRouter(prefix="/orgs", tags=["Organizations"])

ASSIGNABLE_MEMBER_ROLES = {
    UserRole.ADMIN.value,
    UserRole.OPERATOR.value,
    UserRole.SECURITY_LEAD.value,
    UserRole.DEVELOPER.value,
    UserRole.VIEWER.value,
}


class OrgResponse(BaseModel):
    id: str
    name: str
    slug: str
    plan: str
    is_active: bool
    status: str = OrgStatus.ACTIVE.value
    role: Optional[str] = None  # the caller's role in this org


class OrgCreateRequest(BaseModel):
    name: str = Field(..., min_length=2, max_length=255)


class MemberResponse(BaseModel):
    user_id: str
    username: str
    email: Optional[str] = None
    role: str


class MemberCreateRequest(BaseModel):
    username: str = Field(..., min_length=3, max_length=64)
    email: str = Field(..., max_length=256)
    password: str = Field(..., min_length=12, max_length=128)
    role: str = Field(default=UserRole.DEVELOPER.value)


async def _membership(db: AsyncSession, org_id: uuid.UUID, user_id: uuid.UUID) -> Optional[OrganizationMembership]:
    res = await db.execute(
        select(OrganizationMembership).where(
            OrganizationMembership.organization_id == org_id,
            OrganizationMembership.user_id == user_id,
        )
    )
    return res.scalars().first()


async def _require_org_admin(db: AsyncSession, user: User, org_id: uuid.UUID) -> None:
    """Allow the platform super-admin, or an OWNER/ADMIN member of this organization."""
    if is_sole_owner(user):
        return
    m = await _membership(db, org_id, user.id)
    if m is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Not found")
    if (m.role or "").upper() not in _ORG_ADMIN_ROLES:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN,
                            detail="Organization administrator role required")


@router.get("", response_model=List[OrgResponse])
async def list_my_orgs(
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db),
) -> Any:
    """Organizations the caller belongs to (all organizations for the platform owner)."""
    if is_sole_owner(current_user):
        rows = (await db.execute(select(Organization))).scalars().all()
        return [OrgResponse(id=str(o.id), name=o.name, slug=o.slug, plan=o.plan,
                            is_active=o.is_active, status=o.status, role="PLATFORM_ADMIN") for o in rows]
    res = await db.execute(
        select(Organization, OrganizationMembership.role)
        .join(OrganizationMembership, OrganizationMembership.organization_id == Organization.id)
        .where(OrganizationMembership.user_id == current_user.id)
    )
    return [OrgResponse(id=str(o.id), name=o.name, slug=o.slug, plan=o.plan,
                        is_active=o.is_active, status=o.status, role=(role or "").upper())
            for o, role in res.all()]


@router.post("", response_model=OrgResponse, status_code=status.HTTP_201_CREATED)
async def create_org(
    payload: OrgCreateRequest,
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db),
) -> Any:
    """Create a new organization (multi-tenant only) with the caller as OWNER."""
    if not settings.MULTI_TENANT:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Not Found")
    org = Organization(name=payload.name.strip(), slug=_slugify(payload.name),
                       status=OrgStatus.PENDING_APPROVAL.value)
    db.add(org)
    await db.flush()
    db.add(OrganizationMembership(organization_id=org.id, user_id=current_user.id,
                                  role=UserRole.OWNER.value))
    try:
        await db.commit()
    except IntegrityError:
        await db.rollback()
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="Organization already exists.")
    return OrgResponse(id=str(org.id), name=org.name, slug=org.slug, plan=org.plan,
                       is_active=org.is_active, status=org.status, role=UserRole.OWNER.value)


@router.get("/{org_id}/members", response_model=List[MemberResponse])
async def list_members(
    org_id: uuid.UUID,
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db),
) -> Any:
    await _require_org_admin(db, current_user, org_id)
    res = await db.execute(
        select(User, OrganizationMembership.role)
        .join(OrganizationMembership, OrganizationMembership.user_id == User.id)
        .where(OrganizationMembership.organization_id == org_id)
    )
    return [MemberResponse(user_id=str(u.id), username=u.username, email=u.email, role=(role or "").upper())
            for u, role in res.all()]


@router.post("/{org_id}/members", response_model=MemberResponse, status_code=status.HTTP_201_CREATED)
async def add_member(
    org_id: uuid.UUID,
    payload: MemberCreateRequest,
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db),
) -> Any:
    """Create a user and attach them to this organization with the given role."""
    await _require_org_admin(db, current_user, org_id)
    role = payload.role.strip().upper()
    if role not in ASSIGNABLE_MEMBER_ROLES:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST,
                            detail=f"Role must be one of: {', '.join(sorted(ASSIGNABLE_MEMBER_ROLES))}")
    username = payload.username.strip()
    email = payload.email.strip().lower()
    dup = await db.execute(select(User.id).where(or_(User.username == username, User.email == email)))
    if dup.first() is not None:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="Username or email already exists.")
    user = User(username=username, email=email, hashed_password=get_password_hash(payload.password),
                role=role, is_active=True, is_superuser=False)
    db.add(user)
    await db.flush()
    db.add(OrganizationMembership(organization_id=org_id, user_id=user.id, role=role))
    db.add(AdminAuditLog(user_id=str(current_user.id), username=current_user.username,
                         action="ORG_MEMBER_ADD", details=f"org={org_id} new_user={user.id} role={role}",
                         ip_address="local"))
    try:
        await db.commit()
    except IntegrityError:
        await db.rollback()
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail="Member already exists.")
    return MemberResponse(user_id=str(user.id), username=user.username, email=user.email, role=role)


class ApiKeyCreateRequest(BaseModel):
    name: str = Field(..., min_length=1, max_length=128)
    scopes: str = Field(default=DEFAULT_API_KEY_SCOPES, max_length=256)


class ApiKeyView(BaseModel):
    id: str
    name: str
    prefix: str
    scopes: str
    is_active: bool
    last_used_at: Optional[str] = None
    created_at: Optional[str] = None


class ApiKeyCreated(ApiKeyView):
    api_key: str  # the full secret, shown exactly once


@router.post("/{org_id}/api-keys", response_model=ApiKeyCreated, status_code=status.HTTP_201_CREATED)
async def create_api_key(
    org_id: uuid.UUID,
    payload: ApiKeyCreateRequest,
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db),
) -> Any:
    """Mint an organization API key. The full key is returned ONCE and never again."""
    await _require_org_admin(db, current_user, org_id)
    full, prefix, hashed = generate_api_key()
    key = ApiKey(organization_id=org_id, user_id=current_user.id, name=payload.name.strip(),
                 prefix=prefix, hashed_key=hashed, scopes=payload.scopes.strip() or DEFAULT_API_KEY_SCOPES,
                 created_by=current_user.username)
    db.add(key)
    db.add(AdminAuditLog(user_id=str(current_user.id), username=current_user.username,
                         action="API_KEY_CREATE", details=f"org={org_id} prefix={prefix}", ip_address="local"))
    await db.commit()
    await db.refresh(key)
    return ApiKeyCreated(id=str(key.id), name=key.name, prefix=key.prefix, scopes=key.scopes,
                         is_active=key.is_active, created_at=key.created_at.isoformat() if key.created_at else None,
                         api_key=full)


@router.get("/{org_id}/api-keys", response_model=List[ApiKeyView])
async def list_api_keys(
    org_id: uuid.UUID,
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db),
) -> Any:
    await _require_org_admin(db, current_user, org_id)
    rows = (await db.execute(
        select(ApiKey).where(ApiKey.organization_id == org_id).order_by(ApiKey.created_at.desc())
    )).scalars().all()
    return [ApiKeyView(id=str(k.id), name=k.name, prefix=k.prefix, scopes=k.scopes, is_active=k.is_active,
                       last_used_at=k.last_used_at.isoformat() if k.last_used_at else None,
                       created_at=k.created_at.isoformat() if k.created_at else None) for k in rows]


@router.delete("/{org_id}/api-keys/{key_id}", status_code=status.HTTP_200_OK)
async def revoke_api_key(
    org_id: uuid.UUID,
    key_id: uuid.UUID,
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db),
) -> Any:
    await _require_org_admin(db, current_user, org_id)
    key = await db.get(ApiKey, key_id)
    if key is None or key.organization_id != org_id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="API key not found")
    key.is_active = False
    db.add(AdminAuditLog(user_id=str(current_user.id), username=current_user.username,
                         action="API_KEY_REVOKE", details=f"org={org_id} prefix={key.prefix}", ip_address="local"))
    await db.commit()
    return {"message": "API key revoked", "id": str(key_id)}


class ChannelCreateRequest(BaseModel):
    channel_type: str = Field(..., description="TELEGRAM | EMAIL | WEBHOOK")
    target: str = Field(..., min_length=1, max_length=512, description="chat_id | email | webhook URL")
    name: str = Field(default="", max_length=128)
    events: str = Field(default="*", max_length=256)


class ChannelView(BaseModel):
    id: str
    channel_type: str
    target: str
    name: str
    events: str
    is_active: bool


@router.post("/{org_id}/notifications", response_model=ChannelView, status_code=status.HTTP_201_CREATED)
async def add_channel(
    org_id: uuid.UUID,
    payload: ChannelCreateRequest,
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db),
) -> Any:
    """Connect a notification channel (Telegram chat_id / email / webhook) to the org."""
    await _require_org_admin(db, current_user, org_id)
    ctype = payload.channel_type.strip().upper()
    if ctype not in {c.value for c in ChannelType}:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST,
                            detail=f"channel_type must be one of: {', '.join(c.value for c in ChannelType)}")
    ch = NotificationChannel(organization_id=org_id, channel_type=ctype, target=payload.target.strip(),
                             name=payload.name.strip(), events=payload.events.strip() or "*",
                             created_by=current_user.username)
    db.add(ch)
    await db.commit()
    await db.refresh(ch)
    return ChannelView(id=str(ch.id), channel_type=ch.channel_type, target=ch.target,
                       name=ch.name, events=ch.events, is_active=ch.is_active)


@router.get("/{org_id}/notifications", response_model=List[ChannelView])
async def list_channels(
    org_id: uuid.UUID,
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db),
) -> Any:
    await _require_org_admin(db, current_user, org_id)
    rows = (await db.execute(
        select(NotificationChannel).where(NotificationChannel.organization_id == org_id)
        .order_by(NotificationChannel.created_at.desc())
    )).scalars().all()
    return [ChannelView(id=str(c.id), channel_type=c.channel_type, target=c.target, name=c.name,
                        events=c.events, is_active=c.is_active) for c in rows]


@router.delete("/{org_id}/notifications/{channel_id}", status_code=status.HTTP_200_OK)
async def delete_channel(
    org_id: uuid.UUID,
    channel_id: uuid.UUID,
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db),
) -> Any:
    await _require_org_admin(db, current_user, org_id)
    ch = await db.get(NotificationChannel, channel_id)
    if ch is None or ch.organization_id != org_id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Channel not found")
    await db.delete(ch)
    await db.commit()
    return {"message": "Channel removed", "id": str(channel_id)}


@router.post("/{org_id}/notifications/{channel_id}/test")
async def test_channel(
    org_id: uuid.UUID,
    channel_id: uuid.UUID,
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db),
) -> Any:
    """Send a test message through a single channel and return the delivery result."""
    await _require_org_admin(db, current_user, org_id)
    ch = await db.get(NotificationChannel, channel_id)
    if ch is None or ch.organization_id != org_id:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Channel not found")
    result = await _deliver(ch, "Noospire test notification",
                            "This is a test message from your Noospire organization.")
    return {"channel_id": str(ch.id), "type": ch.channel_type, "result": result}


class AiKeyUpdateRequest(BaseModel):
    api_key: str = Field(..., min_length=8, max_length=512,
                         description="Provider API key (e.g. Anthropic). Stored encrypted; shown never again.")


class AiKeyStatus(BaseModel):
    configured: bool          # org has its own BYO key
    effective_source: str     # "org" | "platform" | "none" — what an assessment would actually use
    model: str                # the model assessments will run with


@router.put("/{org_id}/ai-key", response_model=AiKeyStatus)
async def set_ai_key(
    org_id: uuid.UUID,
    payload: AiKeyUpdateRequest,
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db),
) -> Any:
    """Store the organization's bring-your-own provider key, encrypted at rest.

    The key is encrypted with a key derived from SECRET_KEY and is never returned or logged.
    """
    await _require_org_admin(db, current_user, org_id)
    org = await db.get(Organization, org_id)
    if org is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Organization not found")
    enc = encrypt_secret(payload.api_key.strip())
    # Reassign (not in-place mutate) so SQLAlchemy persists the JSON column change.
    org.settings = {**(org.settings or {}), ORG_KEY_SETTING: enc}
    db.add(AdminAuditLog(user_id=str(current_user.id), username=current_user.username,
                         action="AI_KEY_SET", details=f"org={org_id}", ip_address="local"))
    await db.commit()
    key, source = resolve_key(org.settings)
    return AiKeyStatus(configured=True, effective_source=source, model=settings.AI_MODEL)


@router.get("/{org_id}/ai-key", response_model=AiKeyStatus)
async def get_ai_key_status(
    org_id: uuid.UUID,
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db),
) -> Any:
    """Report whether a BYO key is set and which key an assessment would use. Never returns the secret."""
    await _require_org_admin(db, current_user, org_id)
    org = await db.get(Organization, org_id)
    if org is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Organization not found")
    _, source = resolve_key(org.settings)
    return AiKeyStatus(configured=bool((org.settings or {}).get(ORG_KEY_SETTING)),
                       effective_source=source, model=settings.AI_MODEL)


@router.delete("/{org_id}/ai-key", response_model=AiKeyStatus)
async def delete_ai_key(
    org_id: uuid.UUID,
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db),
) -> Any:
    """Remove the organization's BYO key; assessments fall back to the platform key (if any)."""
    await _require_org_admin(db, current_user, org_id)
    org = await db.get(Organization, org_id)
    if org is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Organization not found")
    new_settings = {k: v for k, v in (org.settings or {}).items() if k != ORG_KEY_SETTING}
    org.settings = new_settings
    db.add(AdminAuditLog(user_id=str(current_user.id), username=current_user.username,
                         action="AI_KEY_DELETE", details=f"org={org_id}", ip_address="local"))
    await db.commit()
    _, source = resolve_key(org.settings)
    return AiKeyStatus(configured=False, effective_source=source, model=settings.AI_MODEL)


# ---------------------------------------------------------------------------
# Daily assessment (scan every site daily + send a daily report)
# ---------------------------------------------------------------------------

class DailyAssessmentUpdate(BaseModel):
    enabled: bool
    hour_utc: int = Field(default=1, ge=0, le=23, description="UTC hour to start (01 = 08:00 ICT)")


class DailyAssessmentView(BaseModel):
    enabled: bool
    hour_utc: int
    last_run_on: Optional[str] = None
    last_report_on: Optional[str] = None
    last_run_scans: int = 0


def _daily_view(org: Organization) -> DailyAssessmentView:
    from backend.app.core.org_assessment import get_schedule
    cfg = get_schedule(org)
    return DailyAssessmentView(enabled=bool(cfg["enabled"]), hour_utc=int(cfg["hour_utc"]),
                               last_run_on=cfg.get("last_run_on"), last_report_on=cfg.get("last_report_on"),
                               last_run_scans=len(cfg.get("last_run_scan_ids") or []))


@router.get("/{org_id}/daily-assessment", response_model=DailyAssessmentView)
async def get_daily_assessment(
    org_id: uuid.UUID,
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db),
) -> Any:
    if not is_sole_owner(current_user) and await _membership(db, org_id, current_user.id) is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Not found")
    org = await db.get(Organization, org_id)
    if org is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Not found")
    return _daily_view(org)


@router.put("/{org_id}/daily-assessment", response_model=DailyAssessmentView)
async def set_daily_assessment(
    org_id: uuid.UUID,
    payload: DailyAssessmentUpdate,
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db),
) -> Any:
    from backend.app.core.org_assessment import SETTING_KEY, get_schedule
    await _require_org_admin(db, current_user, org_id)
    org = await db.get(Organization, org_id)
    if org is None:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Not found")
    if payload.enabled and (org.status or "").upper() != OrgStatus.ACTIVE.value:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Organization pending approval.")
    cfg = get_schedule(org)
    cfg.update(enabled=payload.enabled, hour_utc=payload.hour_utc)
    org.settings = {**(org.settings or {}), SETTING_KEY: cfg}
    db.add(AdminAuditLog(user_id=str(current_user.id), username=current_user.username,
                         action="DAILY_ASSESSMENT_SET",
                         details=f"org={org_id} enabled={payload.enabled} hour_utc={payload.hour_utc}",
                         ip_address="local"))
    await db.commit()
    await db.refresh(org)
    return _daily_view(org)


@router.post("/{org_id}/assessments/run")
async def run_org_assessment_now(
    org_id: uuid.UUID,
    current_user: User = Depends(get_current_active_user),
    db: AsyncSession = Depends(get_db),
) -> Any:
    """Scan every site of the organization now, each with its enabled engines."""
    from backend.app.core.org_assessment import run_org_assessment
    await _require_org_admin(db, current_user, org_id)
    result = await run_org_assessment(db, org_id, trigger="manual")
    db.add(AdminAuditLog(user_id=str(current_user.id), username=current_user.username,
                         action="ORG_ASSESSMENT_RUN",
                         details=f"org={org_id} started={len(result['started'])} skipped={len(result['skipped'])}",
                         ip_address="local"))
    await db.commit()
    return result


__all__ = ["router"]
