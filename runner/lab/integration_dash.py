"""Local integration against the REAL Dash control plane (wrangler dev --env demo --local).

Synthetic data only. Never run against staging/production: every D1 call uses --local with the
given --persist-to directory, and the API base must be loopback.

  python runner/lab/integration_dash.py seed    -> signup + D1 fixups + runner token (prints env)
  python runner/lab/integration_dash.py scan    -> POST /api/orgs/:org/scans (STANDARD, consent)
  python runner/lab/integration_dash.py dump    -> D1 rows: registry, runner, jobs, findings, evidence
"""

import hashlib
import json
import os
import secrets
import string
import subprocess
import sys
from pathlib import Path
from urllib.parse import urlsplit

import httpx

DASH = Path(__file__).resolve().parents[2] / "apps" / "dash"
API = os.environ.get("DASH_API", "http://127.0.0.1:8810")
PERSIST = os.path.expanduser(os.environ.get("DASH_PERSIST", "~/.cache/noos-agents/runner-int"))
STATE = Path(os.path.expanduser("~/.cache/noos-agents/runner-int-state.json"))
HOST = "lab-target.example.com"  # reserved name; resolved to 127.0.0.1 only inside the lab runner
assert urlsplit(API).hostname in ("127.0.0.1", "localhost"), "integration only against a local control plane"


def d1(sql: str):
    out = subprocess.run(["npx", "wrangler", "d1", "execute", "noospire-dash-demo", "--env", "demo", "--local",
                          "--persist-to", PERSIST, "--json", "--command", sql], cwd=DASH, capture_output=True,
                         text=True, env={**os.environ, "TMPDIR": os.path.expanduser("~/.cache/noos-agents/tmp")})
    if out.returncode:
        raise SystemExit(out.stderr[-2000:])
    return [r for x in json.loads(out.stdout) for r in x.get("results", [])]


def q(v: str) -> str:
    return "'" + v.replace("'", "''") + "'"


def login(st):
    c = httpx.Client(base_url=API, timeout=30)
    r = c.post("/api/auth/login", json={"email": st["email"], "password": st["password"]})
    r.raise_for_status()
    return c, r.json().get("csrf") or c.cookies.get("nd_csrf")


def seed():
    st = {"email": f"runner-int-{secrets.token_hex(3)}@example.com", "password": "Synthetic-Passw0rd-" + secrets.token_hex(4)}
    c = httpx.Client(base_url=API, timeout=30)
    r = c.post("/api/auth/signup", json={"workspace_type": "BUSINESS", "org_name": "Runner Integration (synthetic)",
                                          "name": "Runner Int", "email": st["email"], "password": st["password"]})
    r.raise_for_status()
    st["org_id"] = r.json()["org_id"]
    t = "strftime('%Y-%m-%dT%H:%M:%fZ','now')"
    d1(f"UPDATE users SET email_verified_at = {t} WHERE email = {q(st['email'])}")
    d1(f"UPDATE organizations SET status = 'ACTIVE' WHERE id = {q(st['org_id'])}")
    # Worker L0 engines disabled in this local DB so nothing inside wrangler fetches the hostname.
    for e in ("http_config", "email_security", "dns_hygiene"):
        d1("INSERT OR IGNORE INTO engine_registry (id, name, category, tier, execution, manifest, enabled, updated_at) "
           f"VALUES ({q(e)}, {q(e)}, 'WEB', 'L0', 'WORKER', '{{}}', 0, {t})")
        d1(f"UPDATE engine_registry SET enabled = 0 WHERE id = {q(e)}")
    c, csrf = login(st)
    proj = c.get(f"/api/orgs/{st['org_id']}/projects").json()
    items = proj.get("items", proj.get("projects", proj)) if isinstance(proj, dict) else proj
    st["project_id"] = items[0]["id"]
    r = c.post(f"/api/orgs/{st['org_id']}/assets", headers={"x-csrf-token": csrf},
               json={"project_id": st["project_id"], "name": "Lab target (synthetic)", "type": "WEB",
                     "identifier": f"https://{HOST}/", "exposure": "INTERNET"})
    if r.status_code >= 300:
        raise SystemExit(f"asset create {r.status_code} {r.text[:400]}")
    a = r.json()
    st["asset_id"] = (a.get("asset") or a)["id"]
    d1(f"UPDATE assets SET verification_status = 'VERIFIED', verified_via = 'DNS_TXT', scope_status = 'IN_SCOPE' "
       f"WHERE id = {q(st['asset_id'])} AND org_id = {q(st['org_id'])}")
    alpha = string.ascii_lowercase + string.digits
    tok = "nrn_" + "".join(secrets.choice(alpha) for _ in range(8)) + "_" + "".join(secrets.choice(alpha) for _ in range(40))
    st["runner_id"] = "rnr_int_" + secrets.token_hex(4)
    d1("INSERT INTO runners (id, name, token_hash, token_prefix, engines, created_at) VALUES "
       f"({q(st['runner_id'])}, 'lab-int', {q(hashlib.sha256(tok.encode()).hexdigest())}, {q(tok[4:12])}, '[]', {t})")
    STATE.write_text(json.dumps(st))
    os.chmod(STATE, 0o600)
    tf = STATE.with_suffix(".token")
    tf.write_text(tok)
    os.chmod(tf, 0o600)
    print(json.dumps({k: v for k, v in st.items() if k != "password"}, indent=2))
    print(f"token file: {tf}")


