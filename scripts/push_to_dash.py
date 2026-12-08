#!/usr/bin/env python3
"""Push one scan's findings from the scanner platform into a Noospire Dash source.

Read-only on the scanner database: it SELECTs the scan, its asset and findings and
never writes (SQLite is opened with ``mode=ro``). The Dash source token is read from
the NOOSPIRE_DASH_TOKEN environment variable only, never from argv, and is never printed.

Examples (run from the repository root):
  .venv/bin/python scripts/push_to_dash.py --scan-id <uuid> --dash-asset ast_123 --dry-run
  NOOSPIRE_DASH_TOKEN=nst_... .venv/bin/python scripts/push_to_dash.py \
      --scan-id <uuid> --dash-url https://dash.example.workers.dev --dash-asset ast_123 --project prj_1

Exit codes: 0 pushed / replayed / dry-run, 1 push refused by Dash or transport error,
2 usage or input problem (bad scan id, scan not found, missing token).
"""
from __future__ import annotations

import argparse
import asyncio
import json
import os
import sys
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from backend.app.integrations.dash_push import (  # noqa: E402
    DashPushError, build_document, idempotency_key, push,
)

TOKEN_ENV = "NOOSPIRE_DASH_TOKEN"


def resolve_database_url() -> str:
    url = os.getenv("DATABASE_URL")
    if url:
        return url
    from backend.app.core.config import settings
    return settings.DATABASE_URL


def read_only_url(url: str) -> str:
    """Rewrite a SQLite URL to open the file read-only; other dialects are returned as-is."""
    prefix = "sqlite+aiosqlite:///"
    if url.startswith("sqlite:///"):
        url = prefix + url[len("sqlite:///"):]
    if not url.startswith(prefix):
        return url
    path = url[len(prefix):].split("?", 1)[0]
    if path in ("", ":memory:"):
        return url
    if path.startswith("file:"):
        return url if "mode=ro" in url else url + ("&" if "?" in url else "?") + "mode=ro&uri=true"
    abs_path = Path(path).expanduser().resolve()
    if not abs_path.exists():
        raise SystemExit(f"error: database file not found: {abs_path}")
    return f"{prefix}file:{abs_path}?mode=ro&uri=true"


async def load_document(database_url: str, scan_id: uuid.UUID, dash_asset: str,
                        project: str | None, include_closed: bool):
    """Return (document, idempotency_key) or (None, None) if the scan does not exist."""
    from sqlalchemy import select
    from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
    import backend.app.models  # noqa: F401 - register every mapper for relationships
    from backend.app.models.asset import Asset
    from backend.app.models.finding import NormalizedFinding
    from backend.app.models.scan import Scan

    engine = create_async_engine(read_only_url(database_url))
    session_factory = async_sessionmaker(bind=engine, class_=AsyncSession, expire_on_commit=False,
                                         autoflush=False)
    try:
        async with session_factory() as session:
            scan = (await session.execute(select(Scan).where(Scan.id == scan_id))).scalar_one_or_none()
            if scan is None:
                return None, None
            asset = (await session.execute(select(Asset).where(Asset.id == scan.asset_id))).scalar_one_or_none()
            findings = list((await session.execute(
                select(NormalizedFinding)
                .where(NormalizedFinding.scan_id == scan.id, NormalizedFinding.asset_id == scan.asset_id)
                .order_by(NormalizedFinding.fingerprint)
            )).scalars())
            # Build while the session is open; nothing is ever flushed or committed.
            document = build_document(asset, findings, scan, dash_asset, project,
                                      include_closed=include_closed)
            return document, idempotency_key(scan)
    finally:
        await engine.dispose()


def parse_args(argv=None) -> argparse.Namespace:
    p = argparse.ArgumentParser(description="Push a scan's findings into a Noospire Dash source.")
    p.add_argument("--scan-id", required=True, help="Scanner scan UUID")
    p.add_argument("--dash-url", help="Dash base URL (https://…; http:// only for localhost)")
    p.add_argument("--dash-asset", required=True, help="Dash asset id (ast_…) or identifier")
    p.add_argument("--project", help="Dash project id (prj_…) or key (optional)")
    p.add_argument("--include-closed", action="store_true",
                   help="Also send FALSE_POSITIVE / ACCEPTED_RISK / RESOLVED findings")
    p.add_argument("--timeout", type=float, default=30.0)
    p.add_argument("--dry-run", action="store_true", help="Print the document and key; send nothing")
    return p.parse_args(argv)


def main(argv=None) -> int:
    args = parse_args(argv)
    try:
        scan_id = uuid.UUID(args.scan_id)
    except ValueError:
        print("error: --scan-id must be a UUID", file=sys.stderr)
        return 2
    token = os.environ.get(TOKEN_ENV, "").strip()
    if not args.dry_run:
        if not args.dash_url:
            print("error: --dash-url is required unless --dry-run", file=sys.stderr)
            return 2
        if not token:
            print(f"error: set {TOKEN_ENV} to the Dash source token", file=sys.stderr)
            return 2

    try:
        document, key = asyncio.run(load_document(resolve_database_url(), scan_id, args.dash_asset,
                                                  args.project, args.include_closed))
    except ValueError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2
    if document is None:
        print(f"error: scan {scan_id} not found", file=sys.stderr)
        return 2

    if args.dry_run:
        print(json.dumps({"idempotency_key": key, "document": document}, indent=2, ensure_ascii=False))
        return 0
    try:
        result = push(args.dash_url, token, document, key, timeout=args.timeout)
    except DashPushError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1
    print(json.dumps({"outcome": result.outcome, "http_status": result.status_code,
                      "import_id": result.import_id, "status": result.import_status,
                      "counts": result.counts, "idempotency_key": key,
                      "findings_sent": len(document["findings"])}, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
