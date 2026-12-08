---
version: 1
slug: "frontend-public-console-index-html"
primary_target: "frontend/public/console/index.html"
related_targets: []
---

# Surface: Noospire console (business dashboard + platform admin)

Mode: Operate. Build path: code-led (app screens are always code-led; no image generation here).
Audience: non-technical business owners (primary), their developers, and the platform operator.
Job: know today whether anything needs attention, add a site by pasting one URL, keep it under
daily assessment, hand findings to developers; operator approves businesses and watches activity.
Constraints: same-origin `/api/v1`, HttpOnly cookie session + double-submit CSRF (no token in JS
storage), VI default with EN parity, WCAG AA, keyboard-complete core flows, honest coverage gaps.
Inherited world: Obsidian Dark / Warm Light "Liquid Glass" (PRODUCT.md Brand Commitments);
structural lessons borrowed from NoosGuard (ruled frames over floating cards, status color by law,
Be Vietnam Pro for Vietnamese diacritics, mono only for values).
Unresolved: dash./admin. subdomain split (one app, role-routed for now); billing out of scope.

## Direction contract

THESIS: The owner's day starts on one ruled ledger, "Hôm nay": every site as a row with its last
scan, five severity cells and the single next action. It refuses the category default of KPI hero
tiles, donut charts and a grid of floating glass cards that say nothing about what to do.

OWN-WORLD: Near-black obsidian ground (#09090B) with #0C0C0E panels drawn as ruled frames: 1px
white-at-7% hairlines, a 1px top inset highlight, 6px radius. Glass blur is used only where content
scrolls beneath it (sticky top bar, side drawer). Type is monochrome Be Vietnam Pro with tabular
numerals; ui-monospace only for URLs, IDs and tokens. Colour appears only by severity law (critical
rose, high orange, medium amber, low green, info sky) as small filled count cells, plus one neutral
white primary button. Warm Light swaps to a warm paper ground with the same rules.

STORY: The owner sees in one glance whether a site needs them, pastes a URL to add a site,
confirms which discovered pages/APIs to watch, turns on the daily scan and Telegram report, and
passes findings to a developer who marks them fixed or false-positive with a reason. The operator
clears the approval queue and checks any organization's activity.

FIRST VIEWPORT: Left rail 232px (wordmark, organization + status, nav, operator section when
platform admin). Sticky glass top bar: page title, VI/EN, theme, account. Content max 1240px:
heading "Tổng quan" with a one-sentence status line and the primary action "Thêm website" at the
right. Row 1: "Cần xử lý" (top open critical/high findings, 2/3 width) beside the "Quét hằng ngày"
control (toggle, hour, last run, "Quét tất cả ngay", 1/3). Row 2: the full-width site ledger.

FORM: Operational ledger console (ordered list position 1 of 3: ledger console, guided checklist
home, split inbox). seed: none (pinned) — "Follow the existing Obsidian Dark / Warm Light Liquid
Glass UI" (AGENTS.md) and "có thể học thêm từ UI của NoosGuard" (owner). The ledger-first home is pinned by
the owner's own job statement, not a concept roll: business owners who are not technical paste
one URL, the system finds related URLs/APIs/forms for them to confirm, scans run with a
**daily report**, developers fix and the business marks false positives, and the admin
approves organizations. The owner also demanded "Đây là hệ thống please!!!!", meaning a working
system UI rather than a showcase. "What needs me today, per site" is that job, read daily, so
form position 1 (ledger) follows from it. Recorded at the finish review, 2026-12-08. Signature interaction:
paste-a-URL onboarding where the discovered surface arrives grouped (Trang, API, Đăng nhập, Quản
trị) with sensible defaults pre-checked and a live "n mục sẽ được giám sát" count on the single
confirm action. Motion grammar: 160ms ease-out state changes only; no load choreography.

FINISH: unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance
