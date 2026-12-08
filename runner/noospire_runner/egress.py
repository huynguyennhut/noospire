"""Per-job egress policy: exact host allow-list + public-IP policy + DNS pinning.

Classification reuses ``backend/app/core/ssrf.py`` (``SSRFProtector``): its URL syntax rules,
blocked networks, cloud-metadata hosts/IPs and lab networks. Rules, in order:

1. URL must be http(s), without credentials, and its host must be *exactly* one of the job's
   ``allow_hosts`` (no wildcard, no parent-domain match). Metadata hostnames always refused.
2. A host is resolved once per job (``pin``). Every resolved address must be allowed:
   metadata / link-local / multicast / unspecified are refused in every mode; any address in
   ``SSRFProtector.BLOCKED_NETWORKS`` (RFC1918, loopback, CGNAT, ULA, NAT64, 6to4, docs...) is
   refused unless the runner runs in lab mode *and* the address is inside an operator-listed
   lab CIDR; anything not globally routable is refused.
3. Re-validation before every engine run / redirect re-resolves the host. If any address is now
   refused (DNS rebinding toward private space) the job fails closed with ``dns_changed``.
   Tools are given the *pinned* addresses where they support it.
"""

from __future__ import annotations

import ipaddress
import re
import socket
from dataclasses import dataclass
from typing import Callable, Dict, Iterable, List, Optional, Sequence, Tuple
from urllib.parse import urljoin, urlsplit

from ._backend import SSRFProtector, SSRFValidationError

Resolver = Callable[[str, int], List[str]]
_HOST_RE = re.compile(r"^(?=.{1,253}$)([a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9])?)(\.[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9])?)*$")
_ZERO_NET = ipaddress.ip_network("0.0.0.0/8")


class EgressDenied(PermissionError):
    def __init__(self, code: str, detail: str) -> None:
        super().__init__(f"{code}: {detail}")
        self.code = code
        self.detail = detail


def system_resolver(host: str, port: int) -> List[str]:
    try:
        infos = socket.getaddrinfo(host, port, socket.AF_UNSPEC, socket.SOCK_STREAM)
    except socket.gaierror as exc:
        raise EgressDenied("dns_failed", f"cannot resolve {host}: {exc.strerror or exc}") from None
    return [i[4][0] for i in infos]


def normalize_host(host: str) -> str:
    h = (host or "").strip().lower().rstrip(".")
    if h.startswith("[") and h.endswith("]"):
        h = h[1:-1]
    try:
        return str(ipaddress.ip_address(h))
    except ValueError:
        pass
    try:
        h = h.encode("idna").decode("ascii")
    except UnicodeError:
        raise EgressDenied("invalid_host", f"host {host!r} is not a valid name") from None
    if not _HOST_RE.match(h):
        raise EgressDenied("invalid_host", f"host {host!r} is not a valid name")
    return h


@dataclass(frozen=True)
class PinnedHost:
    host: str
    port: int
    ips: Tuple[str, ...]

    @property
    def primary(self) -> str:
        return self.ips[0]


