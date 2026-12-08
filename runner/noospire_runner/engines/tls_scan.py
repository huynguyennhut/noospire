"""``tls_scan``: TLS configuration review of one in-scope https endpoint.

Native probes (always): connect to the *pinned* address with SNI = host. Certificate expiry and
verification reuse ``backend/app/engines/tls_health`` (``HealthResult`` + ``findings_from``);
chain/hostname/self-signed classification, legacy protocol acceptance (TLS 1.0/1.1), TLS 1.2/1.3
support, weak cipher suites and static-RSA key exchange are added here. Each probe is one TLS
handshake, counted against the job's request budget and rps. No HTTP request is sent.

Optional enrichment: when ``testssl.sh`` is installed and the job config sets ``deep: true``,
testssl runs against the pinned IP (``--ip``, ``--nodns min``, no phone-out) with protocol,
cipher-category and server-default checks only (no vulnerability probes).
"""

from __future__ import annotations

import asyncio
import json
import os
import shutil
import ssl
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional, Tuple

from cryptography import x509
from cryptography.hazmat.primitives.asymmetric import ec, rsa

from .._backend import tls_health
from ..procs import run_tool, tool_env
from ..result import build_result, make_evidence, make_finding
from .base import Engine, JobContext, JobRejected, base_manifest

ENGINE_ID = "tls_scan"
TESTSSL_VERSION = "3.2.1"
WEAK_CIPHERS = "NULL:eNULL:aNULL:EXPORT:LOW:DES:3DES:RC4:MD5:@SECLEVEL=0"
STATIC_RSA = "kRSA:@SECLEVEL=0"
PROTOCOLS = [("TLSv1", "TLSv1.0"), ("TLSv1_1", "TLSv1.1"), ("TLSv1_2", "TLSv1.2"), ("TLSv1_3", "TLSv1.3")]
LOCAL_UNSUPPORTED = ("NO_PROTOCOLS_AVAILABLE", "NO_CIPHERS_AVAILABLE", "NO_CIPHER_MATCH")
REF_TLS = [{"type": "CWE", "value": "CWE-326"}, {"type": "OWASP", "value": "A02:2021"}]
REF_CERT = [{"type": "CWE", "value": "CWE-295"}, {"type": "OWASP", "value": "A02:2021"}]

MANIFEST = base_manifest(
    id=ENGINE_ID,
    name="TLS configuration scan",
    version="1.0.0+np1",
    category="NETWORK",
    tier="L1",
    capabilities=["tls_handshake", "certificate_review", "protocol_probe", "cipher_probe"],
    asset_types=["WEB", "API", "DOMAIN", "SUBDOMAIN", "CERTIFICATE"],
    config_schema={"type": "object", "properties": {"deep": {"type": "boolean", "default": False}},
                   "additionalProperties": False},
    timeout_s=600,
    rate_limit={"rps": 2, "max_requests": 200},
    health={"probe": "python_ssl"},
    docs={"vi": "Kiểm tra cấu hình TLS: hạn chứng chỉ, chuỗi chứng chỉ, giao thức cũ (TLS 1.0/1.1), bộ mã yếu. "
                "Chỉ bắt tay TLS, không gửi yêu cầu HTTP.",
          "en": "TLS configuration review: certificate expiry and chain, legacy protocols (TLS 1.0/1.1), weak "
                "cipher suites. TLS handshakes only, no HTTP requests.",
          "upstream": "https://github.com/testssl/testssl.sh"},
    normalization={"severity_map": {"CRITICAL": "CRITICAL", "HIGH": "HIGH", "MEDIUM": "MEDIUM", "LOW": "LOW",
                                    "WARN": "LOW", "INFO": "INFO"},
                   "fingerprint": "rule_id + https://host:port/", "confidence_map": {"native": "HIGH"}},
)


def _ctx(*, verify: bool, version: Optional[str] = None, ciphers: Optional[str] = None,
         ca_file: Optional[str] = None) -> ssl.SSLContext:
    if verify:
        c = ssl.create_default_context(cafile=ca_file) if ca_file else ssl.create_default_context()
    else:
        c = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        c.check_hostname = False
        c.verify_mode = ssl.CERT_NONE
    if version:
        v = getattr(ssl.TLSVersion, version)
        c.minimum_version = v
        c.maximum_version = v
    if ciphers:
        c.set_ciphers(ciphers)  # raises ssl.SSLError when the local OpenSSL has none of them
    return c


async def _handshake(ip: str, port: int, host: str, c: ssl.SSLContext, timeout: float) -> Dict[str, Any]:
    reader = writer = None
    try:
        reader, writer = await asyncio.wait_for(
            asyncio.open_connection(ip, port, ssl=c, server_hostname=host), timeout)
        so = writer.get_extra_info("ssl_object")
        return {"version": so.version(), "cipher": (so.cipher() or [None])[0],
                "der": so.getpeercert(binary_form=True)}
    finally:
        if writer is not None:
            writer.close()


