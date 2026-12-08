"""Runner configuration from the environment.

- ``NOOSPIRE_CONTROL_URL``: control plane origin. HTTPS only; plain HTTP is accepted for
  localhost / loopback only. No credentials, query or fragment.
- ``NOOSPIRE_RUNNER_TOKEN`` or ``NOOSPIRE_RUNNER_TOKEN_FILE``: ``nrn_<prefix>_<secret>``.
  The token is held in :class:`Secret`, whose repr/str never reveal it, and is never logged.
- ``NOOSPIRE_RUNNER_LAB=1`` + ``NOOSPIRE_RUNNER_LAB_CIDRS``: authorized local lab only. Lets
  jobs reach the listed private CIDRs (RFC1918 / ULA / loopback subsets). Metadata,
  link-local, multicast and unspecified addresses stay blocked in every mode.
"""

from __future__ import annotations

import ipaddress
import os
import re
import stat
from dataclasses import dataclass, field
from pathlib import Path
from typing import List, Mapping, Optional, Tuple
from urllib.parse import urlsplit

from ._backend import SSRFProtector

TOKEN_RE = re.compile(r"^nrn_[a-z0-9]{8}_[a-z0-9]{40}$")  # same as the control plane (runner-api.ts)
LOCAL_HOSTS = {"localhost", "127.0.0.1", "::1"}
ENGINE_IDS = ("tls_scan", "zap_baseline", "nuclei_safe")


class ConfigError(ValueError):
    pass


class Secret:
    """Opaque holder; repr/str/format never reveal the value."""

    __slots__ = ("_v",)

    def __init__(self, value: str) -> None:
        self._v = value

    def reveal(self) -> str:
        return self._v

    def __repr__(self) -> str:
        return "Secret('***')"

    __str__ = __repr__

    def __format__(self, spec: str) -> str:
        return "***"


def validate_control_url(url: str) -> str:
    try:
        p = urlsplit((url or "").strip())
        host = (p.hostname or "").lower()
        _ = p.port
    except ValueError as exc:
        raise ConfigError(f"NOOSPIRE_CONTROL_URL is malformed: {exc}") from None
    if not host:
        raise ConfigError("NOOSPIRE_CONTROL_URL must include a host")
    if p.username or p.password:
        raise ConfigError("NOOSPIRE_CONTROL_URL must not embed credentials")
    if p.query or p.fragment:
        raise ConfigError("NOOSPIRE_CONTROL_URL must not carry a query or fragment")
    if p.scheme == "https":
        pass
    elif p.scheme == "http" and host in LOCAL_HOSTS:
        pass
    else:
        raise ConfigError("NOOSPIRE_CONTROL_URL must be https:// (http:// only for localhost)")
    return f"{p.scheme}://{p.netloc}{p.path.rstrip('/')}"


def load_token(env: Mapping[str, str]) -> Secret:
    raw = env.get("NOOSPIRE_RUNNER_TOKEN")
    path = env.get("NOOSPIRE_RUNNER_TOKEN_FILE")
    if raw and path:
        raise ConfigError("set only one of NOOSPIRE_RUNNER_TOKEN / NOOSPIRE_RUNNER_TOKEN_FILE")
    if path:
        f = Path(path)
        try:
            st = f.stat()
        except OSError:
            raise ConfigError("NOOSPIRE_RUNNER_TOKEN_FILE is not readable") from None
        if st.st_mode & stat.S_IWOTH or st.st_mode & stat.S_IROTH:
            raise ConfigError("NOOSPIRE_RUNNER_TOKEN_FILE must not be world-readable (chmod 600/640)")
        raw = f.read_text(encoding="utf-8")
    raw = (raw or "").strip()
    if not raw:
        raise ConfigError("NOOSPIRE_RUNNER_TOKEN or NOOSPIRE_RUNNER_TOKEN_FILE is required")
    if not TOKEN_RE.match(raw):
        # Never echo the value; only its shape is wrong.
        raise ConfigError("runner token has an unexpected shape (expected nrn_<prefix>_<secret>)")
    return Secret(raw)


