"""``zap_baseline``: OWASP ZAP baseline scan — passive rules only.

``zap-baseline.py`` spiders the target for at most N minutes and applies ZAP's *passive*
rules; it never runs the active scanner. The runner additionally:
- never passes ``-j`` (AJAX spider) or ``-a`` (alpha rules), and no context/auth/hook files;
- sets a spider wall clock (``-m``), a total cap (``-T``), single spider thread and depth limit;
- caches the first DNS answer for the scan (``dnsTtlSuccessfulQueries=-1``) after the runner
  pinned and validated it; the egress firewall is the backstop for anything else;
- re-validates DNS before and after the run and drops every alert outside ``allow_hosts``
  (counted in ``summary.out_of_scope_dropped``).
"""

from __future__ import annotations

import html
import json
import os
import re
import shutil
from typing import Any, Dict, List, Optional
from urllib.parse import urlsplit

from ..procs import run_tool, tool_env
from ..result import build_result, make_evidence, make_finding
from .base import Engine, JobContext, JobRejected, base_manifest

ENGINE_ID = "zap_baseline"
ZAP_VERSION = "2.16.1"
RISK = {"0": "INFO", "1": "LOW", "2": "MEDIUM", "3": "HIGH"}
CONF = {"1": "LOW", "2": "MEDIUM", "3": "HIGH", "4": "CONFIRMED"}  # "0" = false positive, dropped
MAX_INSTANCES = 20
TAG_RE = re.compile(r"<[^>]+>")

MANIFEST = base_manifest(
    id=ENGINE_ID,
    name="OWASP ZAP baseline (passive)",
    version=f"{ZAP_VERSION}+np2",
    category="WEB",
    tier="L1",
    capabilities=["passive_scan", "spider_limited"],
    asset_types=["WEB", "API"],
    config_schema={"type": "object", "properties": {"spider_minutes": {"type": "integer", "minimum": 1, "maximum": 5}},
                   "additionalProperties": False},
    timeout_s=900,
    rate_limit={"rps": 5, "max_requests": 2000},
    docs={"vi": "Quét cơ bản OWASP ZAP: thu thập liên kết giới hạn thời gian và chỉ áp dụng luật thụ động "
                "(không tấn công chủ động).",
          "en": "OWASP ZAP baseline: time-boxed spider plus passive rules only (no active attacks).",
          "upstream": "https://www.zaproxy.org/docs/docker/baseline-scan/"},
    normalization={"severity_map": {"High": "HIGH", "Medium": "MEDIUM", "Low": "LOW", "Informational": "INFO"},
                   "fingerprint": "pluginId + normalized url path + param",
                   "confidence_map": {"High": "HIGH", "Medium": "MEDIUM", "Low": "LOW", "Confirmed": "CONFIRMED"}},
)


def zap_script() -> Optional[str]:
    return shutil.which("zap-baseline.py") or (
        "/zap/zap-baseline.py" if os.path.isfile("/zap/zap-baseline.py") else None)


def _text(v: Any, n: int = 2000) -> str:
    return html.unescape(TAG_RE.sub(" ", str(v or ""))).strip()[:n]


def parse_report(report: Dict[str, Any], ctx: JobContext, summary: Dict[str, Any]) -> List[Dict[str, Any]]:
    out: List[Dict[str, Any]] = []
    dropped = 0
    for site in report.get("site", []) or []:
        for alert in site.get("alerts", []) or []:
            conf = str(alert.get("confidence", ""))
            if conf == "0":
                continue
            plugin = str(alert.get("pluginid") or alert.get("alertRef") or "unknown")
            refs = []
            cwe = str(alert.get("cweid", ""))
            if cwe.isdigit() and cwe != "0" and cwe != "-1":
                refs.append({"type": "CWE", "value": f"CWE-{cwe}"})
            for u in re.findall(r"https?://[^\s<\"]+", str(alert.get("reference", "")))[:5]:
                refs.append({"type": "URL", "value": u})
            for inst in (alert.get("instances") or [])[:MAX_INSTANCES]:
                uri = str(inst.get("uri", ""))
                if not ctx.policy.in_scope(uri):
                    dropped += 1
                    continue
                param = str(inst.get("param") or "")
                ev = make_evidence("HTTP_EXCHANGE", {
                    "method": inst.get("method"), "url": uri, "param": param or None,
                    "evidence": _text(inst.get("evidence"), 300) or None,
                    "other_info": _text(inst.get("otherinfo"), 300) or None})
                out.append(make_finding(
                    ENGINE_ID, rule_id=f"ZAP-{plugin}", title=_text(alert.get("name") or alert.get("alert"), 300),
                    severity=RISK.get(str(alert.get("riskcode")), "INFO"), category="WEB", location=uri,
                    param=param, description=_text(alert.get("desc")), confidence=CONF.get(conf, "MEDIUM"),
                    refs=refs, recommendation=_text(alert.get("solution")), evidence=[ev]))
    summary["out_of_scope_dropped"] = dropped
    return out


