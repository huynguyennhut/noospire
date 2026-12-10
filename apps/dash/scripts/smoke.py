#!/usr/bin/env python3
"""NoosPire Dash — smoke test against LOCAL Workers (wrangler dev). SYNTHETIC DATA ONLY; refuses production.

What it does (against local Workers only):
  signup (synthetic *.example.test mailbox) → PENDING gate → verification mail visible in the admin
  outbox with the one-time token masked → admin sign-in with TOTP MFA (secret from env/file) → step-up
  required for approve → approve → unverified owner gets 403 email_unverified → (optional, with a
  pre-verified synthetic smoke tenant) ownership instructions, scan refused while unverified, scope queue,
  profiles/engines → admin engines/runners/jobs read-only views → suspend the smoke org (leaves it inert).

Safety:
  - Never starts a check, discovery or scan that could pass the ownership gate: no engine ever runs and no
    request is sent to a customer or third-party host. Hostnames are RFC 2606 example.* names, used only
    as text in challenge instructions.
  - Credentials come from env or files and are never printed:
      admin:  NOOSPIRE_ADMIN_EMAIL / NOOSPIRE_ADMIN_PASSWORD / NOOSPIRE_ADMIN_TOTP_SECRET, else
              ~/.config/noospire/staging-admin.txt  (whitespace-separated KEY=VALUE: EMAIL, PASSWORD, TOTP_SECRET)
      tenant (optional, pre-verified synthetic smoke owner of an ACTIVE org):
              NOOSPIRE_SMOKE_TENANT_EMAIL / _PASSWORD / _ORG, else ~/.config/noospire/staging-smoke-tenant.txt (EMAIL, PASSWORD, ORG)
  - The admin outbox masks verification tokens by design, so a freshly signed-up synthetic account cannot be
    verified from here; post-verification steps use the optional pre-verified smoke tenant or are SKIPPED.

Usage: python3 scripts/smoke.py [--dash URL] [--admin URL]
Exit 0 when every executed check passed.
"""
import argparse, base64, hashlib, hmac, json, os, pathlib, secrets, struct, sys, time

try:
    import httpx
except ImportError:  # pragma: no cover
    sys.exit("smoke: needs httpx (pip install httpx)")

DEFAULT_DASH = "http://localhost:8787"
DEFAULT_ADMIN = "http://localhost:8797"
CFG = pathlib.Path.home() / ".config" / "noospire"

results = []


def check(name, cond, extra=""):
    results.append(bool(cond))
    print(("PASS " if cond else "FAIL ") + name + ("" if cond or not extra else f"  [{str(extra)[:240]}]"))
    return bool(cond)


def skip(name, why):
    print(f"SKIP {name}  [{why}]")


def load_kv(env_prefix, filename, keys):
    out = {k: os.environ.get(f"{env_prefix}_{k}") for k in keys}
    f = CFG / filename
    if not all(out.values()) and f.exists():
        kv = dict(x.split("=", 1) for x in f.read_text().split() if "=" in x)
        for k in keys:
            out[k] = out[k] or kv.get(k)
    return out


