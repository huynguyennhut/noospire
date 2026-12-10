# Bot host (the owner's machine)

Replaced on 2026-12-10 by [APP_HOST.md](APP_HOST.md); `noospire-bot.service` is disabled. Do not run both.

The Telegram bot runs on this machine as the systemd user service `noospire-bot`; the dash and admin stay on Cloudflare.
It long-polls Telegram (no open port) and runs the same code as the Worker, so it is not bound by the Workers CPU
limit: PDF reports exceed it on Cloudflare. Data stays in D1; D1's daily quota still applies.

| | |
| --- | --- |
| Status / log | `systemctl --user status noospire-bot` · `journalctl --user -u noospire-bot -f` |
| Restart / stop | `systemctl --user restart noospire-bot` · `systemctl --user stop noospire-bot` |
| After a code change | `npm run bot:build && systemctl --user restart noospire-bot` (and deploy the Worker, so both run the same code) |
| Secrets | `~/.config/noospire/bot-host.env` (0600). `DATA_KEY` must equal the tenant Worker's. Rotating the Cloudflare or bot token means editing it here too. |

Failover: a clean stop puts the webhook back at once. After a crash or power cut the Worker's every-minute cron does it
once the heartbeat (`platform_settings.bot_host_seen_at`) is 4 minutes old. When the host returns it takes over again.
A token saved in the admin plane is picked up within about a minute.

Requires `loginctl enable-linger` so it runs without a login session. A suspended machine counts as down.
