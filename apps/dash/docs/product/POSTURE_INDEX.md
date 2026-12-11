# NoosPire Security Posture Index — methodology (v1 implemented)

> **Tóm tắt (VI)**
> 1. Đây là đề xuất phương pháp, CHƯA được triển khai; chỉ số không phải bằng chứng hạ tầng an toàn.
> 2. Chỉ số tính theo từng hạng mục (Email, Cấu hình web, TLS, DNS, Phơi nhiễm, Ứng dụng web, API, Chuỗi cung ứng) với trọng số công khai.
> 3. Mỗi finding trừ điểm theo mức độ × độ tin cậy × mức phơi nhiễm, có trần giảm dần để một hạng mục không lấn át.
> 4. Hạng mục thiếu dữ liệu hoặc dữ liệu cũ hiển thị "Chưa đánh giá", không bao giờ được coi là "tốt"; độ phủ được hiển thị cạnh điểm.
> 5. Mỗi lần tính lưu phiên bản phương pháp; đổi phương pháp không viết lại lịch sử.

Status: **v1 implemented** in `worker/lib/posture.ts` (S4). Sections 1–9 below are the methodology; the
"v1 implementation" section lists every constant as shipped and the deviations. The index is **not proof of
security** ("không phải bằng chứng an toàn"); this label is returned by the API and shown on every surface.

## 1. Purpose and non-purpose
Purpose: give non-technical users a stable, explainable summary of *what NoosPire has observed* on their
verified assets, and whether it is improving. Non-purpose: certify security, compare organisations, predict
breaches, or replace a penetration test. Required UI text (VI/EN) next to every index value:
"Chỉ số phản ánh những gì NoosPire đã kiểm tra, không chứng minh hạ tầng an toàn tuyệt đối." /
"This index reflects only what NoosPire assessed. It is not proof that your infrastructure is secure."

## 2. Structure
The index is a **vector first, a number second**: per-category grades with coverage, then an aggregate.
| Category | Typical engines | Default weight |
| --- | --- | --- |
| EMAIL (SPF, DMARC, DKIM, MTA-STS, TLS-RPT) | email_security | 15 |
| WEB_CONFIG (headers, cookies, redirects) | http_config, zap_baseline (passive) | 20 |
| TLS (certificate validity/expiry, protocol/cipher) | tls_scan | 15 |
| DNS (CAA, dangling CNAME, DNSSEC, NS) | dns_hygiene | 10 |
| EXPOSURE (unexpected services, leaked files/secrets, discovered-but-unreviewed assets) | ct_discovery, leaked_infra | 15 |
| WEB_APP (passive vuln checks, known-vulnerable components) | zap_baseline, nuclei_safe | 15 |
| API (auth schemes, exposed undocumented endpoints) | openapi inventory, API engines | 5 |
| SUPPLY_CHAIN (dependency vulns, SBOM) | sbom / imported SARIF | 5 |
Weights are platform defaults, versioned; orgs cannot change them (prevents gaming), but categories with no
applicable assets are **excluded** and remaining weights renormalised (e.g. no API asset → API excluded).

## 3. Per-category score
Each category starts at 100 and subtracts penalties from **open** findings (NEW, CONFIRMED, IN_PROGRESS,
PENDING_VERIFICATION) on in-scope verified assets.

`penalty(f) = S(severity) × C(confidence) × E(exposure) × K(kev)`

| Severity | S | | Confidence | C | | Exposure | E |
| --- | --- | --- | --- | --- | --- | --- | --- |
| CRITICAL | 40 | | CONFIRMED | 1.0 | | INTERNET | 1.0 |
| HIGH | 20 | | HIGH | 0.9 | | PARTNER | 0.8 |
| MEDIUM | 8 | | MEDIUM | 0.6 | | UNKNOWN | 0.9 |
| LOW | 2 | | LOW | 0.3 | | INTERNAL | 0.6 |
| INFO | 0 | | missing | 0.6 | | | |
`K = 1.5` when the CVE is in CISA KEV, else 1. Severity comes from the engine's documented `severity_map`
(ENGINE_CONTRACT.md); imported findings use their source severity.

Aggregation within a category uses **diminishing returns** so that many low findings don't equal one critical:
sort penalties descending, apply `p₁ + 0.5·p₂ + 0.25·p₃ + …`, cap at 100. Any open CRITICAL with confidence ≥ HIGH
caps the category at 40 regardless of other data ("gate" rule) and the category is labelled *Critical issue*.

Excluded from penalties: RISK_ACCEPTED (shown separately as "accepted risk", with expiry), FALSE_POSITIVE,
RESOLVED. An exception that expired re-enters as open.

## 4. Coverage, freshness and "not assessed"
- A category is **assessed** only if every applicable verified asset has at least one SUCCEEDED run of a
  category engine within the freshness window (default 14 days; TLS/EMAIL 30 days; SUPPLY_CHAIN 30 days for imports).
- Coverage = applicable assets assessed / applicable assets. Coverage < 100 % shows the score **with** coverage
  ("72 · 3 of 5 sites assessed"). Coverage < 50 % → category shown as **Not assessed** (no number).
- Never assessed, failed runs only, stale data, unverified or out-of-scope assets → **Not assessed**, never "good".
  Missing data never contributes 100.
- Aggregate is shown only when categories totalling ≥ 60 % of applicable weight are assessed; otherwise
  "Insufficient coverage" with a list of what to run.

