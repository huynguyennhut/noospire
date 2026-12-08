# NoosPire — standards map for engines and findings

> **Tóm tắt (VI).** Tài liệu này ghép các chuẩn bảo mật với các engine của NoosPire. Các chuẩn
> gồm: OWASP ASVS 5.0.0 (5/2025), OWASP Top 10:2025, OWASP API Security Top 10:2023 và các RFC về
> email/DNS/TLS. DMARC đã có chuẩn mới: **RFC 9989** (5/2026) thay thế RFC 7489. Với mỗi chuẩn,
> tài liệu chỉ ra phần nào kiểm tra được thụ động (L0), phần nào cần quét chủ động an toàn có đồng
> ý (L1), phần nào cần xác thực hoặc mang tính xâm nhập (L2, chưa mở), và phần nào nằm ngoài phạm
> vi tự động. Mỗi phát hiện nên trích mã tham chiếu (CWE, OWASP, ASVS, RFC) theo bảng ở §5.
> Lưu ý: ví dụ trong ENGINE_CONTRACT đang dùng `A05:2021`. Nên chuyển sang Top 10:2025, trong đó
> Security Misconfiguration là `A02:2025`.

Status: reference for S3/S4 engine work. Author: research agent, 2026-12-08. Versions were verified
on 2026-12-08 against primary sources (§7).

## 1. Versions in force (verified 2026-12-08)

| Standard | Current version | Notes |
| --- | --- | --- |
| OWASP ASVS | **5.0.0**, released 2025-05-30 | 17 chapters. Cite requirements as `v5.0.0-<ch>.<sec>.<req>`, e.g. `v5.0.0-3.4.1` |
| OWASP Top 10 | **2025** (A01–A10:2025) | Replaces 2021. New: A03 Software Supply Chain Failures, A10 Mishandling of Exceptional Conditions |
| OWASP API Security Top 10 | **2023** | No newer edition found |
| SPF | RFC 7208 | |
| DKIM | RFC 6376 (+ RFC 8301 crypto update, RFC 8463 Ed25519) | |
| DMARC | **RFC 9989** (Proposed Standard, May 2026); reporting **RFC 9990** (aggregate), **RFC 9991** (failure) | **Obsoletes RFC 7489 and RFC 9091.** Uses a DNS tree walk instead of the PSL; `pct`, `rf`, `ri` deprecated; new `np`; `psd` tag |
| MTA-STS | RFC 8461 | |
| SMTP TLS Reporting | RFC 8460 | |
| HSTS | RFC 6797 | Preload list rules come from hstspreload.org, not the RFC |
| CAA | RFC 8659 | |
| Certificate Transparency | RFC 6962 (v1, deployed); RFC 9162 (v2, Experimental) | Chrome accepts static-ct-api (tiled) logs since M134 (2025) |
| security.txt | RFC 9116 | Also a Cloudflare Security Insight |
| TLS certificate lifetime | CA/B Forum SC-081v3 | Max 200 d from 2026-03-15, 100 d from 2027-03-15, 47 d from 2029-03-15 |
| OCSP | Let's Encrypt OCSP ended 2025-08-06 (CRLs only) | ASVS 12.1.4 (OCSP stapling) cannot apply to LE certificates. Report it as N/A, not FAIL |

## 2. Engines and tiers (from the plan and `../ENGINE_CONTRACT.md`)

