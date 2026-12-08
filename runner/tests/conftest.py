import sys
from pathlib import Path

import pytest

RUNNER = Path(__file__).resolve().parents[1]
if str(RUNNER) not in sys.path:
    sys.path.insert(0, str(RUNNER))

TOKEN = "nrn_abcd1234_" + "s" * 40


def stub_resolver(table):
    """Resolver stub: no real DNS in tests. ``table`` maps host -> list of IPs (mutable)."""
    def resolve(host, port):
        if host not in table:
            from noospire_runner.egress import EgressDenied
            raise EgressDenied("dns_failed", host)
        return list(table[host])
    return resolve


@pytest.fixture
def cfg(tmp_path):
    from noospire_runner.config import RunnerConfig
    return RunnerConfig.from_env({"NOOSPIRE_CONTROL_URL": "https://control.example.test",
                                  "NOOSPIRE_RUNNER_TOKEN": TOKEN,
                                  "NOOSPIRE_RUNNER_WORKDIR": str(tmp_path / "work")})