class ZapBaseline(Engine):
    manifest = MANIFEST

    def available(self) -> bool:
        return bool(zap_script()) and bool(shutil.which("java") or os.path.isdir("/zap"))

    def argv(self, ctx: JobContext, report_name: str, zap_home: str) -> List[str]:
        spider = int(min(max(int(ctx.job.config.get("spider_minutes", 2) or 2), 1), 5,
                         max(1, int(ctx.limits.max_minutes) - 1)))
        total = max(1, int(ctx.limits.max_minutes))
        z = " ".join([
            "-dir", zap_home,
            "-config", "network.connection.dnsTtlSuccessfulQueries=-1",
            "-config", "spider.thread=1",
            "-config", "spider.maxDepth=5",
            "-config", "spider.maxChildren=50",
            "-config", "spider.maxDuration=%d" % spider,
            "-config", "spider.postform=false",
            "-config", "spider.processform=false",
            "-config", "spider.requestwait=200",  # ms between requests: at most 5 per second
            "-config", "connection.timeoutInSecs=20",
        ])
        # Deliberately absent: -j (ajax spider), -a (alpha), -c/-u (rule configs), -n (context),
        # --hook, --auto. zap-baseline.py never starts the active scanner.
        # --autooff is required: in its default automation mode zap-baseline.py ignores the spider.* settings
        # above and fills in and submits the forms it finds (seen on a real login form, 2026-12-09).
        return [zap_script(), "-t", ctx.job.target_url, "-m", str(spider), "-T", str(total),
                "-J", report_name, "-I", "-s", "--autooff", "-z", z]

    async def run(self, ctx: JobContext) -> Dict[str, Any]:
        if not self.available():
            raise JobRejected("engine_unavailable", "zap-baseline.py not installed")
        ctx.policy.pin(ctx.job.target_url)
        if not ctx.job.target_url.lower().startswith(("http://", "https://")):
            raise JobRejected("unsupported_target")
        wrk = "/zap/wrk" if os.path.isdir("/zap/wrk") and os.access("/zap/wrk", os.W_OK) else ctx.workdir
        report_name = f"np-{ctx.job.id}.json"
        zap_home = os.path.join(ctx.workdir, "zaphome")
        os.makedirs(zap_home, exist_ok=True)
        ctx.policy.revalidate()
        await ctx.progress(10, "zap_start")
        res = await run_tool(self.argv(ctx, report_name, zap_home), timeout_s=ctx.limits.max_minutes * 60 + 120,
                             cwd=wrk, env=tool_env(ctx.workdir), memory_limit_mb=16384,
                             stdout_cap=1024 * 1024)
        summary: Dict[str, Any] = {"driver": "zap-baseline", "zap_version": ZAP_VERSION,
                                   "returncode": res.returncode, "timed_out": res.timed_out,
                                   "duration_ms": res.duration_ms, "passive_only": True}
        report_path = os.path.join(wrk, report_name)
        try:
            ctx.policy.revalidate()  # a mid-scan rebind toward private space fails the job
            if res.timed_out or res.returncode not in (0, 1, 2):
                return build_result("FAILED", [], {**summary, "error": "zap_failed"})
            with open(report_path, "rb") as fh:
                raw = fh.read(32 * 1024 * 1024 + 1)
            if len(raw) > 32 * 1024 * 1024:
                return build_result("FAILED", [], {**summary, "error": "report_too_large"})
            findings = parse_report(json.loads(raw), ctx, summary)
        except (OSError, ValueError):
            return build_result("FAILED", [], {**summary, "error": "report_unparsable"})
        finally:
            try:
                os.unlink(report_path)
            except OSError:
                pass
        await ctx.progress(100, "done")
        return build_result("SUCCEEDED", findings, summary)


ENGINE = ZapBaseline


def target_host(url: str) -> str:
    return (urlsplit(url).hostname or "").lower()
