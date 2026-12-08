"""Tool command lines stay inside the safe envelope."""
import pytest

from conftest import stub_resolver
from noospire_runner.egress import EgressPolicy
from noospire_runner.engines.base import Job, JobContext, JobRejected, Limits
from noospire_runner.engines.nuclei_safe import DENY_TAGS, NucleiSafe
from noospire_runner.engines.zap_baseline import ZapBaseline


def ctx(config=None, lab=False, limits=None):
    job = Job(id="j1", engine_id="x", target_url="https://app.example.com/", allow_hosts=["app.example.com"],
              limits={}, config=config or {})
    async def progress(*_):
        pass
    return JobContext(job=job, policy=EgressPolicy(["app.example.com"], resolver=stub_resolver({})),
                      limits=limits or Limits(1000, 10, 5), workdir="/tmp/w", progress=progress, lab_mode=lab)


def test_nuclei_argv_curated():
    argv = NucleiSafe().argv(ctx(), "/tmp/w/out.jsonl")
    tags = argv[argv.index("-tags") + 1].split(",")
    assert set(tags) == {"tech", "misconfig", "exposure"}
    etags = argv[argv.index("-etags") + 1].split(",")
    for t in ("intrusive", "dos", "fuzz"):
        assert t in etags
    assert not set(tags) & set(DENY_TAGS)
    for flag in ("-lna", "-dr", "-ni", "-duc", "-rl", "-severity"):
        assert flag in argv
    for forbidden in ("-headless", "-code", "-dast", "-fuzz", "-fr", "-w", "-itags", "-iserver"):
        assert forbidden not in argv
    assert argv[argv.index("-pt") + 1] == "http,ssl"


def test_nuclei_rejects_tags_outside_allow_list():
    with pytest.raises(JobRejected):
        NucleiSafe().argv(ctx({"tags": ["tech", "intrusive"]}), "/tmp/o")
    with pytest.raises(JobRejected):
        NucleiSafe().argv(ctx({"severity": ["info", "everything"]}), "/tmp/o")


def test_nuclei_lab_mode_drops_local_network_restriction_only():
    assert "-lna" not in NucleiSafe().argv(ctx(lab=True), "/tmp/o")


def test_zap_argv_passive_only(monkeypatch):
    monkeypatch.setattr("noospire_runner.engines.zap_baseline.zap_script", lambda: "/zap/zap-baseline.py")
    argv = ZapBaseline().argv(ctx(limits=Limits(1000, 15, 5)), "np-j1.json", "/tmp/w/zaphome")
    assert argv[0] == "/zap/zap-baseline.py"
    for forbidden in ("-j", "-a", "-c", "-u", "-n", "--hook", "-r", "-x"):
        assert forbidden not in argv
    assert argv[argv.index("-T") + 1] == "15" and int(argv[argv.index("-m") + 1]) <= 5
    z = argv[argv.index("-z") + 1]
    assert "dnsTtlSuccessfulQueries=-1" in z and "spider.thread=1" in z


def test_limits_clamped_to_manifest():
    eng = NucleiSafe()
    job = Job(id="j", engine_id="nuclei_safe", target_url="https://a.example/", allow_hosts=["a.example"],
              limits={"rps": 1000, "max_minutes": 999, "max_requests": 10 ** 9}, config={})
    lim = eng.limits_for(job)
    assert lim.rps == 5 and lim.max_minutes == 15 and lim.max_requests == 3000
