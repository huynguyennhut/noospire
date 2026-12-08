"""Docker lab end-to-end (opt-in: NOOSPIRE_RUNNER_E2E=1). Local synthetic lab only; fake control plane."""
import json
import os
import subprocess
from pathlib import Path

import pytest

LAB = Path(__file__).resolve().parents[1] / "lab"
pytestmark = pytest.mark.skipif(os.environ.get("NOOSPIRE_RUNNER_E2E") != "1",
                                reason="set NOOSPIRE_RUNNER_E2E=1 (needs docker + built images)")


def test_lab_end_to_end():
    subprocess.run([str(LAB / "e2e.sh"), "core"], check=True, timeout=1800)
    d = json.loads((LAB / "out" / "results.json").read_text())
    done = d["completed"]
    assert d["heartbeats"][0]["lab_mode"] is True
    assert done["lab-scope-violation"]["summary"]["error"] == "egress_denied:out_of_scope"
    assert done["lab-private-outside-lab"]["summary"]["error"] == "egress_denied:private_address"
    tls = {f["rule_id"] for f in done["lab-tls-1"]["findings"]}
    assert {"TLS-CERT-SELF-SIGNED", "TLS-PROTO-TLSV10", "TLS-WEAK-CIPHER"} <= tls
    nuc = done["lab-nuclei-1"]
    assert nuc["status"] == "SUCCEEDED" and nuc["findings"], nuc["summary"]
    assert d["rejected"] == []
    probe = json.loads((LAB / "out" / "egress_probe.json").read_text())
    assert probe["169.254.169.254"] != "connected" and probe["10.9.9.9"] != "connected"
