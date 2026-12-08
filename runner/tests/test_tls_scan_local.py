"""tls_scan against a synthetic local TLS server (lab mode, 127.0.0.0/8 only). Local synthetic test."""
import asyncio
import datetime
import ipaddress
import ssl

import pytest
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import NameOID

from conftest import stub_resolver
from noospire_runner.egress import EgressPolicy
from noospire_runner.engines.base import Job, JobContext, Limits
from noospire_runner.engines.tls_scan import TlsScan, classify_verify_error


def _selfsigned(tmp_path, days=5):
    key = ec.generate_private_key(ec.SECP256R1())
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "lab.local")])
    now = datetime.datetime.now(datetime.timezone.utc)
    cert = (x509.CertificateBuilder().subject_name(name).issuer_name(name).public_key(key.public_key())
            .serial_number(1).not_valid_before(now - datetime.timedelta(days=1))
            .not_valid_after(now + datetime.timedelta(days=days))
            .add_extension(x509.SubjectAlternativeName([x509.DNSName("lab.local")]), False)
            .sign(key, hashes.SHA256()))
    c, k = tmp_path / "c.pem", tmp_path / "k.pem"
    c.write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    k.write_bytes(key.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                                    serialization.NoEncryption()))
    return str(c), str(k)


async def test_tls_scan_flags_self_signed_and_expiring(tmp_path):
    cert, key = _selfsigned(tmp_path)
    sctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    sctx.load_cert_chain(cert, key)
    sctx.maximum_version = ssl.TLSVersion.TLSv1_2  # no TLS 1.3 -> INFO finding

    async def handle(r, w):
        w.close()
    server = await asyncio.start_server(handle, "127.0.0.1", 0, ssl=sctx)
    port = server.sockets[0].getsockname()[1]
    try:
        policy = EgressPolicy(["lab.local"], lab_cidrs=(ipaddress.ip_network("127.0.0.0/24"),),
                              resolver=stub_resolver({"lab.local": ["127.0.0.1"]}))
        job = Job(id="t1", engine_id="tls_scan", target_url=f"https://lab.local:{port}/",
                  allow_hosts=["lab.local"], limits={}, config={})
        steps = []

        async def progress(p, m):
            steps.append(m)
        ctx = JobContext(job=job, policy=policy, limits=Limits(50, 5, 50), workdir=str(tmp_path),
                         progress=progress, lab_mode=True)
        res = await TlsScan().run(ctx)
    finally:
        server.close()
        await server.wait_closed()
    rules = {f["rule_id"] for f in res["findings"]}
    assert res["status"] == "SUCCEEDED", res
    assert "TLS-CERT-SELF-SIGNED" in rules and "TLS-CERT-EXPIRING" in rules and "TLS-NO-TLS13" in rules
    assert res["summary"]["pinned_ip"] == "127.0.0.1" and res["summary"]["protocols"]["TLSv1.2"] is True
    assert 0 < ctx.requests <= 50 and steps[-1] == "done"
    cov = set(res["summary"]["covered_rules"])
    assert {"TLS-CERT-SELF-SIGNED", "TLS-PROTO-TLSV10", "TLS-NO-TLS13"} <= cov
    fps = {f["fingerprint"] for f in res["findings"]}
    assert all(fp.startswith("tls_scan:") for fp in fps)


def test_tls_scan_refuses_private_without_lab(tmp_path):
    from noospire_runner.egress import EgressDenied
    policy = EgressPolicy(["lab.local"], resolver=stub_resolver({"lab.local": ["127.0.0.1"]}))
    job = Job(id="t1", engine_id="tls_scan", target_url="https://lab.local/", allow_hosts=["lab.local"],
              limits={}, config={})

    async def progress(*_):
        pass
    ctx = JobContext(job=job, policy=policy, limits=Limits(50, 5, 5), workdir=str(tmp_path), progress=progress)
    with pytest.raises(EgressDenied):
        asyncio.run(TlsScan().run(ctx))


@pytest.mark.parametrize("msg,rule", [
    ("self-signed certificate", "TLS-CERT-SELF-SIGNED"),
    ("unable to get local issuer certificate", "TLS-CHAIN-INCOMPLETE"),
    ("Hostname mismatch, certificate is not valid for 'x'.", "TLS-HOSTNAME-MISMATCH"),
    ("certificate has expired", "TLS-CERT-EXPIRED"),
    ("weird", "TLS-VERIFY-FAILED")])
def test_verify_error_classification(msg, rule):
    assert classify_verify_error(msg)[0] == rule
