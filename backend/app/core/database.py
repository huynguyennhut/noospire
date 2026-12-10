from typing import AsyncGenerator
from sqlalchemy import event, select, text
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

from backend.app.core.config import settings
from backend.app.core.security import get_password_hash
from backend.app.models.base import Base, User

# Configure engine arguments based on dialect
engine_kwargs = {"echo": False}
if settings.DATABASE_URL.startswith("sqlite"):
    engine_kwargs["connect_args"] = {
        "check_same_thread": False,
        "timeout": 30.0,
    }
else:
    engine_kwargs["pool_size"] = 10
    engine_kwargs["max_overflow"] = 20

engine = create_async_engine(settings.DATABASE_URL, **engine_kwargs)

if settings.DATABASE_URL.startswith("sqlite"):
    @event.listens_for(engine.sync_engine, "connect")
    def set_sqlite_pragma(dbapi_connection, connection_record):
        cursor = dbapi_connection.cursor()
        cursor.execute("PRAGMA journal_mode=WAL;")
        cursor.execute("PRAGMA busy_timeout=30000;")
        cursor.close()

AsyncSessionLocal = async_sessionmaker(
    bind=engine,
    class_=AsyncSession,
    expire_on_commit=False,
    autocommit=False,
    autoflush=False
)


async def get_db() -> AsyncGenerator[AsyncSession, None]:
    async with AsyncSessionLocal() as session:
        try:
            yield session
        finally:
            await session.close()


