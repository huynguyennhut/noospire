#!/bin/sh
# Runs inside lab-runner: fake control plane on loopback + one runner pass + egress probes.
set -eu
python /lab/fake_control_plane.py 8899 "$LAB_JOBS" /out &
CP=$!
sleep 1
python -m noospire_runner once
# Kernel egress backstop check from the runner's namespace (no packets leave the lab).
python - <<'PY' > /out/egress_probe.json
import json, socket
res = {}
for ip, port in (("169.254.169.254", 80), ("10.9.9.9", 80), ("192.168.77.1", 80), ("172.31.250.10", 443)):
    s = socket.socket(); s.settimeout(3)
    try:
        s.connect((ip, port)); res[ip] = "connected"
    except OSError as e:
        res[ip] = type(e).__name__
    finally:
        s.close()
print(json.dumps(res))
PY
kill $CP 2>/dev/null || true
