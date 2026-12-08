"""Bounded subprocess execution for scanner tools.

- argv lists only (``create_subprocess_exec``); a shell is never involved.
- Minimal environment: the runner token and host environment never reach a tool.
- ``process_safety.get_safe_subprocess_kwargs``: new session/process group, RLIMIT_AS/CPU/NOFILE,
  privilege drop if somehow root.
- Wall-clock timeout, cancellation and output-cap overflow all end in
  ``process_safety.terminate_process_tree`` (SIGTERM -> SIGKILL on the whole group).
"""

from __future__ import annotations

import asyncio
import os
import signal
import uuid
from dataclasses import dataclass
from typing import Dict, Optional, Sequence

from ._backend import process_safety

DEFAULT_STDOUT_CAP = 4 * 1024 * 1024
DEFAULT_STDERR_CAP = 64 * 1024


@dataclass
class ToolResult:
    argv0: str
    returncode: Optional[int]
    stdout: bytes
    stderr: bytes
    timed_out: bool = False
    truncated: bool = False
    duration_ms: int = 0


def tool_env(home: str, extra: Optional[Dict[str, str]] = None) -> Dict[str, str]:
    env = {"PATH": "/usr/local/bin:/usr/bin:/bin", "HOME": home, "LANG": "C.UTF-8", "TMPDIR": home}
    for k, v in (extra or {}).items():
        if k.upper().startswith("NOOSPIRE_"):
            continue  # never forward runner configuration/secrets
        env[k] = v
    return env


async def _read_capped(stream: asyncio.StreamReader, cap: int, state: dict) -> bytes:
    buf = bytearray()
    while True:
        chunk = await stream.read(65536)
        if not chunk:
            return bytes(buf)
        room = cap - len(buf)
        if room > 0:
            buf.extend(chunk[:room])
        if len(chunk) > max(room, 0):
            state["truncated"] = True
            raise OverflowError("tool output exceeded cap")


async def run_tool(argv: Sequence[str], *, timeout_s: float, cwd: Optional[str] = None,
                   env: Optional[Dict[str, str]] = None, stdout_cap: int = DEFAULT_STDOUT_CAP,
                   stderr_cap: int = DEFAULT_STDERR_CAP, memory_limit_mb: int = 4096,
                   cpu_limit_s: Optional[int] = None) -> ToolResult:
    if isinstance(argv, (str, bytes)) or not argv:
        raise TypeError("argv must be a non-empty list of arguments (never a shell string)")
    argv = [str(a) for a in argv]
    ident = uuid.uuid4()
    state: dict = {}
    loop = asyncio.get_running_loop()
    t0 = loop.time()
    proc = await asyncio.create_subprocess_exec(
        *argv, stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE, cwd=cwd, env=env if env is not None else tool_env(cwd or "/tmp"),
        **process_safety.get_safe_subprocess_kwargs(
            memory_limit_mb=memory_limit_mb,
            cpu_limit_seconds=int(cpu_limit_s or max(30, timeout_s * 2)),
            max_open_files=4096))
    process_safety.register_pid_sync(ident, proc.pid, pgid=proc.pid)
    out = err = b""
    timed_out = False
    try:
        async def _collect():
            o, e = await asyncio.gather(_read_capped(proc.stdout, stdout_cap, state),
                                        _read_capped(proc.stderr, stderr_cap, state))
            await proc.wait()
            return o, e
        out, err = await asyncio.wait_for(_collect(), timeout=timeout_s)
    except asyncio.TimeoutError:
        timed_out = True
    except OverflowError:
        pass
    finally:
        # Always reap the whole group: covers timeout, overflow, cancellation and
        # grandchildren left behind by a tool that already exited.
        await asyncio.to_thread(process_safety.terminate_process_tree, ident, 3.0)
        try:  # SIGTERM-ignoring orphans whose leader already exited
            os.killpg(proc.pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError, OSError):
            pass
        try:
            await asyncio.wait_for(proc.wait(), 5)
        except asyncio.TimeoutError:
            pass
    return ToolResult(argv0=os.path.basename(argv[0]), returncode=proc.returncode, stdout=out, stderr=err,
                      timed_out=timed_out, truncated=bool(state.get("truncated")),
                      duration_ms=int((loop.time() - t0) * 1000))
