import asyncio
import os
import sys
import time

import psutil
import pytest

from noospire_runner.procs import run_tool, tool_env


async def test_timeout_kills_whole_process_group(tmp_path):
    pidfile = tmp_path / "child.pid"
    script = (f"import subprocess,sys,time;"
              f"p=subprocess.Popen([sys.executable,'-c','import signal,time;signal.signal(signal.SIGTERM,signal.SIG_IGN);time.sleep(60)']);"
              f"open({str(pidfile)!r},'w').write(str(p.pid));time.sleep(60)")
    t0 = time.monotonic()
    res = await run_tool([sys.executable, "-c", script], timeout_s=1.5, cwd=str(tmp_path))
    assert res.timed_out and time.monotonic() - t0 < 10
    child = int(pidfile.read_text())
    await asyncio.sleep(0.3)
    assert not psutil.pid_exists(child) or psutil.Process(child).status() == psutil.STATUS_ZOMBIE


async def test_output_cap_stops_tool(tmp_path):
    res = await run_tool([sys.executable, "-c", "import sys\nwhile True: sys.stdout.write('x'*65536)"],
                         timeout_s=20, cwd=str(tmp_path), stdout_cap=100_000)
    assert res.truncated and len(res.stdout) <= 100_000 and not res.timed_out


async def test_never_a_shell_string():
    with pytest.raises(TypeError):
        await run_tool("echo hi; id", timeout_s=1)


async def test_env_is_minimal(tmp_path, monkeypatch):
    monkeypatch.setenv("NOOSPIRE_RUNNER_TOKEN", "nrn_abcd_" + "z" * 30)
    res = await run_tool([sys.executable, "-c", "import os,json;print(json.dumps(dict(os.environ)))"],
                         timeout_s=10, cwd=str(tmp_path),
                         env=tool_env(str(tmp_path), {"NOOSPIRE_RUNNER_TOKEN": "leak", "FOO": "1"}))
    out = res.stdout.decode()
    assert "nrn_" not in out and "leak" not in out and '"FOO": "1"' in out and res.returncode == 0
