"""Build the curated, target-only Nuclei template set used by ``nuclei_safe``.

Run at image build: ``python -m noospire_runner.engines.nuclei_curate SRC DST``.

Tags alone are not enough: some ``exposure``/``misconfig`` templates request *fixed third-party
hosts* (e.g. ``https://login.microsoftonline.com/{{Host}}/…``). A template is kept only when:
- it lives under ``http/`` or ``ssl/`` and has at least one allowed tag and no denied tag;
- it has no ``code``/``javascript``/``headless``/``dns``/``network``/``tcp``/``flow``/``fuzzing``/
  ``workflows`` block, no ``payloads`` (wordlists/brute force) and no interactsh/OAST markers;
- every ``path:`` entry starts with ``{{BaseURL}}``/``{{RootURL}}``, every raw request has a
  relative request line and a ``Host: {{Hostname}}``-style header, and an ``ssl`` address is
  ``{{Host}}:{{Port}}``/``{{Hostname}}``. Anything else (a literal URL/host) excludes it.
Parsing is deliberately textual and conservative: uncertain means excluded.
"""

from __future__ import annotations

import os
import re
import shutil
import sys
from typing import Iterable, List, Optional, Sequence, Tuple

ALLOWED_TAGS = ("tech", "misconfig", "exposure", "ssl", "headers")
FORBIDDEN_BLOCKS = re.compile(r"^(code|javascript|headless|dns|network|tcp|flow|workflows|file|whois|websocket|"
                              r"fuzzing|self-contained)\s*:", re.M)
FORBIDDEN_TEXT = re.compile(r"\{\{\s*interactsh|\{\{\s*oast|^\s*payloads\s*:|^\s*fuzzing\s*:|self-contained\s*:\s*true|"
                            r"^\s*attack\s*:", re.M | re.I)
TARGET_PREFIX = re.compile(r"^[\"']?\{\{(BaseURL|RootURL)\}\}")
HOST_OK = re.compile(r"^\s*Host:\s*\{\{(Hostname|Host)\}\}(:\{\{Port\}\})?\s*$", re.I)
SSL_ADDR_OK = re.compile(r"^\s*address\s*:\s*[\"']?\{\{(Host|Hostname)\}\}(:\{\{Port\}\})?[\"']?\s*$")


def _tags(text: str) -> List[str]:
    m = re.search(r"^\s*tags\s*:\s*(.+)$", text, re.M)
    return [t.strip().strip("\"'").lower() for t in m.group(1).split(",")] if m else []


WRITES = re.compile(r"^\s*((- )?method\s*:\s*[\"']?(?!GET\b|HEAD\b|OPTIONS\b|[\"']?\{)[A-Z]{3,}\b|(- )?(POST|PUT|DELETE|PATCH)\s+\S|"
                    r"[\"']?Authorization[\"']?\s*:\s*[\"']?(Basic|Bearer)\b)", re.M | re.I)
READ_ONLY = re.compile(r"^\s*(- )?method\s*:\s*[\"']?(GET|HEAD)[\"']?\s*$")


def check(text: str, deny_tags: Iterable[str], allowed: Sequence[str] = ALLOWED_TAGS) -> Tuple[bool, str]:
    # Nothing that writes or signs in: GET/HEAD only, no credentials of any kind.
    if WRITES.search(text):
        return False, "writes"
    tags = set(_tags(text))
    if not tags & set(allowed):
        return False, "no allowed tag"
    if tags & set(deny_tags):
        return False, "denied tag"
    if FORBIDDEN_BLOCKS.search(text) or FORBIDDEN_TEXT.search(text):
        return False, "forbidden block"
    lines = text.splitlines()
    i, saw_request = 0, False
    while i < len(lines):
        line = lines[i]
        if re.match(r"^\s*(- )?path\s*:\s*$", line):
            ind = len(line) - len(line.lstrip()) + (2 if line.lstrip().startswith("- ") else 0)
            i += 1
            while i < len(lines) and (not lines[i].strip() or len(lines[i]) - len(lines[i].lstrip()) > ind
                                      or lines[i].lstrip().startswith("- ")):
                item = lines[i].strip()
                if item.startswith("- "):
                    if not TARGET_PREFIX.match(item[2:].strip()):
                        return False, f"non-target path {item[:60]}"
                    saw_request = True
                elif item and not item.startswith("#"):
                    break
                i += 1
            continue
        if re.match(r"^\s*(- )?raw\s*:\s*$", line):
            ind = len(line) - len(line.lstrip()) + (2 if line.lstrip().startswith("- ") else 0)
            i += 1
            expect_request_line = False
            while i < len(lines) and (not lines[i].strip() or len(lines[i]) - len(lines[i].lstrip()) > ind):
                s = lines[i].strip()
                if s.startswith("- "):
                    expect_request_line = True
                    s = s[2:].strip()
                    if s in ("|", "|-", "|+", ">"):
                        i += 1
                        continue
                if expect_request_line and s:
                    if not re.match(r"^(@\w+.*|[A-Z]+ /\S*( HTTP/\d(\.\d)?)?)$", s):
                        return False, "raw request line not relative"
                    if not s.startswith("@"):
                        expect_request_line = False
                        saw_request = True
                if re.match(r"^\s*Host\s*:", s, re.I) and not HOST_OK.match(s):
                    return False, "raw Host header not the target"
                i += 1
            continue
        if re.match(r"^\s*address\s*:", line) and not SSL_ADDR_OK.match(line):
            return False, "ssl address not the target"
        if re.match(r"^\s*address\s*:", line):
            saw_request = True
        if re.match(r"^\s*(url|host)\s*:\s*[\"']?https?://", line):
            return False, "literal url"
        i += 1
    if not saw_request:
        return False, "no recognisable target request"
    return True, "ok"


