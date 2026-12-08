"""Template curation keeps only target-only requests (synthetic templates, no network)."""
import os

import pytest

from noospire_runner.engines.nuclei_curate import check, curate
from noospire_runner.engines.nuclei_safe import DENY_TAGS

OK = """id: ok
info:
  name: ok
  tags: misconfig,headers
http:
  - method: GET
    path:
      - "{{BaseURL}}/.env"
      - '{{RootURL}}/x'
    matchers:
      - type: word
        name: interactsh
        words: ["https://example.org/in-a-matcher-is-fine"]
"""
THIRD_PARTY = OK.replace('"{{BaseURL}}/.env"', '"https://login.microsoftonline.com/{{Host}}/v2.0"')
RAW_OK = """id: raw
info:
  tags: exposure
http:
  - raw:
      - |
        GET /server-status HTTP/1.1
        Host: {{Hostname}}
"""
RAW_ABS = RAW_OK.replace("GET /server-status", "GET http://evil.example/x")
RAW_HOST = RAW_OK.replace("Host: {{Hostname}}", "Host: evil.example")


@pytest.mark.parametrize("text,ok", [
    (OK, True), (RAW_OK, True),
    (THIRD_PARTY, False), (RAW_ABS, False), (RAW_HOST, False),
    (OK.replace("misconfig,headers", "misconfig,intrusive"), False),
    (OK.replace("misconfig,headers", "cms"), False),
    (OK + "    payloads:\n      users: helpers/wordlists/x.txt\n", False),
    (OK.replace("/.env", "/?u={{interactsh-url}}"), False),
    (OK + "code:\n  - engine: [sh]\n", False),
    ("id: x\ninfo:\n  tags: tech\n", False),
])
def test_check(text, ok):
    assert check(text, DENY_TAGS)[0] is ok


def test_curate_tree(tmp_path):
    src = tmp_path / "src"
    for rel, text in (("http/a/ok.yaml", OK), ("http/a/bad.yaml", THIRD_PARTY), ("dns/x.yaml", OK),
                      ("helpers/wordlists/w.txt", "x")):
        os.makedirs((src / rel).parent, exist_ok=True)
        (src / rel).write_text(text)
    kept, dropped = curate(str(src), str(tmp_path / "dst"))
    assert (kept, dropped) == (1, 1)
    assert (tmp_path / "dst/http/a/ok.yaml").exists() and not (tmp_path / "dst/dns").exists()
    assert (tmp_path / "dst/CURATED.txt").exists()


def test_list_item_raw_block_stops_at_sibling_keys():
    t = """id: r
info:
  tags: exposure
http:
  - raw:
      - |
        GET /status HTTP/1.1
        Host: {{Hostname}}

    matchers-condition: and
    matchers:
      - type: word
        words: ["x"]
"""
    assert check(t, DENY_TAGS) == (True, "ok")
    assert check(t.replace("GET /status", "GET https://evil.example/"), DENY_TAGS)[0] is False
