"""Scanner → Noospire Dash bridge tests. Synthetic in-memory data only; no network.

Run: TMPDIR=~/.cache/noos-agents/tmp .venv/bin/python -m pytest tests_bridge -q

The end-to-end test at the bottom only runs when DASH_E2E_URL / DASH_E2E_TOKEN /
DASH_E2E_ASSET point at a *local* Dash dev server (see apps/dash/docs/DASH_BRIDGE.md).
"""
from __future__ import annotations

import asyncio
import json
import os
import re
import subprocess
import sys
import uuid
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest

from backend.app.integrations import dash_push as dp

ROOT = Path(__file__).resolve().parents[1]
TOKEN = "nst_abcd1234_" + "a1b2c3d4e5" * 4
ASSET_ID = uuid.UUID("11111111-1111-4111-8111-111111111111")
SCAN_ID = uuid.UUID("22222222-2222-4222-8222-222222222222")


def make_finding(**kw):
    base = dict(
        id=uuid.uuid4(), scan_id=SCAN_ID, asset_id=ASSET_ID,
        fingerprint="f" * 64, scanner_engine="web_surface", scanner_rule_id="missing-hsts",
        title="Missing HSTS header", description="Strict-Transport-Security not set",
        severity="MEDIUM", original_severity="medium", cve_id=None, cwe_id="CWE-319",
        cvss_score=None, cvss_vector=None, epss_score=None, is_kev=False,
        target_location="https://app.example.test/", target_component=None,
        affected_version=None, fixed_version=None,
        evidence={"header": "absent", "observed": "no HSTS"}, raw_payload="<html>RAW BODY</html>",
        remediation="Send Strict-Transport-Security: max-age=31536000", status="NEW",
    )
    base.update(kw)
    return SimpleNamespace(**base)


def make_scan(**kw):
    base = dict(id=SCAN_ID, asset_id=ASSET_ID, engine="all",
                completed_at=datetime(2026, 12, 1, 10, 0, tzinfo=timezone.utc),
                started_at=None, created_at=None)
    base.update(kw)
    return SimpleNamespace(**base)


ASSET = SimpleNamespace(id=ASSET_ID, name="Synthetic app", target_locator="https://app.example.test")


# ---------------------------------------------------------------- mapping

def test_build_document_maps_fields():
    f = make_finding(fingerprint="a" * 64, cve_id="cve-2024-12345", cvss_score=9.81, is_kev=True,
                     severity="CRITICAL")
    doc = dp.build_document(ASSET, [f], make_scan(), "ast_demo1", "prj_demo")
    assert doc["schema"] == "noospire.findings/v1"
    assert doc["asset"] == "ast_demo1" and doc["project"] == "prj_demo"
    assert doc["generated_at"] == "2026-12-01T10:00:00Z"
    assert doc["tool"] == {"name": "noospire-scanner", "version": "all"}
    (item,) = doc["findings"]
    assert item["id"] == "a" * 64
    assert item["rule_id"] == "missing-hsts"
    assert item["title"] == "Missing HSTS header"
    assert item["severity"] == "CRITICAL"
    assert item["location"] == "https://app.example.test/"
    assert item["cve"] == "CVE-2024-12345"
    assert item["cvss"] == 9.8
    assert item["kev"] is True and item["intel_source"] == "CISA KEV"
    assert item["recommendation"].startswith("Send Strict-Transport-Security")
    assert "header" not in item["evidence"]  # header-like keys are dropped
    assert "observed: no HSTS" in item["evidence"]
    assert "RAW BODY" not in json.dumps(doc)


def test_optional_fields_omitted_and_invalid_cve_dropped():
    f = make_finding(cve_id="GHSA-xxxx", remediation=None, evidence={})
    (item,) = dp.build_document(ASSET, [f], make_scan(), "app.example.test")["findings"]
    assert "cve" not in item and "recommendation" not in item and "project" not in item
    assert item["kev"] is False and "intel_source" not in item