def classify_verify_error(msg: str) -> Tuple[str, str]:
    m = (msg or "").lower()
    if "self-signed" in m or "self signed" in m:
        return "TLS-CERT-SELF-SIGNED", "Certificate is self-signed (not issued by a trusted CA)"
    if "unable to get local issuer" in m or "unable to get issuer" in m or "unable to verify the first" in m:
        return "TLS-CHAIN-INCOMPLETE", "Certificate chain is incomplete (intermediate missing)"
    if "hostname mismatch" in m or "ip address mismatch" in m or "doesn't match" in m:
        return "TLS-HOSTNAME-MISMATCH", "Certificate does not match the host name"
    if "expired" in m:
        return "TLS-CERT-EXPIRED", "TLS certificate has expired"
    return "TLS-VERIFY-FAILED", "TLS certificate verification failed"


def cert_facts(der: bytes, observed: datetime) -> Dict[str, Any]:
    cert = x509.load_der_x509_certificate(der)
    na = cert.not_valid_after_utc
    key = cert.public_key()
    key_desc, weak_key = "unknown", False
    if isinstance(key, rsa.RSAPublicKey):
        key_desc, weak_key = f"RSA-{key.key_size}", key.key_size < 2048
    elif isinstance(key, ec.EllipticCurvePublicKey):
        key_desc, weak_key = f"EC-{key.curve.name}", key.curve.key_size < 256
    sig = getattr(cert.signature_hash_algorithm, "name", None) or "unknown"
    return {"subject": cert.subject.rfc4514_string(), "issuer": cert.issuer.rfc4514_string(),
            "not_after": na.isoformat(), "days_remaining": round((na - observed).total_seconds() / 86400, 2),
            "signature_hash": sig, "public_key": key_desc, "weak_key": weak_key,
            "weak_signature": sig in ("md5", "sha1")}


