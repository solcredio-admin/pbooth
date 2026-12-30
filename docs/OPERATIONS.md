# When things go wrong: moving servers, and changing keys

Everything pbooth knows is in two places: the **database** (events, booths, accounts, sales) and the **R2 bucket**
(photos, and a database backup a day under `backups/`). The server itself holds only `docker-compose.yml` and `.env`.

Keep outside the server, in a password manager: `POSTGRES_PASSWORD`, the four `S3_*` values, `PAYMONGO_SECRET_KEY`,
`TELEGRAM_BOT_TOKEN` and `RESEND_API_KEY`. Without the `S3_*` values, the backups can't be reached from a new server.

## Moving pbooth to another server

Rehearsed 2026-12-20 on one Mac with mock data (a backup restored by the command below into a new database, then
the API started on it): every count matched, and a signed-in browser and an enrolled booth agent kept working
without pairing again. **Not rehearsed:** Docker, Caddy and DNS on a second real server.

Booths need nothing: they keep their guests going from their own storage and send everything once the same address
answers again. Vouchers not made for one booth, and QR payment, don't work meanwhile.

**1. Stop the old server, if it still answers,** so nothing is written there after the backup:

```bash
docker compose exec app sh -c "cd /app/api && node dist/cli.js backup:now" && docker compose stop app
```

If it's dead, the newest daily backup is used. Lost: what changed since then (up to a day). Photos taken since then
are still in the bucket but in no gallery, and a kiosk paired since then must be paired again.

**2. On the new server:** install Docker, make `~/compose/pbooth`, copy `docker-compose.yml` from this repository and
write `.env` from the password manager (same `APP_ORIGIN`; `PBOOTH_BIND` is the new server's Tailscale address).
Emeruth also has a `docker-compose.override.yml` that only fixes its network range. Then:

```bash
docker compose up -d --wait
```

**3. Find the newest backup** (a name like `backups/pbooth-….dump`) and restore it:

```bash
docker compose exec app sh -c "cd /app/api && node dist/cli.js backup:list"
```

```bash
docker compose exec app sh -c "cd /app/api && node dist/cli.js backup:restore --key backups/pbooth-XXXX.dump --yes"
```

```bash
docker compose restart app
```

The restart also updates an older backup to the current version.

**4. Point the address at it:** in Averion's Caddyfile, change `reverse_proxy` for `pbooth.solcredio.net` to the new
address and reload Caddy. DNS stays, unless Averion itself is gone: then run Caddy somewhere else and change the
Cloudflare record.

**5. Check:** sign in; Settings → Storage → *Run storage check*; Settings → Backups → *Test a restore*; the booths come
back online within a minute; open one gallery. Don't start the old server again: it would send its own alerts and
delete photos by its own old dates.

## Is the backup any good?

Every 30 days pbooth restores its newest backup into a scratch database beside the real one, checks that the
accounts and version history are there, counts what's inside, removes it, and reports to Telegram (the "Backups,
photos, storage" kind). Settings → Backups shows the last result and has a button. On the server:

```bash
docker compose exec app sh -c "cd /app/api && node dist/cli.js backup:drill"
```

It proves the file restores. It doesn't prove a new server works; that's the guide above.

## Changing a key

Type keys into `.env` on the server yourself, never into a chat or ticket. Changing one restarts the app:

```bash
docker compose up -d --wait app
```

That takes about 20 seconds. Booths ride it out: photos wait in the kiosk and a guest mid-session doesn't notice.
A guest paying by QR or redeeming a voucher at that moment tries again. Do it between events anyway.

| Key | What someone holding it can do | How to change it |
|---|---|---|
| `PAYMONGO_SECRET_KEY` | Take payments and **refund money** from the PayMongo account, read its payments | Make the new key in PayMongo, put it in `.env`, restart, pay once at a booth, then delete the old one. Both must belong to the same account, or payments still open and refunds of older ones fail |
| `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | Read, replace and **delete every photo and backup** in the bucket, so also everything in the database | Make a second R2 token (same bucket, Object Read & Write), put it in `.env`, restart, run the storage check, then delete the old token. Gallery pages already open need a refresh once the old one is gone |
| `RESEND_API_KEY` | Send email as pbooth | Make a new key at Resend (sending only), put it in `.env`, restart, delete the old one. After restoring an old backup, erase again any booking erased since that backup |
| `TELEGRAM_BOT_TOKEN` | Post as the bot and read what's written to it | @BotFather → *Revoke current token*. The old one stops **at once**, so put the new one in `.env` right away; alerts that couldn't be sent are tried again for an hour. The chats stay |
| `POSTGRES_PASSWORD` | Nothing from outside: the database has no open port. On the server: everything | The database keeps its own copy, so change both (below) |
| An account's password | What that role can do | Settings → Users, or `admin:reset-password`. Signs that person out everywhere |
| A booth's or station's token | Act as that booth: start sessions, upload photos | *Revoke* on the booth, *Sign this computer out* on the station; then connect it again |

If a key leaked, delete the old one first and accept the gap. A leaked R2 key also means the backups were readable:
reset the accounts' passwords, and revoke and re-pair the booths.

For the database password, choose a new one of letters and digits, run this on the server and type it twice, then put
the same one in `.env` and restart:

```bash
docker compose exec db psql -U pbooth -c '\password'
```
