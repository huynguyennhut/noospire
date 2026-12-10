# NoosPire Telegram bot (@noospirebot): command and control

The owner wants to run NoosPire from Telegram: notifications, status, scans, findings, AI. The bot is
another client of the same API rules: every command runs as the linked **user**, with that user's org
role (RBAC), and goes through the same orchestrator gates (ownership, scope, consent, quota,
concurrency). The bot never bypasses a check the dash would enforce.

## Identity and safety
- Link: the dash issues a one-time code (30 min); the user sends the code (or `/link <code>`) in a private chat. The
  binding is (telegram user id, chat id) → NoosPire user. Group chats only receive notifications; they
  accept no commands unless an org admin enables it.
- Unknown chats get linking instructions (at most 5 replies a minute), and nothing else.
- The secret is HMAC(bot token), so every Worker with the token agrees on it; `TELEGRAM_WEBHOOK_SECRET` is an
  optional second accepted value. The 15-minute cron re-points the webhook when it is wrong or rejected.
- Webhook authenticity: Telegram `X-Telegram-Bot-Api-Secret-Token` header (constant-time compare).
- Rate limit: 20 commands/min per chat and 5 scans/hour per user (on top of org quotas).
- **Confirmation** (inline buttons, 2-minute expiry, single use) for anything that changes state:
  scans (and an extra consent text for STANDARD/ADVANCED), cancel, false-positive and accept-risk
  decisions, monitor changes, task assignment.
- Audit: every command is written to the org audit log with actor `telegram:<user>`.
- No secrets in chat: API keys and tokens are never shown; evidence is redacted and trimmed.
- Targets: only assets of the org that are VERIFIED/INHERITED and IN_SCOPE. Free-typed URLs never
  create scans directly; a new URL becomes an onboarding suggestion with a link to the dash.

## Code layout (`worker/lib/telegram`, core rewritten 2026-12-10)
| File | Role |
| --- | --- |
| `router.ts` | update → rate limit → who → command / button / text; the one permission gate (`allowed`) |
| `context.ts` | chat → user + business + rights, re-read from D1 each update; repairs unreadable chat ids |
| `ui.ts` | buttons, screens, keyboard. Navigation buttons are stateless (`s:`, HMAC-signed per chat); actions are stored tokens (`t:`) |
| `render.ts` | the only code that calls Telegram: send, edit, documents, fallbacks |
| `token.ts`, `webhook.ts` | which bot token, its webhook secret, webhook repair |
| `commands/*` | one file per feature: commands, actions, screens |

Every message gets an answer; a failure says so. A bot token saved in admin → Cài đặt nền tảng wins over the Worker
secret and needs `DATA_KEY_SHARED` on both Workers.

## Button-first UI (owner request)
Everything is reachable by tapping, with no typing. Commands remain as shortcuts.
- **Persistent reply keyboard** (bottom of chat): `📊 Tổng quan` · `🌐 Tài sản` · `🐞 Lỗ hổng` ·
  `🔍 Quét` · `🤖 Hỏi AI` · `⚙️ Cài đặt`.
- **Inline menus** that edit the same message in place (editMessageText) instead of spamming new messages:
  - Tổng quan → posture, severity counts, [Lỗ hổng nghiêm trọng] [Lần quét gần nhất] [Tin bảo mật mới] [Báo cáo PDF]
  - Tài sản → paged asset list → asset card: status, last scan, open findings → [Quét nhanh] [Quét chuẩn]
    [Quét nâng cao] [Lỗ hổng] [Giám sát: bật/tắt, hằng ngày/tuần] [Báo cáo]
  - Lỗ hổng → filter buttons [Nghiêm trọng] [Cao] [Trung bình] [Tất cả] → paged list → finding card →
    [🤖 Giải thích] [🔁 Kiểm tra lại] [✅ Xác nhận] [🚫 Báo nhầm] [👤 Giao việc]
  - Quét → choose asset → choose profile → confirmation card (consent text for STANDARD/ADVANCED) →
    [Xác nhận] [Huỷ] → live progress (the same message updates) → result card
  - Hỏi AI → suggested questions as buttons ("Rủi ro lớn nhất là gì?", "Cần sửa gì trước?",
    "Tóm tắt tuần này") plus free text
  - Cài đặt → Org switch, Language, Notification threshold [Mọi mức] [≥ Trung bình] [≥ Cao] [Chỉ nghiêm trọng],
    Daily digest on/off, Quiet hours, Unlink
  - Navigation row on every screen: [⬅️ Quay lại] [🏠 Menu]
