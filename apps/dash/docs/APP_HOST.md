# NoosPire on the owner's machine

Since 2026-12-10 the API, cron, database and Telegram bot run in Docker here (project `noospire-app`), because the D1 free
plan's daily read limit stopped production. Cloudflare serves the web files and forwards `/api/*` through Tailscale Funnel
with a shared key (`ORIGIN_KEY`); anything without the key gets 404.

Addresses: https://dash.noospire.workers.dev and https://admin.noospire.workers.dev, in NoosPire's own Cloudflare account.

| | |
| --- | --- |
| Status / log | `docker compose -f app-host/compose.yml ps` · `docker logs -f noospire-app-app-1` |
| Worker code or migration changed | `npm run app:restart` |
| Web files or proxy changed | `npm run deploy:production`, `npm run deploy:admin:production` (need the Cloudflare token) |
| Secrets | `~/.config/noospire/app.env` (0600) |
| Data | `~/.local/share/noospire/app/d1`; a clean copy every day in `app/backup`, 14 kept (same disk: copy it elsewhere too) |
| Review a PDF | `node app-host/render-report.mjs <org> <user> out.pdf` (uses the latest backup) |
| Public address | `tailscale funnel --bg --https=443 http://127.0.0.1:8790` |

Never run `wrangler deploy --env production` directly while this is in use: it puts the old D1 version back.
A shut lid, power cut or lost network stops the dash, admin and bot.

Isolation: `egress.sh` (nftables) refuses new connections from the container to private, Tailscale, link-local and
reserved addresses; port 8790 is published on 127.0.0.1 only.

## Going back to Cloudflare

This needs the NoosGuard account, which holds the D1 database, or a new D1 in NoosPire's account.
Stop the app container, load its database into D1 (the copy there stopped on 2026-12-10 at 12:50 UTC), then
`npx wrangler deploy --env production` and the same with `-c wrangler.admin.jsonc`.

**Cloudflare WARP phải tắt:** MTU 1300 của WARP nhỏ hơn gói WireGuard của Tailscale (~1360), Funnel sẽ treo ở bước TLS (dash báo `origin_offline`).
