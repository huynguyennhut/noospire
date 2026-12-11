import json

import pytest

from conftest import stub_resolver
from noospire_runner.egress import EgressPolicy
from noospire_runner.engines.base import Job, JobContext, Limits
from noospire_runner.engines.nuclei_safe import parse_jsonl
from noospire_runner.engines.zap_baseline import parse_report
from noospire_runner.result import (EVIDENCE_MAX_BYTES, build_result, fingerprint, make_evidence,
                                    make_finding, normalize_location, validate_result)


def test_location_normalization():
    a = normalize_location("HTTPS://App.Example.com:443//login/?b=2&a=secret#frag")
    assert a == "https://app.example.com/login?a=&b="
    assert normalize_location("http://h.example:8080/x") == "http://h.example:8080/x"


def test_fingerprint_stable_and_discriminating():
    f1 = fingerprint("zap_baseline", "ZAP-10038", "https://a.example/p?token=1", "q")
    f2 = fingerprint("zap_baseline", "zap-10038", "https://A.example:443/p/?token=2#x", "Q")
    assert f1 == f2 and f1.startswith("zap_baseline:")
    assert f1 != fingerprint("zap_baseline", "ZAP-10038", "https://a.example/p", "other")
    assert f1 != fingerprint("zap_baseline", "ZAP-10020", "https://a.example/p?token=1", "q")
    assert f1 != fingerprint("nuclei_safe", "ZAP-10038", "https://a.example/p?token=1", "q")


def test_evidence_redacted():
    ev = make_evidence("HTTP_EXCHANGE", {
        "cookie": "sid=abc", "Authorization": "Bearer abcdefghijklmnop",
        "note": "Authorization: Bearer abcdefghijklmnopqrstu and eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.c2lnbmF0dXJlX3g",
        "nested": {"set-cookie": "x=y", "email": "alice@example.com"}})
    blob = json.dumps(ev["data"])
    assert "abc" not in ev["data"]["cookie"]
    assert "abcdefghijklmnop" not in blob and "eyJhbGci" not in blob and "alice@example.com" not in blob
    # the copy a report may show with real data keeps personal data, never secrets
    full = json.dumps(ev["full"])
    assert "alice@example.com" in full and "abcdefghijklmnop" not in full and "eyJhbGci" not in full and "sid=abc" not in full


def test_unmasked_only_when_allowed():
    from noospire_runner.result import UNMASKED
    data = {"note": "password=hunter2secret", "cookie": "sid=abc123", "body": "<html>", "own": "nrn_abc_def123"}
    assert "hunter2secret" not in json.dumps(make_evidence("TEXT", data))
    tok = UNMASKED.set(True)
    try:
        ev = make_evidence("TEXT", data)
    finally:
        UNMASKED.reset(tok)
    assert "hunter2secret" not in json.dumps(ev["data"])
    assert ev["full"]["note"] == "password=hunter2secret" and ev["full"]["cookie"] == "sid=abc123"
    assert ev["full"]["body"] == "[REDACTED]" and "nrn_abc" not in json.dumps(ev)


def test_public_url_paths_stay_readable():
    url = "https://edu.example/bai-viet/cach-chon-nganh-phu-hop-voi-ban-than-trong-nam-hoc-2027-2028"
    num = "https://edu.example/khoa-hoc/khoa-2k9-1718000000000"
    ev = make_evidence("TEXT", {"url": url, "num": num})
    assert ev["data"] == {"url": url, "num": num} and "full" not in ev
    secret = "https://edu.example/reset/" + "aZ9" * 20
    assert "REDACTED" in make_evidence("TEXT", {"u": secret})["data"]["u"]
    assert "REDACTED" in make_evidence("TEXT", {"u": "https://edu.example/p?card=4111111111111111"})["data"]["u"]


def test_evidence_capped():
    ev = make_evidence("TEXT", {f"k{i}": "ab " * 600 for i in range(40)})
    assert len(json.dumps(ev["data"]).encode()) <= EVIDENCE_MAX_BYTES
    assert ev["data"]["truncated"] is True


