"""Control-plane client and runner loop against an httpx MockTransport (no network)."""
import json

import httpx
import pytest

from conftest import TOKEN, stub_resolver
from noospire_runner.agent import Runner
from noospire_runner.client import ControlClient, ControlError, JobBindingError, LeaseLost
from noospire_runner.engines.base import Engine, base_manifest
from noospire_runner.result import build_result, make_finding

PUBLIC = "93.184.216.34"


class FakePlane:
    """Minimal server side of /api/runner/v1 enforcing lease ownership like the contract says."""

    def __init__(self, jobs=None):
        self.queue = list(jobs or [])
        self.leased = {}
        self.completed = {}
        self.calls = []
        self.fail_next = []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        assert request.headers["authorization"] == f"Bearer {TOKEN}"
        path = request.url.path
        body = json.loads(request.content or b"{}")
        self.calls.append((path, body, dict(request.headers)))
        if self.fail_next:
            return self.fail_next.pop(0)
        if path.endswith("/heartbeat"):
            return httpx.Response(200, json={"ok": True})
        if path.endswith("/lease"):
            out = [j for j in self.queue if j["engine_id"] in body["engines"]][: body["max"]]
            for j in out:
                self.queue.remove(j)
                self.leased[j["id"]] = j
            return httpx.Response(200, json={"jobs": out})
        jid = path.split("/")[-2]
        if jid not in self.leased:
            return httpx.Response(404, json={"error": "not_found"})
        if path.endswith("/progress"):
            return httpx.Response(200, json={"ok": True})
        if path.endswith("/complete"):
            self.completed[jid] = body
            del self.leased[jid]
            return httpx.Response(200, json={"ok": True})
        return httpx.Response(404, json={"error": "not_found"})


def client(cfg, plane, sleeps=None):
    sl = sleeps if sleeps is not None else []

    async def sleep(d):
        sl.append(d)
    return ControlClient(cfg, transport=httpx.MockTransport(plane), sleep=sleep, rng=lambda: 0.5)


class FakeEngine(Engine):
    manifest = base_manifest(id="fake_engine", name="Fake", version="1", category="WEB", tier="L1",
                             capabilities=[], asset_types=["WEB"], config_schema={}, timeout_s=60,
                             rate_limit={"rps": 5, "max_requests": 10}, docs={"vi": "x", "en": "x"},
                             normalization={"fingerprint": "rule"})
    ran = []

    async def run(self, ctx):
        FakeEngine.ran.append(ctx.job.id)
        ctx.policy.pin(ctx.job.target_url)
        await ctx.progress(50, "half")
        await ctx.spend()
        return build_result("SUCCEEDED", [make_finding("fake_engine", rule_id="R", title="t", severity="LOW",
                                                       category="WEB", location=ctx.job.target_url)], {})


def job(jid, host="app.example.com", engine="fake_engine", url=None):
    return {"id": jid, "engine_id": engine, "timeout_s": 60,
            "input": {"target_url": url or f"https://{host}/", "allow_hosts": [host],
                      "limits": {"rps": 5, "max_requests": 10}}}


def runner(cfg, plane, table=None):
    FakeEngine.ran = []
    return Runner(cfg, client=client(cfg, plane), registry={"fake_engine": FakeEngine()},
                  resolver=stub_resolver(table or {"app.example.com": [PUBLIC]}))


async def test_heartbeat_sends_manifests_and_token(cfg):
    plane = FakePlane()
    r = runner(cfg, plane)
    await r.heartbeat()
    path, body, headers = plane.calls[0]
    assert path == "/api/runner/v1/heartbeat" and body["engines"][0]["id"] == "fake_engine"
    assert body["version"] and "user-agent" in headers


async def test_retries_with_jitter_then_succeeds(cfg):
    plane = FakePlane()
    plane.fail_next = [httpx.Response(503), httpx.Response(429, headers={"Retry-After": "7"})]
    sleeps = []
    c = client(cfg, plane, sleeps)
    await c.heartbeat("1", [])
    assert sleeps == [0.5, 7.0]  # 1*2^0*0.5 jitter, then Retry-After wins over 1.0


async def test_client_error_not_retried(cfg):
    plane = FakePlane()
    plane.fail_next = [httpx.Response(401, json={"error": "invalid_token"})]
    c = client(cfg, plane)
    with pytest.raises(ControlError) as e:
        await c.heartbeat("1", [])
    assert e.value.status == 401 and e.value.code == "invalid_token" and len(plane.calls) == 1


async def test_redirect_refused_token_not_forwarded(cfg):
    plane = FakePlane()
    plane.fail_next = [httpx.Response(302, headers={"Location": "https://evil.example/steal"})]
    c = client(cfg, plane)
    with pytest.raises(ControlError, match="redirect_refused"):
        await c.heartbeat("1", [])
    assert len(plane.calls) == 1


