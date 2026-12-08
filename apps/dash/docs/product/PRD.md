# NoosPire — product requirements (PRD)

> **Tóm tắt (VI)**
> 1. NoosPire giúp chủ doanh nghiệp không chuyên bảo mật, agency/MSP và đội dev nhìn thấy, đánh giá an toàn và theo dõi hạ tầng số mà họ **đã chứng minh sở hữu**.
> 2. Hành trình 8 bước: tạo tài khoản → workspace → nhập tài sản → xác minh sở hữu → khám phá → đánh giá → báo cáo AI → giám sát.
> 3. Hai chế độ: Đơn giản (trạng thái dễ hiểu, tác động kinh doanh, việc cần làm) và Nâng cao (bằng chứng kỹ thuật, CWE/CVE, HTTP/DNS, log engine).
> 4. Trạng thái MVP (§17): DONE 2/14 (lưu trữ + cô lập finding; audit thao tác hiện có), PARTIAL 8, NOT STARTED 4 — xác minh sở hữu, khám phá, quét an toàn, AI và xác minh bằng quét lại chưa có.
> 5. NoosPire không thay thế WAF/CDN/chống DDoS hay pentest chuyên nghiệp; điểm tư thế không phải bằng chứng an toàn.

Source: owner master spec (2026-12-08) §1–17; plan `unified-conjuring-puffin`; contracts in `../PLATFORM_API.md`,
`../ENGINE_CONTRACT.md`, `../ADMIN_API.md`, `../API.md`. Market claims live in `MARKET_RESEARCH.md` (research agent).

## 1. Problem and positioning
Small organisations run websites, APIs, mail domains and cloud accounts without a security team. Existing
tools either assume security expertise (scanners, VM platforms) or sell enterprise ASM. NoosPire's
hypothesis (not validated): a guided, ownership-gated, plain-language assessment + remediation loop is
valuable enough for SMBs and agencies to adopt. NoosPire does **not** replace a WAF, CDN, DDoS protection
or a professional penetration test, and never presents a score as proof of security.

## 2. Personas
| Persona | Context | Primary need | Default mode |
| --- | --- | --- | --- |
| **SMB owner (non-technical)** | Owns a website + email domain, outsources IT | "Is my site OK, what must I fix first, in words I understand?" | Simple |
| **Agency / MSP** | Manages 5–200 client sites | One console for many client workspaces, per-client reports, delegated verification | Simple for clients, Advanced for staff |
| **In-house developer / small security team** | Ships web apps/APIs, has CI | Evidence, CWE/OWASP refs, CI ingestion (SARIF), rescan to prove a fix | Advanced |
| **Platform founder-admin** | Single platform owner operating the SaaS | Approve orgs, see platform health, manage engines/runners/jobs/quotas, audit, never read customer secrets | Admin console |

## 3. Jobs to be done
1. *When I sign up,* I want to see what of mine is exposed *so that* I know whether I have a problem.
2. *When a problem is found,* I want a plain explanation, business impact and step-by-step fix *so that* I or my IT vendor can fix it.
3. *After fixing,* I want to rescan and see it verified *so that* I trust the fix.
4. *Over time,* I want to be alerted to changes (new subdomain, expiring cert, header regression).
5. *(Agency)* I want to onboard a client, get their DNS person to verify ownership, and send a branded report.
6. *(Developer)* I want to push CI scanner output and track it next to NoosPire's own engine findings.
7. *(Admin)* I want to approve tenants, keep engines healthy, and prove every privileged action is audited.

## 4. Onboarding — 8 steps (spec §3)
| # | Step | Requirement | Current state |
| --- | --- | --- | --- |
| 1 | Create account | Email signup + email verification; Google/GitHub OAuth; recovery | Signup implemented + tested (`lifecycle.test.ts`); verification/reset/OAuth **not implemented** (S1) |
| 2 | Create workspace | PERSONAL / BUSINESS / AGENCY; optional org profile; no unnecessary sensitive data | Org + profile on signup tested; `workspace_type` column only (0005) |
| 3 | Import assets | Website URL, root domain, CSV, OpenAPI, GitHub, cloud, manual | Manual + CSV implemented + tested; OpenAPI/GitHub/cloud not implemented |
| 4 | Verify ownership | DNS TXT, HTTP well-known file, HTML meta; **no assessment of unverified targets** | Schema + contract only |
| 5 | Discover | CT + DNS under the verified domain; scope approval before assessment | Schema + contract only |
| 6 | Assess | Quick / Standard / Advanced, each explained before running; L1 needs consent | Schema only (`scan_profiles`) |
| 7 | AI report | Business explanation grounded in stored evidence | Not implemented in Dash |
| 8 | Monitor | Schedules, change detection, notifications | Not implemented (only source freshness monitoring) |

UX rules: one primary action per screen; every technical term has a plain-language tooltip; progress is
resumable; the wizard never hides that unverified assets cannot be assessed.

