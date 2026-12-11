"""``nuclei_safe``: Nuclei with a curated, non-intrusive template selection.

- Template tags are an allow-list (``tech``, ``misconfig``, ``exposure``, ``ssl``, ``headers``) and
  a hard deny-list is always excluded (``intrusive``, ``dos``, ``fuzz``, brute force, injection
  classes, OAST, default logins...). Only ``http`` and ``ssl`` protocol templates run; code,
  headless, DAST/fuzzing and workflows are never enabled.
- ``-severity`` filter from an allow-list, ``-rl`` rate limit, low concurrency, no retries beyond 1,
  no interactsh (``-ni``), redirects disabled (``-dr``), no update checks, raw output omitted.
- Outside lab mode ``-lna`` (restrict local network access) makes Nuclei's own dialer refuse
  private/loopback addresses after every resolution, complementing the runner's DNS pin
  (Nuclei has no host->IP mapping flag) and the container egress firewall.
- Templates come from a curated, target-only subset built at image build time
  (``nuclei_curate.py``): templates that request fixed third-party hosts, use OAST, payload
  lists or non-HTTP protocols are removed, because tags alone do not guarantee scope.
- Results outside ``allow_hosts`` are dropped and counted.
"""

from __future__ import annotations

import json
import os
import re
import shutil
from typing import Any, Dict, List, Sequence

from ..procs import run_tool, tool_env
from ..result import build_result, make_evidence, make_finding
from .base import Engine, JobContext, JobRejected, base_manifest

ENGINE_ID = "nuclei_safe"
NUCLEI_VERSION = "3.4.10"
TEMPLATES_VERSION = "10.5.4"
ALLOWED_TAGS = ("tech", "misconfig", "exposure", "ssl", "headers")
DEFAULT_TAGS = ("tech", "misconfig", "exposure")
DENY_TAGS = ("intrusive", "dos", "fuzz", "fuzzing", "dast", "bruteforce", "brute-force", "default-login",
             "sqli", "xss", "rce", "lfi", "rfi", "ssrf", "ssti", "xxe", "injection", "traversal", "oast",
             "oob", "interactsh", "takeover", "headless", "code", "file-upload", "deserialization",
             "auth-bypass", "unauth", "cve", "kev", "vkev", "osint", "token-spray", "creds-stuffing", "packet")
# Checks for single CVEs that a person approved in NoosPire (job config ``cve_ids``). They come from a second curated
# set (read-only GET/HEAD detection, still without every exploit class above except the bare cve/kev labels).
CVE_LABELS = ("cve", "kev", "vkev")
CVE_RE = re.compile(r"^CVE-\d{4}-\d{4,7}$")
MAX_CVES = 50
SEVERITIES = ("info", "low", "medium", "high", "critical")
MAX_OUTPUT = 8 * 1024 * 1024

MANIFEST = base_manifest(
    id=ENGINE_ID,
    name="Nuclei (curated non-intrusive templates)",
    version=f"{NUCLEI_VERSION}+tpl{TEMPLATES_VERSION}+np2",
    category="WEB",
    tier="L1",
    capabilities=["template_scan", "tech_detect", "misconfig", "exposure"],
    asset_types=["WEB", "API"],
    config_schema={"type": "object", "additionalProperties": False, "properties": {
        "tags": {"type": "array", "items": {"enum": list(ALLOWED_TAGS)}},
        "severity": {"type": "array", "items": {"enum": list(SEVERITIES)}},
        "cve_ids": {"type": "array", "maxItems": MAX_CVES, "items": {"type": "string", "pattern": "^CVE-[0-9]{4}-[0-9]{4,7}$"}}}},
    timeout_s=900,
    rate_limit={"rps": 5, "max_requests": 3000},
    docs={"vi": "Nuclei với bộ mẫu được tuyển chọn không xâm nhập (nhận diện công nghệ, cấu hình sai, lộ lọt). "
                "Loại trừ mọi mẫu intrusive/dos/fuzz.",
          "en": "Nuclei with curated non-intrusive templates (tech detection, misconfiguration, exposure). "
                "intrusive/dos/fuzz templates are always excluded.",
          "upstream": "https://github.com/projectdiscovery/nuclei"},
    normalization={"severity_map": {s: s.upper() for s in SEVERITIES},
                   "fingerprint": "template-id + matcher-name + normalized matched-at", "confidence_map": {}},
)


