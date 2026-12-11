from backend.app.models.base import Base, GUID, TimestampMixin, User, UTCDateTime
from backend.app.models.organization import Organization, OrganizationMembership
from backend.app.models.api_key import ApiKey
from backend.app.models.notification import NotificationChannel
from backend.app.models.ai_assessment import AiAssessment
from backend.app.models.asset import Asset
from backend.app.models.finding import NormalizedFinding
from backend.app.models.scan import Scan, ScanLog, ScanBatch, EngineExecution
from backend.app.models.event import ScanEvent, sanitize_event_details
from backend.app.models.intelligence import VulnerabilityIntelligence, VulnerabilityAlias
from backend.app.models.rule import DetectionRule
from backend.app.models.baseline import BaselineException
from backend.app.models.schedule import DailySchedule
from backend.app.models.alert import SecurityAlert
from backend.app.models.synthetic_identity import SyntheticIdentity
from backend.app.models.report_job import ReportJob, ReportJobStatus, create_report_job, get_report_job, update_report_job_progress, list_report_jobs


def __getattr__(name: str):
    if name == "Report":
        from backend.app.reporting.generator import Report
        return Report
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")


__all__ = [
    "Base",
    "GUID",
    "TimestampMixin",
    "UTCDateTime",
    "User",
    "Organization",
    "OrganizationMembership",
    "ApiKey",
    "NotificationChannel",
    "AiAssessment",
    "Asset",
    "NormalizedFinding",
    "Scan",
    "ScanBatch",
    "ScanLog",
    "EngineExecution",
    "ScanEvent",
    "sanitize_event_details",
    "VulnerabilityIntelligence",
    "VulnerabilityAlias",
    "DetectionRule",
    "BaselineException",
    "DailySchedule",
    "SecurityAlert",
    "SyntheticIdentity",
    "Report",
    "ReportJob",
    "ReportJobStatus",
    "create_report_job",
    "get_report_job",
    "update_report_job_progress",
    "list_report_jobs",
]
