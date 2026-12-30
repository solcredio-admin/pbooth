# pbooth

A photobooth management platform run by one administrator: create events, (later) assign booths,
run a browser kiosk at the venue, and deliver photos by print and QR gallery.

**Status: Phase 6 (offline operation).** Booths keep working through internet outages: sessions and
photos wait on the kiosk (IndexedDB) and sync, exactly once, when the network returns; a kiosk
reloaded offline still opens. Before that, Phase 5 (photo delivery): Photos upload to a private Cloudflare R2 bucket, guests get
a QR code to their own gallery, and you can share an event gallery, export ZIPs and set retention.
Before that, Phase 4 (hardware agent): Admin sign-in, events, booths (enrollment, heartbeats, config
sync, live view), a guest kiosk (1–4 photos, retakes, built-in event design), and the booth agent:
DSLR via gPhoto2 on Linux, printing via CUPS / the Windows spooler. Real camera and printer models
are **untested** until tried on hardware ([docs/HARDWARE.md](docs/HARDWARE.md)). Saving/uploading photos,
QR galleries and the offline upload queue come in later phases
(see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md); booth computers talk to the
[device API](docs/DEVICE_API.md)).

```
apps/api   NestJS 12 + Fastify REST API (/api/v1), Prisma 7 + PostgreSQL, admin CLI
apps/web   Next.js 16 admin app, shader-glass design (WebGL gradient, liquid-metal intro), kiosk
apps/agent Booth computer agent: gPhoto2 DSLR, CUPS/Windows printing, local API (see its README)
infra/     container entrypoint, dev database
tools/     simulate-booth.mjs: a SIMULATED booth for development and staging
```

## Run it with Docker (production / staging)

```bash
cp .env.example .env        # set APP_ORIGIN, POSTGRES_PASSWORD, PBOOTH_BIND
docker compose up -d --build
docker compose exec app sh -c "cd /app/api && node dist/cli.js admin:create --username you"
```

The last command asks for the password (12+ characters) without echoing it. There is no default
admin and no default password.

- The app listens on `PBOOTH_BIND:PBOOTH_PORT` → container port 3000. Postgres publishes no port.
- **Docker-published ports bypass UFW.** Bind to a private address (Tailscale IP or `127.0.0.1`)
  and let Caddy be the only public entry point.
- Migrations run automatically on container start (`prisma migrate deploy`). The container
  refuses to start if they fail.
- Health: `GET /api/v1/health` (goes through web → API → database). Docker runs it every 30 s.

### Current deployment (Solcredio)

| Piece | Where |
|---|---|
| App + Postgres | Emeruth, `~/compose/pbooth` (compose file and `.env`; a local `docker-compose.override.yml` gives the network a fixed address range), published on `100.97.186.49:3020` (Tailscale only) |
| Image | `ghcr.io/solcredio-admin/pbooth:latest`, built and published by CI after the tests pass (public) |
| Public proxy | Averion Caddy: `pbooth.solcredio.net` → `100.97.186.49:3020` |
| DNS | `*.solcredio.net` via Cloudflare (proxied) |
| Development copy | Emeruth, `~/compose/pbooth-dev`: <https://pbooth-dev.ts.solcredio.net> (tailnet only, mock data) |

Production moved from Stravex to Emeruth on 2026-11-27 (Stravex and Veldora went offline) and was restored
from the newest daily backup in R2.

Update production after pushing to `main` and seeing CI pass. It pulls the image CI built, so nothing is
compiled there. Back up the database first:

```bash
ssh emeruth 'cd ~/compose/pbooth && docker compose exec -T db pg_dump -U pbooth -Fc pbooth > ~/pbooth-predeploy-$(date +%Y%m%d-%H%M).dump && docker compose pull -q app && docker compose up -d --wait app'
```

Each image is also tagged with its commit (`ghcr.io/solcredio-admin/pbooth:<sha>`). To pin a
version or roll back, set `PBOOTH_IMAGE` to that tag in Emeruth's `.env` and run
`docker compose up -d`.

## Booths

1. **Booths → Add a booth.** Each gets a code like `PB-7K3M`.
2. On the booth page, **Generate enrollment code** (single use, 30 minutes) and enter it on the
   booth computer. The real agent arrives in Phase 4.
