"""Organization (tenant) model for hybrid multi-tenant SaaS.

The platform supports two deployment shapes from one codebase:

- Self-hosted single-tenant (SENTINEL_MULTI_TENANT=false, default): every asset
  belongs to a single default organization and authorization keeps using the
  legacy sole-owner + UserAssetGrant behavior. Nothing changes operationally.
- Hosted multi-tenant (SENTINEL_MULTI_TENANT=true): many customer organizations
  share one instance. A user's data access is bounded to the organization(s)
  they are a member of. The `Asset` row is the tenant root; because scans,
  findings, reports and scopes all hang off `asset_id`, isolating assets by
  organization cascades isolation to the whole data graph.
"""

import uuid
from enum import Enum
from typing import Optional

from sqlalchemy import Boolean, JSON, String, Text, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column

from backend.app.models.base import Base, GUID, TimestampMixin, UTCDateTime
from datetime import datetime

# Stable identity for the backfilled default organization (self-host / existing data).
DEFAULT_ORG_ID = uuid.UUID("00000000-0000-0000-0000-0000000000a0")
DEFAULT_ORG_SLUG = "default"


class OrgStatus(str, Enum):
    PENDING_APPROVAL = "PENDING_APPROVAL"
    ACTIVE = "ACTIVE"
    REJECTED = "REJECTED"
    SUSPENDED = "SUSPENDED"


class Organization(Base, TimestampMixin):
    """A tenant: the isolation boundary for assets and everything derived from them."""

    __tablename__ = "organizations"

    id: Mapped[uuid.UUID] = mapped_column(GUID(), primary_key=True, default=uuid.uuid4)
    name: Mapped[str] = mapped_column(String(255), nullable=False)
    slug: Mapped[str] = mapped_column(String(128), unique=True, index=True, nullable=False)
    # Billing/plan tier hook (Stripe wiring is a later phase). "free" | "pro" | "enterprise".
    plan: Mapped[str] = mapped_column(String(32), default="free", nullable=False)
    is_active: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    # Onboarding/approval lifecycle. Self-serve signup starts PENDING_APPROVAL; a
    # platform admin approves before the organization may deploy infrastructure.
    status: Mapped[str] = mapped_column(
        String(32), default=OrgStatus.ACTIVE.value, nullable=False, index=True
    )
    # Business profile captured at signup (company name, website, size, contact...).
    profile: Mapped[dict] = mapped_column(JSON, default=dict, nullable=False)
    reviewed_by: Mapped[Optional[str]] = mapped_column(String(128), nullable=True)
    reviewed_at: Mapped[Optional[datetime]] = mapped_column(UTCDateTime, nullable=True)
    review_note: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    settings: Mapped[dict] = mapped_column(JSON, default=dict, nullable=False)


class OrganizationMembership(Base, TimestampMixin):
    """Links a user to an organization with an organization-scoped role."""

    __tablename__ = "organization_memberships"
    __table_args__ = (
        UniqueConstraint("organization_id", "user_id", name="uq_org_member"),
    )

    id: Mapped[uuid.UUID] = mapped_column(GUID(), primary_key=True, default=uuid.uuid4)
    organization_id: Mapped[uuid.UUID] = mapped_column(GUID(), index=True, nullable=False)
    user_id: Mapped[uuid.UUID] = mapped_column(GUID(), index=True, nullable=False)
    # Organization-scoped role (reuses UserRole values): OWNER/ADMIN manage the org
    # and see all of its assets; OPERATOR/VIEWER get explicit UserAssetGrant access.
    role: Mapped[str] = mapped_column(String(64), default="OWNER", nullable=False)


__all__ = ["Organization", "OrganizationMembership", "OrgStatus",
           "DEFAULT_ORG_ID", "DEFAULT_ORG_SLUG"]
