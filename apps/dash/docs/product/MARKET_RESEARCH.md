# NoosPire — market research (S0)

> **Tóm tắt (VI).** Thị trường quét bảo mật bên ngoài (ASM/EASM, DAST, kiểm tra cấu hình web/email)
> đã có rất nhiều. Bên enterprise (Censys, Tenable, Qualys, Microsoft, Rapid7, HackerOne) gần như
> chỉ báo giá theo yêu cầu. Bên SMB (HostedScan, Pentest-Tools, Intruder, Detectify, Sucuri) có giá
> công khai, khoảng 39–190 USD/tháng cho vài mục tiêu, nhưng giao diện và ngôn ngữ dành cho người
> làm kỹ thuật, bằng tiếng Anh, và nhiều bên không bắt xác minh quyền sở hữu. Các công cụ miễn phí
> (MDN Observatory, Internet.nl, SecurityHeaders) chỉ quét một lần, không theo dõi liên tục; API
> của SecurityHeaders đã bị Snyk ngừng. Cloudflare Security Insights chỉ thấy các zone nằm trên
> Cloudflare. Ở Việt Nam: theo khảo sát NCSA (12/2025), 52,3% cơ quan/doanh nghiệp bị thiệt hại do
> tấn công mạng trong năm 2025; chèn backlink cờ bạc là một trong năm kiểu tấn công phổ biến nhất;
> Luật Bảo vệ dữ liệu cá nhân có hiệu lực từ 01/01/2026. Giả thuyết khác biệt của NoosPire:
> (1) giải thích bằng tiếng Việt, dễ hiểu cho chủ doanh nghiệp; (2) xác minh quyền sở hữu, phạm vi
> và đồng ý *trước khi* quét, và nói rõ phần nào **chưa** được kiểm tra; (3) quét lại để xác nhận
> đã sửa, có bằng chứng; (4) giám sát liên tục email/DNS/chứng chỉ, đặc biệt khi thời hạn chứng
> chỉ rút xuống 200 → 100 → 47 ngày; (5) phát hiện chèn spam/backlink cờ bạc trên trang công khai;
> (6) workspace cho agency quản lý nhiều khách hàng. Tất cả đều là **giả thuyết**, chưa được thị
> trường kiểm chứng. NoosPire **không** được tuyên bố thay thế WAF, pentest, hay chứng nhận tuân thủ.

Status: research for planning (S0). Author: research agent, 2026-12-08. Scope: inform the PRD,
roadmap and pricing discussion. This document does not set prices or make product decisions.

## 0. How to read this document

Every claim carries one label:

| Label | Meaning |
| --- | --- |
| **[ESTABLISHED]** | Widely available capability or settled fact (standards, many vendors, free tools). |
| **[MARKET]** | A specific vendor does this, per the cited source. Not a claim about the whole market. |
| **[HYPOTHESIS]** | Our inference about customer need or market gap. Needs validation (interviews, pilots, data). |
| **[PROPOSED DIFFERENTIATOR]** | Something NoosPire could do differently. Not built or not proven unless also marked VALIDATED. |
| **[VALIDATED]** | NoosPire has tested evidence in `../ACCEPTANCE.md`. Those results are **local synthetic tests** of the Dash code. They are not customer validation and not production evidence. |

Source IDs `[S#]` point to §9. All sources were accessed on 2026-12-08. Where a page shows a
publication or update date, it is listed. Vendor pages are self-descriptions. Review sites and
competitor blogs are marked as such and given less weight. Prices are copied as published on the
access date and may change. "Not published" means the vendor shows no list price.

Tiers follow `../ENGINE_CONTRACT.md`. **L0** = passive/config, runs on a VERIFIED + IN_SCOPE asset.
**L1** = safe active, needs recorded consent per run. **L2** = authenticated or intrusive. L2 is not
available until a separate authorization workflow and test environments exist.

---

## 1. Landscape at a glance

| Segment | Representative vendors | Typical buyer | Pricing transparency |
| --- | --- | --- | --- |
| Edge-provider posture | Cloudflare Security Insights | Existing Cloudflare customers | Included in plans [S1][S2] |
| Bug-bounty-adjacent asset inventory | HackerOne Assets / Asset Intelligence | Enterprises with H1 programs | Not published [S3][S4] |
| Enterprise EASM / exposure management | Censys ASM, Tenable ASM, Qualys CSAM+EASM, Microsoft Defender EASM, Rapid7 Surface Command | Security teams | Not published (quote / AUM) [S8–S13] |
| SMB-to-mid DAST + ASM SaaS | Detectify, Intruder, HostedScan, Pentest-Tools | IT generalists, dev leads, MSPs | Partly published [S5][S6][S14][S15] |
| Website protection for site owners | Sucuri (WAF + malware cleanup) | Site owners, agencies | Published [S16] |
| Free one-shot checkers | MDN HTTP Observatory, SecurityHeaders, Internet.nl, Red Sift Radar Lite | Anyone | Free [S17–S21] |
| API security | Salt, Akamai (Noname), 42Crunch, StackHawk | AppSec / platform teams | Mostly not published [S22–S25] |
| CSPM / CNAPP | Wiz (Google), Orca, Prowler OSS | Cloud security teams | Not published (Prowler OSS free) [S26–S28] |
| Developer VM / SCA | Snyk, Dependabot | Dev teams | Snyk partly published; Dependabot in GitHub [S29][S30] |
| Compliance automation | Vanta (and similar) | Startups pursuing SOC 2 / ISO 27001 | Not published [S31] |

[ESTABLISHED] External scanning of websites, TLS, DNS and email configuration is a crowded,
commoditised category. Open-source engines (ZAP, Nuclei, Nmap, testssl.sh, OpenVAS) power several
commercial SMB products. HostedScan says outright that it packages Nmap, SSLyze, ZAP, OpenVAS and
Nuclei [S14]. NoosPire cannot win on detection breadth.