def parse_lab_cidrs(value: str) -> Tuple[ipaddress._BaseNetwork, ...]:
    nets = []
    for part in [x.strip() for x in (value or "").split(",") if x.strip()]:
        try:
            net = ipaddress.ip_network(part, strict=False)
        except ValueError:
            raise ConfigError(f"invalid lab CIDR {part!r}") from None
        if not any(net.subnet_of(lab) for lab in SSRFProtector.ALLOWED_LAB_NETWORKS
                   if lab.version == net.version):
            raise ConfigError(f"lab CIDR {part} is not inside RFC1918/ULA/loopback space")
        if net.num_addresses > 65536:
            raise ConfigError(f"lab CIDR {part} is too broad (max /16)")
        nets.append(net)
    return tuple(nets)


def _int(env: Mapping[str, str], key: str, default: int, lo: int, hi: int) -> int:
    try:
        v = int(env.get(key, default))
    except (TypeError, ValueError):
        raise ConfigError(f"{key} must be an integer") from None
    if not lo <= v <= hi:
        raise ConfigError(f"{key} must be between {lo} and {hi}")
    return v


@dataclass(frozen=True)
class RunnerConfig:
    control_url: str
    token: Secret = field(repr=False)
    max_jobs: int = 1
    poll_s: int = 15
    heartbeat_s: int = 60
    engines: Tuple[str, ...] = ENGINE_IDS
    workdir: str = "/tmp/noospire-runner"
    control_ca_file: Optional[str] = None
    lab_cidrs: Tuple[ipaddress._BaseNetwork, ...] = ()
    nuclei_templates: str = "/opt/nuclei-curated"

    @property
    def lab_mode(self) -> bool:
        return bool(self.lab_cidrs)

    @classmethod
    def from_env(cls, env: Optional[Mapping[str, str]] = None) -> "RunnerConfig":
        env = os.environ if env is None else env
        control = validate_control_url(env.get("NOOSPIRE_CONTROL_URL", ""))
        token = load_token(env)
        engines: List[str] = [e.strip() for e in env.get("NOOSPIRE_RUNNER_ENGINES", ",".join(ENGINE_IDS)).split(",")
                              if e.strip()]
        unknown = sorted(set(engines) - set(ENGINE_IDS))
        if unknown:
            raise ConfigError(f"unknown engines in NOOSPIRE_RUNNER_ENGINES: {', '.join(unknown)}")
        lab_cidrs: Tuple[ipaddress._BaseNetwork, ...] = ()
        if env.get("NOOSPIRE_RUNNER_LAB_CIDRS"):
            if env.get("NOOSPIRE_RUNNER_LAB") != "1":
                raise ConfigError("NOOSPIRE_RUNNER_LAB_CIDRS requires NOOSPIRE_RUNNER_LAB=1 (local lab only)")
            lab_cidrs = parse_lab_cidrs(env["NOOSPIRE_RUNNER_LAB_CIDRS"])
            # Lab mode exists only for a local demo/lab control plane; a staging or production
            # control URL (anything not loopback) can never be combined with private targets.
            if (urlsplit(control).hostname or "").lower() not in LOCAL_HOSTS:
                raise ConfigError("lab mode requires a loopback NOOSPIRE_CONTROL_URL (local lab only)")
        ca = env.get("NOOSPIRE_CONTROL_CA_FILE") or None
        if ca and not Path(ca).is_file():
            raise ConfigError("NOOSPIRE_CONTROL_CA_FILE does not exist")
        return cls(
            control_url=control,
            token=token,
            max_jobs=_int(env, "NOOSPIRE_RUNNER_MAX_JOBS", 1, 1, 4),
            poll_s=_int(env, "NOOSPIRE_RUNNER_POLL_S", 15, 2, 600),
            heartbeat_s=_int(env, "NOOSPIRE_RUNNER_HEARTBEAT_S", 60, 10, 3600),
            engines=tuple(dict.fromkeys(engines)),
            workdir=env.get("NOOSPIRE_RUNNER_WORKDIR", "/tmp/noospire-runner"),
            control_ca_file=ca,
            lab_cidrs=lab_cidrs,
            nuclei_templates=env.get("NOOSPIRE_NUCLEI_TEMPLATES", "/opt/nuclei-curated"),
        )