def select(values: Any, allowed: Sequence[str], default: Sequence[str]) -> List[str]:
    if not isinstance(values, list) or not values:
        return list(default)
    picked = [v for v in values if isinstance(v, str) and v in allowed]
    if len(picked) != len(values):
        raise JobRejected("config_not_allowed", "tags/severity outside the curated allow-list")
    return list(dict.fromkeys(picked))


class NucleiSafe(Engine):
    manifest = MANIFEST

    def templates_dir(self) -> str:
        return getattr(self.cfg, "nuclei_templates", None) or "/opt/nuclei-curated"

    def cve_templates(self, ctx: JobContext) -> List[str]:
        """Template files for the approved CVEs that exist in the curated CVE set; unknown ones are a coverage gap."""
        ids = ctx.job.config.get("cve_ids") or []
        if not isinstance(ids, list) or len(ids) > MAX_CVES or not all(isinstance(i, str) and CVE_RE.match(i) for i in ids):
            raise JobRejected("config_not_allowed", "cve_ids must be CVE identifiers")
        root = self.templates_dir().rstrip("/") + "-cve"
        return [f for f in (os.path.join(root, f"{i}.yaml") for i in dict.fromkeys(ids)) if os.path.isfile(f)]

    def available(self) -> bool:
        # Only a curated (target-only) template set is acceptable; see nuclei_curate.py.
        return bool(shutil.which("nuclei")) and os.path.isfile(os.path.join(self.templates_dir(), "CURATED.txt"))

    def argv(self, ctx: JobContext, out: str) -> List[str]:
        tags = select(ctx.job.config.get("tags"), ALLOWED_TAGS, DEFAULT_TAGS)
        sev = select(ctx.job.config.get("severity"), SEVERITIES, SEVERITIES)
        rps = max(1, int(ctx.limits.rps))
        argv = [shutil.which("nuclei") or "nuclei", "-u", ctx.job.target_url,
                "-t", self.templates_dir(), "-tags", ",".join(tags), "-etags", ",".join(DENY_TAGS),
                "-severity", ",".join(sev), "-pt", "http,ssl",
                "-rl", str(rps), "-c", "2", "-bs", "2", "-timeout", "10", "-retries", "1",
                "-mhe", "50", "-dr", "-ni", "-duc", "-nc", "-or", "-ot",
                "-jsonl", "-o", out]
        if not ctx.lab_mode:
            argv.append("-lna")
        return argv

    def cve_argv(self, ctx: JobContext, out: str, files: Sequence[str]) -> List[str]:
        argv = self.argv(ctx, out)
        i = argv.index("-t")
        j = argv.index("-severity")
        etags = ",".join(t for t in DENY_TAGS if t not in CVE_LABELS)
        return argv[:i] + ["-t", ",".join(files), "-etags", etags] + argv[j:]

    async def run(self, ctx: JobContext) -> Dict[str, Any]:
        if not self.available():
            raise JobRejected("engine_unavailable", "nuclei or templates not installed")
        if not ctx.job.target_url.lower().startswith(("http://", "https://")):
            raise JobRejected("unsupported_target")
        ctx.policy.pin(ctx.job.target_url)
        out = os.path.join(ctx.workdir, "nuclei.jsonl")
        argv = self.argv(ctx, out)
        ctx.policy.revalidate()
        await ctx.progress(10, "nuclei_start")
        home = os.path.join(ctx.workdir, "home")
        os.makedirs(home, exist_ok=True)
        res = await run_tool(argv, timeout_s=ctx.limits.max_minutes * 60, cwd=ctx.workdir,
                             env=tool_env(home, {"DISABLE_NUCLEI_TEMPLATES_PUBLIC_DOWNLOAD": "true"}),
                             memory_limit_mb=8192, stdout_cap=1024 * 1024, stderr_cap=1024 * 1024)
        summary: Dict[str, Any] = {"driver": "nuclei", "nuclei_version": NUCLEI_VERSION,
                                   "templates_version": TEMPLATES_VERSION, "returncode": res.returncode,
                                   "timed_out": res.timed_out, "duration_ms": res.duration_ms,
                                   "tags": argv[argv.index("-tags") + 1].split(",")}
        ctx.policy.revalidate()
        if res.returncode not in (0,) and not res.timed_out:
            return build_result("FAILED", [], {**summary, "error": "nuclei_failed"})
        approved = ctx.job.config.get("cve_ids") or []
        files = self.cve_templates(ctx)
        cve_raw = b""
        if approved:
            summary["cve_requested"] = list(approved)
            summary["cve_checked"] = [os.path.basename(f)[:-5] for f in files]
        if files and not res.timed_out:
            cve_out = os.path.join(ctx.workdir, "nuclei-cve.jsonl")
            cres = await run_tool(self.cve_argv(ctx, cve_out, files), timeout_s=300, cwd=ctx.workdir,
                                  env=tool_env(home, {"DISABLE_NUCLEI_TEMPLATES_PUBLIC_DOWNLOAD": "true"}),
                                  memory_limit_mb=8192, stdout_cap=1024 * 1024, stderr_cap=1024 * 1024)
            ctx.policy.revalidate()
            if cres.returncode != 0 or cres.timed_out:
                summary["cve_checked"] = []
                summary["incomplete"] = True
            try:
                with open(cve_out, "rb") as fh:
                    cve_raw = fh.read(MAX_OUTPUT)
            except OSError:
                pass
        try:
            with open(out, "rb") as fh:
                raw = fh.read(MAX_OUTPUT + 1)
        except OSError:
            raw = b""
        if len(raw) > MAX_OUTPUT:
            return build_result("FAILED", [], {**summary, "error": "output_too_large"})
        findings = parse_jsonl(raw, ctx, summary)
        if cve_raw:
            findings += parse_jsonl(cve_raw, ctx, {}, [t for t in DENY_TAGS if t not in CVE_LABELS])
        if b"skipped" in res.stderr.lower() or b"unresponsive" in res.stderr.lower():
            summary["coverage_gaps"] = {"host": "nuclei marked the host unresponsive (max host errors); "
                                                "remaining templates were skipped"}
            summary["incomplete"] = True
        status = "SUCCEEDED"
        if res.timed_out:
            summary["partial"] = True  # time budget hit; findings so far are still real observations
            summary["incomplete"] = True  # control plane: no VERIFIED_FIXED from an incomplete run
        await ctx.progress(100, "done")
        return build_result(status, findings, summary)


