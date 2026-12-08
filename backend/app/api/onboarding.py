"""All-in-one onboarding (Phase 6): paste a URL, discover the related surface, confirm,
and deploy.

Flow for a non-technical business owner:
  1. POST /onboarding/discover {url}  -> same-origin, bounded, SSRF-guarded crawl that
     returns the discovered pages / APIs / forms for review (nothing is persisted).
  2. POST /onboarding/confirm {url, name, selected_urls}  -> registers the asset for the
     caller's organization, records the confirmed endpoints and enables default engines.

Safety: the root URL is vetted through SSRFProtector (cloud-metadata and, unless explicitly
allowed, private/loopback targets are rejected); the crawl stays strictly same-origin, is
page/time bounded and does not follow redirects (no 3xx SSRF escape).
"""

from __future__ import annotations

import uuid
from typing import Any, List, Optional
from urllib.parse import urlparse

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from backend.app.api.deps import AccessScope, get_scope
from backend.app.core.config import settings
from backend.app.core.database import get_db
from backend.app.core.ssrf import SSRFProtector, SSRFValidationError
from backend.app.engines.catalog import ENGINE_CATALOG, ENGINES_BY_ID
from backend.app.models.asset import Asset
from backend.app.models.base import AdminAuditLog
from backend.app.models.organization import DEFAULT_ORG_ID
from backend.app.scanners.crawler import AsyncBFSCrawler, CrawlResult

router = APIRouter(prefix="/onboarding", tags=["Onboarding"])

# Default engines enabled on a freshly onboarded asset: passive + discovery only.
# Active engines (e.g. sqlmap) stay off until ownership is verified and opted in.
DEFAULT_ONBOARD_ENGINES = [e.id for e in ENGINE_CATALOG
                           if e.default_enabled and not e.requires_ownership]
MAX_DISCOVER_PAGES = 40


# --------------------------------------------------------------------------- helpers
def _vet_url(url: str) -> str:
    """Validate + SSRF-guard a user-supplied URL. Returns the hostname or raises 422."""
    try:
        hostname, _ = SSRFProtector.validate_target(url, allow_private=settings.SSRF_ALLOW_PRIVATE_TARGETS)
        return hostname
    except SSRFValidationError as exc:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                            detail=f"URL rejected: {exc}") from exc


async def crawl_site(url: str, max_pages: int) -> CrawlResult:
    """Run a bounded, same-origin, non-redirecting crawl. Isolated for testability."""
    crawler = AsyncBFSCrawler(max_depth=2, max_pages=max(1, min(max_pages, MAX_DISCOVER_PAGES)),
                              follow_redirects=False)
    return await crawler.crawl(url)


def classify_endpoint(url: str, content_type: str = "") -> str:
    """Bucket a discovered URL so the owner can reason about it: api | form | admin |
    auth | static | page."""
    path = (urlparse(url).path or "/").lower()
    ct = (content_type or "").lower()
    if any(seg in path for seg in ("/api/", "/graphql", "/rest/", "/v1/", "/v2/", "/oauth")) \
            or path.endswith(".json") or "application/json" in ct:
        return "api"
    if any(seg in path for seg in ("/admin", "/wp-admin", "/dashboard", "/manage")):
        return "admin"
    if any(seg in path for seg in ("/login", "/signin", "/signup", "/register", "/auth", "/account")):
        return "auth"
    if any(path.endswith(ext) for ext in (".css", ".js", ".png", ".jpg", ".svg", ".ico", ".woff", ".woff2")):
        return "static"
    return "page"


def _require_deployer(scope: AccessScope) -> None:
    if not (scope.platform_admin or scope.org_role_admin):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN,
                            detail="Organization administrator role required to onboard infrastructure")
    if not (scope.platform_admin or scope.org_active):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN,
                            detail="Organization is pending approval or suspended; onboarding is disabled.")


# --------------------------------------------------------------------------- schemas
class DiscoverRequest(BaseModel):
    url: str = Field(..., max_length=2048)
    max_pages: int = Field(default=25, ge=1, le=MAX_DISCOVER_PAGES)


class DiscoveredItem(BaseModel):
    url: str
    status: int
    type: str
    title: Optional[str] = None


class DiscoverResponse(BaseModel):
    root_url: str
    target_domain: str
    pages_visited: int
    stopped_reason: str
    counts: dict
    endpoints: List[DiscoveredItem]
    suggested_engines: List[str]


