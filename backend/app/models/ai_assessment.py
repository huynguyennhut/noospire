"""AI assistant assessment record (Phase 5).

An `AiAssessment` is the stored result of running the AI assessor over an asset's
verified findings (and surface context). It is an advisory layer on top of
deterministic engine findings — it never creates or mutates findings, and when no
provider key is available the assessment is recorded as a COVERAGE_GAP, never a
fabricated PASS. Like every tenant object it hangs off `asset_id` (and carries
`organization_id`) so organization isolation applies automatically.
"""

import uuid
from enum import Enum
from typing import Optional

from sqlalchemy import ForeignKey, Integer, JSON, String, Text
from sqlalchemy.orm import Mapped, mapped_column

from backend.app.models.base import Base, GUID, TimestampMixin


class AiAssessmentStatus(str, Enum):
    COMPLETED = "COMPLETED"          # provider returned an analysis
    COVERAGE_GAP = "COVERAGE_GAP"    # no key/provider available — explicitly not a PASS
    ERROR = "ERROR"                  # provider call failed


class AiAssessment(Base, TimestampMixin):
    __tablename__ = "ai_assessments"

    id: Mapped[uuid.UUID] = mapped_column(GUID(), primary_key=True, default=uuid.uuid4)
    organization_id: Mapped[Optional[uuid.UUID]] = mapped_column(GUID(), index=True, nullable=True)
    asset_id: Mapped[uuid.UUID] = mapped_column(
        GUID(), ForeignKey("assets.id", ondelete="CASCADE"), nullable=False, index=True
    )
    scan_id: Mapped[Optional[uuid.UUID]] = mapped_column(GUID(), nullable=True, index=True)

    provider: Mapped[str] = mapped_column(String(32), default="anthropic", nullable=False)
    model: Mapped[str] = mapped_column(String(64), nullable=False)
    # Whether the platform key or a tenant bring-your-own key was used ("platform" | "org").
    key_source: Mapped[str] = mapped_column(String(16), default="platform", nullable=False)
    status: Mapped[str] = mapped_column(
        String(32), default=AiAssessmentStatus.COMPLETED.value, nullable=False, index=True
    )

    findings_analyzed: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    risk_rating: Mapped[Optional[str]] = mapped_column(String(32), nullable=True)
    summary: Mapped[str] = mapped_column(Text, default="", nullable=False)
    # Structured analysis: {risk_rating, key_risks[], recommendations[], raw_text}.
    result: Mapped[dict] = mapped_column(JSON, default=dict, nullable=False)
    usage: Mapped[dict] = mapped_column(JSON, default=dict, nullable=False)
    error: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
    created_by: Mapped[Optional[str]] = mapped_column(String(128), nullable=True)

    def to_dict(self) -> dict:
        return {
            "id": str(self.id),
            "organization_id": str(self.organization_id) if self.organization_id else None,
            "asset_id": str(self.asset_id),
            "scan_id": str(self.scan_id) if self.scan_id else None,
            "provider": self.provider,
            "model": self.model,
            "key_source": self.key_source,
            "status": self.status,
            "findings_analyzed": self.findings_analyzed,
            "risk_rating": self.risk_rating,
            "summary": self.summary,
            "result": self.result or {},
            "usage": self.usage or {},
            "error": self.error,
            "created_by": self.created_by,
            "created_at": self.created_at.isoformat() if self.created_at else None,
        }


__all__ = ["AiAssessment", "AiAssessmentStatus"]