def parse_jsonl(raw: bytes, ctx: JobContext, summary: Dict[str, Any],
                deny: Sequence[str] = DENY_TAGS) -> List[Dict[str, Any]]:
    out, dropped, bad = [], 0, 0
    for line in raw.splitlines():
        try:
            row = json.loads(line)
        except ValueError:
            bad += 1
            continue
        info = row.get("info") or {}
        tags = set(info.get("tags") or []) if isinstance(info.get("tags"), list) else set(
            str(info.get("tags") or "").split(","))
        if tags & set(deny):
            dropped += 1  # belt and braces: never report a denied-template result
            continue
        loc = str(row.get("matched-at") or row.get("url") or row.get("host") or "")
        if not loc.startswith(("http://", "https://")):
            loc = f"https://{loc}" if row.get("type") == "ssl" else loc
        if not ctx.policy.in_scope(loc):
            dropped += 1
            continue
        tid = str(row.get("template-id") or "unknown")
        matcher = str(row.get("matcher-name") or "")
        cls = info.get("classification") or {}
        refs = [{"type": "CWE", "value": c.upper()} for c in (cls.get("cwe-id") or []) if isinstance(c, str)]
        refs += [{"type": "CVE", "value": c.upper()} for c in (cls.get("cve-id") or []) if isinstance(c, str)]
        refs += [{"type": "URL", "value": u} for u in (info.get("reference") or [])[:5] if isinstance(u, str)]
        extracted = [str(x)[:200] for x in (row.get("extracted-results") or [])[:5]]
        out.append(make_finding(
            ENGINE_ID, rule_id=f"NUCLEI-{tid}" + (f":{matcher}" if matcher else ""),
            title=str(info.get("name") or tid) + (f" ({matcher})" if matcher else ""),
            severity=info.get("severity"), category="WEB", location=loc, param=matcher,
            description=str(info.get("description") or ""), confidence="MEDIUM", refs=refs,
            recommendation=str(info.get("remediation") or ""),
            evidence=[make_evidence("TEXT", {"template_id": tid, "matcher": matcher or None, "matched_at": loc,
                                             "extracted": extracted or None, "type": row.get("type")})]))
    summary["out_of_scope_dropped"] = dropped
    summary["unparsable_lines"] = bad
    return out


ENGINE = NucleiSafe