async def test_transport_errors_exhaust_retries(cfg):
    def boom(request):
        raise httpx.ConnectError("down")
    sleeps = []
    c = ControlClient(cfg, transport=httpx.MockTransport(boom), sleep=lambda d: _rec(sleeps, d), rng=lambda: 1.0)
    with pytest.raises(ControlError):
        await c.lease(["fake_engine"], 1)
    assert sleeps == [1.0, 2.0, 4.0, 8.0]


async def _rec(lst, d):
    lst.append(d)


async def test_complete_only_leased_job(cfg):
    plane = FakePlane([job("j1")])
    c = client(cfg, plane)
    with pytest.raises(JobBindingError):
        await c.complete("someone-elses-job", build_result("SUCCEEDED", [], {}))
    with pytest.raises(JobBindingError):
        await c.progress("someone-elses-job", 10)
    assert plane.calls == []  # nothing was sent
    [leased] = await c.lease(["fake_engine"], 1)
    await c.complete(leased["id"], build_result("SUCCEEDED", [], {}))
    assert "j1" in plane.completed
    with pytest.raises(JobBindingError):  # cannot complete twice
        await c.complete("j1", build_result("SUCCEEDED", [], {}))
    idem = [h for p, _, h in plane.calls if p.endswith("/complete")][0]["idempotency-key"]
    assert idem == "complete-j1"


async def test_control_plane_error_shape(cfg):
    plane = FakePlane([job("j1")])
    c = client(cfg, plane)
    await c.lease(["fake_engine"], 1)
    plane.fail_next = [httpx.Response(409, json={"error": {"code": "lease_expired", "message": "Lease expired"}})]
    with pytest.raises(LeaseLost) as e:
        await c.progress("j1", 10)
    assert e.value.code == "lease_expired"


async def test_lease_lost_on_progress(cfg):
    plane = FakePlane([job("j1")])
    c = client(cfg, plane)
    await c.lease(["fake_engine"], 1)
    plane.leased.clear()  # lease expired server-side
    with pytest.raises(LeaseLost):
        await c.progress("j1", 10)


async def test_tick_runs_job_end_to_end(cfg):
    plane = FakePlane([job("j1"), job("j2", engine="zap_baseline")])
    r = runner(cfg, plane)
    assert await r.tick() == 1  # only advertised engines are leased
    for t in list(r.running):
        await t
    body = plane.completed["j1"]
    assert body["status"] == "SUCCEEDED" and body["findings"][0]["fingerprint"].startswith("fake_engine:")
    assert body["summary"]["requests"] == 1 and body["summary"]["runner_version"]
    assert any(p.endswith("/j1/progress") for p, _, _ in plane.calls)
    assert [j["id"] for j in plane.queue] == ["j2"]


async def test_private_target_refused_before_engine_runs(cfg):
    plane = FakePlane([job("j1", host="intranet.example.com")])
    r = runner(cfg, plane, {"intranet.example.com": ["10.0.0.8"]})
    await r.tick()
    for t in list(r.running):
        await t
    assert FakeEngine.ran == []
    assert plane.completed["j1"]["status"] == "FAILED"
    assert plane.completed["j1"]["summary"]["error"] == "egress_denied:private_address"
    assert plane.completed["j1"]["summary"]["retryable"] is False  # control plane must not retry a policy refusal


async def test_target_outside_allow_hosts_refused(cfg):
    plane = FakePlane([job("j1", url="https://evil.example.net/")])
    r = runner(cfg, plane, {"app.example.com": [PUBLIC], "evil.example.net": [PUBLIC]})
    await r.tick()
    for t in list(r.running):
        await t
    assert FakeEngine.ran == []
    assert plane.completed["j1"]["summary"]["error"] == "egress_denied:out_of_scope"


async def test_unadvertised_engine_job_failed_not_run(cfg):
    plane = FakePlane()
    r = runner(cfg, plane)
    r.client.leased["jx"] = "zap_baseline"
    plane.leased["jx"] = {}
    res = await r.execute(job("jx", engine="zap_baseline"))
    assert res["status"] == "FAILED" and plane.completed["jx"]["summary"]["error"].startswith("rejected:")


async def test_execute_does_not_complete_unleased_job(cfg):
    plane = FakePlane()
    r = runner(cfg, plane)
    res = await r.execute(job("forged"))  # never leased by this runner
    assert res["status"] == "NOT_LEASED" and FakeEngine.ran == []
    assert not any(p.endswith("/complete") for p, _, _ in plane.calls)