3. Book the booth for an event (from the booth page or the event's **Booths** page).
4. When the event goes live, its booths receive its guest settings. The event's live view
   (`/events/<id>/booths`, or click a live event on the dashboard) shows each booth's status,
   last check-in, camera/printer, pending uploads/prints and whether it applied the latest config.

A booth can be booked for several events but serves only one **live** event at a time. Going live
with a booth that's busy elsewhere is refused. **Revoke** cuts a booth computer off immediately.

**Remote control** (booth page, for who manages booths): what's on the kiosk's screen (its name, never a picture),
pause ("Be right back", until you resume it), reload the kiosk, restart the agent, and update the agent to this
server's version. A guest mid-session finishes first (an agent order gives up, and says so, if the booth stays busy for 5 minutes).
Orders not picked up within 2 minutes are dropped.
Agents older than 0.6.0 need the installer once more; kiosks opened before this version, one reload by hand.

### Simulated booth (no hardware)

Needs `ALLOW_SIMULATED_BOOTHS=true` on the server (on for staging, off for production):

```bash
node tools/simulate-booth.mjs --url https://pbooth.solcredio.net --code 7K3M-Q9TX
```

It enrolls through the real device API, then heartbeats and applies config like a booth would.
It's marked **SIMULATED** everywhere and never counts as tested hardware. Options:
`--error "Camera disconnected"` to show an error, `--flaky` to drop heartbeats. Its token is saved
in `.sim-booth-<code>.json` (git-ignored); rerun with `--state <file>` to resume.

## Kiosk (USB webcam booths)

1. On the booth page, **Pair kiosk**. Open `https://<host>/kiosk/<booth code>` in Chrome on the booth
   computer and enter the code (single use, 30 minutes). The browser gets an HttpOnly cookie that
   page scripts can't read. It lasts 180 days and **Unpair** or **Revoke** ends it.
2. Allow the camera when Chrome asks (HTTPS is required). The kiosk lists the webcams it can see.
   Pick one on the booth page, or leave "First available".
3. For a locked-down screen: `google-chrome --kiosk --noerrdialogs https://<host>/kiosk/<code>`.

Guest flow: welcome → get ready → countdown → 1–4 photos in a row (a short countdown between shots)
→ review the finished design (retake one photo or all) → done → clears itself after 20 s. A minute
without a touch abandons the session. Nothing from one guest stays on screen for the next. Each
session is counted on the event's live view.

**DSLR and printing** need the booth agent on the booth computer. See
[apps/agent/README.md](apps/agent/README.md). The kiosk finds and pairs with it automatically.

**Photos** are saved once storage is set up (next section). Until then the kiosk says "photos aren't
saved yet" on its last screen.

### Event photo design

Each event has a built-in design, set on the event page under **Photo design**, with a live preview:
- **Photo strip**: 2×6 in, photos stacked.
- **Grid**: 4×6 in. 2×2 for four photos, one wide photo over two for three.
- **One photo**: always a framed 4×6.

The design uses the event's brand and accent colours, the footer text (or the event name) and the
date. It's drawn at 300 dpi, so it's print-sized. A template library with uploaded artwork needs
image storage and comes with R2 (Phase 5).

## When the internet drops

- **Guests keep going.** Each session and photo is written to the kiosk's own storage (IndexedDB)
  first. Photos leave the kiosk only after the cloud confirms they arrived intact. Everything is
  delivered in order once the network is back, and retries reuse the same IDs, so nothing is duplicated.
- **The QR still works.** The link is made on the kiosk before anything is sent. The gallery shows
  the photos once they've synced, and the done screen tells guests their photos will follow.
- **A kiosk reloaded offline still opens.** An offline helper (service worker) keeps a copy of the
  kiosk app, and the last booth config is saved locally.
- **Late sync:** a session shot offline still lands if you complete the event before the booth reconnects.
- **What you see:** the kiosk shows a small "Offline · N waiting" badge between guests, and the idle
  screen shows "Uploads: N waiting · last sync". The admin booth card shows the same ("Queue" and
  "Synced"). DSLR originals also stay on the booth computer, and print jobs live in the agent's
  queue (SQLite).
- **Proof:** `apps/web/e2e/offline.spec.ts` (Playwright, real Chromium with a fake camera) cuts the
  network mid-event, shoots, reloads the kiosk offline, shoots again, restores the network, and
  checks that exactly 3 sessions and 3 photos arrive. Run it against any pbooth:
  `cd apps/web && E2E_BASE_URL=http://localhost:3399 npx playwright test`
  (needs `npx playwright install chromium` once, and an admin login via `E2E_EMAIL` / `E2E_PASSWORD`).

## Photo storage (Cloudflare R2)

Photos go to a **private** bucket. Browsers never get bucket keys: kiosks upload with 10-minute
signed links bound to each file's size and SHA-256, and guests view through 15-minute links. Until
the five settings below are filled in, everything works except saving photos.

**1. Create the bucket.** In the Cloudflare dashboard → R2 → *Create bucket*, name it `pbooth-photos`.
Leave public access **off**.

**2. Allow the kiosk and gallery pages to use it (CORS).** Bucket → *Settings* → *CORS policy* → *Add*:

```json
[{ "AllowedOrigins": ["https://pbooth.solcredio.net"], "AllowedMethods": ["PUT", "GET", "HEAD"], "AllowedHeaders": ["content-type", "x-amz-checksum-sha256"], "MaxAgeSeconds": 3600 }]
```

**3. Create a key for this bucket only.** R2 → *Manage API tokens* → *Create API token*:
- Permissions: **Object Read & Write**.
- Apply to specific buckets only: `pbooth-photos`.
- Copy the *Access Key ID*, the *Secret Access Key*, and the *S3 endpoint*
  (`https://<account id>.r2.cloudflarestorage.com`).

**4. Put them in the server's `.env`** (on Emeruth: `~/compose/pbooth/.env`). Type them there
yourself; don't paste keys into chats or tickets.

```
S3_ENDPOINT=https://<account id>.r2.cloudflarestorage.com
S3_BUCKET=pbooth-photos
S3_ACCESS_KEY_ID=...
S3_SECRET_ACCESS_KEY=...
```

**5. Restart and check:**

```bash
ssh emeruth 'cd ~/compose/pbooth && docker compose up -d'
```

Then open **Settings → Storage → Run storage check**. All four steps should pass, including
*tampered upload refused*. Also open a guest gallery and tap Download, to confirm the photo saves
as a file instead of opening in the browser.

**Where things are:** `events/<event>/sessions/<session>/<photo>.jpg`, with `-thumb.jpg` (480 px) and
`-preview.jpg` (1600 px) beside each. By default only the finished **design** is saved. Turn on
"Also save each individual photo" on an event to keep every shot too (more storage; enables the
individual-photos ZIP and per-shot downloads in galleries). The server refuses individual shots for
events that don't keep them. "Add a boomerang" puts a short back-and-forth GIF of the liveliest shot in the guest's
gallery: the kiosk sends 12 live-view frames as one JPEG and the server makes the GIF (never printed).

**Galleries:**
- Each guest's QR opens `/g/<token>` (256-bit random, no account).
- The event's **Gallery & export** page has a shareable link for every design (rotate it to revoke the
  old one), a switch to turn all links off, ZIP export, and per-session or whole-event deletion.