class EgressPolicy:
    def __init__(self, allow_hosts: Iterable[str], *, lab_cidrs: Sequence = (),
                 resolver: Optional[Resolver] = None) -> None:
        hosts = []
        for h in allow_hosts or []:
            if not isinstance(h, str) or "*" in h or "/" in h:
                raise EgressDenied("invalid_allow_hosts", "allow_hosts must be exact host names")
            hosts.append(normalize_host(h))
        if not hosts:
            raise EgressDenied("invalid_allow_hosts", "job carries no allow_hosts")
        for h in hosts:
            if h in SSRFProtector.CLOUD_METADATA_HOSTS:
                raise EgressDenied("metadata_host", f"{h} is a cloud metadata endpoint")
        self.allow_hosts = frozenset(hosts)
        self.lab_cidrs = tuple(lab_cidrs)
        self._resolve = resolver or system_resolver
        self._pins: Dict[Tuple[str, int], PinnedHost] = {}
        self.denials: List[str] = []

    # ---- address policy -------------------------------------------------
    def ip_verdict(self, raw: str) -> Optional[str]:
        """Return None when allowed, else a refusal code."""
        try:
            ip = ipaddress.ip_address(raw.split("%", 1)[0])
        except ValueError:
            return "invalid_address"
        if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped:
            ip = ip.ipv4_mapped
        if (str(ip) in SSRFProtector.CLOUD_METADATA_IPS or ip.is_link_local or ip.is_unspecified
                or ip.is_multicast or (ip.version == 4 and ip in _ZERO_NET)):
            return "metadata_or_link_local"
        in_lab = any(ip.version == n.version and ip in n for n in self.lab_cidrs)
        if SSRFProtector._is_ip_blocked(ip):
            return None if in_lab else "private_address"
        if not ip.is_global and not in_lab:
            return "non_global_address"
        return None

    # ---- URL policy ------------------------------------------------------
    def check_url(self, url: str) -> Tuple[str, str, int]:
        try:
            scheme, host, port = SSRFProtector._parse_and_validate_syntax(url)
        except SSRFValidationError as exc:
            raise self._deny("invalid_url", str(exc))
        host = normalize_host(host)
        if host in SSRFProtector.CLOUD_METADATA_HOSTS:
            raise self._deny("metadata_host", f"{host} is a cloud metadata endpoint")
        if host not in self.allow_hosts:
            raise self._deny("out_of_scope", f"{host} is not in the job allow_hosts")
        return scheme, host, port

    def in_scope(self, url: str) -> bool:
        """Static scope test (no DNS) used to filter tool output locations."""
        try:
            self.check_url(url)
            return True
        except EgressDenied:
            self.denials.pop() if self.denials else None
            return False

    def pin(self, url: str) -> PinnedHost:
        """Validate ``url`` and return the pinned addresses for its host.

        First call resolves and pins; later calls re-resolve and fail closed when any
        address is refused (DNS changed toward private/metadata space)."""
        _, host, port = self.check_url(url)
        ips = self._lookup(host, port)
        bad = [(ip, self.ip_verdict(ip)) for ip in ips if self.ip_verdict(ip)]
        key = (host, port)
        if bad:
            code = "dns_changed" if key in self._pins else bad[0][1]
            raise self._deny(code, f"{host} resolves to refused address(es) "
                                   f"{', '.join(ip for ip, _ in bad)} ({bad[0][1]})")
        if key not in self._pins:
            self._pins[key] = PinnedHost(host, port, tuple(ips))
        return self._pins[key]

    def revalidate(self) -> None:
        """Re-check every pinned host (call before each engine/tool invocation)."""
        for host, port in list(self._pins):
            self.pin(f"https://{host}:{port}/" if ":" not in host else f"https://[{host}]:{port}/")

    def check_redirect(self, current_url: str, location: str) -> str:
        nxt = urljoin(current_url, location)
        self.pin(nxt)
        return nxt

    def pinned(self) -> List[PinnedHost]:
        return list(self._pins.values())

    # ---- internals -------------------------------------------------------
    def _lookup(self, host: str, port: int) -> List[str]:
        try:
            ipaddress.ip_address(host)
            return [host]
        except ValueError:
            pass
        ips: List[str] = []
        for ip in self._resolve(host, port):
            ip = ip.split("%", 1)[0]
            if ip not in ips:
                ips.append(ip)
        if not ips:
            raise self._deny("dns_failed", f"no addresses for {host}")
        return ips

    def _deny(self, code: str, detail: str) -> EgressDenied:
        self.denials.append(code)
        return EgressDenied(code, detail)


def host_of(url: str) -> str:
    try:
        return normalize_host(urlsplit(url).hostname or "")
    except EgressDenied:
        return ""