| Engine | Execution | Tier | What it may do |
| --- | --- | --- | --- |
| `http_config` | Worker | L0 | GET/HEAD the verified URL(s). Manual redirects with a per-hop scope check. Read headers, cookies, redirect chain and the HTML of the landing page only (no crawl) |
| `email_security` | Worker (DoH) | L0 | TXT/MX lookups (SPF, DMARC, MTA-STS, TLS-RPT, DKIM for user-supplied selectors); one HTTPS GET of `mta-sts.<domain>/.well-known/mta-sts.txt` if in scope |
| `dns_hygiene` | Worker (DoH) | L0 | NS/SOA/CAA/DS/DNSKEY/CNAME/HTTPS-RR lookups; dangling-CNAME heuristics; security.txt GET. **No AXFR** (would be L1 and needs the runner) |
| `ct_discovery` | Worker | L0 | Query CT search (crt.sh) for names under a **verified** domain → PENDING_APPROVAL; issuer vs CAA comparison |
| `tls_scan` | Runner | L0 (cert/chain, one handshake) / **L1** (testssl.sh protocol + cipher enumeration) | Raw sockets; protocol, cipher, chain, expiry, hostname |
| `zap_baseline` | Runner | **L1** | ZAP baseline: spider (time- and request-capped) + passive rules; no attacks |
| `nuclei_safe` | Runner | **L1** | Allowlisted templates only (exposure, misconfig, tech, ssl, dns). Excludes `intrusive`, `dos`, `fuzz`, `bruteforce`, CVE exploit templates. Low rate limit. Pinned template version |

Upstream defaults to watch:
- Nuclei's default ignore list does **not** exclude `intrusive`.
- Nuclei's default rate limit is 150 req/s.

L2 (not available): authenticated DAST, BOLA/BFLA tests with test identities, active/fuzzing ZAP,
SQLmap, AXFR, port sweeps beyond top ports.

**Out of scope** for automated NoosPire assessment: business-logic abuse, DoS/load and rate-limit
exhaustion, social engineering, source-code review (unless the customer uploads code to a future
SAST engine), physical/internal network.

---

## 3. Standard-by-standard coverage

Legend for coverage columns:

| Value | Meaning |
| --- | --- |
| **L0** | Can be checked passively today with a planned Worker engine |
| **L1** | Needs a runner engine and recorded consent |
| **L2** | Needs authentication or intrusive testing (not offered) |
| **Doc** | Needs customer documentation or a questionnaire, not a scan |
| **OOS** | Out of scope |

A finding always means "observed on the tested responses". A missing finding never means PASS for
the requirement; report it as *not observed* or *not assessed*.

### 3.1 OWASP ASVS 5.0.0: requirements external engines can observe

Only requirements with an externally observable signal are listed. Most of ASVS (V1, V2, V5–V11,
V14, V15, most of V16) needs source/design access or authenticated testing, so it is
**Doc/L2/OOS** for NoosPire.