class ConfirmRequest(BaseModel):
    url: str = Field(..., max_length=2048)
    name: str = Field(..., min_length=1, max_length=255)
    selected_urls: List[str] = Field(default_factory=list)
    engines: Optional[List[str]] = None


# --------------------------------------------------------------------------- endpoints
@router.post("/discover", response_model=DiscoverResponse)
async def discover(
    payload: DiscoverRequest,
    scope: AccessScope = Depends(get_scope),
) -> Any:
    """Crawl the pasted URL's same-origin surface and return it for the owner to confirm."""
    _require_deployer(scope)
    parsed = urlparse(payload.url.strip())
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                            detail="Provide an absolute http(s) URL")
    _vet_url(payload.url.strip())
    result = await crawl_site(payload.url.strip(), payload.max_pages)

    items: List[DiscoveredItem] = []
    counts: dict = {}
    seen = set()
    for ep in result.endpoints:
        if ep.url in seen:
            continue
        seen.add(ep.url)
        kind = classify_endpoint(ep.url, ep.content_type)
        counts[kind] = counts.get(kind, 0) + 1
        items.append(DiscoveredItem(url=ep.url, status=ep.status_code, type=kind, title=ep.title))
    # Also surface discovered-but-not-yet-fetched URLs (links) as pages for confirmation.
    for u in result.discovered_urls:
        if u not in seen:
            seen.add(u)
            kind = classify_endpoint(u)
            counts[kind] = counts.get(kind, 0) + 1
            items.append(DiscoveredItem(url=u, status=0, type=kind, title=None))

    return DiscoverResponse(
        root_url=result.root_url, target_domain=result.target_domain,
        pages_visited=result.total_pages_visited, stopped_reason=result.stopped_reason,
        counts=counts, endpoints=items, suggested_engines=DEFAULT_ONBOARD_ENGINES,
    )


@router.post("/confirm", status_code=status.HTTP_201_CREATED)
async def confirm(
    payload: ConfirmRequest,
    scope: AccessScope = Depends(get_scope),
    db: AsyncSession = Depends(get_db),
) -> Any:
    """Register the asset for the caller's organization with the confirmed endpoints."""
    _require_deployer(scope)
    root = payload.url.strip()
    parsed = urlparse(root)
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        raise HTTPException(status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                            detail="Provide an absolute http(s) URL")
    _vet_url(root)

    # Confirmed endpoints must stay same-origin as the root (no scope expansion).
    root_origin = (parsed.scheme, parsed.hostname, parsed.port)
    clean_endpoints: List[str] = []
    for u in payload.selected_urls:
        p = urlparse(u.strip())
        if (p.scheme, p.hostname, p.port) != root_origin:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST,
                                detail=f"Endpoint '{u}' is not same-origin as the asset root")
        clean_endpoints.append(u.strip())

    engines = payload.engines if payload.engines is not None else list(DEFAULT_ONBOARD_ENGINES)
    unknown = [e for e in engines if e not in ENGINES_BY_ID]
    if unknown:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST,
                            detail=f"Unknown engine(s): {', '.join(unknown)}")
    # Active engines cannot be enabled here (asset is freshly created, unverified).
    active = [e for e in engines if ENGINES_BY_ID[e].requires_ownership]
    if active:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=(f"Active engine(s) {', '.join(active)} require verified ownership; enable "
                    f"them from the asset's engine settings after verification."))

    org_id = scope.organization_id or DEFAULT_ORG_ID
    dup = await db.execute(select(Asset).where(Asset.target_locator == root, Asset.organization_id == org_id))
    if dup.scalars().first():
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST,
                            detail="Target locator already registered in inventory")

    asset = Asset(
        organization_id=org_id, name=payload.name.strip(), target_locator=root,
        assessment_policy={"engines": engines,
                           "onboarding": {"root": root, "endpoints": clean_endpoints}},
    )
    db.add(asset)
    await db.flush()
    db.add(AdminAuditLog(user_id=str(scope.user.id), username=scope.user.username,
                         action="ONBOARD_CONFIRM",
                         details=f"org={org_id} asset={asset.id} endpoints={len(clean_endpoints)}",
                         ip_address="local"))
    await db.commit()
    await db.refresh(asset)
    return {"asset_id": str(asset.id), "name": asset.name, "target_locator": asset.target_locator,
            "organization_id": str(org_id), "endpoints_added": len(clean_endpoints),
            "engines": engines, "verification_status": asset.verification_status,
            "next": "Verify ownership, then run a scan or enable active engines."}


__all__ = ["router"]