**Retention:** photos and links are removed *N* days after the event ends (event setting "Keep
gallery photos"), checked hourly.

## Admin account

```bash
docker compose exec app sh -c "cd /app/api && node dist/cli.js admin:create --username you"
```

```bash
docker compose exec app sh -c "cd /app/api && node dist/cli.js admin:reset-password"
```

`admin:reset-password` signs out every browser (pass `--username <name>` to reset someone else's,
which also re-enables them). Both commands accept `--password-stdin` for scripts.
Changing the password in Settings signs out every *other* browser.

### Self-service locations (cafés)

An event's type can be **Self-service location**: a booth left running at a venue. Guests pay per
session (₱150 by default, prints included) by entering a **voucher** at the booth; QR payment via
PayMongo comes next (see `docs/SELF-SERVICE.md`). In the event's **Vouchers** tab you make
one-time codes in batches (printed as cards for the counter) and, as super admin, unlimited codes
for free sessions; codes only work on their own event and can be voided. **Free sessions** mode
skips payment and prints nothing (QR gallery only). The sidebar shows today's and all-time sales
and the venue's share. **Cashier** accounts see only the events assigned to them (sidebar →
Cashiers): they make one-time vouchers, see its sales and handle its help requests (a new voucher),
but don't edit or run the event, change the price or the share, or make unlimited codes.

**Vouchers without internet:** make the batch for one booth ("Works at"). That booth then keeps the unused codes'
hashes and takes them offline too; the sale arrives with the session. Those codes work at no other booth, so none
can be used twice. A booth learns new codes while it's online (within a check-in), and a code voided while it's
offline still works there until it's back.

**Packages:** an event's **Packages** tab sets what guests can buy: name, price, prints (0-5), digital photos, layouts and
order. Every event starts with *Standard*, at the event's own price and prints; with one package guests see no extra step.
Vouchers are for one package. Past sales never change.

### Booking requests

Off until Settings → Bookings (needs a business name and a support email, for the privacy notice). People ask at `/book`; an
event admin answers under **Bookings** with a price, a deposit and a booth, which is held until the quote ends. The client
pays the deposit by PayMongo link on their own page, and the event is made. Emails go through [Resend](https://resend.com):
set `RESEND_API_KEY` and `EMAIL_FROM` (on a domain verified there) in `.env`. Clients' details erase themselves (30 days
after a request that came to nothing, a year after the event); owners and super admins can export or erase them sooner.

### Users and roles

`admin:create` makes the first account, an **Owner**. Everyone else is added in Settings → Users
(username, password of 12+ characters, role), where the Owner can also change roles, disable or
enable, reset passwords and remove people.

