# Roadmap: phases 11 to 13 (plans; what's built says so)

Written 2026-11-25. Sizes: S = a day or so, M = a few days, L = a week or more.

**Grouped by who it's for** (owner's call, 2026-11-27): first everything only managed events need, then what
both kinds of event use, then everything self-service needs. Within a phase: smallest change first, unless one
needs another. Points (S = 1, S-M = 2, M = 3, L = 6) show how much code each phase is; they're estimates.

| Phase | For | Points |
|---|---|---|
| 11 | Managed events | done |
| 12 | Both | done, live since 2026-12-20 |
| 13 | Self-service | 21, + 6 for bookings (moved here) |

Phase 13 is the biggest: split it in two when it starts if it's too long to ship at once.

**Done alongside (2026-11-27), not in the plan:**
- Production moved to Emeruth behind Averion's Caddy (Stravex and Veldora went offline), restored from the newest
  daily R2 backup (Nov 25). Restoring an older backup over a newer schema failed then (done by hand into an empty
  database); fixed in 12.6.
- Telegram spam fixed: reminders at most daily, parked booths quiet. Deployed.
- Design audit (14/20) and fixes: readable danger red, one focus ring, native dialogs, reduced motion that keeps
  feedback, refreshes that pause in hidden tabs, buttons defined once, phone menu, kiosk button contrast.
  DESIGN.md written. Deployed 2026-12-11.
- A permanent development copy on Emeruth, tailnet only: https://pbooth-dev.ts.solcredio.net (`tools/dev-stack.sh`,
  `tools/seed-dev.mjs`). Every admin page, the kiosk and the galleries were checked there as every role.

**Still open from that work:** ~150 colour, radius and font-size values outside DESIGN.md's scale (a visual
tidy-up).

**Before phase 11:** phase 10 deployed; one real PayMongo test payment and refund; one real Telegram bot; one
print on the Canon G1010; the lockdown steps tried on one real booth. Any of these can change the plans below.

---

## Phase 11: managed events

Stations (11.1) is done and serves both kinds of event; it stays here because it was built first.

### 11.1 Stations (L) - built and deployed 2026-11-25

