import os

import pytest

from conftest import TOKEN
from noospire_runner.config import ConfigError, RunnerConfig, Secret


def env(**kw):
    base = {"NOOSPIRE_CONTROL_URL": "https://dash.example.test", "NOOSPIRE_RUNNER_TOKEN": TOKEN}
    base.update(kw)
    return {k: v for k, v in base.items() if v is not None}


@pytest.mark.parametrize("url", ["http://dash.example.test", "ftp://x", "https://u:p@dash.example.test",
                                 "https://dash.example.test/?q=1", "", "dash.example.test"])
def test_control_url_policy(url):
    with pytest.raises(ConfigError):
        RunnerConfig.from_env(env(NOOSPIRE_CONTROL_URL=url))


@pytest.mark.parametrize("url", ["http://localhost:8787", "http://127.0.0.1:9", "https://dash.example.test/"])
def test_control_url_allowed(url):
    assert RunnerConfig.from_env(env(NOOSPIRE_CONTROL_URL=url)).control_url.startswith(url.split(":")[0])


def test_token_never_in_repr_or_errors():
    cfg = RunnerConfig.from_env(env())
    assert TOKEN not in repr(cfg) and TOKEN not in str(cfg.token) and f"{cfg.token}" == "***"
    with pytest.raises(ConfigError) as e:
        RunnerConfig.from_env(env(NOOSPIRE_RUNNER_TOKEN="nst_notarunnertoken_secretvalue123"))
    assert "secretvalue123" not in str(e.value)


@pytest.mark.parametrize("tok", ["nrn_ABCD1234_" + "a" * 40, "nrn_abc_" + "a" * 40, "nrn_abcd1234_" + "a" * 39])
def test_token_shape_matches_control_plane(tok):
    with pytest.raises(ConfigError):
        RunnerConfig.from_env(env(NOOSPIRE_RUNNER_TOKEN=tok))


def test_token_file(tmp_path):
    f = tmp_path / "tok"
    f.write_text(TOKEN + "\n")
    os.chmod(f, 0o600)
    cfg = RunnerConfig.from_env(env(NOOSPIRE_RUNNER_TOKEN=None, NOOSPIRE_RUNNER_TOKEN_FILE=str(f)))
    assert cfg.token.reveal() == TOKEN
    os.chmod(f, 0o644)
    with pytest.raises(ConfigError, match="world-readable"):
        RunnerConfig.from_env(env(NOOSPIRE_RUNNER_TOKEN=None, NOOSPIRE_RUNNER_TOKEN_FILE=str(f)))
    with pytest.raises(ConfigError):
        RunnerConfig.from_env(env(NOOSPIRE_RUNNER_TOKEN_FILE=str(f)))  # both set


def test_lab_cidrs_need_lab_flag_and_private_space():
    with pytest.raises(ConfigError):
        RunnerConfig.from_env(env(NOOSPIRE_RUNNER_LAB_CIDRS="172.31.250.0/24"))
    with pytest.raises(ConfigError):
        RunnerConfig.from_env(env(NOOSPIRE_RUNNER_LAB="1", NOOSPIRE_RUNNER_LAB_CIDRS="8.8.8.0/24"))
    with pytest.raises(ConfigError):
        RunnerConfig.from_env(env(NOOSPIRE_RUNNER_LAB="1", NOOSPIRE_RUNNER_LAB_CIDRS="10.0.0.0/8"))
    with pytest.raises(ConfigError, match="loopback"):  # never with a staging/production control plane
        RunnerConfig.from_env(env(NOOSPIRE_RUNNER_LAB="1", NOOSPIRE_RUNNER_LAB_CIDRS="172.31.250.0/24"))
    cfg = RunnerConfig.from_env(env(NOOSPIRE_CONTROL_URL="http://127.0.0.1:8810", NOOSPIRE_RUNNER_LAB="1",
                                    NOOSPIRE_RUNNER_LAB_CIDRS="172.31.250.0/24"))
    assert cfg.lab_mode


def test_unknown_engine_and_bounds():
    with pytest.raises(ConfigError):
        RunnerConfig.from_env(env(NOOSPIRE_RUNNER_ENGINES="tls_scan,sqlmap"))
    with pytest.raises(ConfigError):
        RunnerConfig.from_env(env(NOOSPIRE_RUNNER_MAX_JOBS="9"))
    assert repr(Secret("x")) == "Secret('***')"