def test_document_validates_against_schema_shape():
    findings = [make_finding(fingerprint=f"{i:064x}", severity=s)
                for i, s in enumerate(["critical", "High", "moderate", "low", "informational", None])]
    doc = dp.build_document(ASSET, findings, make_scan(), "ast_x")
    allowed = {"id", "rule_id", "title", "severity", "location", "cve", "cvss", "kev",
               "intel_source", "intel_updated_at", "evidence", "recommendation"}
    for item in doc["findings"]:
        assert set(item) <= allowed
        assert item["severity"] in {"CRITICAL", "HIGH", "MEDIUM", "LOW", "INFO"}
        assert 1 <= len(item["title"]) <= 500
    assert set(doc) <= {"schema", "asset", "project", "generated_at", "tool", "findings"}


def test_closed_statuses_filtered_unless_included():
    fs = [make_finding(fingerprint="1" * 64, status="NEW"),
          make_finding(fingerprint="2" * 64, status="FALSE_POSITIVE"),
          make_finding(fingerprint="3" * 64, status="RESOLVED"),
          make_finding(fingerprint="4" * 64, status="ACCEPTED_RISK"),
          make_finding(fingerprint="5" * 64, status="IN_PROGRESS"),
          make_finding(fingerprint="6" * 64, status="MUTED")]
    open_doc = dp.build_document(ASSET, fs, make_scan(), "ast_x")
    assert [i["id"][0] for i in open_doc["findings"]] == ["1", "5"]
    all_doc = dp.build_document(ASSET, fs, make_scan(), "ast_x", include_closed=True)
    assert len(all_doc["findings"]) == 6


def test_other_scan_or_asset_ignored_and_duplicates_keep_most_severe():
    fs = [make_finding(fingerprint="d" * 64, severity="LOW"),
          make_finding(fingerprint="d" * 64, severity="HIGH"),
          make_finding(fingerprint="e" * 64, asset_id=uuid.uuid4()),
          make_finding(fingerprint="g" * 64, scan_id=uuid.uuid4())]
    doc = dp.build_document(ASSET, fs, make_scan(), "ast_x")
    assert [(i["id"][0], i["severity"]) for i in doc["findings"]] == [("d", "HIGH")]


def test_document_is_deterministic():
    fs = [make_finding(fingerprint=c * 64) for c in "cba"]
    d1 = dp.serialize(dp.build_document(ASSET, fs, make_scan(), "ast_x"))
    d2 = dp.serialize(dp.build_document(ASSET, list(reversed(fs)), make_scan(), "ast_x"))
    assert d1 == d2


def test_requires_dash_asset_ref():
    with pytest.raises(ValueError):
        dp.build_document(ASSET, [], make_scan(), "  ")


def test_too_many_findings_refused():
    fs = [make_finding(fingerprint=f"{i:064x}") for i in range(dp.MAX_FINDINGS + 1)]
    with pytest.raises(ValueError, match="5000"):
        dp.build_document(ASSET, fs, make_scan(), "ast_x")


@pytest.mark.parametrize("raw,expected", [
    ("CRITICAL", "CRITICAL"), ("crit", "CRITICAL"), ("High", "HIGH"), ("important", "HIGH"),
    ("medium", "MEDIUM"), ("Moderate", "MEDIUM"), ("low", "LOW"), ("info", "INFO"),
    ("Informational", "INFO"), ("weird", "INFO"), (None, "INFO"),
    (SimpleNamespace(value="high"), "HIGH"),
])
def test_severity_mapping(raw, expected):
    assert dp.map_severity(raw) == expected


# ---------------------------------------------------------------- redaction