- callback_data ≤ 64 bytes: signed navigation, or short opaque tokens (a server-side table `tg_callbacks` with
  action + args + chat + expiry, single use for state-changing actions). Never put ids or secrets that can be
  forged into callback_data; validate every press as a fresh command (RBAC + gates).
- Notification messages carry the same action buttons as the matching card.

## Commands
| Command | Role action | What it does |
| --- | --- | --- |
| `/start`, `/help` | none | Welcome and command list (VI, EN with `/lang en`) |
| `/link <code>`, `/unlink` | none | Bind or unbind this chat |
| `/org [name]` | membership | Show or switch the active org |
| `/status` | asset.read | Posture index, open findings by severity, last scan per asset |
| `/assets` | asset.read | Assets with verification/scope status (buttons → details) |
| `/scan <asset> [quick\|standard\|advanced]` | scan.run | Confirm → queue; progress and result pushed back |
| `/scans`, `/cancel <run>` | scan.read / scan.cancel | Recent runs; cancel with confirmation |
| `/findings [critical\|high\|…] [asset]` | finding.read | Paged list with buttons |
| `/finding <id>` | finding.read | Detail with redacted evidence; buttons: Explain (AI), Re-check, False positive, Assign |
| `/recheck <finding>` | scan.run | Re-scan the engine that found it (all gates) |
| `/fp <finding> <reason>`, `/ack <finding>` | finding.triage | Mark false positive or confirm, with confirmation |
| `/tasks`, `/assign <finding> <member>` | finding.read / finding.triage | Remediation tasks |
| `/report [asset]` | report.create | Generate the PDF and send it as a document |
| `/monitor <asset> on\|off\|daily\|weekly` | monitor.manage | Scheduled monitoring |
| `/news` | finding.read | New KEV/intel items that match the org's technologies |
| `/discover` | scan.run | CT discovery on verified domains; new names go to the scope queue |
| `/scope` | scope.approve | Pending discovered hosts with approve/reject buttons (confirmation) |
| `/ai <question>`, `/explain <finding>` | ai.use | AI answers grounded in stored evidence, with citations |
| `/notify` | integration.manage | This chat's notification rules |

Free text (no command): the AI proposes **one** matching command (e.g. "quét lại cms" →
`/scan cms.empire.edu.vn quick`) and shows a confirmation button. The proposal is only a button; it
never executes without the user pressing it, and the executed command is re-checked like a typed one.