## 5. Aggregate
`Index = Σ (w_c × score_c) / Σ w_c` over assessed categories, plus a hard rule: the aggregate cannot exceed the
lowest gated category + 30. Display bands (not letter grades): 0–39 "Needs urgent attention", 40–69 "Needs
work", 70–89 "Reasonable for what was checked", 90–100 "No significant issues found in what was checked".
Never "Secure".

## 6. History and versioning
- Each computation stores a snapshot `{org_id, computed_at, method_version, weights, per_category{score, coverage,
  finding_ids, run_ids}, aggregate}`; immutable.
- Changing weights/mapping bumps `method_version`; trends draw a marker at version changes and do not recompute
  history. Trend deltas are explained by finding ids (new / resolved / verified fixed / coverage change) so a rise
  caused only by lost coverage is labelled as such.
- Changelog of the methodology kept in this file.

## 7. Confidence and verification
- Findings with `verification_status = VERIFIED_FIXED` leave the score immediately; manual RESOLVED without an engine
  rescan leaves it too but the category shows "x fixes awaiting rescan verification".
- Imported (non-engine) findings count in their category only if the source is healthy (not ERROR/LATE).

## 8. Limitations (must be shown in docs and Advanced mode)
- Only external, unauthenticated, non-intrusive observation (L0/L1); business logic, auth flaws, internal networks,
  and anything behind login are not assessed.
- Weights are expert judgment, not empirically validated against breach data.
- Scanner false positives/negatives propagate; confidence weighting reduces but doesn't remove this.
- A high index can coexist with a serious unknown vulnerability.
- Not comparable across organisations with different asset types/coverage; no public benchmarks.

## 9. Validation plan
Unit tests for each rule (gate, diminishing returns, exclusions, renormalisation, stale → Not assessed); fixtures
with known expected snapshots; review with 3–5 pilot users for comprehension before showing the number in Simple mode.

## v1 implementation (S4)
Code: `worker/lib/posture.ts` (`computePosture` is pure and deterministic: inputs are sorted by id before use,
so the same data in any order yields an identical result). API: `GET /api/orgs/:orgId/posture`,
`/posture/assets/:assetId`, `/posture/history`, `/posture/prefs` (see PLATFORM_API.md § S4).

| Constant | Value |
| --- | --- |
| Weights | EMAIL 15, WEB_CONFIG 20, TLS 15, DNS 10, EXPOSURE 15, WEB_APP 15, API 5, SUPPLY_CHAIN 5 |
| S(severity) | CRITICAL 40, HIGH 20, MEDIUM 8, LOW 2, INFO 0 |
| C(confidence) | CONFIRMED 1.0, HIGH 0.9, MEDIUM 0.6, LOW 0.3, missing 0.6 |
| E(exposure) | INTERNET 1.0, PARTNER 0.8, UNKNOWN 0.9, INTERNAL 0.6 |
| K(kev) | 1.5 when `findings.kev = 1` |
| Diminishing factor | 0.5 (p1 + 0.5 p2 + 0.25 p3 …, max 60 terms), category penalty cap 100 |
| Gate | open CRITICAL with confidence HIGH/CONFIRMED caps the category at 40; aggregate ≤ lowest gated + 30 |
| Coverage | category scored when ≥ 50 % of applicable assets assessed; aggregate needs ≥ 60 % of applicable weight |
| Freshness (days) | EMAIL 30, TLS 30, SUPPLY_CHAIN 30, all others 14 |
| Bands | ≥ 90 no_significant, ≥ 70 reasonable, ≥ 40 needs_work, else urgent (never "Secure") |

Category engines: EMAIL email_security; WEB_CONFIG http_config, zap_baseline; TLS tls_scan; DNS dns_hygiene;
EXPOSURE ct_discovery, leaked_infra; WEB_APP zap_baseline, nuclei_safe (and `intel_match` findings);
SUPPLY_CHAIN successful imports. Applicable asset types: EMAIL/EXPOSURE DOMAIN; WEB_CONFIG/TLS/DNS/WEB_APP
WEB, API, DOMAIN, SUBDOMAIN; API API; SUPPLY_CHAIN REPOSITORY, CONTAINER.

Deviations and decisions:
- **API category has no engine yet**: an org with API assets sees API as *Not assessed* (never scored).
- Applicable assets must be IN_SCOPE and VERIFIED/INHERITED; REPOSITORY/CONTAINER need no ownership proof
  (not network-scanned). Excluded assets are counted and shown (`excluded_assets`).
- Intel product-only matches ("cần xác minh / needs verification") are INFO + LOW confidence → penalty 0.
- Imported findings count only when their source health is not ERROR/LATE.
- Snapshots: one immutable row per org per UTC day (`posture_snapshots`, written by the */15 cron step
  `posture_snapshots`); history is hidden from project-scoped members (it is org-wide).
- Next actions (Simple mode shows the first three in plain language): fix_critical, patch_kev, fix, run_scan,
  verify_ownership. Simple mode hides CVSS/EPSS and the per-category arithmetic; Advanced shows weights,
  coverage, gate state and top penalties. The mode is stored per user (`user_preferences.ui_mode`).

## Changelog
- v0 (2026-12-08): proposal.
- v1 (2026-12-09): implemented as above (S4).

## Method v1.1 (2026-12-10)

- An asset counts as assessed when its own host was assessed through another in-scope asset on the same host.
- API is assessed by `zap_baseline` and `nuclei_safe`; their findings on an API asset count in API, not Web application.
- Web application no longer applies to API assets. Scores from v1 and v1.1 are not directly comparable.