@pytest.mark.parametrize("secret", [
    "Authorization: Bearer abcdefghijklmnop1234",
    "Cookie: sessionid=zzzzzzzzzzzz; csrftoken=yyyyyyyy",
    "Set-Cookie: SID=qqqqqqqqqqqq; HttpOnly",
    "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.c2lnbmF0dXJlc2ln",
    TOKEN,
    "password=Hunter2Hunter2",
    "api_key: 'AbC123xyz987'",
    "AKIAABCDEFGHIJKLMNOP",
    "ghp_abcdefghijklmnopqrstuvwx",
    "https://admin:s3cretpw@host.example.test/x",
    "owner@example.test",
    "4111 1111 1111 1111",
])
def test_redact_strips_secrets(secret):
    out = dp.redact(f"context {secret} tail")
    assert "REDACTED" in out
    for fragment in ("abcdefghijklmnop1234", "zzzzzzzzzzzz", "qqqqqqqqqqqq", "c2lnbmF0dXJlc2ln",
                     "a1b2c3d4e5", "Hunter2Hunter2", "AbC123xyz987", "ABCDEFGHIJKLMNOP",
                     "ghp_abcdef", "s3cretpw", "owner@example.test", "4111 1111"):
        assert fragment not in out


def test_redact_truncates_and_keeps_plain_text():
    assert dp.redact("plain finding text") == "plain finding text"
    assert dp.redact(None) is None
    long = dp.redact("x " * 5000, 100)
    assert len(long) <= 100 and long.endswith("[truncated]")


def test_evidence_summary_drops_bodies_and_nested_values():
    f = make_finding(evidence={
        "response_body": "<html>secret page</html>",
        "request_headers": {"Cookie": "a=b"},
        "matched": "Server: nginx/1.18 token=abcdef123456",
        "nested": {"deep": "value"},
        "status_code": 200,
    }, raw_payload="RAW")
    ev = dp.summarize_evidence(f)
    assert "secret page" not in ev and "a=b" not in ev and "RAW" not in ev and "deep" not in ev
    assert "status_code: 200" in ev
    assert "abcdef123456" not in ev and "nginx/1.18" in ev
    assert len(ev) <= dp.EVIDENCE_MAX


def test_location_with_query_secret_is_redacted():
    f = make_finding(target_location="https://app.example.test/cb?token=SuperSecretValue1&x=1")
    (item,) = dp.build_document(ASSET, [f], make_scan(), "ast_x")["findings"]
    assert "SuperSecretValue1" not in item["location"]
    assert item["location"].startswith("https://app.example.test/cb?token=")


# ---------------------------------------------------------------- idempotency

def test_idempotency_key_is_deterministic():
    assert dp.idempotency_key(make_scan()) == f"noospire-scan-{SCAN_ID}"
    assert dp.idempotency_key(make_scan()) == dp.idempotency_key(make_scan())
    assert dp.idempotency_key(make_scan(id=uuid.uuid4())) != dp.idempotency_key(make_scan())


# ---------------------------------------------------------------- push (MockTransport)

def _doc():
    return dp.build_document(ASSET, [make_finding()], make_scan(), "ast_x", "prj_x")


def _transport(status, body, seen=None):
    def handler(request: httpx.Request) -> httpx.Response:
        if seen is not None:
            seen.append(request)
        return httpx.Response(status, json=body)
    return httpx.MockTransport(handler)


def test_push_accepted_sends_expected_request():
    seen = []
    t = _transport(202, {"import_id": "imp_1", "status": "SUCCEEDED",
                         "counts": {"new": 1, "updated": 0, "unchanged": 0, "skipped": 0}, "replayed": False}, seen)
    doc = _doc()
    res = dp.push("https://dash.example.test/", TOKEN, doc, "noospire-scan-x", transport=t)
    assert res.outcome == "accepted" and res.status_code == 202 and res.import_id == "imp_1"
    assert res.counts["new"] == 1
    (req,) = seen
    assert str(req.url) == "https://dash.example.test/api/ingest/v1/findings"
    assert req.headers["authorization"] == f"Bearer {TOKEN}"
    assert req.headers["idempotency-key"] == "noospire-scan-x"
    assert req.headers["content-type"] == "application/json"
    assert json.loads(req.content) == doc
    assert req.content == dp.serialize(doc)


def test_push_replay_200():
    t = _transport(200, {"import_id": "imp_1", "status": "SUCCEEDED", "counts": {}, "replayed": True})
    res = dp.push("https://dash.example.test", TOKEN, _doc(), "k", transport=t)
    assert res.replayed and res.outcome == "replayed" and res.status_code == 200


@pytest.mark.parametrize("status,code,needle", [
    (409, "conflict", "different document"),
    (413, "too_large", "too large"),
    (422, "validation", "invalid"),
    (401, "unauthenticated", "Token rejected"),
    (404, "not_found", "not found"),
    (500, "internal", "server error"),
])
def test_push_errors_are_clear_and_never_leak_token(status, code, needle, caplog):
    caplog.set_level("DEBUG")
    t = _transport(status, {"error": {"code": code, "message": f"echo {TOKEN}"}})
    with pytest.raises(dp.DashPushError) as ei:
        dp.push("https://dash.example.test", TOKEN, _doc(), "k", transport=t)
    msg = str(ei.value)
    assert ei.value.status == status and ei.value.code == code
    assert needle.lower() in msg.lower()
    assert TOKEN not in msg and "a1b2c3d4e5" not in msg
    assert TOKEN not in caplog.text


def test_push_does_not_follow_redirects():
    seen = []

    def handler(request):
        seen.append(request)
        return httpx.Response(307, headers={"location": "https://evil.example.test/steal"})
    with pytest.raises(dp.DashPushError, match="redirect"):
        dp.push("https://dash.example.test", TOKEN, _doc(), "k", transport=httpx.MockTransport(handler))
    assert len(seen) == 1


def test_push_transport_error_wrapped():
    def handler(request):
        raise httpx.ConnectError("boom", request=request)
    with pytest.raises(dp.DashPushError, match="Could not reach Dash"):
        dp.push("https://dash.example.test", TOKEN, _doc(), "k", transport=httpx.MockTransport(handler))


@pytest.mark.parametrize("url", [
    "http://dash.example.test", "http://10.0.0.5:8787", "ftp://dash.example.test",
    "dash.example.test", "https://user:pw@dash.example.test", "https://dash.example.test/?x=1",
])
def test_http_and_malformed_urls_refused(url):
    called = []
    t = _transport(202, {}, called)
    with pytest.raises(dp.DashPushError):
        dp.push(url, TOKEN, _doc(), "k", transport=t)
    assert not called


@pytest.mark.parametrize("url", ["http://localhost:8798", "http://127.0.0.1:8798", "http://[::1]:8798"])
def test_http_localhost_allowed(url):
    t = _transport(202, {"import_id": "imp", "status": "SUCCEEDED", "counts": {}})
    assert dp.push(url, TOKEN, _doc(), "k", transport=t).status_code == 202


@pytest.mark.parametrize("token", ["", "secret", "Bearer x", "nst_short_abc", "sk-live-abcdefghijklmnopqrstuvwxyz"])
def test_non_dash_tokens_refused(token):
    called = []
    with pytest.raises(dp.DashPushError) as ei:
        dp.push("https://dash.example.test", token, _doc(), "k", transport=_transport(202, {}, called))
    assert not called
    if token:
        assert token not in str(ei.value)


def test_bad_idempotency_key_refused():
    with pytest.raises(dp.DashPushError):
        dp.push("https://dash.example.test", TOKEN, _doc(), "has space", transport=_transport(202, {}))


# ---------------------------------------------------------------- CLI (synthetic SQLite)