## Notifications pushed to linked chats
finding.new (≥ the chat's threshold), finding.resolved/verified_fixed, regressions, scan.completed
summary, intel.match and KEV, asset.discovered, ownership.lapsed, cert.expiring, task.assigned, and a
daily digest at 08:00 Asia/Ho_Chi_Minh. Each message carries buttons (View, Explain, Re-check).

## Platform admin
Platform admins do not use the bot for platform actions (MFA and step-up cannot be done safely in
Telegram). The bot may send them read-only platform alerts: new signups pending approval, runner
offline, dispatcher failures.

## Scan progress and report delivery (2026-12-09)

The Telegram implementation runs in `apps/dash` (Cloudflare Worker, Hono, D1, R2 or
D1 report blobs). It does not use the legacy FastAPI report queue. Scan execution
still uses `orchestrator.ts`, the existing worker cron and authenticated runner API.

- A scan card lists each engine's state, attempt count, bounded/redacted error,
  elapsed time, skipped engines, and runner-supplied message/percent/timestamp.
  Percentages from runners are telemetry; the overall count is **engines finished**,
  including failed/cancelled jobs, never a fabricated security or time estimate.
- Worker leases/completions and runner lease/progress/completion events refresh the
  existing message. Nonterminal refreshes are throttled to five seconds; the
  every-minute cron is recovery. No sub-second latency or fixed completion SLA is
  promised. A deleted progress message no longer discards the automatic export.
- Scan-all cards update during batch pumping. Each child run registers its own
  automatic report watch for the requesting linked private chat (scheduled batches:
  linked private chats of their creator). Only current authorized recipients receive
  reports. The batch summary is retained while report progress uses its own message.
- On terminal status, the watch saves a TECHNICAL PDF request for that exact run.
  Worker cron and runner completion dispatch reports in the same invocation; cron
  recovers interrupted work. FAILED/PARTIAL/CANCELLED results retain job statuses,
  errors and skipped checks. Missing coverage is not converted to PASS.
- `/report [asset]` now limits findings/assets to that asset, instead of exporting
  its whole project. The scan result has a report button carrying `run_id`.
  HTTP `POST /reports` also accepts optional `filters.asset_id` and `filters.run_id`;
  mismatched or unauthorized object scopes are refused. A run export requires a
  terminal run with `finished_at` and uses its actual time window.

`telegram_report_jobs` persists the request, stages, attempts, lease/fencing token,
artifact reference and sanitized error. Stages shown in VI/EN are QUEUED → COLLECTING
(1/4) → RENDERING (2/4) → STORING (3/4) → SENDING (4/4) → SENT. Temporary failures
show RETRY and back off; permanent failures or exhausted attempts show FAILED.
There are at most four normal attempts, twenty pending requests per chat, and two
report jobs per dispatch invocation. Existing organization export quotas still
apply to executive/technical PDFs. Large batches can therefore queue behind limits.

The webhook saves report intent and dispatches through `waitUntil`, so PDF rendering
and upload do not hold the webhook response open. Cron can resume jobs if that
background work is interrupted. Cached artifacts are reused after an upload error.
Membership, email state, active organization, bot access, project grants and target
object are checked again before delivery. Concurrent processors cannot claim the
same active lease. Telegram itself has no upload idempotency key: a lost response
*after* Telegram accepted a file can still cause a duplicate on retry. Stored bug
report files and completed/failed jobs follow the organization's retention period.

Run membership is selected from `last_scan_run_id` and retained per-run evidence;
findings show their current triage state at export time, not an immutable historical
finding snapshot. The exported file is frozen once saved. Evidence retention (20
records per finding) can limit late historical re-exports. Reports state this
scope; very late exports must not be treated as exact historical reconstruction.

### Quick vulnerability report

A finding offers PDF and **Quick bug report (Markdown)**. Both use stored evidence
without a model call and include summary, affected asset/location, source severity,
CWE/OWASP references when supplied, prerequisites, expected/actual results,
reproduction guidance, redacted evidence, impact, remediation, limitations and
UTC timeline. Missing evidence is explicit. A severity band is no longer presented
as a calculated CVSS score, and a recorded numeric score without version/vector is
labeled unverified. Severity alone never asserts a proven exploit or full compromise.
Untrusted evidence/metadata is redacted; Markdown syntax and shell arguments are
escaped, and recorded state-changing requests are not offered as read-only PoCs.

Structure reference: [HackerOne quality reports](https://docs.hackerone.com/en/articles/8475116-quality-reports).
Scoring reference: [FIRST CVSS v3.1 specification](https://www.first.org/cvss/v3.1/specification-document).
This is a disclosure-oriented draft, not a certification of ISO/OWASP compliance.

### Rollout and rollback

Apply additive migration `0019_report_delivery.sql` to the intended D1 database
**before** deploying the Worker. It creates the report delivery table and adds the
nullable `scan_jobs.progress` column; it does not rewrite findings, accounts or
stored reports. Use the existing environment-specific migration/deployment runbook,
back up the intended database, then deploy and check one authorized synthetic flow.
The owner subsequently approved rollout: staging and production migration/deployment completed on 2026-12-09. See [deployment evidence](DEPLOY.md#2026-12-09--0019-live-scan-progress-and-durable-report-delivery).

Rollback: redeploy the previously approved Worker and leave the additive schema in
place. Pending delivery jobs pause under that old code and can be resumed by the
new Worker; retain the table/artifacts for recovery. Do not drop tables or delete
stored evidence as part of a code rollback.

## Status card, deep scan and proposals

- **Status card**: one pinned message per linked chat and organization, edited silently every minute-tick that changes
  it (`worker/lib/telegram/status-card.ts`). New messages are sent only for a new HIGH/CRITICAL finding, a finished deep
  scan (with the PDF) or an infrastructure problem. `/live` sends a fresh card.
- **Deep scan**: `/deep`. Nightly ADVANCED profile at `deep_hour` (Asia/Ho_Chi_Minh), consent required, third-party
  hosts (asset tag `third-party`) excluded, one host at a time.
- **Proposals**: `/proposals`. A new vulnerability that matches an asset becomes a proposal; nothing runs until a
  person approves it. An approved CVE runs only if the runner image has a read-only check for it.

## Severity and CVSS

`worker/lib/finding-catalog.ts` gives every engine the same title, CVSS v3.1 vector and Vietnamese text for a known
weakness, and groups duplicates in the PDF. Unknown rules keep the engine's own rating and show no vector.
To review a report before a meeting: `bot-host/render-report.mjs` (read-only).
