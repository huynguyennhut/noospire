# Product

<!-- impeccable:product-schema 1 -->

> Note: product truth below was inferred from the owner's written brief and the codebase,
> not a live interview (the owner directed continuous build without stopping to ask).
> Lines marked [assumption] are inferences to confirm later.

## Platform

web

## Users

- **Business owner (non-technical)** — runs a company whose website/app was built by an
  external agency. Little security/technical background. Wants to check their site's
  security daily without learning tooling. Primary buyer and primary dash user.
- **Developer (business member)** — fixes the issues the platform surfaces; reads
  findings, marks false positives, re-tests.
- **Platform admin (the operator, Nhut Nguyen)** — approves business sign-ups, oversees
  all organizations and activity, keeps the platform healthy.

## Product Purpose

Noospire is a self-serve, continuous security-assessment platform ("security ERP / ASM").
A business pastes one URL; Noospire discovers the related surface (pages, APIs, forms),
the owner confirms scope, and the platform scans on a schedule and reports in plain terms
daily — so a non-technical owner can see and act on their security posture, and their
developers can fix issues. Success = a business owner who checks one dashboard daily and
whose developers close real findings.

## Positioning

All-in-one and owner-first: paste-a-URL onboarding with automatic same-origin discovery,
multi-engine assessment (passive + ownership-gated active), an AI assistant that explains
risk in plain language, and a daily report — delivered as a hosted multi-tenant SaaS that
is also self-hostable. The owner-verification gate on active engines (e.g. SQLmap) is a
deliberate safety position, not a feature to hide.

## Operating Context

- Hybrid multi-tenant SaaS: one hosted instance serves many organizations; also
  self-hostable single-tenant. [assumption] subdomains dash.* (business) and admin.*
  (operator) are the intended surfaces; today one app serves both by role.
- A business lifecycle: sign up → wait for admin approval → deploy (add URL, confirm
  scope, enable engines, scan, read reports, connect Telegram/email, mint API keys).
- Findings have a lifecycle (new → triaged → false-positive/confirmed → fixed → retest).
- Backend is a FastAPI service reached same-origin at `/api/v1/*`; a gateway serves the
  static frontend and proxies the API.

## Capabilities and Constraints

- Auth + RBAC; organization isolation; org onboarding/approval; platform admin control-plane.
- Onboarding: `/onboarding/discover` (SSRF-guarded, bounded, same-origin crawl) +
  `/onboarding/confirm`.
- Assets + per-asset engine opt-in; engine catalog with provenance; active engines require
  VERIFIED ownership. Engines: public_web, tls_health, sbom, nuclei, zap, trivy,
  leaked_infra, sqlmap.
- Scans via a durable queue; findings; reports (pdf/html/json) with per-org notification.
- AI assessor (advisory) with platform key default + encrypted per-org BYO key.
- Notifications: one platform Telegram bot + per-org chat_id; email; webhooks.
- Org API keys (`nsk_…`) for programmatic access.
- Safety constraints (binding): preserve origin/port scope, SSRF controls, budgets; no
  destructive/DoS/bulk-extraction; secrets stored encrypted, never logged.
- Localization: Vietnamese and English.

## Brand Commitments

- Name: **Noospire**. Existing visual language (binding): **Obsidian Dark / Warm Light
  "Liquid Glass"** — near-black neutral ground (#09090B / #0C0C0E), translucent
  glass surfaces with soft blur and a top inset highlight, hairline white borders,
  Be Vietnam Pro in the console (full Vietnamese diacritics; the older UI used Inter/system sans), a monochrome black-and-white base where **severity colors are the
  functional accents** (critical #F43F5E, high #F97316, medium #F59E0B, low #10B981,
  info #0EA5E9).

## Evidence on Hand

- Working backend (Phases 1–6) and a running local trial. No fabricated customers,
  testimonials, metrics, or logos — none exist and none may be invented. Demonstration
  data in the trial (e.g. "Demo Shop") is synthetic and labeled.

## Product Principles

1. **Owner-first clarity** — a non-technical owner must understand state and next action
   at a glance; plain language over jargon.
2. **Safe by construction** — active testing is gated on verified ownership; SSRF,
   scope, and secret-handling guards are never bypassed for convenience.
3. **Honest signal** — never fabricate a pass, a finding, or a metric; absence of data is
   shown as a coverage gap, not success.
4. **One surface, two audiences** — the same system serves business owners/devs and the
   platform admin, each seeing only what their role allows.

## Accessibility & Inclusion

Dashboard must meet WCAG AA contrast on the dark ground; full keyboard operation of core
flows (login, onboard, triage); VI/EN parity.