---

## 2. Vendor profiles

The same fields are used throughout. "Not documented" means the source did not say. It does not
mean the vendor lacks the feature.

### 2.1 Cloudflare Security Center / Security Insights
- **Capabilities [MARKET]:** Scans account settings, DNS records and product configuration
  (SSL/TLS, WAF, Access) for every domain in the account, including DNS-only hostnames. Compares
  them with Cloudflare's ideal baseline and reports gaps as "insights" with severity and type [S1].
  Insight areas include [S2]:
  - users without MFA;
  - unproxied A/AAAA/CNAME records that expose origins, and dangling CNAMEs (takeover risk);
  - SPF problems: missing, multiple, too many lookups, `ptr`;
  - missing DMARC, or a DMARC policy that does not block;
  - missing TLS, HSTS off, minimum TLS below 1.2;
  - WAF/DDoS/bot settings;
  - API Shield signals (missing auth, possible BOLA);
  - security.txt not configured.
- **Target customers:** Cloudflare account holders on all plans [S1].
- **Pricing:** Included. Scan cadence depends on plan [S1]:
  - Free: every 7 days;
  - Pro/Business: every 3 days;
  - Enterprise: daily;
  - on-demand scans on all plans.
- **Onboarding:** None beyond having zones on Cloudflare. Zone ownership is already proven by
  the nameserver delegation.
- **Architecture hints:** Reads the configuration Cloudflare already holds, plus DNS state. It is
  mostly a configuration audit, not an external crawl [S1].
- **Integrations:** Security Center API (list insights by account or zone, filter by severity) [S1].
- **Documented limitations [MARKET]:**
  - Free-account scans may pause when the account is inactive [S1].
  - For some Enterprise zones the "Managed Rules not deployed" check is skipped, and "the absence
    of this insight does not confirm your account-level managed rules configuration" [S2].
  - Insights may not clear until the next run [S2].
  - The docs do not describe scanning assets outside Cloudflare [S1].
- **Relevance:** This is the closest free benchmark for L0 configuration checks. Many Vietnamese SMB
  sites use Cloudflare's free plan. [HYPOTHESIS] NoosPire must add value on top of it:
  - plain-language VI explanations;
  - coverage of hosts not on Cloudflare;
  - email/MTA-STS depth;
  - change history and fix verification.

  NoosPire must not pretend to replace it.

### 2.2 HackerOne Assets (Asset Inventory / Asset Intelligence)
- **Capabilities [MARKET]:**
  - Central inventory grouped by domain or tags. Each asset shows coverage, program, owner and
    open vulnerabilities from H1 programs.
  - Scope management and an Attack Surface Coverage dashboard [S3].
  - Asset Intelligence discovers from **root domains only**: subdomains, ports, technologies and
    TLS metadata, using "passive techniques plus light port scanning" [S4].
  - Scans run on a **fixed weekly** schedule. Hai (AI) suggests scope and a human approves it [S4].
- **Target customers:** Enterprises that run H1 bug bounty or pentest programs. Full features need
  a HackerOne Assets / CTEM entitlement [S3][S4].
- **Pricing:** Not published. Scoping runs include 10,000 assets a year; more needs utilization
  credits [S4].
- **Onboarding:** Admin enables Hai and Asset Intelligence. The org must have signed the required
  terms through its CSM [S4]. No explicit ownership-verification step is documented [S4].
- **Integrations:** Feeds H1 programs (bug bounty, pentest) [S3].
- **Limitations:** Weekly cadence. Gated behind enterprise entitlement [S4].
- **Relevance [HYPOTHESIS]:** The "discover → human approves scope → test" flow matches the NoosPire
  plan (CT names → PENDING_APPROVAL). The pattern is [MARKET], not novel.

### 2.3 Enterprise EASM

| Vendor | Capabilities (as documented) | Pricing | Onboarding / trial | Notes |
| --- | --- | --- | --- | --- |
| **Censys ASM** | Internet-wide scan data; ASM product | ASM quoted on Assets Under Management; no list price. Platform has Free/Starter (credits)/Enterprise [S8] | Free account gives basic visibility; ASM trial availability conflicting in directories [S8] | Third-party "per seed" claims unverified |
| **Tenable ASM / WAS** | ASM is part of Tenable One. A discovered asset counts as one licensed Tenable One asset as soon as it is created [S9] | Not published; "more you purchase, lower per-unit" [S9] | Sales-led | [MARKET] Auto-discovered assets become billable automatically. Buyers may be surprised |
| **Qualys CSAM 3.0 + EASM** | Outside-in discovery with attribution confidence scores, alerts, reports [S10] | Not published | 30-day free trial (earlier 60) [S10] | Positioned as an add-on to internal asset management |
| **Microsoft Defender EASM** | Continuous discovery and mapping of the external attack surface; available in Azure Copilot [S11] | Pricing page shows no figures; "estimates only" [S11] | "Start free trial" (length not stated) [S11] | No retirement notice found (2026-12-08) |
| **Rapid7 Surface Command** | Internal + external asset inventory, 100+ connectors, launched 2024-08-05 [S12][S13] | Based on average monitored assets [S12] | Sales-led; also offered to MDR customers [S13] | |

- [ESTABLISHED] Enterprise EASM is sold by quote. It is metered by assets or AUM. It assumes a
  security team that will triage.
- [HYPOTHESIS] Non-technical SMB owners are not the target buyer of any of these products.

### 2.4 SMB-to-mid DAST and ASM SaaS

#### Detectify
- **Capabilities [MARKET]:** Surface Monitoring (discovery + testing), Application Scanning, API
  Scanning (REST/GraphQL), internal scanning agents, PCI ASV scanning, an MCP server and "Alfred
  AI" [S5].