def scan(profile="STANDARD"):
    st = json.loads(STATE.read_text())
    c, csrf = login(st)
    consent = c.get(f"/api/orgs/{st['org_id']}/scan-profiles").json()
    ver = json.dumps(consent).split('"text_version": "')[1].split('"')[0] if '"text_version": "' in json.dumps(consent) else "2026-12-v1"
    r = c.post(f"/api/orgs/{st['org_id']}/scans", headers={"x-csrf-token": csrf},
               json={"asset_id": st["asset_id"], "profile_id": profile, "consent": {"accepted": True, "text_version": ver}})
    print(r.status_code, json.dumps(r.json())[:800])


def dump():
    st = json.loads(STATE.read_text())
    org = q(st["org_id"])
    sections = {
        "registry (RUNNER)": "SELECT id, tier, current_version, enabled, health FROM engine_registry WHERE execution='RUNNER'",
        "engine_versions": "SELECT engine_id, version FROM engine_versions WHERE engine_id IN ('tls_scan','zap_baseline','nuclei_safe')",
        "runner": f"SELECT id, engines, version, last_heartbeat_at FROM runners WHERE id = {q(st['runner_id'])}",
        "runs": f"SELECT id, profile_id, status, json_extract(summary,'$.jobs') AS jobs FROM scan_runs WHERE org_id = {org} ORDER BY created_at",
        "jobs": f"SELECT id, run_id, engine_id, execution, status, attempts, leased_by, error FROM scan_jobs WHERE org_id = {org} ORDER BY created_at",
        "findings": f"SELECT f.engine_id, f.rule_id, f.severity, f.status, f.verification_status, f.asset_id = {q(st['asset_id'])} AS bound_asset, f.org_id = {org} AS bound_org, f.last_scan_run_id FROM findings f WHERE f.org_id = {org} ORDER BY f.engine_id, f.rule_id",
        "evidence": f"SELECT e.engine_id, e.kind, COUNT(*) AS n, MAX(LENGTH(e.data)) AS max_bytes FROM finding_evidence e WHERE e.org_id = {org} GROUP BY e.engine_id, e.kind",
        "evidence leaking another org": f"SELECT COUNT(*) AS n FROM finding_evidence e JOIN findings f ON f.id = e.finding_id WHERE e.org_id <> f.org_id",
    }
    for title, sql in sections.items():
        print(f"== {title}")
        for row in d1(sql):
            print("  ", row)


if __name__ == "__main__":
    {"seed": seed, "scan": lambda: scan(*(sys.argv[2:3] or ["STANDARD"])), "dump": dump}[sys.argv[1]]()
