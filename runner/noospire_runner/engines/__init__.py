"""Engine registry. Only engines whose tools are present *and* whose manifest validates are advertised."""

from __future__ import annotations

from typing import Dict, Iterable

from .base import Engine
from .nuclei_safe import NucleiSafe
from .tls_scan import TlsScan
from .zap_baseline import ZapBaseline

ALL = {cls.manifest["id"]: cls for cls in (TlsScan, ZapBaseline, NucleiSafe)}


def build_registry(cfg=None, enabled: Iterable[str] = tuple(ALL)) -> Dict[str, Engine]:
    out: Dict[str, Engine] = {}
    for eid in enabled:
        cls = ALL.get(eid)
        if cls is None:
            continue
        eng = cls(cfg)
        eng.validated_manifest()
        out[eid] = eng
    return out


def available(registry: Dict[str, Engine]) -> Dict[str, Engine]:
    return {k: v for k, v in registry.items() if v.available()}
