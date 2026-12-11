# EduRange — planted vulnerability catalog

Every issue below is **intentional**. Each is tagged in source with a `# VULN:`
comment. Use this as the answer key when validating Noospire's findings
(expected true positives) and when demonstrating the remediation lifecycle.

| # | OWASP | Vulnerability | Where | How to observe (safe) |
|---|-------|---------------|-------|------------------------|
| 1 | A03 | SQL injection (login bypass) | `app/main.py` `POST /login` | Username `admin' --` with any password |
| 2 | A03 | SQL injection (error-based) | `GET /api/courses/search?q=` | `q=' OR '1'='1` returns all rows; `q='` surfaces a SQL error |
| 3 | A03 | Reflected XSS | `GET /search?q=` → `search.html` | `q=<script>alert(1)</script>` renders unescaped |
| 4 | A03 | Stored XSS | `POST /courses/{id}/review` → `course.html` | Post a review with `<img src=x onerror=alert(1)>` |
| 5 | A01 | BOLA / IDOR (user PII) | `GET /api/users/{id}` | Any id returns email/phone/address/hash, unauthenticated |
| 6 | A01 | BOLA / IDOR (private messages) | `GET /api/messages/{id}` | Read any private message by id |
| 7 | A01 | BFLA (admin API) | `GET /api/admin/users` | Role read from forgeable token; leaks password hashes |
| 8 | A07 | Broken auth — weak JWT secret | `app/auth.py` | `JWT_SECRET="secret"`, HS256 — crackable/forgeable |
| 9 | A07 | Broken auth — `alg:none` accepted | `app/auth.py` `verify_token` | Unsigned token with `alg:none` passes |
| 10 | A07 | User enumeration + no rate limit | `POST /login` | "No such user" vs "Wrong password"; unlimited attempts |
| 11 | A02 | Unsalted MD5 password hashing | `app/db.py` `md5()` | Hashes in backup/API crack instantly |
| 12 | A05 | Missing security headers | `headers_mw` | No CSP / HSTS / X-Frame-Options / X-Content-Type-Options |
| 13 | A05 | Permissive CORS with credentials | `headers_mw` | Reflects `Origin` and allows credentials |
| 14 | A05 | Verbose errors / stack traces | `verbose_errors` handler | Trigger an error → full traceback returned |
| 15 | A05 | Debug endpoint leaks secrets | `GET /api/debug/config` | Returns `jwt_secret`, db path |
| 16 | A05 | Exposed `.env` | `GET /.env` | SMTP password, JWT secret |
| 17 | A05 | Exposed DB backup | `GET /backup/edurange_backup.sql` | User dump incl. password hashes |
| 18 | A05 | Insecure session cookie | `POST /login` `set_cookie` | No HttpOnly / Secure / SameSite |
| 19 | A01 | Open redirect | `GET /go?next=` | `next=https://evil.example` redirects off-site |
| 20 | A05 | Version/banner disclosure | `headers_mw` `Server` header | `Server: EduRange/1.4.2 (uvicorn)` |

## Scanner coverage checklist

Expected to be caught by the three engines Noospire orchestrates:

- **nuclei** — #16, #17, #15, #20, #12 (exposure / misconfig / header templates)
- **OWASP ZAP** — #3, #4, #2, #12, #13, #18, #19 (active + passive web scan)
- **Trivy** — dependency CVEs in `requirements.txt` (pin old versions to test)
- **Manual / synthetic harness** — #1, #5, #6, #7, #8, #9, #10, #11 (auth & access-control logic)

## Out of scope on purpose

No OS command injection, no SSRF-to-host, no file-write/RCE, no destructive
payloads — EduRange stays a self-contained web-app lab that is safe to run on a
developer laptop. Keep it that way.