| ASVS 5.0.0 | Requirement (short) | Level | NoosPire coverage | Engine |
| --- | --- | --- | --- | --- |
| 3.3.1 | Cookies have `Secure`; `__Host-`/`__Secure-` prefix | 1 | L0 (cookies set on unauthenticated responses only) | http_config |
| 3.3.2 | `SameSite` set per purpose | 2 | L0 (presence/value); purpose → Doc | http_config |
| 3.3.3 | `__Host-` prefix unless shared | 2 | L0 | http_config |
| 3.3.4 | `HttpOnly` on non-script cookies (e.g., session) | 2 | L0 heuristic (session-like names); L2 for real session cookies | http_config |
| 3.4.1 | HSTS on all responses, max-age ≥ 1 year; L2+: includeSubDomains | 1 | L0 | http_config |
| 3.4.2 | CORS ACAO fixed or allowlisted | 1 | L0 (static ACAO observed); reflected-Origin test (send `Origin:`) is **L1** | http_config / zap_baseline |
| 3.4.3 | CSP present with minimum directives | 1 | L0 (header parse + weak-directive analysis) | http_config |
| 3.4.4 | `X-Content-Type-Options: nosniff` | 1 | L0 | http_config |
| 3.4.5 | Referrer-Policy | 1 | L0 | http_config |
| 3.4.6 | CSP `frame-ancestors` | 1 | L0 (also accept `X-Frame-Options` as legacy, flagged) | http_config |
| 3.4.7 | CSP reporting location | 3 | L0 (info) | http_config |
| 3.4.8 | COOP on document responses | 3 | L0 (info) | http_config |
| 3.6.1 | External static assets use SRI | 3 | L0 (landing page HTML); L1 for crawled pages | http_config / zap_baseline |
| 3.7.4 | Domain on HSTS preload list | 3 | L0 (preload eligibility + list status) | http_config |
| 4.1.1 | Content-Type with charset | 3 | L0 / L1 (crawled) | http_config / zap_baseline |
| 4.1.2 | Only user-facing endpoints redirect HTTP→HTTPS | 2 | L0 (observe port 80 behaviour) | http_config |
| 4.1.4 | Only supported HTTP methods | 3 | L1 (OPTIONS probe) | nuclei_safe |
| 4.3.2 | GraphQL introspection disabled in prod | 2 | L1 (one introspection query to a known endpoint) | nuclei_safe |
| 12.1.1 | Only TLS 1.2/1.3; latest preferred | 1 | L1 (protocol enumeration) | tls_scan |
| 12.1.2 | Recommended cipher suites; strongest preferred | 2 | L1 | tls_scan |
| 12.1.4 | Revocation (OCSP stapling) | 3 | L1. **N/A** for CAs without OCSP (Let's Encrypt since 2025-08) | tls_scan |
| 12.1.5 | Encrypted Client Hello | 3 | L0 (DNS HTTPS RR `ech=` presence) | dns_hygiene |
| 12.2.1 | TLS for all external HTTP services, no fallback | 1 | L0 | http_config |
| 12.2.2 | Publicly trusted certificates | 1 | L0 (chain, expiry, hostname via one handshake) | tls_scan |
| 13.4.1 | No exposed `.git`/`.svn` | 1 | L1 (fetch known non-linked paths) | nuclei_safe |
| 13.4.2 | Debug modes disabled | 2 | L1 (signatures in responses) | zap_baseline / nuclei_safe |
| 13.4.3 | No directory listing | 2 | L1 | zap_baseline / nuclei_safe |
| 13.4.4 | TRACE not supported | 2 | L1 | nuclei_safe |
| 13.4.5 | Internal docs/monitoring endpoints not exposed | 2 | L1 (e.g., `/swagger`, `/actuator`, `/metrics`) | nuclei_safe |
| 13.4.6 | No detailed backend version disclosure | 3 | L0 (`Server`, `X-Powered-By`) | http_config |
| 16.5.1 | Generic error messages, no stack traces | 2 | L1 (passive rules on crawled responses) | zap_baseline |
| V6/V7/V8 (auth, session, authorization) | | | **L2** (test identities) or Doc | — |

### 3.2 OWASP Top 10:2025

| ID | Category | L0 | L1 | L2 / OOS |
| --- | --- | --- | --- | --- |
| A01:2025 | Broken Access Control (incl. BOLA/BFLA, CORS misconfig) | Static CORS headers | Reflected-origin CORS, exposed admin paths | Authorization testing with identities: **L2** |
| A02:2025 | Security Misconfiguration | Headers, cookies, HSTS, version disclosure, email/DNS config | Directory listing, debug, exposed files, TRACE | — |
| A03:2025 | Software Supply Chain Failures | Detected library versions in landing HTML; SRI; tech fingerprint → advisories (low confidence) | Nuclei tech/version templates | Repo/SBOM analysis (Trivy/Dependency-Check) on customer-supplied input; not a network test |
| A04:2025 | Cryptographic Failures | HTTPS presence, HSTS, cert validity/expiry, mixed content (landing page) | Protocol/cipher enumeration (tls_scan) | Data-at-rest crypto: OOS |
| A05:2025 | Injection | — | ZAP passive hints only (no payloads) | Active injection (SQLmap, active ZAP): **L2** |
| A06:2025 | Insecure Design | — | — | OOS (Doc / threat modelling) |
| A07:2025 | Authentication Failures | Login form over HTTP; cookie flags | — | Credential/MFA/session testing: **L2**; brute force: never |
| A08:2025 | Software or Data Integrity Failures | Missing SRI on third-party scripts; insecure update channels visible in HTML | — | Deserialization etc.: **L2/OOS** |
| A09:2025 | Security Logging & Alerting Failures | — | — | Doc (ASVS V16); OOS for scanning |
| A10:2025 | Mishandling of Exceptional Conditions | — | Stack traces / verbose errors seen by ZAP passive rules | Fault injection: **L2/OOS** |

### 3.3 OWASP API Security Top 10:2023

| ID | Risk | NoosPire coverage |
| --- | --- | --- |
| API1:2023 | Broken Object Level Authorization | **L2** (two test identities, safe test records) |
| API2:2023 | Broken Authentication | L0: tokens in URLs or over HTTP, auth endpoints without TLS. Rest **L2** |
| API3:2023 | Broken Object Property Level Authorization | **L2** |
| API4:2023 | Unrestricted Resource Consumption | L0: observe rate-limit headers (informational). Testing limits is DoS-adjacent → **OOS** |
| API5:2023 | Broken Function Level Authorization | **L2** |
| API6:2023 | Unrestricted Access to Sensitive Business Flows | **OOS** (manual) |
| API7:2023 | Server Side Request Forgery | **L2/OOS** (needs out-of-band callbacks) |
| API8:2023 | Security Misconfiguration | L0 (CORS, headers, TLS); L1 (verbose errors, introspection, TRACE) |
| API9:2023 | Improper Inventory Management | L0: OpenAPI import + host/version inventory from CT/DNS; L1: exposed docs endpoints |
| API10:2023 | Unsafe Consumption of APIs | **OOS** (code/design review) |

### 3.4 Email authentication (`email_security`, all L0)

| Standard | Checks | Severity hint | Refs |
| --- | --- | --- | --- |
| SPF, RFC 7208 | No record; >1 `v=spf1` record (permerror, §4.5); >10 DNS-querying terms (§4.6.4); >2 void lookups; `+all` / `?all`; `ptr` (discouraged, §5.5); syntax errors; `exp=` misuse | No record / `+all`: MEDIUM–HIGH; others LOW–MEDIUM | RFC 7208, CWE-290 |
| DKIM, RFC 6376 | Selector must be **user-supplied** (selectors cannot be enumerated); key present; `p=` empty = revoked; RSA < 1024 bits invalid and < 2048 weak (RFC 8301); `t=y` testing flag; `h=sha1` | Weak key: MEDIUM | RFC 6376, RFC 8301, RFC 8463, CWE-326 |
| DMARC, **RFC 9989** | No record; `p=none` (monitor only); `sp`/`np` weaker than `p`; no `rua` (no visibility, RFC 9990); deprecated tags `pct`/`rf`/`ri` present (info); invalid syntax; organizational domain via **DNS tree walk** (not PSL); alignment can't be checked without mail samples → say so | None / `p=none`: MEDIUM | RFC 9989 (obsoletes RFC 7489), CWE-290 |
| MTA-STS, RFC 8461 | `_mta-sts` TXT present with `id`; policy file over HTTPS with a valid cert; `mode` (`testing`/`enforce`/`none`); MX patterns match MX records; `max_age` sanity | Missing: LOW (INFO for no-MX domains); invalid policy: MEDIUM | RFC 8461, CWE-319 |
| TLS-RPT, RFC 8460 | `_smtp._tls` TXT `v=TLSRPTv1; rua=` present and valid | Missing with MTA-STS enforce: LOW | RFC 8460 |
| Null MX / no-mail domains | Domains without MX should publish `v=spf1 -all` and DMARC `p=reject` | LOW | RFC 7505, RFC 7208, RFC 9989 |

Not checkable passively: whether real mail passes DMARC alignment (needs reports or headers);
inbound STARTTLS behaviour (L1 SMTP probe to MX hosts; may touch third-party mail providers, so
**OOS unless the MX host is itself a verified asset**).

### 3.5 Transport and DNS (`http_config`, `dns_hygiene`, `tls_scan`, `ct_discovery`)

| Standard | L0 checks | L1 checks | Refs |
| --- | --- | --- | --- |
| HSTS, RFC 6797 | Header on HTTPS responses only (ignored over HTTP, §8.1); `max-age` ≥ 31536000; `includeSubDomains`; `preload` + preload-list status; HTTP→HTTPS redirect before HSTS | — | RFC 6797, ASVS 3.4.1/3.7.4, CWE-319 |
| TLS | Cert chain trust, expiry (warn on the 200/100/47-day schedule), hostname match, key size (single handshake) | Protocol versions, cipher suites, forward secrecy, known TLS weaknesses (testssl.sh, rate-limited) | ASVS 12.1.x/12.2.x, CWE-326/327/324 |
| CAA, RFC 8659 | Presence via tree climbing (§3); `issue`/`issuewild`/`iodef` syntax; issuers seen in CT not authorised by CAA → finding | — | RFC 8659 |
| Certificate Transparency, RFC 6962/9162 | Discover names under verified domains (→ PENDING_APPROVAL, never auto-scoped); detect unexpected issuers/new certs (monitoring) | — | RFC 6962 |
| DNSSEC | DS/DNSKEY presence; validation status from DoH AD bit | — | RFC 4033–4035 |
| Dangling records | CNAME to unclaimed cloud/SaaS targets (fingerprint list), NXDOMAIN targets | Nuclei takeover templates (allowlisted) | OWASP WSTG-CONF-10 |
| security.txt, RFC 9116 | `/.well-known/security.txt` present, `Contact`, `Expires` not past | — | RFC 9116 |
| Zone transfer | — | AXFR attempt against the verified domain's authoritative NS only (runner) | CWE-200 |

**CT caveats:**
- crt.sh is a best-effort public service with per-IP rate limits and frequent 502s (operator
  posts). Cache results, back off, and record the source time of the data.
- Discovery is **not** ownership. A name found in CT gets no assessment until it is verified (or
  inherits verification via DNS TXT on the parent, per the plan) and is approved into scope.

---

## 4. Engine → standard matrix (summary)

| Engine | Tier | ASVS 5.0.0 | Top 10:2025 | API 2023 | RFCs |
| --- | --- | --- | --- | --- | --- |
| http_config | L0 | 3.3.x, 3.4.x, 3.6.1, 3.7.4, 4.1.1, 4.1.2, 12.2.1, 13.4.6 | A01 (static CORS), A02, A04, A07 (cookie flags), A08 (SRI) | API8 | 6797, 9116 |
| email_security | L0 | — (ASVS does not cover mail auth) | A02 | — | 7208, 6376, 8301, 9989/9990, 8461, 8460, 7505 |
| dns_hygiene | L0 | 12.1.5 | A02 | API9 | 8659, 4033, 9116 |
| ct_discovery | L0 | — | A02 (inventory) | API9 | 6962, 8659 |
| tls_scan | L0 / L1 | 12.1.1, 12.1.2, 12.1.4, 12.2.2 | A04 | API8 | — |
| zap_baseline | L1 | 3.4.x, 3.6.1, 4.1.1, 13.4.2/3, 16.5.1 | A02, A04, A05 (hints), A08, A10 | API8 | — |
| nuclei_safe | L1 | 4.1.4, 4.3.2, 13.4.1–13.4.5 | A01 (exposed admin), A02, A03 | API8, API9 | — |

---

## 5. Reference IDs findings can cite

Use these in `refs` (`{"type": "CWE"|"OWASP"|"ASVS"|"API"|"RFC"|"WSTG", "value": …}`).
OWASP values use the 2025 edition, e.g. `A02:2025`. The `../ENGINE_CONTRACT.md` example still says
`A05:2021`; the integrator should update the contract example.

| Suggested rule_id | Finding | CWE | OWASP Top 10 | ASVS 5.0.0 | Other |
| --- | --- | --- | --- | --- | --- |
| `http.hsts.missing` / `.weak` | HSTS absent / max-age < 1 y / no includeSubDomains | CWE-319 | A04:2025 | 3.4.1 | RFC 6797 |
| `http.hsts.not_preloaded` | Not on preload list | CWE-319 | A04:2025 | 3.7.4 | — |
| `http.redirect.no_https` | HTTP not redirected / HTTPS missing | CWE-319 | A04:2025 | 12.2.1, 4.1.2 | — |
| `http.csp.missing` / `.weak` | No CSP / `unsafe-inline`, `*` sources | CWE-693 (CWE-1021 for frame-ancestors) | A02:2025 | 3.4.3, 3.4.6 | — |
| `http.xcto.missing` | No `nosniff` | CWE-693 | A02:2025 | 3.4.4 | — |
| `http.referrer_policy.missing` | No Referrer-Policy | CWE-200 | A02:2025 | 3.4.5 | — |
| `http.coop.missing` | No COOP | CWE-693 | A02:2025 | 3.4.8 | — |
| `http.cors.wildcard` / `.reflected` | ACAO `*` with credentials / reflected origin (L1) | CWE-942 | A01:2025 | 3.4.2 | API8:2023 |
| `http.cookie.no_secure` | Cookie without Secure | CWE-614 | A02:2025 | 3.3.1 | — |
| `http.cookie.no_httponly` | Session-like cookie without HttpOnly | CWE-1004 | A02:2025 | 3.3.4 | — |
| `http.cookie.no_samesite` | SameSite missing / None without need | CWE-1275 | A01:2025 | 3.3.2 | — |
| `http.version_disclosure` | `Server`/`X-Powered-By` with versions | CWE-497 | A02:2025 | 13.4.6 | — |
| `http.sri.missing` | Third-party script without integrity | CWE-353 (CWE-829) | A08:2025 | 3.6.1 | — |
| `http.mixed_content` | HTTP subresources on HTTPS page | CWE-319 | A04:2025 | 12.2.1 | — |
| `http.security_txt.missing` | No / expired security.txt | — | — | — | RFC 9116 |
| `tls.protocol.legacy` | TLS 1.0/1.1 or SSL enabled | CWE-327 | A04:2025 | 12.1.1 | — |
| `tls.cipher.weak` | Weak / non-FS ciphers preferred | CWE-327 / CWE-326 | A04:2025 | 12.1.2 | — |
| `tls.cert.expired` / `.expiring` | Expired / < N days (N tuned to the lifetime schedule) | CWE-324 | A04:2025 | 12.2.2 | CA/B SC-081v3 |
| `tls.cert.untrusted` / `.hostname` | Untrusted chain / name mismatch | CWE-295 | A04:2025 | 12.2.2 | — |
| `dns.caa.missing` | No CAA | — | A02:2025 | — | RFC 8659 |
| `dns.caa.unauthorized_issuer` | CT shows a cert from an issuer not in CAA | CWE-295 | A02:2025 | — | RFC 8659, RFC 6962 |
| `dns.dnssec.unsigned` | No DS/DNSKEY | CWE-345 | A02:2025 | — | RFC 4033 |
| `dns.dangling_cname` | Possible subdomain takeover | CWE-284 | A02:2025 | — | WSTG-CONF-10 |
| `dns.axfr.open` (L1) | Zone transfer allowed | CWE-200 | A02:2025 | — | — |
| `email.spf.missing` / `.permissive` / `.too_many_lookups` / `.multiple` | SPF issues | CWE-290 | A02:2025 | — | RFC 7208 |
| `email.dkim.weak_key` / `.revoked` / `.testing` | DKIM key issues (given selector) | CWE-326 | A02:2025 | — | RFC 6376, RFC 8301 |
| `email.dmarc.missing` / `.policy_none` / `.no_rua` / `.deprecated_tag` | DMARC issues | CWE-290 | A02:2025 | — | RFC 9989, RFC 9990 |
| `email.mta_sts.missing` / `.invalid` / `.testing` | MTA-STS issues | CWE-319 | A04:2025 | — | RFC 8461 |
| `email.tlsrpt.missing` | No TLS-RPT | — | A09:2025 | — | RFC 8460 |
| `web.vcs_exposed` (L1) | `.git`/`.svn` reachable | CWE-527 | A02:2025 | 13.4.1 | — |
| `web.directory_listing` (L1) | Directory listing | CWE-548 | A02:2025 | 13.4.3 | — |
| `web.trace_enabled` (L1) | TRACE allowed | CWE-200 | A02:2025 | 13.4.4 | — |
| `web.debug_exposed` (L1) | Debug pages / framework debug | CWE-489 | A02:2025 | 13.4.2 | — |
| `web.docs_exposed` (L1) | Swagger/actuator/metrics exposed | CWE-200 | A02:2025 | 13.4.5 | API9:2023 |
| `web.error_disclosure` (L1) | Stack trace / verbose error | CWE-209 | A10:2025 | 16.5.1 | API8:2023 |
| `api.graphql.introspection` (L1) | Introspection enabled | CWE-200 | A02:2025 | 4.3.2 | API8:2023 |
| `web.vulnerable_component` (L0/L1, low confidence) | Fingerprinted library with known advisory | CWE-1395 (CWE-1104) | A03:2025 | — | — |
| `web.content_injection_suspected` (hypothesis engine) | Gambling/SEO-spam links injected into a verified page | CWE-506 (if confirmed) | A08:2025 | — | — |

ZAP and Nuclei findings keep their native IDs: the ZAP `pluginId`, the Nuclei template `id`. Each
also gets the mapped CWE/OWASP above when NoosPire's normalization recognises it. Otherwise the
CWE the upstream tool supplies is used.

---

## 6. Reporting rules derived from the standards

1. **Never PASS by absence.** Use the labels `observed`, `not observed on tested responses`, and
   `not assessed (needs L1/L2/Doc)`. This follows ASVS's own framing that external testing cannot
   verify most requirements.
2. **Version every reference.** Write `v5.0.0-3.4.1`, not `3.4.1`, and `A02:2025`, not `A2`.
3. **State the tier in evidence**, e.g. "L0, single GET of https://example.test/". Consent text
   version for L1.
4. **Email alignment caveat.** A DMARC record check is not proof that mail is aligned. Say so.
5. **Certificate expiry thresholds** should scale with the lifetime schedule. For example, warn at
   30 days today and 14 days once 47-day certificates arrive. This is an owner decision.

## 7. Sources (accessed 2026-12-08)

- OWASP ASVS repo, `5.0/en/` chapters 0x12 (V3), 0x13 (V4), 0x16 (V7), 0x21 (V12), 0x22 (V13),
  0x25 (V16) via the GitHub API. Release 5.0.0 on 2025-05-30 per github.com/OWASP/ASVS and
  owasp.org/asvs.
- OWASP Top 10:2025 introduction, top10.owasp.org/2025/0x00_2025-Introduction (category list).
- OWASP API Security Top 10:2023, owasp.org/API-Security/editions/2023/ (standard reference; not re-fetched this session).
- RFC Editor, RFC 9989 info page (Proposed Standard, May 2026, obsoletes 7489 and 9091);
  dmarc.org "IETF publishes updated DMARC specification" (2026-05); Red Sift and Mailgun commentary
  on tag changes.
- RFC 7208, 6376, 8301, 8463, 8461, 8460, 6797, 8659, 6962, 9162, 9116, 7505, 4033 (rfc-editor.org; standard references, section numbers from the RFC texts — re-check before quoting in UI copy).
- CA/B Forum SC-081v3 schedule as summarised by SSL.com, Sectigo and DigiCert (2025–2026).
- Let's Encrypt, "OCSP service has reached end of life" (2025-08-06).
- Chrome CT policy discussions (ct-policy group, 2025) on static-ct-api logs.
- crt.sh operator posts on rate limits (crt.sh Google Group, 2020/2023).
- nuclei-templates `.nuclei-ignore` and nuclei README (GitHub, 2026-12-08); ZAP baseline docs.
- OWASP WSTG v4.2, WSTG-CONF-10 (Subdomain Takeover) (standard reference; not re-fetched).
- CWE IDs from MITRE CWE (not re-fetched; CWE-1395 requires CWE ≥ 4.14).