def test_build_result_dedupes_and_validates():
    f = make_finding("tls_scan", rule_id="R1", title="t", severity="High", category="NETWORK",
                     location="https://h.example/", evidence=[make_evidence("TEXT", {"a": 1})])
    g = make_finding("tls_scan", rule_id="R1", title="t", severity="High", category="NETWORK",
                     location="https://h.example", evidence=[make_evidence("TEXT", {"a": 2})])
    res = build_result("SUCCEEDED", [f, g], {"requests": 2})
    assert len(res["findings"]) == 1 and len(res["findings"][0]["evidence"]) == 2
    assert res["findings"][0]["severity"] == "HIGH"
    with pytest.raises(ValueError):
        validate_result({"status": "DONE", "summary": {}, "findings": []})


def _ctx(hosts=("app.example.com",)):
    pol = EgressPolicy(hosts, resolver=stub_resolver({}))
    job = Job(id="j1", engine_id="x", target_url="https://app.example.com/", allow_hosts=list(hosts),
              limits={}, config={})
    async def progress(*_):
        pass
    return JobContext(job=job, policy=pol, limits=Limits(100, 5, 2), workdir="/tmp", progress=progress)


ZAP_REPORT = {"site": [{"@name": "https://app.example.com", "alerts": [
    {"pluginid": "10038", "name": "Content Security Policy (CSP) Header Not Set", "riskcode": "2",
     "confidence": "3", "desc": "<p>CSP missing</p>", "solution": "<p>Set CSP</p>", "cweid": "693",
     "wascid": "15", "reference": "<p>https://developer.mozilla.org/csp</p>",
     "instances": [{"uri": "https://app.example.com/?session=abc", "method": "GET", "param": "",
                    "evidence": "", "otherinfo": "Cookie: sid=topsecretvalue"},
                   {"uri": "https://tracker.thirdparty.net/x", "method": "GET", "param": ""}]},
    {"pluginid": "10096", "name": "Timestamp", "riskcode": "0", "confidence": "0",
     "instances": [{"uri": "https://app.example.com/"}]}]}]}


def test_zap_parse_scope_filter_and_stable_fingerprints():
    s1, s2 = {}, {}
    a = parse_report(ZAP_REPORT, _ctx(), s1)
    b = parse_report(ZAP_REPORT, _ctx(), s2)
    assert len(a) == 1 and s1["out_of_scope_dropped"] == 1
    f = a[0]
    assert f["rule_id"] == "ZAP-10038" and f["severity"] == "MEDIUM" and f["confidence"] == "HIGH"
    assert {"type": "CWE", "value": "CWE-693"} in f["refs"]
    assert {r["type"] for r in f["refs"]} <= {"CWE", "CVE", "OWASP", "URL"}  # control-plane enum
    assert f["location"] == "https://app.example.com/?session="
    assert "topsecretvalue" not in json.dumps(f)
    assert [x["fingerprint"] for x in a] == [x["fingerprint"] for x in b]


def test_nuclei_parse_scope_and_deny_filter():
    rows = [
        {"template-id": "tech-detect", "matcher-name": "nginx", "type": "http",
         "matched-at": "https://app.example.com/", "info": {"name": "Wappalyzer", "severity": "info",
                                                            "tags": ["tech"]}},
        {"template-id": "git-config", "type": "http", "matched-at": "https://app.example.com/.git/config",
         "info": {"name": "Git config", "severity": "medium", "tags": ["exposure", "config"],
                  "classification": {"cwe-id": ["cwe-200"]}}, "extracted-results": ["token=ghp_" + "a" * 30]},
        {"template-id": "evil", "type": "http", "matched-at": "https://app.example.com/",
         "info": {"name": "x", "severity": "high", "tags": ["intrusive"]}},
        {"template-id": "tech-detect", "type": "http", "matched-at": "https://other.example.org/",
         "info": {"name": "x", "severity": "info", "tags": ["tech"]}},
    ]
    raw = "\n".join(json.dumps(r) for r in rows).encode() + b"\nnot json\n"
    s = {}
    out = parse_jsonl(raw, _ctx(), s)
    assert [f["rule_id"] for f in out] == ["NUCLEI-tech-detect:nginx", "NUCLEI-git-config"]
    assert out[1]["severity"] == "MEDIUM" and {"type": "CWE", "value": "CWE-200"} in out[1]["refs"]
    assert "ghp_" + "a" * 30 not in json.dumps(out)
    assert s["out_of_scope_dropped"] == 2 and s["unparsable_lines"] == 1
