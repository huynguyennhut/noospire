import copy

import pytest

from noospire_runner.engines import ALL, build_registry
from noospire_runner.manifest import ManifestError, validate_manifest


def test_all_runner_manifests_validate():
    reg = build_registry(None, ALL)
    assert set(reg) == {"tls_scan", "zap_baseline", "nuclei_safe"}
    for eng in reg.values():
        m = eng.validated_manifest()
        assert m["execution"] == "RUNNER" and m["destructive"] is False
        assert m["tier"] == "L1" and m["requires"]["consent"] is True
        assert m["output_schema"] == "noospire.engine-result/v1"


@pytest.mark.parametrize("mutate,needle", [
    (lambda m: m.update(destructive=True), "destructive"),
    (lambda m: m.update(risk="HIGH"), "HIGH"),
    (lambda m: m.update(tier="L2"), "L2"),
    (lambda m: m.update(execution="WORKER"), "RUNNER"),
    (lambda m: m.update(id="Bad-Id"), "id must"),
    (lambda m: m["requires"].update(consent=False), "consent"),
    (lambda m: m["requires"].update(ownership=False), "ownership"),
    (lambda m: m.update(output_schema="x"), "output_schema"),
    (lambda m: m.update(timeout_s=99999), "timeout_s"),
    (lambda m: m["rate_limit"].update(rps=500), "rps"),
    (lambda m: m.update(asset_types=[]), "asset_types"),
    (lambda m: m.pop("docs"), "docs"),
])
def test_unsafe_or_malformed_manifest_rejected(mutate, needle):
    m = copy.deepcopy(ALL["zap_baseline"].manifest)
    mutate(m)
    with pytest.raises(ManifestError, match=needle):
        validate_manifest(m)
