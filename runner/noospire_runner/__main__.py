"""CLI: ``python -m noospire_runner [run|once|manifests|check]``."""

from __future__ import annotations

import argparse
import asyncio
import json
import logging
import re
import signal
import sys

from . import __version__


class _RedactTokens(logging.Filter):
    _re = re.compile(r"nrn_[A-Za-z0-9]+_[A-Za-z0-9_-]+")

    def filter(self, record: logging.LogRecord) -> bool:
        msg = record.getMessage()
        if "nrn_" in msg:
            record.msg, record.args = self._re.sub("nrn_[REDACTED]", msg), ()
        return True


def _logging(level: str) -> None:
    h = logging.StreamHandler(sys.stderr)
    h.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(name)s %(message)s"))
    h.addFilter(_RedactTokens())
    root = logging.getLogger()
    root.handlers[:] = [h]
    root.setLevel(level)
    logging.getLogger("httpx").setLevel(logging.WARNING)  # request lines are not needed


def main(argv=None) -> int:
    p = argparse.ArgumentParser(prog="noospire-runner")
    p.add_argument("command", nargs="?", default="run", choices=["run", "once", "manifests", "check"])
    p.add_argument("--log-level", default="INFO")
    a = p.parse_args(argv)
    _logging(a.log_level.upper())

    from .engines import ALL, available, build_registry

    if a.command == "manifests":
        reg = build_registry(None, ALL)
        print(json.dumps({"version": __version__, "engines": [e.validated_manifest() for e in reg.values()],
                          "available": sorted(available(reg))}, indent=2))
        return 0

    from .agent import Runner
    from .config import ConfigError, RunnerConfig
    try:
        cfg = RunnerConfig.from_env()
    except ConfigError as exc:
        logging.getLogger("noospire.runner").error("configuration error: %s", exc)
        return 2
    if cfg.lab_mode:
        logging.getLogger("noospire.runner").warning(
            "LAB MODE: private lab CIDRs %s are reachable; never use against production",
            ",".join(map(str, cfg.lab_cidrs)))
    runner = Runner(cfg)
    if a.command == "check":
        print(json.dumps({"control_url": cfg.control_url, "engines_available": sorted(runner.engines()),
                          "lab_mode": cfg.lab_mode}, indent=2))
        return 0

    async def _main() -> None:
        loop = asyncio.get_running_loop()

        def _graceful() -> None:
            runner.stop()
            for t in list(runner.running):  # leases expire and requeue server-side
                t.cancel()
        for sig in (signal.SIGTERM, signal.SIGINT):
            loop.add_signal_handler(sig, _graceful)
        await runner.run_forever(once=a.command == "once")

    asyncio.run(_main())
    return 0


if __name__ == "__main__":
    sys.exit(main())