def totp(secret_b32, step_offset=0, at=None):
    key = base64.b32decode(secret_b32.upper().replace(" ", "") + "=" * (-len(secret_b32.replace(" ", "")) % 8))
    counter = int((at or time.time()) // 30) + step_offset
    h = hmac.new(key, struct.pack(">Q", counter), hashlib.sha1).digest()
    o = h[-1] & 15
    return str((struct.unpack(">I", h[o:o + 4])[0] & 0x7FFFFFFF) % 1_000_000).zfill(6)


def wait_next_step():
    """TOTP codes are single-use per 30 s step (replay guard): wait for a fresh step."""
    time.sleep(30 - (time.time() % 30) + 1)


def err_code(r):
    try:
        return r.json().get("error", {}).get("code")
    except Exception:
        return None


def items(j):
    return j if isinstance(j, list) else (j or {}).get("items", [])


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--dash", default=os.environ.get("NOOSPIRE_DASH_URL", DEFAULT_DASH))
    ap.add_argument("--admin", default=os.environ.get("NOOSPIRE_ADMIN_URL", DEFAULT_ADMIN))
    a = ap.parse_args()
    if "workers.dev" in a.dash + a.admin:  # creates synthetic orgs: never on the live platform
        sys.exit("smoke: refuses deployed Workers; use wrangler dev")
    admin_cfg = load_kv("NOOSPIRE_ADMIN", "staging-admin.txt", ["EMAIL", "PASSWORD", "TOTP_SECRET"])
    tenant_cfg = load_kv("NOOSPIRE_SMOKE_TENANT", "staging-smoke-tenant.txt", ["EMAIL", "PASSWORD", "ORG"])
    if not (admin_cfg["EMAIL"] and admin_cfg["PASSWORD"]):
        sys.exit("smoke: admin EMAIL/PASSWORD missing (env or ~/.config/noospire/staging-admin.txt)")

    t = httpx.Client(base_url=a.dash, timeout=60)
    adm = httpx.Client(base_url=a.admin, timeout=60)
    H = lambda: {"x-csrf-token": t.cookies.get("nd_csrf") or ""}
    AH = lambda: {"x-csrf-token": adm.cookies.get("na_csrf") or ""}

    check("dash health", t.get("/api/health").status_code == 200)
    check("admin health", adm.get("/api/health").status_code == 200)

    # ---------- 1. signup (synthetic) ----------
    tag = secrets.token_hex(4)
    email = f"smoke+{tag}@smoke.example.test"
    r = t.post("/api/auth/signup", json={
        "org_name": f"Smoke Test Co {tag} (synthetic)", "industry": "test", "name": "Smoke Owner (synthetic)",
        "email": email, "password": secrets.token_urlsafe(18), "workspace_type": "BUSINESS",
        "profile": {"use_case": "staging smoke test (synthetic)"}})
    if not check("signup 2xx", r.status_code in (200, 201), r.text):
        return finish()
    org = r.json()["org_id"]
    r = t.get(f"/api/orgs/{org}/me"); j = r.json()
    check("me shows PENDING", (j.get("status") or j.get("org", {}).get("status")) == "PENDING", r.text)
    r = t.get(f"/api/orgs/{org}/projects"); check("PENDING org → 403 org_pending", r.status_code == 403 and err_code(r) == "org_pending", r.text)

    # ---------- 2. plane separation ----------
    r = adm.get("/api/admin/overview", cookies={"nd_session": t.cookies.get("nd_session") or "x"})
    check("tenant cookie rejected on admin (401)", r.status_code == 401, r.status_code)
    adm.cookies.clear()

    # ---------- 3. admin login + MFA ----------
    r = adm.post("/api/auth/login", json={"email": admin_cfg["EMAIL"], "password": admin_cfg["PASSWORD"]})
    if not check("admin password login", r.status_code == 200, r.status_code):
        return finish()
    lj = r.json()
    r = adm.get("/api/admin/overview")
    check("password-only admin session → 403 mfa_required", r.status_code == 403 and err_code(r) == "mfa_required", r.text)
    if lj.get("mfa_enroll_required"):
        check("admin has TOTP enrolled (enrol once in the admin UI and store TOTP_SECRET)", False, "mfa_enroll_required")
        return finish()
    if not admin_cfg["TOTP_SECRET"]:
        skip("admin MFA and everything after it", "TOTP_SECRET not provided")
        return finish()
    r = adm.post("/api/auth/mfa/verify", json={"code": totp(admin_cfg["TOTP_SECRET"])}, headers=AH())
    if r.status_code != 200 and err_code(r) == "invalid_code":  # code of this step already used (e.g. a re-run): next step
        wait_next_step(); r = adm.post("/api/auth/mfa/verify", json={"code": totp(admin_cfg["TOTP_SECRET"])}, headers=AH())
    if not check("TOTP mfa/verify", r.status_code == 200, r.text):
        return finish()
    check("admin overview after MFA", adm.get("/api/admin/overview").status_code == 200)

    # ---------- 4. verification mail in the outbox, token masked ----------
    r = adm.get("/api/admin/mail-outbox", params={"q": email, "template": "verify_email"})
    mails = items(r.json()) if r.status_code == 200 else []
    check("verification mail queued in outbox", len(mails) >= 1, r.text)
    if mails:
        body = mails[0].get("body_text", "")
        check("outbox masks the one-time token", "token=••••••" in body and "#token=" not in body.replace("#token=••••••", ""), body[:160])

    # ---------- 5. step-up + approve ----------
    pend = adm.get("/api/admin/orgs", params={"status": "PENDING", "size": 100})
    check("pending queue lists the smoke org", any(o["id"] == org for o in items(pend.json())), pend.text)
    r = adm.post(f"/api/admin/orgs/{org}/approve", json={"note": "staging smoke (synthetic)"}, headers=AH())
    stepped = False
    if r.status_code == 403 and err_code(r) == "step_up_required":
        check("approve without step-up → 403 step_up_required", True)
        wait_next_step()
        s = adm.post("/api/auth/step-up", json={"password": admin_cfg["PASSWORD"], "code": totp(admin_cfg["TOTP_SECRET"])}, headers=AH())
        stepped = check("step-up (password + fresh TOTP)", s.status_code == 200, s.text)
        r = adm.post(f"/api/admin/orgs/{org}/approve", json={"note": "staging smoke (synthetic)"}, headers=AH())
    else:
        check("approve without step-up → 403 step_up_required", False, f"{r.status_code} {r.text[:120]}")
    check("approve", r.status_code == 200, r.text)

    # ---------- 6. unverified owner cannot write ----------
    r = t.get(f"/api/orgs/{org}/projects"); prj = (items(r.json()) or [{}])[0].get("id") if r.status_code == 200 else None
    check("approved org readable", bool(prj), r.text)
    r = t.post(f"/api/orgs/{org}/projects", headers=H(), json={"name": "Smoke", "key": f"s{tag}"})
    check("unverified owner write → 403 email_unverified", r.status_code == 403 and err_code(r) == "email_unverified", r.text)
    r = t.post("/api/auth/resend-verification", headers=H(), json={})
    check("resend-verification 2xx", r.status_code in (200, 202, 204), r.text)
    r = httpx.post(f"{a.dash}/api/auth/password/forgot", json={"email": f"nobody+{tag}@smoke.example.test"}, timeout=60)
    check("forgot (unknown email) → 202, no enumeration", r.status_code == 202, r.text)

    # ---------- 7. ownership / scan gate with a pre-verified synthetic tenant (optional) ----------
    if all(tenant_cfg.values()):
        v = httpx.Client(base_url=a.dash, timeout=60)
        VH = lambda: {"x-csrf-token": v.cookies.get("nd_csrf") or ""}
        r = v.post("/api/auth/login", json={"email": tenant_cfg["EMAIL"], "password": tenant_cfg["PASSWORD"]})
        if check("smoke tenant login", r.status_code == 200, r.status_code):
            o = f"/api/orgs/{tenant_cfg['ORG']}"
            pr = items(v.get(f"{o}/projects").json())
            host = f"smoke-{tag}.example.com"  # RFC 2606 name, used only as text in the challenge
            r = v.post(f"{o}/assets", headers=VH(), json={"project_id": pr[0]["id"], "name": f"Smoke web {tag} (synthetic)", "type": "WEB",
                       "identifier": f"https://{host}", "environment": "staging", "criticality": "LOW", "exposure": "INTERNET", "tags": ["smoke"]})
            asset = (r.json().get("asset") or r.json()).get("id") if r.status_code in (200, 201) else None
            if check("create synthetic WEB asset", bool(asset), r.text):
                r = v.post(f"{o}/ownership", headers=VH(), json={"asset_id": asset, "method": "DNS_TXT"})
                j = r.json() if r.status_code in (200, 201) else {}
                check("ownership instructions (DNS TXT, VI+EN)", j.get("record", {}).get("name") == f"_noospire-challenge.{host}"
                      and bool(j.get("instructions", {}).get("vi")) and bool(j.get("instructions", {}).get("en")), r.text)
                # NOTE: no /check call — that would query DNS for a name we do not own.
                r = v.post(f"{o}/scans", headers=VH(), json={"asset_id": asset, "profile_id": "QUICK"})
                check("scan refused while unverified → 409 ownership_required", r.status_code == 409 and err_code(r) == "ownership_required", r.text)
                r = v.post(f"{o}/scans", headers=VH(), json={"asset_id": asset, "profile_id": "STANDARD"})
                check("STANDARD scan also refused (no engine started)", r.status_code in (409, 422), r.text)
                v.post(f"{o}/assets/{asset}/archive", headers=VH(), json={})
            r = v.get(f"{o}/scan-profiles"); check("scan profiles listed", r.status_code == 200 and "QUICK" in r.text, r.text)
            r = v.get(f"{o}/scope/pending"); check("scope queue readable", r.status_code == 200, r.text)
    else:
        skip("ownership instructions / scan gate", "no pre-verified smoke tenant (NOOSPIRE_SMOKE_TENANT_* or staging-smoke-tenant.txt)")

    # ---------- 8. admin registry views (read-only) ----------
    for p in ("/api/admin/engines", "/api/admin/runners", "/api/admin/jobs"):
        r = adm.get(p)
        check(f"admin GET {p}", r.status_code == 200 and "token_hash" not in r.text and "nrn_" not in r.text, r.status_code)

    # ---------- 9. leave the smoke org inert ----------
    if stepped:
        r = adm.post(f"/api/admin/orgs/{org}/suspend", json={"reason": "staging smoke finished (synthetic)"}, headers=AH())
        check("suspend smoke org", r.status_code == 200, r.text)
        r = t.post(f"/api/orgs/{org}/projects", headers=H(), json={"name": "x", "key": "x"})
        check("suspended org writes → 403", r.status_code == 403, r.text)
    adm.post("/api/auth/logout", headers=AH())
    print(f"smoke org (synthetic): {org}")
    return finish()


def finish():
    print(f"\n{sum(results)}/{len(results)} passed")
    return 0 if results and all(results) else 1


if __name__ == "__main__":
    sys.exit(main())