- **Pricing (annual platform fee, "from") [S5]:**
  - Starter €0;
  - Standard €2,500;
  - Professional €5,000;
  - Enterprise €15,000;
  - plus per-domain, per-target and per-IP-range add-ons;
  - PCI ASV €500/yr.
- **Onboarding [MARKET]:** Ownership verification is required before scanning. Methods: DNS TXT, or
  a TXT file at the web root [S6]. DNS changes "can take up to 48 hours". Assisted verification is
  available through support [S6].
- **Documented pain points (G2 reviews and a competitor's blog; small samples) [S7]:**
  - each subdomain scan profile is billed separately, which hurts microservice setups;
  - licensing feels complicated;
  - mixed false-positive experience;
  - weaker coverage for complex authentication, GraphQL and modern APIs (the last point comes from
    a competitor's blog).

#### Intruder
- **Capabilities [MARKET]:**
  - external scans;
  - cloud checks;
  - container scans;
  - emerging-threat scans;
  - web app and API testing;
  - agent-based internal scanning (Pro);
  - shadow-IT discovery (Enterprise);
  - "GregAI" analyst [S15].
- **Pricing [S15]:**
  - Free plan: weekly external scans, ports 80/443, 5 web apps, 3 users.
  - Cloud and Pro: a base fee plus a per-target fee. Numbers are **not displayed** on the page.
  - Enterprise: quote.
  - 14-day trial.
  - AI pentests from $3,500 per test.
  - G2 lists a legacy "Essential" plan at $149/mo (third party) [S32].
- **Onboarding [MARKET]:**
  - Testing is limited to "web apps and APIs you control" [S15].
  - The help center says AWS- and GCP-hosted targets need no provider approval [S33].
  - No technical ownership verification is documented [S15][S33].
- **Pain points [S32]:**
  - small-business reviewers say entry pricing is high for small estates;
  - steep jump to authenticated web scanning;
  - SPA/API coverage and inherited ZAP/OpenVAS false positives (competitor's blog);
  - praised for prioritisation and ease of setup.

#### HostedScan
- **Capabilities [MARKET]:** Managed wrapper around Nmap, SSLyze, OWASP ZAP, Greenbone OpenVAS and
  Nuclei. Premium adds authenticated ZAP and internal OpenVAS. Professional adds Tenable Nessus and
  the Greenbone Enterprise feed [S14].
- **Pricing [S14]:**

  | Plan | Monthly | Annual | Targets |
  | --- | --- | --- | --- |
  | Basic | $39 | $468 | 5, unlimited scans |
  | Premium | $109 | $1,308 | 5, unlimited scans |
  | Professional | $189 | $2,268 | 5, unlimited scans |
  | Flex | from $2,500/yr | | usage-based |

  14-day trial.
- **Onboarding:** The pricing page does not mention target verification, and a search found no
  verification docs [S14].
- **Relevance [ESTABLISHED]:** Shows that wrapping open-source engines into a SaaS is a proven,
  low-price model. Detection quality is the open-source engines' quality.

#### Pentest-Tools.com
- **Capabilities [MARKET]:**
  - NetScan: network, cloud, recon.
  - AppScan: DAST, authenticated, REST/GraphQL, WordPress/Drupal.
  - Exploit: adds "Sniper" CVE exploitation and SQLi/XSS exploiters [S34].
- **Pricing [S34]:**
  - NetScan from $96/mo for 16 assets;
  - AppScan from $138/mo for 3 assets;
  - Exploit from $234/mo for 3 assets;
  - yearly billing "save 40%";
  - Free: 5 assets per monthly cycle, light scans;
  - AI pentest $1,500 per application.
  - An asset is one hostname or IP, and each subdomain counts separately.
- **Onboarding [MARKET]:** The pricing page has no ownership verification. The Terms of Service
  forbid scanning third parties without express permission, so the control is an attestation, not a
  technical check [S33].
- **Relevance:** [MARKET] Offers exploitation tooling (L2-like) to self-serve users behind ToS only.
  NoosPire's policy (no destructive payloads, L2 unavailable) is deliberately stricter.

**Ownership verification across the market [MARKET]:**

| Approach | Vendors |
| --- | --- |
| Technical proof (DNS TXT, file, meta) | Detectify [S6]; Acunetix/Invicti, Astra, Snyk API & Web (Probely) docs surfaced in the same search [S33] |
| Attestation plus ToS only | Pentest-Tools, Intruder [S15][S33] |
| Implicit through infrastructure control | Cloudflare (zones on CF) [S1] |

[HYPOTHESIS] "Verify first, then scan" is a trust signal for SMB owners and a protection against
NoosPire being used to scan third parties. It slows the first result, though: DNS TXT can take up
to 48 h at Detectify [S6].

### 2.5 Website protection for site owners: Sucuri
- **Capabilities [MARKET]:**
  - cloud WAF and CDN;
  - DDoS mitigation;
  - virtual patching;
  - malware, blocklist and file-change scanning;
  - unlimited manual malware cleanup [S16].
- **Pricing [S16]:**

  | Plan | Price | Sites | Malware/file scan frequency |
  | --- | --- | --- | --- |
  | Basic Platform | $229/yr | 1 | every 12 h |
  | Pro Platform | $339/yr | 1 | every 6 h |
  | Business Platform | $549/yr | 1 | every 30 min |
  | Firewall | $9.99–$19.98/mo | 1 | not listed |

  Platform plans include daily DNS/SSL monitoring.
- **Relevance:** [MARKET] The SMB "website security" buyer often wants **remediation done for
  them**, such as malware cleanup, not just findings. [HYPOTHESIS] NoosPire, which finds and
  explains issues and verifies fixes, competes for the same budget but does not deliver protection.
  The positioning must make that clear (see §7).

### 2.6 Free one-shot checkers
- **MDN HTTP Observatory [MARKET]:**
  - Relaunched on MDN on 2024-07-02 [S17].
  - The old Mozilla Observatory, including its TLS and SSH observatories, was retired in
    October 2024 [S17].
  - Scoring starts at 100 points, with penalties and bonuses; the maximum is 145 [S17].
  - Covers HTTP headers only. The old TLS and SSH observatories are gone.
- **SecurityHeaders.com [MARKET]:**
  - Now part of Snyk (Probely bought it in 2023; Snyk bought Probely in 2025) [S18].
  - The **API is being shut down**. Reported end dates (April 2026 or announced January 2026)
    come from third-party blogs, not Snyk's own notice. The free web UI reportedly stays [S18].
- **Internet.nl [MARKET]:** Dutch government-backed. Tests IPv6, DNSSEC, HTTPS, email anti-spoofing
  (SPF/DKIM/DMARC), STARTTLS/DANE and RPKI. Apache-2.0 and self-hostable, but installation is not
  trivial. Reused by .dk and .br initiatives [S19].
- **Hardenize → Red Sift:**
  - Red Sift acquired Hardenize in 2022 [S20].
  - The free self-serve status is unclear. Only a competitor claims it was removed [S20].
  - Red Sift launched the free **Radar Lite** in January 2026 (AI analysis of email, DNS and web
    security) and **Certificates Lite** [S20][S21].
- [ESTABLISHED] Free, instant, no-verification checks exist for headers, email and DNS standards.
  [HYPOTHESIS] What they lack is **continuity**: monitoring, change alerts, history and fix tracking.
  They also lack multi-asset views and Vietnamese explanations.
  [MARKET] Free API access is shrinking (SecurityHeaders) [S18].

### 2.7 API security

| Vendor | Capabilities | Pricing | Architecture / onboarding | Notes |
| --- | --- | --- | --- | --- |
| **Salt Security** | Discovery of internal, external and undocumented APIs from traffic; runtime threat detection [S22] | Not published | Out-of-band traffic mirroring (AWS VPC mirroring, gateways, Kong plugin/sidecar). Needs traffic access [S22] | Needs infra integration, not a URL |
| **Akamai (Noname)** | API discovery and protection. Akamai closed the ~US$450M acquisition on 2024-06-25 and plans a unified platform with Neosec [S23] | Not published | Gateway/traffic integration | Enterprise |
| **42Crunch** | API Audit (OpenAPI contract), Scan (conformance), Protect (micro-firewall), now also MCP servers [S24] | Enterprise custom quote, sized by APIs/MCP servers/users. Self-serve option for IDE plugin users, prices not shown [S24] | Contract-first (OpenAPI); CI/CD, gateways | [MARKET] OpenAPI audit is a static L0-like activity |
| **StackHawk** | DAST for APIs/web in CI. "Wingman" runs inside coding agents (Claude Code, Cursor, Copilot…). Scale tier adds attack-surface discovery and sensitive-data detection [S25] | Wingman $10/user/mo (50 agentic scans); Scale quote; 14-day trial [S25] | Developer-run, pre-PR | Pricing page does not name its engine |

- [ESTABLISHED] Serious API security needs traffic access or an API contract plus authenticated
  testing. Both are L2 territory for NoosPire.
- [HYPOTHESIS] For SMBs, OpenAPI import plus passive checks (§STANDARDS API8/API9) is the realistic
  first step.

### 2.8 CSPM / CNAPP
- **Wiz [MARKET]:**
  - Google closed the ~$32B acquisition on 2026-03-11 [S26].
  - Wiz keeps its brand and stays multi-cloud (AWS, Azure, OCI) [S26].
  - Pricing not published.
- **Orca Security [MARKET]:**
  - Agentless "SideScanning", sold as a single SKU [S27].
  - List price not published.
  - Third-party estimates of about $50–60k/yr come from directories and are **unverified** [S27].
- **Prowler OSS [MARKET]:**
  - Apache-2.0, release 5.54.0 (2026-12-04) [S28][S35].
  - Covers AWS (662 checks), Azure, GCP, Kubernetes, M365, GitHub, Cloudflare (43 checks) and more.
  - Maps to CIS, NIST, PCI-DSS, ISO 27001, SOC 2, NIS2 and others [S28].
- [HYPOTHESIS] SMBs in Vietnam often run on shared hosting or a VPS, not multi-account clouds. CSPM
  belongs to S8 ("research only"). Prowler is the sensible engine if it is ever added: read-only
  cloud credentials, an L2-style authorization workflow, Apache-2.0.

### 2.9 Vulnerability management and compliance tie-ins
- **Snyk [MARKET]:**
  - Free: SCA/SAST/IaC/Container. Limits: 5 projects; 100 Snyk Code tests a month; 200 Open
    Source, 300 IaC and 100 Container tests.
  - Team: from $25/mo for up to 10 developers.
  - Enterprise: credits at $1 each [S29].
  - DAST (API & Web) costs 3 credits per provisioned target per day. That is about $1,095 per
    target per year at list price.
  - Snyk API & Web (ex-Probely) documents DNS TXT domain verification [S33].
- **Dependabot [MARKET]:**
  - Alerts come from the reviewed GitHub Advisory Database and rely on the dependency graph.
  - Only the default branch is scanned. Archived repos are skipped [S30].
  - Assigning alerts needs a Code Security or GHAS licence [S30].
- **Vanta-style compliance [MARKET]:**
  - Pricing is not published. Third-party estimates put the entry point around $10k/yr and the
    median contract around $20k/yr. Audit fees are separate. All figures are **unverified** [S31].
- [HYPOTHESIS] NoosPire findings could become *evidence* for a compliance program: a technical
  control list with timestamps and fix verification. NoosPire is not a compliance platform and must
  not claim certification (see §7). For Vietnam, the PDPL (below) creates demand for documented
  security measures.

---

## 3. Open-source engines

Licences and latest releases come from the GitHub API on 2026-12-08 [S35]. Tier suitability is
NoosPire's own assessment against `../ENGINE_CONTRACT.md` and `STANDARDS.md`.

| Engine | Licence | Latest release | Safety notes | L0 | L1 | L2 |
| --- | --- | --- | --- | --- | --- | --- |
| **ZAP** (baseline) | Apache-2.0. "ZAP by Checkmarx" since 2024-09-24, still community, Apache v2 [S36] | v2.17.1 (2026-11-29) | Baseline spiders for 1 min by default, then passive rules only. It "doesn't perform any actual 'attacks'" [S37]. The spider still sends many GETs, so cap requests and limit it to scope | — | **Yes** (zap_baseline) | Full/active scan, authenticated |
| **Nuclei** + templates | MIT / MIT | v3.11.1 (2026-08-08); templates v10.5.4 (2026-12-04) | Default ignore list excludes `dos`, `local`, `fuzz`, `bruteforce`, `txt-service` [S38]. **`intrusive` is not excluded by default**, so nuclei_safe needs an explicit allowlist (tags/IDs) and must pin the template version. Default rate limit is 150 req/s [S38]; it must be lowered | Some `dns`/`ssl` templates against already-collected data | **Yes**, curated passive/exposure/misconfig template set (nuclei_safe) | CVE exploit-style templates |
| **Nmap** | NPSL 0.95 (not OSI) | (no GitHub releases) | Hosting it as a service ("Externally Deploy") requires a prominent notice that the system uses Nmap, with a link to nmap.org. Embedding in proprietary products needs the OEM licence [S39]. **Needs legal review** before it ships in a paid service | — | Top-ports TCP connect scan on a verified IP/host, rate-limited | Full port/UDP/version/NSE |
| **testssl.sh** | GPL-2.0 | v3.2.5 (2026-11-04) | Makes many handshakes (cipher enumeration). Run it as a separate process (no linking) so the GPL stays contained | Cert/chain only (single handshake; can be done without testssl) | **Yes**, full protocol/cipher (tls_scan) | Vulnerability probes that stress the server |
| **Trivy** | Apache-2.0 | v0.77.0 (2026-12-01) | Offline-capable DB; only reads images, filesystems or SBOMs supplied by the customer | SBOM/lockfile/image analysis (no network to target) | — | Registry/cluster with credentials |
| **Semgrep CE** / Opengrep | Engine LGPL-2.1 | Semgrep 1.188.0; Opengrep v2.1.0 | **Semgrep-maintained rules are under the Semgrep Rules License v1.0, which forbids offering them in SaaS or competing products** [S40]. Use Opengrep (fork) with own or permissively licensed rules | Customer-uploaded code (no network) | — | — |
| **OWASP Dependency-Check** | Apache-2.0 | v13.0.0 (2026-08-03) | Needs an NVD data feed (NVD API key recommended). Large local DB | Customer-supplied manifests | — | — |
| **Prowler** | Apache-2.0 | 5.54.0 (2026-12-04) | Read-only cloud credentials; still customer credentials, so treat as L2 authorization | — | — | Yes (S8) |

[ESTABLISHED] Wrapping these engines is standard (HostedScan [S14]). NoosPire's value must come
from orchestration, safety, normalization and explanation, not from the engines themselves.

---

## 4. Vietnam / SEA context

- [MARKET] NCSA Technology Committee survey, December 2025, >5,300 agencies and organisations
  [S41]:
  - **52.30%** reported damage from cyberattacks in 2025, up from 46.15% in 2024.
  - The top five attack types were DDoS, **illegal gambling/betting backlink injection**, APT, data
    theft and ransomware.
  - SMEs are 97–98% of Vietnamese businesses (about 1.1M firms) [S42].
  - An earlier survey (December 2024) reported that about 20% had no dedicated cybersecurity staff
    and about 36% had no backup [S42]. Both figures come from news reports of the survey, not the
    NCSA document itself.
- [MARKET] Kaspersky (reported March 2026) [S43]:
  - 57% of Vietnamese businesses report a shortage of security professionals, the highest rate in
    the region.
  - Sample: enterprises with more than 500 employees, so not SMB-specific.
- [ESTABLISHED] The Personal Data Protection Law 91/2025/QH15 took effect on 2026-01-01, with
  Decree 356/2025 [S44].
  - Small businesses and startups get a 5-year grace period from DPIA and DPO obligations. This
    does **not** apply if they process sensitive data, provide data-processing services, or
    process large volumes [S44].
  - The press reports fines of up to 5% of the previous year's revenue for cross-border transfer
    violations [S45].
- [MARKET] Local providers exist: CyRadar WVA, a website vulnerability assessment with blacklist
  checks, and CyStack (vulnerability management and MSS, 600+ business customers). Prices are not
  published [S46].
- [HYPOTHESIS] Vietnamese SMB owners face:
  - no security staff;
  - English-only, USD/EUR-priced tools;
  - a regulatory push (PDPL) to show "appropriate security measures";
  - attacks visible on their own public pages (gambling backlinks/SEO spam) that existing header or
    TLS checkers do not look for.

> Note: survey statistics above are labelled [MARKET] because they come from named third parties; they are evidence
> about the market, not about vendors.

---

## 5. Unaddressed problems for non-technical SMB owners

| # | Problem | Evidence | Label |
| --- | --- | --- | --- |
| P1 | Findings are written for security staff and in English. Owners cannot judge urgency or who should fix the issue (hosting company, web agency, themselves) | Tool docs and positioning (§2.3–2.4); 20% of VN orgs without dedicated security staff [S42]; 57% skills shortage [S43] | HYPOTHESIS |
| P2 | Free checkers are one-shot. Nobody tells the owner when DMARC breaks, a certificate is about to expire, or a header regresses | §2.6 [S17–S21]. Certificate lifetimes fall to 200 days (2026-03-15), 100 days (2027-03-15) and 47 days (2029-03-15) under CA/B Forum SC-081v3 [S47], so renewal failures will become more frequent | HYPOTHESIS (need), ESTABLISHED (cert schedule) |
| P3 | Per-asset/per-subdomain metering and quote-only pricing are opaque to small buyers | Detectify reviews [S7]; Tenable auto-billing of discovered assets [S9]; Intruder prices not displayed [S15] | MARKET |
| P4 | Unclear legal or safety boundary: some tools let anyone scan or exploit anything behind a ToS checkbox | Pentest-Tools Exploit tier; ToS-only controls [S33][S34] | MARKET (fact), HYPOTHESIS (that SMBs value the stricter model) |
| P5 | No clear statement of what was **not** tested, so owners over-trust a clean report | Cloudflare's own caveat that the absence of an insight does not confirm a configuration [S2] | HYPOTHESIS |
| P6 | Compromise symptoms specific to VN (gambling backlink injection, SEO spam) are not covered by config scanners | NCSA top-5 attack types [S41] | HYPOTHESIS (that a passive detector is feasible and useful) |
| P7 | Fix verification is manual: the owner cannot tell whether the agency really fixed it | Not directly evidenced by sources; general pattern | HYPOTHESIS |
| P8 | Agencies and hosting resellers that manage dozens of SMB sites lack an affordable multi-client view with client-ready reports | Regional reliance on third-party providers (e27 commentary, [S48]); MSP angle in SEA press [S48] | HYPOTHESIS |

---

## 6. Candidate differentiators

None of these is claimed as novel. Each row lists the competitors that already do something
similar.

| # | Differentiator | Already done by | What would make NoosPire different | Label |
| --- | --- | --- | --- | --- |
| D1 | **VI-first plain-language explanations.** "What it means, how bad, who fixes it, how to check", with provider-specific steps and AI over stored evidence only, citing evidence IDs | Intruder "GregAI", Detectify "Alfred AI", Red Sift Radar Lite (AI) [S5][S15][S21] are English-first | Vietnamese, owner-level language, "who to send this to" routing, confidence + verification steps | PROPOSED DIFFERENTIATOR / HYPOTHESIS |
| D2 | **Verify → scope → consent ledger**, with "not assessed" stated explicitly in every report | Detectify verifies [S6]; HackerOne human scope approval [S4] | Combined: ownership proof + per-run consent text stored + coverage gaps named (never PASS) in executive output. The executive CSV already carries not-assessed scope and source freshness (`flow5` test) | PROPOSED DIFFERENTIATOR. Report part **VALIDATED** (local synthetic test only); ownership/consent pending round-3 acceptance |
| D3 | **Evidence-backed fix verification.** Same engine + same asset + not detected → VERIFIED_FIXED; imported findings never auto-close | Common in VM tools (rescans) | Transparent rule, evidence kept, and the agency fix can be checked by the owner | PROPOSED DIFFERENTIATOR. Lifecycle (re-import keeps state; RESOLVED reappearing → needs_review) **VALIDATED** locally; engine rescan pending |
| D4 | **Continuous domain hygiene monitor**: email (SPF/DKIM/DMARC per RFC 9989, MTA-STS, TLS-RPT), CAA, CT-issued certs vs CAA, certificate expiry under the 200/100/47-day schedule | Cloudflare for CF zones [S2]; Internet.nl one-shot [S19]; Sucuri DNS/SSL monitoring [S16] | Not tied to a CDN, change alerts, VI explanations, cheap L0 (Workers) | PROPOSED DIFFERENTIATOR (weak: many partial substitutes) |
| D5 | **Public-page compromise signals for VN** (gambling/betting link injection, SEO spam, unexpected outbound links on verified pages, compared against previous runs) | Sucuri malware/blocklist scanning [S16]; CyRadar blacklist check [S46] | Focus on the VN-prevalent pattern [S41], passive, diff-based | HYPOTHESIS. Needs a feasibility spike and a false-positive study |
| D6 | **Agency/MSP workspace**: parent manages client workspaces, white-label VI/EN PDF | Detectify/Intruder serve MSPs; pricing in EUR/USD | VND pricing, Vietnamese reports, per-client isolation | HYPOTHESIS. Tenant isolation (cross-tenant 404) **VALIDATED** locally |
| D7 | **Bring-your-own findings**: SARIF/JSON imports from other tools merged with own-engine findings, idempotent, never overwriting triage | DefectDojo-style aggregators; Snyk/GitHub code scanning (SARIF) | One owner-friendly view across imports and NoosPire engines | PROPOSED DIFFERENTIATOR. Ingestion idempotency **VALIDATED** locally (`flow2`) |
| D8 | **Strict safety by design**: no exploitation tier for self-serve, tiered L0/L1/L2, SSRF re-checks in runner, redacted evidence | Most vendors document ToS-level controls | Public, documented safety model as a trust asset | PROPOSED DIFFERENTIATOR. Redaction **VALIDATED** locally; runner SSRF pending |

**Top-5 differentiator hypotheses to validate first:** D1, D2, D4, D5, D6. Validation ideas:
- 5–10 owner and agency interviews in Vietnam;
- a time-to-understand test on real VI explanations;
- a D5 false-positive study on consenting, verified sites;
- willingness to pay at benchmark prices (§8).

**Time-to-first-result trade-off [HYPOTHESIS].** Free checkers give results instantly without
verification [S17][S19]. Detectify verification can take up to 48 h [S6]. NoosPire's contract
runs L0 only on VERIFIED assets, so it gives up the "instant wow". There are two options. Both are
owner decisions, not recommendations made here:
- **(a)** Show a preview built only from public DNS records (SPF/DMARC/CAA presence) while
  verification is pending. This needs threat-model review because it could leak third-party
  posture.
- **(b)** Make HTML meta or HTTP-file verification as fast as possible (minutes, not DNS TTL).

---

## 7. What NoosPire must NOT claim

1. **Not a WAF, CDN or DDoS protection.** NoosPire observes; it does not block traffic. Contrast:
   Sucuri and Cloudflare [S1][S16].
2. **Not a penetration test** and not a substitute for one. Automated L0/L1 checks find configuration
   and known-signature issues. Business-logic, authorization (BOLA/BFLA) and chained attacks need
   human testing and L2 authorization.
3. **Not "secure", "compliant" or "certified".** A Posture Index is not proof of security. NoosPire
   must not say a customer is PDPL-, ISO 27001-, SOC 2- or PCI-compliant. It is not a PCI ASV
   (Detectify sells that separately [S5]).
4. **No exhaustive discovery claim.** CT plus DNS discovery misses hosts that never had a public
   certificate. crt.sh is a best-effort public service with rate limits and outages [S49].
5. **No malware removal or incident response**, unless a human service is actually offered.
6. **No novelty claims** ("first", "only", "AI-powered pentest") without evidence. AI output is
   advisory, cites evidence, and does not test.
7. **No production-readiness or customer-outcome claims** from the `ACCEPTANCE.md` results. They are
   local synthetic tests.
8. **No API security coverage beyond what is tested.** Passive checks plus OpenAPI inventory are not
   API runtime protection (contrast: Salt, Akamai [S22][S23]).

---

## 8. Pricing benchmark (to inform, not to set, NoosPire plans)

All figures as published on 2026-12-08 unless marked. USD unless stated.

| Vendor / plan | Price (as published) | Unit / included | Source |
| --- | --- | --- | --- |
| Cloudflare Security Insights | Included in Free/Pro/Business/Ent | Scan every 7 d (Free) → daily (Ent) | [S1] |
| MDN Observatory, Internet.nl, SecurityHeaders (UI) | Free | One-shot | [S17–S19] |
| HostedScan Basic / Premium / Professional | $39 / $109 / $189 per month ($468 / $1,308 / $2,268 per year) | 5 targets, unlimited scans | [S14] |
| HostedScan Flex | from $2,500/yr | Usage-based | [S14] |
| Pentest-Tools NetScan / AppScan / Exploit | from $96 / $138 / $234 per month | 16 / 3 / 3 assets; yearly −40% | [S34] |
| Pentest-Tools Free | $0 | 5 assets per cycle, light scans | [S34] |
| Intruder Free | $0 | Weekly, ports 80/443, 5 web apps | [S15] |
| Intruder Cloud / Pro | Not displayed (base + per-target) | — | [S15] |
| Intruder "Essential" (legacy, third party) | $149/mo | — | [S32] (G2) |
| Detectify Starter / Standard / Professional / Enterprise | €0 / €2,500 / €5,000 / €15,000 per year platform fee + per-asset add-ons | Assets metered separately | [S5] |
| Sucuri Platform Basic / Pro / Business | $229 / $339 / $549 per year | 1 site, includes cleanup | [S16] |
| Sucuri Firewall | $9.99–$19.98/mo | 1 site | [S16] |
| StackHawk Wingman | $10 per user per month | 50 agentic scans | [S25] |
| Snyk Team | from $25/mo | Up to 10 devs | [S29] |
| Snyk Enterprise DAST | 3 credits ($3) per target per day ≈ $1,095 per target per year | Provisioned target | [S29] |
| UpGuard Vendor Risk Standard | $1,750/mo (annual) | — | [S50] (search summary; UpGuard pricing page) |
| Vanta | Not published (third-party est. ~$10k/yr entry) | — | [S31] unverified |
| Orca | Not published (third-party est. $50–60k/yr) | — | [S27] unverified |
| Censys ASM, Tenable ASM/WAS, Qualys EASM, MS Defender EASM, Rapid7 Surface Command, Salt, Akamai API, 42Crunch, Wiz | Not published | Assets / AUM / quote | [S8–S13][S22–S24][S26] |

Observations:
- [MARKET] Self-serve SMB scanners cluster around **$39–$240 per month for 3–16 assets**.
- [MARKET] Website protection, which bundles WAF and cleanup, sells for about **$230–$550 per site
  per year**.
- [HYPOTHESIS] An L0-only monitoring plan for 1–3 domains should sit well below these numbers,
  because L0 runs in Workers at near-zero marginal cost. L1 runner minutes (ZAP, testssl) are the
  real cost driver; the S7 cost analysis must measure them.
- [MARKET] Two metering units are common: per asset (hostname/IP) and per target app. Per-subdomain
  billing is a documented pain point [S7].
- [HYPOTHESIS] For an agency plan, meter by **verified root domain** with a generous subdomain
  allowance.

---

## 9. Sources (accessed 2026-12-08)

| ID | Source | Date shown |
| --- | --- | --- |
| S1 | Cloudflare docs, Security Insights — How it works, developers.cloudflare.com/security/security-insights/how-it-works/ | modified 2026-08-26 |
| S2 | Cloudflare docs, Security Insights (insight types), developers.cloudflare.com/security/security-insights/ | — |
| S3 | HackerOne docs, Asset Inventory, docs.hackerone.com/en/articles/8486230-asset-inventory | — |
| S4 | HackerOne docs, Asset Intelligence / Asset Discovery user guide, docs.hackerone.com/en/articles/13485278 | updated 2026-08-25 |
| S5 | Detectify pricing, detectify.com/pricing | — |
| S6 | Detectify docs, Asset verification, docs.detectify.com/getting-started/asset-verification (+ support DNS TXT article) | — |
| S7 | G2 Detectify reviews (g2.com/products/detectify/reviews); Beagle Security "Detectify review/pricing 2026" (competitor blog) | 2026 |
| S8 | Censys pricing, censys.com/pricing; FitGap/G2 listings for ASM pricing basis | — |
| S9 | Tenable docs, Tenable One ASM licensing, docs.tenable.com/attack-surface-management/.../ASMLicensing.htm; tenable.com/products/tenable-one/pricing | — |
| S10 | Qualys CSAM 3.0 with EASM trial page, qualys.com/csam-trial; docs.qualys.com CSAM EASM | — |
| S11 | Microsoft Defender EASM pricing, microsoft.com/en-us/security/pricing/microsoft-defender-external-attack-surface-management/; learn.microsoft.com/azure/external-attack-surface-management | — |
| S12 | Rapid7 press release, Command Platform launch | 2024-08-05 |
| S13 | Rapid7 blog, Surface Command expands MDR visibility | 2025-05-30 |
| S14 | HostedScan pricing, hostedscan.com/pricing | — |
| S15 | Intruder pricing, intruder.io/pricing | — |
| S16 | Sucuri signup/pricing, sucuri.net/website-security-platform/signup/ | — |
| S17 | MDN blog, Introducing the MDN HTTP Observatory; MDN Observatory scoring methodology | 2024-07-02 |
| S18 | securityheaders.com/about; dev.to and joetiedeman.uk posts on API shutdown (third-party) | 2026-01-22 (blog) |
| S19 | Internet.nl, RPKI test release article; github.com/internetstandards/Internet.nl (Apache-2.0) | — |
| S20 | Red Sift blog, Why we've acquired Hardenize; CB Insights; guardr competitor post (biased) | 2022 |
| S21 | Red Sift blog, Introducing Radar Lite | 2026-01 |
| S22 | Salt Security, deployment options and AWS VPC traffic mirroring blog | — |
| S23 | Akamai press release, Akamai completes acquisition of Noname | 2024-06-25 |
| S24 | 42Crunch pricing, 42crunch.com/pricing/ | — |
| S25 | StackHawk pricing, stackhawk.com/pricing/ | — |
| S26 | Google Cloud blog, Google completes acquisition of Wiz; TechCrunch | 2026-03-11 |
| S27 | Orca blog, cloud security simple pricing; SoftwareAdvice/SSOJet estimates (unverified) | — |
| S28 | github.com/prowler-cloud/prowler README | — |
| S29 | Snyk plans, snyk.io/plans/ | — |
| S30 | GitHub Docs, About Dependabot alerts | — |
| S31 | Vanta pricing estimates: CostBench, ERPResearch, Agency (third parties; Vanta publishes none) | 2026 |
| S32 | G2 Intruder reviews and pricing; Beagle Security Intruder review (competitor) | 2026 |
| S33 | Intruder help center (AWS/GCP permission); Pentest-Tools FAQ/ToS; Detectify acceptable use; Acunetix/Invicti/Astra/Snyk API & Web verification docs | — |
| S34 | Pentest-Tools pricing, pentest-tools.com/pricing | — |
| S35 | GitHub API (repos + latest releases): zaproxy, nuclei, nuclei-templates, testssl.sh, trivy, DependencyCheck, semgrep, opengrep, prowler, nmap | 2026-12-08 |
| S36 | zaproxy.org blog, ZAP has joined forces with Checkmarx; Checkmarx press release | 2024-09-24 |
| S37 | ZAP docs, Baseline Scan, zaproxy.org/docs/docker/baseline-scan/ | — |
| S38 | nuclei-templates `.nuclei-ignore`; nuclei README (rate-limit flags) | 2026-12-08 |
| S39 | Nmap Public Source License 0.95 (nmap/nmap LICENSE §"Externally Deploy" and hosted-notice clause); nmap.org/npsl | — |
| S40 | Semgrep docs/blog on the Rules License v1.0 and Opengrep comparison; The New Stack on the Opengrep fork | 2024-12 / 2025-01 |
| S41 | VnEconomy, "Over 50% of agencies and businesses hit by cyberattacks in 2025" (NCSA survey) | 2026-01-14 |
| S42 | VOV / VietnamNet / Viet Nam News reports of NCSA/NCA surveys (SME share, staff, backup) | 2025–2026 |
| S43 | VietnamNet, "Over half of Vietnamese firms lack cybersecurity experts" (Kaspersky) | 2026-03-28 |
| S44 | EY Vietnam legal alert (July 2025) and KPMG Vietnam on PDPL 91/2025/QH15; FPF issue brief (2026-01) | 2025-07 / 2026-01 |
| S45 | The Star, "Vietnam warns firms of hefty penalties for data breaches" | 2026-11-19 |
| S46 | CyRadar VA datasheet; CyStack profile/datasheets | — |
| S47 | SSL.com / Sectigo / DigiCert on CA/B Forum SC-081v3 validity schedule | 2025–2026 |
| S48 | TechNode Global "Finding focus… SMBs in SEA" (2026-05-25); e27 "Supply chain attacks are becoming SEA's new normal" (2026-03-26); cybersecasia MSPs | 2026 |
| S49 | crt.sh Google Group (operator posts on rate limits / 502s); Let's Encrypt community "crt.sh seems down" | 2020–2026 |
| S50 | UpGuard pricing (upguard.com/pricing, vendor-risk.md) | — |

Source count: 50 source entries (about 70 distinct URLs).