class TlsScan(Engine):
    manifest = MANIFEST

    def available(self) -> bool:
        return hasattr(ssl, "TLSVersion")

    async def run(self, ctx: JobContext) -> Dict[str, Any]:
        job = ctx.job
        pin = ctx.policy.pin(job.target_url)
        if not job.target_url.lower().startswith("https://"):
            raise JobRejected("unsupported_target", "tls_scan needs an https:// target")
        host, port, ip = pin.host, pin.port, pin.primary
        loc = f"https://{host}:{port}/"
        timeout = 10.0
        observed = datetime.now(timezone.utc)
        findings: List[Dict[str, Any]] = []
        coverage: Dict[str, str] = {}
        await ctx.progress(10, "handshake")

        # 1. verified handshake, then unverified read of the certificate if verification failed
        ctx.policy.revalidate()
        await ctx.spend()
        hr = tls_health.HealthResult(url=loc, observed_at=observed.isoformat(), resolved=list(pin.ips),
                                     connected_ip=ip)
        info: Optional[Dict[str, Any]] = None
        try:
            info = await _handshake(ip, port, host, _ctx(verify=True), timeout)
            hr.tls_verified = True
        except ssl.SSLCertVerificationError as exc:
            hr.tls_verified, hr.tls_verify_error = False, exc.verify_message or str(exc)
        except ssl.SSLError:
            pass  # refused under modern defaults; the certificate is read below with legacy allowed
        except (OSError, asyncio.TimeoutError) as exc:
            return build_result("FAILED", [], {"error": f"connect_failed:{type(exc).__name__}",
                                               "requests": ctx.requests, "pinned_ip": ip})
        if info is None:
            await ctx.spend()
            try:
                legacy = _ctx(verify=False, ciphers="ALL:@SECLEVEL=0")
                try:
                    legacy.minimum_version = ssl.TLSVersion.TLSv1
                except (ValueError, ssl.SSLError):
                    pass
                info = await _handshake(ip, port, host, legacy, timeout)
            except (OSError, asyncio.TimeoutError, ssl.SSLError) as exc:
                return build_result("FAILED", [], {"error": f"handshake_failed:{type(exc).__name__}",
                                                   "requests": ctx.requests, "pinned_ip": ip})
        hr.tls_version = info["version"]
        facts = cert_facts(info["der"], observed) if info.get("der") else None
        cert_ev = [make_evidence("TLS_CERT", facts)] if facts else []
        if facts:
            hr.cert_not_after, hr.cert_days_remaining = facts["not_after"], facts["days_remaining"]
            hr.cert_subject, hr.cert_issuer = facts["subject"], facts["issuer"]

        for f in tls_health.findings_from(hr):  # reuse platform cert rules
            rule, title = f["rule"], f["title"]
            if rule == "TLS-VERIFY-FAILED":
                rule, title = classify_verify_error(hr.tls_verify_error or "")
                if rule == "TLS-CERT-EXPIRED" and any(x["rule_id"] == rule for x in findings):
                    continue
            findings.append(make_finding(
                ENGINE_ID, rule_id=rule, title=title, severity=f["severity"], category="NETWORK", location=loc,
                description=f["detail"], confidence="HIGH", refs=REF_CERT,
                recommendation="Serve a valid certificate from a trusted CA with the full intermediate chain, "
                               "matching the host name, and renew before expiry.",
                evidence=cert_ev))
        if facts and facts["weak_signature"]:
            findings.append(make_finding(ENGINE_ID, rule_id="TLS-CERT-WEAK-SIGNATURE", severity="MEDIUM",
                title=f"Certificate signed with {facts['signature_hash'].upper()}", category="NETWORK",
                location=loc, confidence="HIGH", refs=REF_CERT, evidence=cert_ev,
                recommendation="Reissue the certificate with a SHA-256 (or stronger) signature."))
        if facts and facts["weak_key"]:
            findings.append(make_finding(ENGINE_ID, rule_id="TLS-CERT-WEAK-KEY", severity="MEDIUM",
                title=f"Certificate public key is weak ({facts['public_key']})", category="NETWORK",
                location=loc, confidence="HIGH", refs=REF_TLS, evidence=cert_ev,
                recommendation="Use RSA ≥ 2048 bits or an ECDSA P-256+ key."))

        # 2. protocol support
        await ctx.progress(40, "protocols")
        support: Dict[str, Optional[bool]] = {}
        for attr, label in PROTOCOLS:
            support[label] = await self._probe(ctx, ip, port, host, version=attr,
                                               ciphers="ALL:@SECLEVEL=0" if attr in ("TLSv1", "TLSv1_1") else None)
            if support[label] is None:
                coverage[label] = "local OpenSSL cannot offer this protocol"
        for label, sev in (("TLSv1.0", "MEDIUM"), ("TLSv1.1", "MEDIUM")):
            if support.get(label):
                findings.append(make_finding(ENGINE_ID, rule_id=f"TLS-PROTO-{label.replace('.', '').upper()}",
                    title=f"Deprecated protocol {label} is accepted", severity=sev, category="NETWORK",
                    location=loc, confidence="HIGH", refs=REF_TLS + [{"type": "URL", "value": "https://www.rfc-editor.org/rfc/rfc8996"}],
                    evidence=[make_evidence("TEXT", {"protocol": label, "accepted": True})],
                    recommendation="Disable TLS 1.0 and 1.1 (RFC 8996); allow TLS 1.2 and 1.3 only."))
        if support.get("TLSv1.2") is False and support.get("TLSv1.3") is False:
            findings.append(make_finding(ENGINE_ID, rule_id="TLS-NO-MODERN-PROTOCOL", severity="HIGH",
                title="Neither TLS 1.2 nor TLS 1.3 is accepted", category="NETWORK", location=loc,
                confidence="HIGH", refs=REF_TLS, recommendation="Enable TLS 1.2 and TLS 1.3."))
        elif support.get("TLSv1.3") is False:
            findings.append(make_finding(ENGINE_ID, rule_id="TLS-NO-TLS13", severity="INFO",
                title="TLS 1.3 is not supported", category="NETWORK", location=loc, confidence="HIGH",
                refs=REF_TLS, recommendation="Enable TLS 1.3 alongside TLS 1.2."))

        # 3. cipher suites (TLS <= 1.2; TLS 1.3 suites are all strong)
        await ctx.progress(70, "ciphers")
        weak = await self._probe(ctx, ip, port, host, version=None, ciphers=WEAK_CIPHERS, max12=True)
        if weak is None:
            coverage["weak_ciphers"] = "local OpenSSL cannot offer weak suites"
        elif weak:
            findings.append(make_finding(ENGINE_ID, rule_id="TLS-WEAK-CIPHER", severity="HIGH",
                title="Weak cipher suite accepted (NULL/EXPORT/DES/3DES/RC4/MD5)", category="NETWORK",
                location=loc, confidence="HIGH", refs=REF_TLS + [{"type": "CWE", "value": "CWE-327"}],
                evidence=[make_evidence("TEXT", {"cipher": weak})],
                recommendation="Restrict cipher suites to AEAD (AES-GCM, ChaCha20-Poly1305) with ECDHE."))
        static = await self._probe(ctx, ip, port, host, version=None, ciphers=STATIC_RSA, max12=True)
        if static:
            findings.append(make_finding(ENGINE_ID, rule_id="TLS-NO-FORWARD-SECRECY", severity="LOW",
                title="Static RSA key exchange accepted (no forward secrecy)", category="NETWORK", location=loc,
                confidence="HIGH", refs=REF_TLS, evidence=[make_evidence("TEXT", {"cipher": static})],
                recommendation="Prefer ECDHE key exchange; remove kRSA suites."))

        covered = ["TLS-CERT-EXPIRED", "TLS-CERT-EXPIRING", "TLS-VERIFY-FAILED", "TLS-CERT-SELF-SIGNED",
                   "TLS-CHAIN-INCOMPLETE", "TLS-HOSTNAME-MISMATCH", "TLS-CERT-WEAK-SIGNATURE", "TLS-CERT-WEAK-KEY"]
        covered += [f"TLS-PROTO-{lbl.replace('.', '').upper()}" for lbl in ("TLSv1.0", "TLSv1.1") if support.get(lbl) is not None]
        if support.get("TLSv1.2") is not None and support.get("TLSv1.3") is not None:
            covered += ["TLS-NO-MODERN-PROTOCOL", "TLS-NO-TLS13"]
        if weak is not None:
            covered.append("TLS-WEAK-CIPHER")
        if static is not None:
            covered.append("TLS-NO-FORWARD-SECRECY")
        summary: Dict[str, Any] = {"requests": ctx.requests, "pinned_ip": ip, "tls_version": info["version"],
                                   "protocols": support, "coverage_gaps": coverage, "driver": "native",
                                   "covered_rules": covered}
        if ctx.job.config.get("deep") is True and shutil.which("testssl.sh"):
            await ctx.progress(85, "testssl")
            findings += await self._testssl(ctx, host, port, ip, loc, summary)
        await ctx.progress(100, "done")
        return build_result("SUCCEEDED", findings, summary)

    async def _probe(self, ctx: JobContext, ip: str, port: int, host: str, *, version: Optional[str],
                     ciphers: Optional[str], max12: bool = False):
        """True/cipher-name when accepted, False when refused, None when this host can't probe it."""
        try:
            c = _ctx(verify=False, version=version, ciphers=ciphers)
            if max12:
                c.maximum_version = ssl.TLSVersion.TLSv1_2
                c.minimum_version = ssl.TLSVersion.TLSv1
        except (ssl.SSLError, ValueError, AttributeError):
            return None
        ctx.policy.revalidate()
        await ctx.spend()
        try:
            info = await _handshake(ip, port, host, c, 10.0)
            return info["cipher"] if ciphers and version is None else True
        except ssl.SSLError as exc:
            if any(code in str(exc) for code in LOCAL_UNSUPPORTED):
                return None
            return False
        except (OSError, asyncio.TimeoutError):
            return False

    async def _testssl(self, ctx: JobContext, host: str, port: int, ip: str, loc: str,
                       summary: Dict[str, Any]) -> List[Dict[str, Any]]:
        out = os.path.join(ctx.workdir, "testssl.json")
        ctx.policy.revalidate()
        argv = [shutil.which("testssl.sh"), "--quiet", "--warnings", "off", "--color", "0", "--nodns", "min",
                "--ip", ip, "--connect-timeout", "10", "--openssl-timeout", "10", "--sneaky",
                "-p", "-s", "-S", "--jsonfile", out, f"{host}:{port}"]
        res = await run_tool(argv, timeout_s=min(ctx.limits.max_minutes * 60, 600), cwd=ctx.workdir,
                             env=tool_env(ctx.workdir), memory_limit_mb=2048)
        summary["testssl"] = {"returncode": res.returncode, "timed_out": res.timed_out, "version": TESTSSL_VERSION}
        try:
            with open(out, "rb") as fh:
                rows = json.loads(fh.read(8 * 1024 * 1024))
        except (OSError, ValueError):
            summary["coverage_gaps"]["testssl"] = "no parsable report"
            return []
        found = []
        for r in rows if isinstance(rows, list) else []:
            sev = str(r.get("severity", "")).upper()
            if sev not in ("LOW", "MEDIUM", "HIGH", "CRITICAL", "WARN"):
                continue
            refs = [{"type": "CWE", "value": r["cwe"]}] if str(r.get("cwe", "")).startswith("CWE-") else []
            refs += [{"type": "CVE", "value": c} for c in str(r.get("cve", "")).split() if c.startswith("CVE-")]
            found.append(make_finding(ENGINE_ID, rule_id=f"TESTSSL-{r.get('id', 'unknown')}",
                title=f"testssl: {r.get('id')}", severity="LOW" if sev == "WARN" else sev, category="NETWORK",
                location=loc, description=str(r.get("finding", "")), confidence="MEDIUM", refs=refs,
                evidence=[make_evidence("TEXT", {"id": r.get("id"), "finding": r.get("finding")})]))
        return found


ENGINE = TlsScan