## 5. Simple vs Advanced mode
| Aspect | Simple | Advanced |
| --- | --- | --- |
| Overview | Posture status per area ("Email", "Website config", "Certificates") with **Not assessed** shown explicitly | Same + counts by severity/engine/source, freshness |
| Findings | Top prioritised problems, impact sentence, "what to do" steps, who should do it | Full table, filters, evidence (HTTP/DNS/TLS), CWE/OWASP/CVE refs, fingerprint, engine version |
| Remediation | Guided checklist + "I fixed it → rescan" | Status workflow, assignee/due, exceptions, verification history |
| Assets | Websites and domains with verification badge | Relationships (domain→subdomain→endpoint), discovery source, scope decisions |
| Scans | Profile cards with explanation and duration | Jobs, engine logs (redacted), attempts, errors |

Mode is a per-user preference; it changes presentation only, never permissions or data.

## 6. Modules
### Dash (spec §2B)
| # | Module | State |
| --- | --- | --- |
| 1 | Overview | Implemented (findings/sources based) |
| 2 | Organization profile | Implemented (settings, profile on signup) |
| 3 | Asset inventory | Implemented (6 legacy types; 4 new types in schema) |
| 4 | Asset discovery | Not implemented |
| 5 | Security assessments | Not implemented |
| 6 | Scan history | Partial: import history only |
| 7 | Security findings | Implemented |
| 8 | Remediation center | Partial: workflow + recommendation text, no guided tasks |
| 9 | AI Security Assistant | Not implemented in Dash |
| 10 | Continuous monitoring | Partial: source freshness/late detection only |
| 11 | Integrations | Partial: ingestion tokens (SARIF/JSON) |
| 12 | Notifications | Partial: daily source digests stored; no delivery channel |
| 13 | Team management | Implemented (invites, roles, project scoping) |
| 14 | Subscription & billing | Partial: plan + limits; no billing |
| 15 | Reports & exports | Implemented (PDF/CSV) |
| 16 | Settings & audit history | Implemented |

### Admin (spec §2A)
| # | Capability | State |
| --- | --- | --- |
| 1 | Platform overview | Implemented |
| 2 | Organizations | Implemented (approve/reject/suspend/reactivate) |
| 3 | Users | Implemented (disable, revoke sessions, admin grants) |
| 4–5 | Engine registry / configuration | Schema only |
| 6–7 | Scan orchestration monitoring / jobs | Schema only (`job_runs` for cron exists) |
| 8–9 | Subscriptions / usage metering | Plan + limits only |
| 10–11 | Infra / error / performance monitoring | Partial: `/system` (job runs, failing imports, late sources); Workers observability enabled |
| 12 | Audit logs | Implemented (`platform_audit`) |
| 13–15 | Platform config / feature flags / security policies & quotas | Quotas per org implemented; flags/policies not implemented |
| Security | MFA/passkey, step-up | Not implemented (S1) |

## 7. MVP success criteria (spec §17)
Status rule: **DONE** = code + passing automated test observed; **PARTIAL** = some of it has code + tests;
**NOT STARTED** = no route/logic (schema or contract alone counts as not started).

| # | Criterion | Status | Evidence / missing |
| --- | --- | --- | --- |
| 1 | User can register an account | PARTIAL | Signup tested (`lifecycle2`); email verification, OAuth, recovery missing |
| 2 | Personal or business workspace | PARTIAL | Org creation tested; `workspace_type` has no API or test |
| 3 | Business can provide its website | PARTIAL | WEB asset creation tested (`flow1`); no onboarding wizard |
| 4 | Domain ownership can be verified | NOT STARTED | `ownership_verifications` table only |
| 5 | Authorized assets discovered and inventoried | NOT STARTED | Inventory exists (manual/CSV) but no discovery; `net.ts` primitives tested |
| 6 | User can execute safe assessments | NOT STARTED | No orchestrator/engine in Dash; Python engines not wired to Dash |
| 7 | Engine results normalized | PARTIAL | Import normalization + fingerprint + idempotency tested; `engine-result/v1` path missing |
| 8 | Findings stored and isolated by tenant | DONE | `tenancy.test.ts` cross-tenant 404, token scoping |
| 9 | AI explains evidence-backed findings | NOT STARTED | Python `ai_assistant.py` exists; nothing in Dash |
| 10 | Users can follow remediation instructions | PARTIAL | `recommendation` stored/redacted and shown; no guided remediation |
| 11 | Rescan and verify improvements | PARTIAL | Manual PENDING_VERIFICATION → RESOLVED tested (`flow3`); engine rescan verification missing |
| 12 | Admin can operate the SaaS independently | PARTIAL | Org/user lifecycle tested (`admin.test.ts`); no MFA, engines, runners, jobs, billing |
| 13 | Subscription and usage foundations | PARTIAL | Plan + limits + quota enforcement tested; no subscriptions/usage_records |
| 14 | Security-sensitive operations audited | DONE (current scope) | Audit asserted for org/user/admin mutations and finding workflow; must be re-asserted for every S1–S7 operation |

## 8. Non-goals (MVP)
Authenticated/intrusive (L2) testing; SQL injection probing; internal network scanning (needs a future
customer-deployed agent); automated changes to customer infrastructure; final pricing; claims of compliance.

## 9. Product metrics (to instrument, no fake numbers)
Activation = verified asset + first completed assessment within 7 days; time-to-first-finding; % findings
moved to verified-fixed; rescan rate; weekly active orgs; false-positive rate reported by users. Shown in
Admin only when computed from real rows; demo data clearly labelled.