Changed while building (owner's call): each booth is **fixed** (backups print only when the main one can't, not when
it's busy) or **rotates**. The main case is many booths on one printer: one line, oldest first, that recovers by
itself. A station asks before it prints, so a job it hadn't started can move by itself; after that only staff move
it, unless the agent is certain nothing came out. Not built: refusing stations whose paper the event can't use.

A **booth** is the camera side (kiosk, and the camera agent if it has a DSLR). A **station** is a print agent
with its printer, in its own **Stations** tab. Any kiosk can print to a station, an iPad included.

    event  <- many to many ->  booth  <- many to many, in order ->  station

Stations aren't linked to events: they follow the booths.

| Question | Plan |
|---|---|
| Which station prints? | Each booth has an ordered list; the first one that is online and ready gets the job. |
| All stations down | The job waits. The guest sees "your print is waiting" and keeps the QR; a Telegram alert goes out. After 30 minutes it expires and, if paid, is flagged for a refund. |
| Where does the guest collect it? | The done screen names the station. Shared stations print in order of arrival. |
| Printer settings (paper, printer name) | Move from the booth to the station. A booth only accepts stations with the paper its event needs. |
| Same computer for both | Still allowed: one agent can be a booth's camera and a station. |
| No internet | Kiosk and station on the same computer keep today's direct path, so prints still work. Any other pair needs internet; the job is sent when it returns. |
| Photo storage off | Remote printing needs it (the station downloads the print). Direct printing doesn't. |

**Never print twice.** This is the hardest part:
- A print's id stays the session id, and the agent's own queue already ignores an id it has seen.
- A station *claims* a job. Until it does, the server may offer the job to the next station. **After a claim the
  job never moves by itself**, because the first station may already be printing. Staff can move it by hand,
  with a warning.
- Moving an unclaimed job cancels it at the first station and is only final once the server has recorded it.

**Delivery:** agents ask every 2 seconds (today's 20-second check-in is too slow). The station downloads the
design the kiosk already uploads, so there is no second upload; only managed strips need their own print sheet.

**Moving over, with no re-enrolling:** the update makes one station from every booth that has printing on, with
the same settings, linked to that booth. Old agents keep printing directly until they're updated.

Built in this order, each usable alone:
1. Stations tab, linking, moving settings over. Printing unchanged. (M)
2. Print jobs through the server, with claims, waiting, and status on the kiosk. (L)
3. Several stations per booth, sharing, moving a job by hand. (M)

Done when: an iPad prints to a station in another room; two booths share one; unplugging a station moves waiting
jobs and nothing prints twice (tested by killing the agent at every step).

### 11.2 Design library (M) - built and deployed 2026-11-27: your own frames per layout, with templates
Your own overlays (PNG with transparent windows), saved looks, and a schedule ("Christmas, 1-31 December"), reused
across events instead of set up each time.

**Done 2026-11-27.** Bookings moved to the end of phase 13 (13.9): it needs the PayMongo live account.

---

## Phase 12: both kinds of event

### 12.1 Telegram for everything (S) - done, live since 2026-12-11

Built: reminders at most daily; a booth silent for a day is parked (closes quietly); managed events alert from an
hour before they start until they end; a new "Backups, photos, storage" kind (no backup in 26 hours, storage not
answering, photos that failed processing in the last hour), checked every 10 minutes and added to existing chats.

**Fix first (seen 2026-11-27):** a booth that stays offline is repeated every hour with "(still happening)", all day
(two test booths offline since the morning filled the chat from 09:40 to 17:44). Send a problem once, then at most
a short daily reminder, or only when it changes; never repeat while the event isn't running or is outside its hours;
a booth unused for a day is "parked", not an alert.

Managed events (same rules, muted outside the event's times), failed backups, photo processing failures, storage
errors. Server up/down stays with Gatus, since pbooth can't report its own outage.

### 12.2 Audit log in Settings (S-M) - done, live since 2026-12-11

Built: Settings → Audit log for the owner and super admins, with account (name and role kept with each entry), kind,
dates, guests on request, old → new values for events, booths, stations and users (secrets only as "changed"),
CSV, and History links on event, booth and station pages. Kept a year; money and account entries for good.
`test/audit-coverage.test.ts` follows every admin endpoint that changes something to the audit log and fails if one
records nothing (added 2026-12-20; it found the alert chats' kinds, now recorded).

Who changed what, and when. The server has recorded most changes since phase 1 (the `AuditLog` table: account, action,
what it was done to, IP); nothing shows it yet.

- **Settings -> Audit log**, owner only, read-only: nobody can edit or delete entries from the app.
- Each line: time, **account name and role**, a plain sentence ("edited booth Booth A"), IP. Booths, stations,
  kiosks, guests and the system are named too. Accounts are stored by id today: keep the username with each new entry,
  so a deleted or renamed account still reads correctly.
- **What changed:** entries list only the changed fields today. Store old -> new values for events, booths, stations,
  users, prices and alert settings. Never passwords, PINs, codes, tokens or a logo's image.
- Filters: account, kind (events, booths, stations, users, money, sign-ins), date, and "this item"; CSV download.
  Event, booth and station pages link to their own history.
- Check every change is recorded (backups, restore, storage, photo deletions, galleries, retention) and add a test
  that fails when a new change endpoint records nothing.
- Guest actions (voucher tries, pairing) are noisy: hidden until asked for.
- To decide: how long to keep it (proposed: 1 year; money and user changes for good).

### 12.3 User roles (M) - done, live since 2026-12-11

Built as the table below, with the four proposed answers: event admins book booths and keep galleries; cashiers
make vouchers and give replacement vouchers; super admins refund money; sales admins don't see photos.

| | Owner | Super admin | Event admin | Hardware admin (was Booth admin) | Sales admin (new) | Kiosk admin (was Kiosk operator) | Cashier |
|---|---|---|---|---|---|---|---|
| Users, roles, database backups | manage | no | no | no | no | no | no |
| Settings (storage, alerts, audit log) | manage | manage | no | no | no | no | no |
| Events | manage | manage | manage | see | see | **assigned only**, see | **assigned only**, see |
| Booths and stations (and stuck prints) | manage | manage | see | manage | see | only to open the kiosk | no |
| Sales tab | all | all | no | no | see all | no | no |
| Vouchers of an event (make, print, void) | all | all | **all** | no | see | no | **assigned only** (question 2) |
| Sales of one event (money totals) | all | all | no | no | see | no | **assigned only** |
| Refund and help requests | all | all | no | no | see | no | **assigned only** (question 2) |
| Open a booth's kiosk | yes | yes | no | yes | no | **assigned events only** | no |

- **On each event, two pickers:** which kiosk admins may open its kiosks, and which cashiers may see its vouchers and
  sales. Several people each; an account can be on several events. Nobody assigned = only owner and super admin (and
  hardware admins, for the kiosk). The cashier list exists already (`EventCashier`); kiosk admins get the same kind.
- An event admin's voucher list shows each code's state (unused, used, void, expired) but no money totals, and the
  Sales tab stays hidden.
- A kiosk admin signs in to a short list of their events and the booths on them, with one button: open the kiosk.
  Nothing else in the menu. The server refuses a booth that isn't on one of their events.
- **Moving over:** today's "Super admin" accounts (`OWNER`) stay Owner, so nobody loses access. Booth admins become
  Hardware admins and kiosk operators Kiosk admins by name only. **Kiosk operators then see nothing until they're
  assigned**: assign them in the same update. At least one active owner must always exist (already enforced).
- Enforced by the server on every request, as now; hidden menus are only for tidiness. Live updates and CSV exports
  follow the same rules. Every role change goes into the audit log (12.2).
- Test: one table of role x action, generated from the one above, so a new endpoint can't be forgotten.

What gets taken away compared to today: event admins lose the Sales tab, event sales totals and refunds (they
keep vouchers); cashiers can no longer edit, start or end their event; kiosk operators no longer see every event and booth.

**To decide:** (1) may an event admin put a booth on an event (booking, not managing it)? Proposed: yes. (2) Do
cashiers still make vouchers and hand out replacement vouchers? Proposed: yes, for their event; refunds of money stay
with owner and super admin. (3) May a super admin refund money? Proposed: yes. (4) Does an event admin see event
galleries and photos? Proposed: yes, as today; sales admin: no.

### 12.4 Remote booth control (M) - done, live since 2026-12-20

Built: the table below, on the booth and station pages. Two differences from the plan: pausing is a setting, not an
order, so it survives an outage and lasts until someone resumes; and reloading doesn't wait for unsent photos, since
they're kept on the kiosk and go on uploading after it. The agent (0.6.0) runs under a small supervisor that restarts
it and goes back a version when an update can't check in.
**Still to do once:** reload each open kiosk by hand, and run the installer on each agent computer.
Tested with a real agent on a Mac (restart, update, a broken update rolled back); not yet on Linux or Windows.

| Command | Runs on | Notes |
|---|---|---|
| Pause / resume ("Be right back" screen) | kiosk | never interrupts a guest mid-session; a paid guest finishes first |
| Reload the kiosk | kiosk | waits for the current session and unsent photos |
| Retry / move a print | station | from 11.1 |
| Restart the agent | agent | |
| What's on screen | kiosk | the screen's name, camera state and last error. **Not a picture of guests** |
| Update the agent | agent | last: it runs new code on booths. Only from this server, checked against a hash the server publishes, rolls back if the new version can't check in |

Commands expire after 2 minutes (a booth back from an outage doesn't obey old orders), are audited, and are for
the owner and booth admins. A picture of the idle screen could come later through the agent.

### 12.5 Boomerang GIF (M) - done, live since 2026-12-20

Built as planned, at 480 px so phones open it quickly. Needs a countdown of 2 seconds or more; the liveliest shot is
used. Tested with a browser's fake camera; not yet with a real webcam or a DSLR's live view.

Short loop (forward and back) next to the photo in the guest's gallery; never printed.
- The kiosk keeps the last ~1.5 s of live view before each shot (about 12 frames, 640 px wide) and uploads the
  best one's frames through the existing outbox; **the server makes the GIF with Sharp, already in use**.
- DSLR live view runs at ~12 fps and stops for the shot, so its loop ends just before the photo.
- About 2-4 MB each: it counts toward storage and follows the same deletion date. Off by default, per event.
- Free self-service sessions have no gallery, so no GIF.

### 12.6 Bad-day readiness (M) - done, live since 2026-12-20

Built: a restore test every 30 days into a scratch database on the same server (not `pbooth-dev`, which would put real
guests' data on a stack with a test password), with the result on Telegram and in Settings → Backups; restoring an
older backup over a newer version; vouchers made for one booth, which it takes without internet; and
[OPERATIONS.md](OPERATIONS.md): moving to another server (rehearsed locally) and changing keys.

- **Restore drill:** one command that restores the newest backup onto `pbooth-dev` and checks it, monthly, with a
  Telegram result. Backups that were never restored are only a hope.
- **Offline vouchers:** a booth keeps a limited number of signed one-time codes it can accept without internet.
  Small risk: a code used at two offline booths; limited by binding each batch to one booth.
- **Second way in:** a written plan and tested steps for moving pbooth to another server.
- **Key rotation:** PayMongo, R2 and Telegram keys changed without downtime, and a list of what each one can do.

**Next:** phase 13.

**Order:** as listed. The audit log comes before the roles, so the role changes are recorded; the GIF needs
nothing else, so it can move; bad-day readiness closes the phase, once everything it must restore exists.

---

## Phase 13: self-service

### 13.1 Support email on the help screen (S) - built 2026-12-30, not deployed

One address in Settings, shown on "Thanks" with the reference. Nothing is collected; the guest writes first.
Set it in Settings -> Guest help; until then guests see no address.

### 13.2 Public status page (S) - built 2026-12-30, not deployed
"Is the booth at Kape Tayo working?" for cafés, without logging in. One private link per location (`/status/<event id>`,
on the event page under Booths). Shows each booth's name and state only: no sales, guests or error texts. Outside the
location's alert hours a switched-off booth reads "Off outside its hours".

### 13.3 Venue statements (S) - built 2026-12-30, not deployed
Monthly PDF per location: sessions, gross, refunds, net, share. Made from the same numbers as the CSV. A closed
month doesn't change: a later refund appears in the next one.
Sales -> Statements. Written by the server within an hour of the month ending (venue's clock) and stored. Late sales
from an offline booth and refunds that bounced also go to the next one. The share uses the percent set when the month
closes, so change a percent just after a month closes, not before. A month with no activity gets no statement.
No tax line: see question 7.

### 13.4 Paper and ink (M) - built 2026-12-30, not deployed
Counted per **station** (printers don't report it): sheets per pack, refill button with a count, one sheet off per
finished print. Low and empty alerts. At empty the booth offers only packages without prints, so nobody pays
for a print that can't come. Includes a "test print" that doesn't count as a sale.
Until packages (13.8) exist, a paid booth with no paper at any of its stations stops selling. A station's count
starts when someone enters it; a counted printer on the booth's own computer prints through the line (directly
only without internet). Direct prints come off once the kiosk reports them.

### 13.5 Locations dashboard (M) - built 2026-12-30, not deployed
Each location: today, week, failures, uptime, paper, open refunds, side by side. Uptime needs a small history of
online/offline, recorded from phase 11 on.
Sales -> Locations, live locations only. Uptime is the share of open time (alert hours) the guest screen was connected,
over 7 days; paused booths don't count. Phase 11's alerts weren't exact enough for it (a booth silent for a day closes
its alert), so it's recorded per day from this version on.

### 13.6 Extra prints (M) - built 2026-12-30, not deployed
On the done screen: "One more print, P50". Paid by QR only, so it needs the payment QR and the gallery QR on one
screen without confusion (shown one at a time). Each extra print is its own job with its own id, or the
never-twice rule would swallow it. Hidden when paper is low.
Off until an event has a price for it (event -> Self-service). The server puts the print in the line itself, together
with the payment, so it needs the photo uploaded and a station ready before it can be sold. Paying holds the booth 2
minutes at most. Found paid too late, it isn't printed but flagged for a refund. Extra prints are money in every report,
never sessions.

### 13.7 Café partner login (M) - built 2026-12-30, not deployed
A read-only role for a café's owner: their location's sales, share, statements and booth status. No guests'
photos, no other locations, no settings. Cashiers stay as they are.
The role is "Venue partner": sidebar of the event -> Venue partners links an account to its locations. They get Sales ->
Locations and Statements, for their own locations only.

### 13.8 Packages (L) - built 2026-12-30, not deployed
Per event: name, price, prints (0-5), digital yes/no, layouts allowed, order, on/off.
- The price is fixed by the server when the payment is made; changing a package never changes a past sale.
- Every event gets one "Standard" package with today's price, so nothing changes until a second is added.
- Vouchers are for one package (existing ones: Standard). With one package, the guest sees no extra screen.
- Reports, CSV and refunds show the package.
Standard keeps taking its price and prints from the event's settings. At most 4 on sale at once (that's what fits on the
kiosk). A package with sales or vouchers can only be turned off, and its vouchers still work.

### 13.9 Bookings for managed events (L) - built 2026-12-30, not deployed, off until Settings -> Bookings

Waits for the PayMongo live account (business permits first): the deposit link needs it.
A public request form -> quote -> deposit by PayMongo link -> the event is created, with a booth reserved and clashes
refused. Reminders by email. This is the first feature that stores clients' personal details on purpose, so it
comes with a privacy notice, a deletion date and an export/erase button.

**Left out on purpose:** guest accounts and marketing lists, a native app, selling pbooth to other companies (it
would need separate data per company: a rebuild, not a feature), AI backgrounds.

**Order:** as listed. Paper and ink comes before the locations dashboard, extra prints and packages: they need its
counts. Extra prints is built so packages can take over its price later. The café login needs the roles (12.3)
and shows the venue statements (13.3). Before starting: are prices inclusive of any tax the café or you must show?
Works only once PayMongo is live and `RESEND_API_KEY` + `EMAIL_FROM` are set (without email the admin copies the link).
An open quote holds its booth. Whether a deposit is paid is read from PayMongo every minute and when the client's page
opens, so no webhook. A deposit that arrives after the booth is gone still makes the event, without a booth, and is flagged.
Erased by itself: 30 days after a decline, an ended quote or the asked date; a year after a booked event.
Not built: refunding a deposit from pbooth (done in PayMongo), and clients changing their own request.

## Questions

**Phase 11 (managed):** (1) Do clients book often enough that bookings (13.9) saves real time?

**Phase 12 (both):** (2) The boomerang GIF on managed events, self-service, or both? (3) The four open questions
under user roles (12.3). (4) How long to keep the audit log (12.2)?

**Phase 13 (self-service):** (5) Is 30 minutes the right wait before a stuck paid print is flagged for a refund?
(6) The support email address. (7) Tax on prices? (8) Can a voucher be upgraded by paying the difference, or only
used for its package? (9) Do cafés want a login, or is a monthly PDF enough? If enough, drop 13.7.

Answered: stations print from a fixed list with backups, or rotate, per booth (11.1).