async def init_db() -> None:
    # Ensure all models are registered with Base metadata before creating tables
    import backend.app.models.user
    import backend.app.models.organization
    import backend.app.models.api_key
    import backend.app.models.notification
    import backend.app.models.ai_assessment
    import backend.app.models.proof
    import backend.app.models.scope
    import backend.app.models.asset
    import backend.app.models.scan
    import backend.app.models.finding
    import backend.app.models.baseline
    import backend.app.models.schedule
    import backend.app.models.alert
    import backend.app.models.synthetic_identity
    import backend.app.models.rule
    import backend.app.models.intelligence
    import backend.app.models.event
    import backend.app.models.defensive
    import backend.app.models.operations  # noqa: F401
    import backend.app.models.lifecycle  # noqa: F401
    import backend.app.models.checklist  # noqa: F401
    import backend.app.models.report_job  # noqa: F401
    import backend.app.reporting.generator
    from backend.app.core.empire_seeder import seed_empire_ecosystem
    from backend.app.core.checklist_seeder import seed_checklist_catalog

    async with engine.begin() as conn:
        if settings.DATABASE_URL.startswith("sqlite"):
            await conn.execute(text("PRAGMA journal_mode=WAL;"))
            await conn.execute(text("PRAGMA busy_timeout=30000;"))
        await conn.run_sync(Base.metadata.create_all)

        # Auto-migration for SQLite
        if settings.DATABASE_URL.startswith("sqlite"):
            capacity_columns = [r[1] for r in (await conn.execute(text("PRAGMA table_info(capacity_settings)"))).fetchall()]
            if capacity_columns and "emergency_stop_active" not in capacity_columns:
                await conn.execute(text("ALTER TABLE capacity_settings ADD COLUMN emergency_stop_active BOOLEAN NOT NULL DEFAULT 0"))

            # Multi-tenancy: assets gain an organization_id; backfill existing rows to a
            # default organization so single-tenant / self-host deployments keep working.
            try:
                asset_cols = [r[1] for r in (await conn.execute(text("PRAGMA table_info(assets)"))).fetchall()]
                if asset_cols and "organization_id" not in asset_cols:
                    await conn.execute(text("ALTER TABLE assets ADD COLUMN organization_id CHAR(36)"))
                if asset_cols:
                    from backend.app.models.organization import DEFAULT_ORG_ID, DEFAULT_ORG_SLUG
                    from datetime import datetime, timezone
                    now_iso = datetime.now(timezone.utc).isoformat()
                    # Onboarding/approval lifecycle columns on organizations.
                    org_cols = [r[1] for r in (await conn.execute(text("PRAGMA table_info(organizations)"))).fetchall()]
                    if org_cols:
                        if "status" not in org_cols:
                            await conn.execute(text("ALTER TABLE organizations ADD COLUMN status VARCHAR(32) NOT NULL DEFAULT 'ACTIVE'"))
                        if "profile" not in org_cols:
                            await conn.execute(text("ALTER TABLE organizations ADD COLUMN profile TEXT NOT NULL DEFAULT '{}'"))
                        if "reviewed_by" not in org_cols:
                            await conn.execute(text("ALTER TABLE organizations ADD COLUMN reviewed_by VARCHAR(128)"))
                        if "reviewed_at" not in org_cols:
                            await conn.execute(text("ALTER TABLE organizations ADD COLUMN reviewed_at TIMESTAMP"))
                        if "review_note" not in org_cols:
                            await conn.execute(text("ALTER TABLE organizations ADD COLUMN review_note TEXT"))
                    await conn.execute(
                        text(
                            "INSERT OR IGNORE INTO organizations "
                            "(id, name, slug, plan, is_active, status, profile, settings, created_at, updated_at) "
                            "VALUES (:id, :name, :slug, 'free', 1, 'ACTIVE', '{}', '{}', :now, :now)"
                        ),
                        {"id": str(DEFAULT_ORG_ID), "name": settings.DEFAULT_ORG_NAME,
                         "slug": DEFAULT_ORG_SLUG, "now": now_iso},
                    )
                    await conn.execute(
                        text("UPDATE assets SET organization_id = :oid WHERE organization_id IS NULL"),
                        {"oid": str(DEFAULT_ORG_ID)},
                    )
                    # Make the sole owner a member of the default org (if the owner row exists).
                    await conn.execute(
                        text(
                            "INSERT OR IGNORE INTO organization_memberships "
                            "(id, organization_id, user_id, role, created_at, updated_at) "
                            "SELECT lower(hex(randomblob(4)))||'-'||lower(hex(randomblob(2)))||'-4'||"
                            "substr(lower(hex(randomblob(2))),2)||'-a'||substr(lower(hex(randomblob(2))),2)||'-'||"
                            "lower(hex(randomblob(6))), :oid, id, 'OWNER', :now, :now "
                            "FROM users WHERE id = :owner_id"
                        ),
                        {"oid": str(DEFAULT_ORG_ID), "owner_id": settings.SOLE_OWNER_ACCOUNT_ID, "now": now_iso},
                    )
            except Exception:
                pass
            try:
                res = await conn.execute(text("PRAGMA table_info(scans)"))
                cols = [row[1] for row in res.fetchall()]
                if cols:
                    if "batch_id" not in cols:
                        await conn.execute(text("ALTER TABLE scans ADD COLUMN batch_id CHAR(36) REFERENCES scan_batches(id) ON DELETE SET NULL"))
                    if "leased_by" not in cols:
                        await conn.execute(text("ALTER TABLE scans ADD COLUMN leased_by VARCHAR(128)"))
                    if "leased_at" not in cols:
                        await conn.execute(text("ALTER TABLE scans ADD COLUMN leased_at TIMESTAMP"))
                    if "lease_expires_at" not in cols:
                        await conn.execute(text("ALTER TABLE scans ADD COLUMN lease_expires_at TIMESTAMP"))
                    if "heartbeat_at" not in cols:
                        await conn.execute(text("ALTER TABLE scans ADD COLUMN heartbeat_at TIMESTAMP"))
                    if "fencing_token" not in cols:
                        await conn.execute(text("ALTER TABLE scans ADD COLUMN fencing_token INTEGER DEFAULT 0"))
                    if "attempts" not in cols:
                        await conn.execute(text("ALTER TABLE scans ADD COLUMN attempts INTEGER DEFAULT 0"))
                    if "max_retries" not in cols:
                        await conn.execute(text("ALTER TABLE scans ADD COLUMN max_retries INTEGER DEFAULT 3"))
                    if "available_at" not in cols:
                        await conn.execute(text("ALTER TABLE scans ADD COLUMN available_at TIMESTAMP"))
                    if "cancelled_at" not in cols:
                        await conn.execute(text("ALTER TABLE scans ADD COLUMN cancelled_at TIMESTAMP"))
                    if "cancellation_reason" not in cols:
                        await conn.execute(text("ALTER TABLE scans ADD COLUMN cancellation_reason VARCHAR(256)"))
                    if "worker_pid" not in cols:
                        await conn.execute(text("ALTER TABLE scans ADD COLUMN worker_pid INTEGER"))
                    if "idempotency_key" not in cols:
                        await conn.execute(text("ALTER TABLE scans ADD COLUMN idempotency_key VARCHAR(128)"))
            except Exception:
                pass

            try:
                res = await conn.execute(text("PRAGMA table_info(scan_batches)"))
                batch_cols = [row[1] for row in res.fetchall()]
                if batch_cols:
                    if "schedule_id" not in batch_cols:
                        await conn.execute(text("ALTER TABLE scan_batches ADD COLUMN schedule_id CHAR(36) REFERENCES daily_schedules(id) ON DELETE SET NULL"))
                    if "is_followup" not in batch_cols:
                        await conn.execute(text("ALTER TABLE scan_batches ADD COLUMN is_followup BOOLEAN DEFAULT 0"))
                    if "missed_slots_coalesced" not in batch_cols:
                        await conn.execute(text("ALTER TABLE scan_batches ADD COLUMN missed_slots_coalesced INTEGER DEFAULT 0"))
                    if "idempotency_key" not in batch_cols:
                        await conn.execute(text("ALTER TABLE scan_batches ADD COLUMN idempotency_key VARCHAR(128)"))
                    if "cancelled_at" not in batch_cols:
                        await conn.execute(text("ALTER TABLE scan_batches ADD COLUMN cancelled_at TIMESTAMP"))
                    if "cancellation_reason" not in batch_cols:
                        await conn.execute(text("ALTER TABLE scan_batches ADD COLUMN cancellation_reason VARCHAR(256)"))
            except Exception:
                pass

            try:
                res = await conn.execute(text("PRAGMA table_info(daily_schedules)"))
                sched_cols = [row[1] for row in res.fetchall()]
                if sched_cols:
                    if "last_completed_at" not in sched_cols:
                        await conn.execute(text("ALTER TABLE daily_schedules ADD COLUMN last_completed_at TIMESTAMP"))
                    if "active_batch_id" not in sched_cols:
                        await conn.execute(text("ALTER TABLE daily_schedules ADD COLUMN active_batch_id CHAR(36) REFERENCES scan_batches(id) ON DELETE SET NULL"))
                    if "pending_followup" not in sched_cols:
                        await conn.execute(text("ALTER TABLE daily_schedules ADD COLUMN pending_followup BOOLEAN DEFAULT 0"))
                    if "missed_slots_count" not in sched_cols:
                        await conn.execute(text("ALTER TABLE daily_schedules ADD COLUMN missed_slots_count INTEGER DEFAULT 0"))
                    if "overrun_active" not in sched_cols:
                        await conn.execute(text("ALTER TABLE daily_schedules ADD COLUMN overrun_active BOOLEAN DEFAULT 0"))
                    if "overdue_reason" not in sched_cols:
                        await conn.execute(text("ALTER TABLE daily_schedules ADD COLUMN overdue_reason VARCHAR(256)"))
                    if "concurrency_limit" not in sched_cols:
                        await conn.execute(text("ALTER TABLE daily_schedules ADD COLUMN concurrency_limit INTEGER DEFAULT 2"))
            except Exception:
                pass

            try:
                res = await conn.execute(text("PRAGMA table_info(users)"))
                user_cols = [row[1] for row in res.fetchall()]
                if user_cols:
                    if "email" not in user_cols:
                        await conn.execute(text("ALTER TABLE users ADD COLUMN email VARCHAR(256)"))
                    if "role" not in user_cols:
                        await conn.execute(text("ALTER TABLE users ADD COLUMN role VARCHAR(64) DEFAULT 'VIEWER'"))
                    if "tokens_valid_after" not in user_cols:
                        await conn.execute(text("ALTER TABLE users ADD COLUMN tokens_valid_after TIMESTAMP"))
            except Exception:
                pass

            # Auto-migration for report_jobs table
            try:
                res = await conn.execute(text("PRAGMA table_info(report_jobs)"))
                job_cols = [row[1] for row in res.fetchall()]
                if not job_cols:
                    # Table doesn't exist - will be created by create_all
                    pass
                else:
                    # Table exists, check for any missing columns (for future migrations)
                    expected_columns = {
                        "title": "VARCHAR(255) NOT NULL",
                        "report_type": "VARCHAR(32) DEFAULT 'technical' NOT NULL",
                        "asset_id": "CHAR(36)",
                        "scan_id": "CHAR(36)",
                        "batch_id": "CHAR(36)",
                        "formats": "JSON NOT NULL DEFAULT '[]'",
                        "status": "VARCHAR(32) DEFAULT 'pending' NOT NULL",
                        "progress_percentage": "INTEGER DEFAULT 0 NOT NULL",
                        "progress_stage": "VARCHAR(64)",
                        "progress_message": "TEXT",
                        "summary": "JSON NOT NULL DEFAULT '{}'",
                        "file_paths": "JSON NOT NULL DEFAULT '{}'",
                        "error_message": "TEXT",
                        "created_by": "VARCHAR(128) DEFAULT 'admin@sentinel.local' NOT NULL",
                        "started_at": "TIMESTAMP",
                        "completed_at": "TIMESTAMP",
                        "cancelled_at": "TIMESTAMP",
                        "available_at": "TIMESTAMP",
                        "leased_by": "VARCHAR(128)",
                        "leased_at": "TIMESTAMP",
                        "lease_expires_at": "TIMESTAMP",
                        "heartbeat_at": "TIMESTAMP",
                        "fencing_token": "INTEGER DEFAULT 0 NOT NULL",
                        "attempts": "INTEGER DEFAULT 0 NOT NULL",
                        "max_retries": "INTEGER DEFAULT 2 NOT NULL",
                        "cancellation_reason": "TEXT",
                    }
                    for col_name, col_def in expected_columns.items():
                        if col_name not in job_cols:
                            await conn.execute(text(f"ALTER TABLE report_jobs ADD COLUMN {col_name} {col_def}"))
            except Exception:
                pass

    # Invariant: boot NEVER creates users, assets, findings or schedules. An empty
    # production DB stays empty. Fixture/demo data only for an isolated demo env.
    if settings.SEED_DEMO_DATA and not settings.is_production:
        async with AsyncSessionLocal() as session:
            await seed_empire_ecosystem(session)

    # Checklist catalog definitions must be available for assessment runs
    async with AsyncSessionLocal() as session:
        await seed_checklist_catalog(session)