| Role | Can |
|---|---|
| Owner | Everything, including users, roles and database backups |
| Super admin | Everything except users, roles and database backups (storage, alerts, audit log, refunds) |
| Event admin | Create, edit and run events; answer booking requests; vouchers (no money totals); frames, galleries and exports; book booths; sees booths and stations |
| Hardware admin | Booths and stations; opening kiosks; book booths; sees events |
| Sales admin | Sees the Sales tab (with the venues' monthly statements), every event's sales, vouchers and help requests, events, booths and stations; changes nothing |
| Kiosk admin | Opens the kiosks of the events assigned to them (event sidebar → Kiosk admins); sees nothing else |
| Cashier | The vouchers, sales and help requests of the events assigned to them |
| Venue partner | Sales, share, statements and booth status of their own locations; no guests, photos, settings or other locations |

The API checks the role on every request; routes are owner and super-admin only unless they say
otherwise, and users, roles and database backups are the owner's alone. A disabled user, a new role or a reset password
signs that person out everywhere at once. You can't disable, demote or remove yourself, and there is
always at least one active Owner. Settings → Audit log (owner, super admin) shows who changed what.

## Backups

Once photo storage is set up, the server saves a database backup to the bucket every day (`backups/`, the latest 30)
and restores the newest one into a scratch database every 30 days to prove it works. Settings → Backups has both as
buttons. To put one back (it replaces the whole database, and saves the current data first):

```bash
docker compose exec app sh -c "cd /app/api && node dist/cli.js backup:list"
```

```bash
docker compose exec app sh -c "cd /app/api && node dist/cli.js backup:restore --key backups/pbooth-XXXX.dump --yes" && docker compose restart app
```

A backup from an older version is fine: the restart updates it. Moving to another server, and changing keys:
[docs/OPERATIONS.md](docs/OPERATIONS.md).

## Local development

Needs Node 24, pnpm (`corepack enable`), and a Docker runtime (Docker Desktop or OrbStack) for Postgres.

```bash
corepack pnpm install
```

```bash
docker compose -f infra/docker-compose.dev.yml up -d
```

To run the whole app with mock data on Emeruth (the `pbooth-dev` stack, separate from production):
`tools/dev-stack.sh`, then `node tools/seed-dev.mjs` once on an empty stack (after `admin:create`). It is
reachable only on the tailnet at <https://pbooth-dev.ts.solcredio.net>; see `infra/pbooth-dev.compose.yaml`.

```bash
cp .env.example .env    # uncomment the "local development" block
```

```bash
cd apps/api && npx prisma migrate deploy && pnpm build && pnpm admin admin:create --username you
```

Then run `pnpm dev:api` and `pnpm dev:web` in two terminals and open http://localhost:3000.

## Tests

```bash
pnpm typecheck
```

```bash
cd apps/api && pnpm build && TEST_DATABASE_URL=postgresql://pbooth:pbooth@127.0.0.1:5432/pbooth_test pnpm test
```

Without `TEST_DATABASE_URL` only unit tests run. **The integration tests wipe that database.**
CI (`.github/workflows/ci.yml`) runs both against a Postgres service, then publishes the image to
`ghcr.io/solcredio-admin/pbooth`.

## Environment variables

| Variable | Used by | Meaning |
|---|---|---|
| `APP_ORIGIN` | api | Public URL. CSRF origin check; `https://` makes cookies `Secure` |
| `POSTGRES_PASSWORD` | compose | Database password (compose builds `DATABASE_URL` from it) |
| `DATABASE_URL` | api | Postgres connection string (set by compose) |
| `PBOOTH_BIND` / `PBOOTH_PORT` | compose | Where the app port is published |
| `TRUST_PROXY_HOPS` | api | Proxies in front of the API (default 2: Caddy + Next) |
| `SESSION_TTL_HOURS` | api | Session lifetime, default 168 (7 days) |
| `LOGIN_WINDOW_MINUTES` | api | Window for the failed-login limit, default 15 |
| `ALLOW_SIMULATED_BOOTHS` | api | `true` lets the simulator enroll (staging only) |
| `BOOTH_OFFLINE_AFTER_SECONDS` | api | No heartbeat this long → offline (default 90) |
| `HEARTBEAT_INTERVAL_SECONDS` | api | How often booths are told to check in (default 20) |
| `S3_ENDPOINT` / `S3_BUCKET` / `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY` | api, web | Private photo bucket (R2). Empty = photos not saved |
| `S3_REGION` | api | `auto` for R2 |
| `MAX_PHOTO_MB` | api | Largest accepted photo, default 30 |
| `PBOOTH_IMAGE` | compose | Image to run (default `ghcr.io/solcredio-admin/pbooth:latest`) |
