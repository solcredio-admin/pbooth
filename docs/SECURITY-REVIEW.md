# Security review (Phase 7, 2026-11-23)

What was checked against the live install (pbooth.solcredio.net on Stravex, behind Veldora's Caddy
and Cloudflare) and the code, and what came of it. Re-run the commands before a big event or after
infrastructure changes.

## Results

| Area | Finding | Status |
|---|---|---|
| Dependencies (`pnpm audit --prod`) | `effect` ≤3.22.0 ReDoS (high), via Prisma's config loader | Fixed: pnpm override to `^3.22.1` |
| | `minimatch` <11.0.1 glob DoS (moderate), via archiver → readdir-glob | Accepted: only reachable with attacker-supplied glob patterns; pbooth's ZIP export appends streams and never globs. The fix is a breaking major; revisit when archiver updates |
| Response headers | Pages lacked HSTS (the API had it) | Fixed: HSTS + COOP on every page |
| | Strict CSP with per-request nonces, `frame-ancestors 'none'`, `object-src 'none'`, nosniff, camera limited to the site | OK |
| Admin cookie (`pb_session`) | HttpOnly, Secure (https origin), SameSite=Strict, DB-backed, revocable; Origin check on writes | OK |
| Kiosk cookie (`pb_kiosk`) | HttpOnly, Secure, SameSite=Strict, stored hashed | OK |
| Sign-in | Argon2id; 10 failed attempts / 15 min / IP, plus 20 / 15 min per account (hashed username, so one flood can't lock out other accounts) | OK |
| Pairing / enrollment codes | 40-bit random, single use, expiring, stored hashed; 10 attempts / 15 min / IP | OK |
| Gallery links | 256-bit random tokens; can be disabled or rotated; self-service galleries expire per-session (`createdAt + retention`) | OK |
| Global rate limit | 300 requests / min / IP; 300 KB JSON body limit; 12 MB `image/png` parser restricted to `PUT /events/:id/frames/:layout/:shots` | OK |
| Errors | Unknown errors return a generic message; stack only in the server log | OK |
| Secrets | `.env` excluded from the build context; no secrets in image env or layer history; backup tools get the DB password via env, never argv | OK |
| Network | App listens only on Stravex's Tailscale IP (`100.86.234.119:3310`); Postgres publishes no port | OK |
| | Veldora public IP: 3000, 3310, 4000, 5432 closed; direct-to-origin requests (skipping Cloudflare) refused | OK |
| Backups | Database dumped daily to R2 (`backups/`, latest 30), owner-only (`@OwnerOnly`); monthly restore drill serialized and streamed | OK |
| Monitoring | Gatus: internal health, public health (+ cert expiry, response time), login page; Telegram alerts | OK |

## Code & Feature Audit (2026-12-20)

Full static audit of `@pbooth/api`, `@pbooth/web`, `@pbooth/agent`, and deployment config (including Remote Control, Boomerang GIFs, Offline Vouchers, and Backup Restore Drills). All findings fixed:

| Area | Finding | Fix |
|---|---|---|
| Self-service galleries | `GalleriesService.open()` expired all galleries by `event.endsAt + retentionDays`, causing `404` on long-running self-service venues after 30 days | Self-service `SESSION` galleries expire `createdAt + retentionDays`; self-service `EVENT` galleries stay open while individual photos roll off |
| Auth brute-force | `AuthService.login()` counted failed logins globally across all users, enabling a 20-request lockout DoS against all admins | Scoped failure counter per hashed normalized username (`entityType: "username"`) |
| WebSocket RBAC | `RealtimeGateway` joined all signed-in roles (including `CASHIER` and `KIOSK`) into the global `admins` room | Restricted `admins` room broadcasts to globally-scoped roles (`OWNER`, `SUPER_ADMIN`, `EVENTS`, `BOOTHS`, `SALES`) |
| Body size / DoS | Global 12 MB `image/png` Fastify parser applied to all routes, including public endpoints | Rejected `Content-Type: image/png` with `415` in `onRequest` outside `PUT /api/v1/events/:id/frames/:layout/:shots` |
| Backups RBAC & drill | `SUPER_ADMIN` could download full DB dumps (containing `Device.localSecret` and password hashes); concurrent `drill()` calls raced on `pbooth_drill` and buffered ~3× dump size in RAM | Made `/backups` `@OwnerOnly()`; serialized `drill()` with a lock; streamed `pg_restore` → `psql` directly |
| Image processing | `boomerang()` decoded up to `12000×12000` into raw RGB + 22 frames (>1.2 GB RAM); `FramesService.put()` lacked an explicit max pixel cap | Capped boomerangs at `640×7680` before raw decode and frames at `12000×12000`; raised container `mem_limit` to `1g` |
| Streaming & client errors | `EventPhotosController.export` wrote HTTP `200` headers before validating storage/event; `client-api.ts` threw uncaught `SyntaxError` on non-JSON proxy errors | Validated before `res.hijack()` / `writeHead(200)`; wrapped `JSON.parse` in `try/catch` |
| Scoping & validation | `TransactionsService` leaked all booth names to scoped `CASHIER`s; partial `PATCH /events/:id` could disable both `acceptVouchers` and `acceptQr`; offline voucher failures weren't audited | Scoped booth list by cashier events; validated merged payment methods on update; audited `voucher.redeem.failed` in `claimOffline()` |
| Agent & hygiene | Local agent `tokens` map wasn't pruned; `clearCookie` omitted flags; `BackupsService` interval lacked `.unref()`; `graphify-out` not ignored | Pruned expired tokens on `/pair`; matched `clearCookie` flags; added `.unref()`; added `graphify-out` to `.gitignore`/`.dockerignore` |

## Re-run

```bash
pnpm audit --prod
curl -sI https://pbooth.solcredio.net/login | grep -iE "strict-transport|content-security|x-frame|referrer|permissions"
for p in 3000 3310 4000 5432; do nc -z -G 3 <veldora-public-ip> $p && echo "$p OPEN" || echo "$p closed"; done
curl -s -o /dev/null -w "%{http_code}\n" --resolve pbooth.solcredio.net:443:<veldora-public-ip> https://pbooth.solcredio.net/api/v1/health   # expect 000
```