def curate_cves(src: str, dst: str) -> int:
    """``dst/CVE-….yaml``: read-only detection templates for single CVEs. Run only for CVEs a person approved."""
    from .nuclei_safe import CVE_LABELS, CVE_RE, DENY_TAGS
    deny = [t for t in DENY_TAGS if t not in CVE_LABELS]
    kept = 0
    if os.path.exists(dst):
        shutil.rmtree(dst)
    os.makedirs(dst)
    for root, _, files in os.walk(os.path.join(src, "http")):
        for name in files:
            cve = name[:-5].upper()
            if not name.endswith(".yaml") or not CVE_RE.match(cve):
                continue
            path = os.path.join(root, name)
            try:
                with open(path, encoding="utf-8") as fh:
                    text = fh.read(512 * 1024)
            except (OSError, UnicodeDecodeError):
                continue
            methods = [ln for ln in text.splitlines() if re.match(r"^\s*(- )?method\s*:", ln)]
            # Raw requests may carry a payload or a body: only plain GET/HEAD paths qualify.
            if re.search(r"^\s*(- )?(raw|body)\s*:", text, re.M) or not methods or not all(READ_ONLY.match(m) for m in methods):
                continue
            if not check(text, deny, ("cve",))[0]:
                continue
            shutil.copyfile(path, os.path.join(dst, f"{cve}.yaml"))
            kept += 1
    return kept


def curate(src: str, dst: str, deny_tags: Optional[Iterable[str]] = None) -> Tuple[int, int]:
    from .nuclei_safe import DENY_TAGS
    deny = tuple(deny_tags) if deny_tags is not None else DENY_TAGS
    kept = dropped = 0
    if os.path.exists(dst):
        shutil.rmtree(dst)
    for top in ("http", "ssl"):
        for root, _, files in os.walk(os.path.join(src, top)):
            for name in files:
                if not name.endswith((".yaml", ".yml")):
                    continue
                path = os.path.join(root, name)
                try:
                    with open(path, encoding="utf-8") as fh:
                        text = fh.read(512 * 1024)
                except (OSError, UnicodeDecodeError):
                    dropped += 1
                    continue
                ok, _ = check(text, deny)
                if not ok:
                    dropped += 1
                    continue
                out = os.path.join(dst, os.path.relpath(path, src))
                os.makedirs(os.path.dirname(out), exist_ok=True)
                shutil.copyfile(path, out)
                kept += 1
    for extra in ("helpers",):  # matcher helper files referenced relatively
        if os.path.isdir(os.path.join(src, extra)):
            shutil.copytree(os.path.join(src, extra), os.path.join(dst, extra))
    with open(os.path.join(dst, "CURATED.txt"), "w") as fh:
        fh.write(f"kept={kept} dropped={dropped}\n")
    return kept, dropped


if __name__ == "__main__":
    k, d = curate(sys.argv[1], sys.argv[2])
    print(f"curated nuclei templates: kept={k} dropped={d}")
    print(f"curated CVE checks: kept={curate_cves(sys.argv[1], sys.argv[2].rstrip('/') + '-cve')}")
    if k == 0:
        sys.exit(1)