def test_cli_dry_run_against_synthetic_db(tmp_path):
    from sqlalchemy.ext.asyncio import create_async_engine
    from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
    import backend.app.models  # noqa: F401
    from backend.app.models.base import Base
    from backend.app.models.asset import Asset
    from backend.app.models.finding import NormalizedFinding
    from backend.app.models.scan import Scan

    db = tmp_path / "bridge_synthetic.db"
    url = f"sqlite+aiosqlite:///{db}"

    async def seed():
        engine = create_async_engine(url)
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all)
        async with async_sessionmaker(engine, class_=AsyncSession)() as s:
            s.add(Asset(id=ASSET_ID, name="Synthetic", target_locator="https://app.example.test"))
            s.add(Scan(id=SCAN_ID, asset_id=ASSET_ID, target_locator="https://app.example.test",
                       completed_at=datetime(2026, 12, 1, 10, 0, tzinfo=timezone.utc)))
            for fp, st in (("1" * 64, "NEW"), ("2" * 64, "RESOLVED")):
                s.add(NormalizedFinding(scan_id=SCAN_ID, asset_id=ASSET_ID, fingerprint=fp,
                                        scanner_engine="web_surface", scanner_rule_id="r1", title="Synthetic",
                                        description="d", severity="HIGH", original_severity="high",
                                        target_location="https://app.example.test/", status=st,
                                        evidence={"response_body": "BODY"}, raw_payload="RAW"))
            await s.commit()
        await engine.dispose()
    asyncio.run(seed())
    before = db.stat().st_mtime_ns

    env = {**os.environ, "DATABASE_URL": url}
    env.pop("NOOSPIRE_DASH_TOKEN", None)
    out = subprocess.run([sys.executable, str(ROOT / "scripts/push_to_dash.py"), "--scan-id", str(SCAN_ID),
                          "--dash-asset", "ast_demo", "--project", "prj_demo", "--dry-run"],
                         cwd=ROOT, env=env, capture_output=True, text=True, timeout=60)
    assert out.returncode == 0, out.stderr
    data = json.loads(out.stdout)
    assert data["idempotency_key"] == f"noospire-scan-{SCAN_ID}"
    assert [f["id"] for f in data["document"]["findings"]] == ["1" * 64]
    assert "BODY" not in out.stdout and "RAW" not in out.stdout
    assert db.stat().st_mtime_ns == before

    missing = subprocess.run([sys.executable, str(ROOT / "scripts/push_to_dash.py"), "--scan-id", str(SCAN_ID),
                              "--dash-asset", "ast_demo", "--dash-url", "https://dash.example.test"],
                             cwd=ROOT, env=env, capture_output=True, text=True, timeout=60)
    assert missing.returncode == 2 and "NOOSPIRE_DASH_TOKEN" in missing.stderr


# ---------------------------------------------------------------- optional local end-to-end

E2E = all(os.getenv(k) for k in ("DASH_E2E_URL", "DASH_E2E_TOKEN", "DASH_E2E_ASSET"))


@pytest.mark.skipif(not E2E, reason="set DASH_E2E_URL/TOKEN/ASSET to a local dash dev server")
def test_e2e_push_then_replay_local_dash():
    url = os.environ["DASH_E2E_URL"]
    assert re.match(r"^http://(localhost|127\.0\.0\.1)(:\d+)?$", url), "E2E only against a local server"
    scan = make_scan(id=uuid.uuid4())
    fs = [make_finding(scan_id=scan.id, fingerprint=f"e2e-{scan.id}-{i}", severity=s,
                       scanner_rule_id=f"synthetic-{i}", title=f"Synthetic finding {i}",
                       evidence={"observed": "Cookie: a=b token=abcdef123456"})
          for i, s in enumerate(["HIGH", "LOW"])]
    fs.append(make_finding(scan_id=scan.id, fingerprint=f"e2e-{scan.id}-kev", cve_id="CVE-2021-44228",
                           cvss_score=10.0, is_kev=True, severity="CRITICAL", title="Synthetic KEV"))
    doc = dp.build_document(ASSET, fs, scan, os.environ["DASH_E2E_ASSET"], os.getenv("DASH_E2E_PROJECT"))
    key = dp.idempotency_key(scan)
    first = dp.push(url, os.environ["DASH_E2E_TOKEN"], doc, key)
    assert first.status_code == 202 and not first.replayed and first.counts.get("new") == 3
    again = dp.push(url, os.environ["DASH_E2E_TOKEN"],
                    dp.build_document(ASSET, list(reversed(fs)), scan, os.environ["DASH_E2E_ASSET"],
                                      os.getenv("DASH_E2E_PROJECT")), key)
    assert again.status_code == 200 and again.replayed and again.import_id == first.import_id
    changed = dict(doc, findings=doc["findings"][:1])
    with pytest.raises(dp.DashPushError) as ei:
        dp.push(url, os.environ["DASH_E2E_TOKEN"], changed, key)
    assert ei.value.status == 409
