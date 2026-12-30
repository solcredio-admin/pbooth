import { randomBytes } from "node:crypto";
import { HttpStatus, Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from "@nestjs/common";
import { z } from "zod";
import { AlertsService } from "../alerts/alerts.service.js";
import { AuditService } from "../audit/audit.service.js";
import { ApiError, notFound } from "../common/errors.js";
import { CONFIG, type Config } from "../config.js";
import { eventWindow, startOfDayIn } from "../events/tz.js";
import { Prisma, type Booking } from "../generated/prisma/client.js";
import { PrismaService } from "../prisma.service.js";
import { PaymongoService } from "../selfservice/paymongo.service.js";
import { EmailService } from "./email.service.js";

const TZ = "Asia/Manila"; // where the booths work
const DAY = 86_400_000;
const KEEP_CLOSED_DAYS = 30, KEEP_BOOKED_DAYS = 365; // said in the privacy notice (web: app/book/page.tsx)
const LINK_WATCH_MS = 2 * DAY; // a payment that was already under way when its link closed is still noticed

const text = (max: number) => z.string().trim().max(max);
const optional = (max: number) => text(max).transform((v) => v || null).nullish();
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use HH:MM");
export const requestSchema = z.object({
  name: text(120).min(1, "Your name is required"), email: text(254).pipe(z.string().email("Not a valid email")), phone: text(40).min(5, "A phone number is required").regex(/^[0-9+()\-.\s]*$/, "Digits, spaces and + ( ) - only"),
  eventName: text(120).min(1, "What's the event?"), venueName: text(160).min(1, "Where is it?"), venueAddress: optional(300), notes: optional(1000),
  date: z.string().date("Not a valid date"), startTime: time, endTime: time,
  consent: z.literal(true, "Please agree to the privacy notice"),
  website: z.string().max(200).optional(), // people never see this field; bots fill it in
});
export type BookingRequest = z.infer<typeof requestSchema>;
export const quoteSchema = z.object({
  boothId: z.string().uuid("Pick a booth"), totalCentavos: z.number().int().min(100).max(100_000_000), depositCentavos: z.number().int().min(100, "At least ₱1").max(100_000_000),
  validDays: z.number().int().min(1).max(30), message: optional(1000),
}).refine((b) => b.depositCentavos <= b.totalCentavos, { message: "The deposit can't be more than the price", path: ["depositCentavos"] });
export type Quote = z.infer<typeof quoteSchema>;
export const declineSchema = z.object({ message: optional(1000) });

const money = (c: number) => `PHP ${(c / 100).toLocaleString("en-US", { minimumFractionDigits: 2 })}`;
const when = (at: Date, tz: string) => new Intl.DateTimeFormat("en-US", { timeZone: tz, dateStyle: "full", timeStyle: "short" }).format(at);
const conflict = (code: string, message: string) => new ApiError(HttpStatus.CONFLICT, code, message);

/**
 * Requests for managed events: public form -> quote (holds the booth) -> deposit through a PayMongo link -> event.
 * Whether a deposit is paid is always read from PayMongo.
 */
@Injectable()
export class BookingsService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger("Bookings");
  private timer?: NodeJS.Timeout;
  private busy = false;
  private readonly settling = new Map<string, Promise<void>>();
  constructor(private readonly db: PrismaService, private readonly audit: AuditService, private readonly paymongo: PaymongoService, private readonly email: EmailService, private readonly alerts: AlertsService, @Inject(CONFIG) private readonly cfg: Config) {}

  onModuleInit() {
    this.timer = setInterval(() => void this.tick(), this.cfg.ALERT_SWEEP_SECONDS * 2000);
    this.timer.unref();
  }
  onModuleDestroy() { clearInterval(this.timer); }

  private async tick() {
    if (this.busy) return;
    this.busy = true;
    await Promise.allSettled([this.checkPayments(), this.remind(), this.eraseOld()].map((p) => p.catch((e: Error) => this.log.warn(`sweep failed: ${e.message}`))));
    this.busy = false;
  }

  // ---------- the public side ----------

  private settings() { return this.db.setting.findUnique({ where: { id: 1 } }); }

  async about() {
    const s = await this.settings();
    return { open: !!s?.bookingsOpen, businessName: s?.businessName ?? null, email: s?.supportEmail ?? null };
  }

  async request(b: BookingRequest, ip?: string) {
    if (!(await this.about()).open) throw conflict("BOOKINGS_CLOSED", "We're not taking booking requests right now");
    const token = randomBytes(32).toString("base64url");
    if (b.website) return { token }; // a bot: it learns nothing
    const { startsAt, endsAt } = eventWindow(b.date, b.startTime, b.endTime, TZ);
    if (startsAt < new Date(startOfDayIn(TZ).getTime() + DAY)) throw new ApiError(HttpStatus.BAD_REQUEST, "VALIDATION_ERROR", "Check the highlighted fields", [{ path: "date", message: "Pick a day from tomorrow on" }]);
    if (startsAt.getTime() > Date.now() + 730 * DAY) throw new ApiError(HttpStatus.BAD_REQUEST, "VALIDATION_ERROR", "Check the highlighted fields", [{ path: "date", message: "Pick a day in the next two years" }]);
    const { name, email, phone, eventName, venueName, venueAddress, notes } = b;
    const r = await this.db.booking.create({ data: { token, name, email, phone, eventName, venueName, venueAddress, notes, startsAt, endsAt, timeZone: TZ, consentAt: new Date(), eraseAfter: new Date(endsAt.getTime() + KEEP_CLOSED_DAYS * DAY) } });
    await this.audit.record({ actor: "anonymous", action: "booking.request", entityType: "booking", entityId: r.id });
    await this.alerts.notify(`booking:${r.id}`, "BOOKINGS", `📅 New booking request for ${when(startsAt, TZ)}.\n${this.cfg.APP_ORIGIN}/bookings`); // no personal details leave for Telegram
    // nothing they typed goes in: anyone can type anyone's address; send without holding up the response
    void this.mail(r, "request", "We got your booking request", "Thanks for asking us. We'll check the date and send you a quote.").catch((e: Error) => this.log.warn(`request email failed: ${e.message}`));
    return { token };
  }

  async page(token: string) {
    let b = await this.db.booking.findUnique({ where: { token } });
    if (!b || b.erasedAt) throw notFound("Booking");
    if (b.status === "QUOTED") { await this.settleOnce(b).catch(() => undefined); b = await this.db.booking.findUniqueOrThrow({ where: { token } }); } // back from paying: don't make them wait
    const s = await this.about(), quoted = b.status === "QUOTED" || b.status === "CONFIRMED";
    const live = b.status === "QUOTED" && b.quoteExpiresAt! > new Date();
    return {
      status: b.status === "QUOTED" && !live ? "EXPIRED" as const : b.status, eventName: b.eventName, startsAt: b.startsAt, endsAt: b.endsAt, timeZone: b.timeZone, venueName: b.venueName,
      quote: quoted ? { totalCentavos: b.totalCentavos, depositCentavos: b.depositCentavos, message: b.message, expiresAt: b.quoteExpiresAt } : null,
      payUrl: live ? b.linkUrl : null, businessName: s.businessName, email: s.email,
    };
  }

  // ---------- the admin side ----------

  async list() {
    const items = await this.db.booking.findMany({ orderBy: { createdAt: "desc" }, take: 200, include: { event: { select: { name: true, status: true } } } }); // shortcut: the newest 200, add pages when there are more
    const booths = await this.db.booth.findMany({ select: { id: true, name: true }, orderBy: { name: "asc" } });
    return { items: items.map(({ token, linkIds: _l, linkUrl: _u, ...b }) => ({ ...b, link: b.erasedAt ? null : `${this.cfg.APP_ORIGIN}/book/${token}` })), booths, open: (await this.about()).open, formUrl: `${this.cfg.APP_ORIGIN}/book`, canPay: this.paymongo.enabled, canEmail: this.email.enabled };
  }

  private async get(id: string) {
    const b = await this.db.booking.findUnique({ where: { id } });
    if (!b || b.erasedAt) throw notFound("Booking");
    return b;
  }

  /** What already has this booth then: an event, or another quote that's still open. Call with the booth's row locked. */
  private async clash(tx: Prisma.TransactionClient, boothId: string, b: Booking) {
    const overlap = { startsAt: { lt: b.endsAt }, endsAt: { gt: b.startsAt } };
    const e = await tx.event.findFirst({ where: { booths: { some: { boothId } }, OR: [{ status: { in: ["DRAFT", "SCHEDULED", "ACTIVE"] }, ...overlap }, { status: "ACTIVE", kind: "SELF_SERVICE" }] }, select: { name: true } }); // a live location has no real end
    if (e) return `it's booked for ${e.name}`;
    const q = await tx.booking.findFirst({ where: { id: { not: b.id }, boothId, status: "QUOTED", quoteExpiresAt: { gt: new Date() }, ...overlap }, select: { eventName: true } });
    return q ? `it's held for another quote (${q.eventName})` : null;
  }
  private lock(tx: Prisma.TransactionClient, boothId: string) { return tx.$queryRaw`SELECT id FROM "Booth" WHERE id = ${boothId}::uuid FOR UPDATE`; }

  async quote(id: string, q: Quote, actor: string, ip?: string) {
    let b = await this.get(id);
    if (!this.paymongo.enabled) throw new ApiError(HttpStatus.SERVICE_UNAVAILABLE, "QR_NOT_CONFIGURED", "The deposit link needs the PayMongo key on the server");
    if (b.startsAt <= new Date()) throw conflict("TOO_LATE", "That date has passed");
    if (!(await this.db.booth.count({ where: { id: q.boothId, state: { not: "REVOKED" } } }))) throw notFound("Booth");
    const busy = await this.clash(this.db, q.boothId, b); // before touching the quote they already have
    if (busy) throw conflict("BOOTH_TAKEN", `That booth isn't free then: ${busy}`);
    b = await this.closeLink(b); // an older quote can't be paid from here on; if it just was, that's settled now
    if (b.status === "CONFIRMED") throw conflict("ALREADY_CONFIRMED", "The deposit is already paid");
    const quoteExpiresAt = new Date(Math.min(Date.now() + q.validDays * DAY, b.startsAt.getTime()));
    // first the booth, then the link: two quotes for one booth can't both get through
    await this.db.$transaction(async (tx) => {
      await this.lock(tx, q.boothId);
      if (!(await tx.booth.count({ where: { id: q.boothId, state: { not: "REVOKED" } } }))) throw notFound("Booth");
      const taken = await this.clash(tx, q.boothId, b);
      if (taken) throw conflict("BOOTH_TAKEN", `That booth isn't free then: ${taken}`);
      const { count } = await tx.booking.updateMany({ where: { id, updatedAt: b.updatedAt }, data: { status: "QUOTED", boothId: q.boothId, totalCentavos: q.totalCentavos, depositCentavos: q.depositCentavos, message: q.message ?? null, quotedAt: new Date(), quoteExpiresAt, linkUrl: null, remindedQuoteAt: null, eraseAfter: new Date(b.endsAt.getTime() + KEEP_CLOSED_DAYS * DAY) } });
      if (!count) throw conflict("CHANGED", "Someone else just changed this booking. Reload the page");
    });
    let link: { id: string; url: string };
    try { link = await this.paymongo.createLink(q.depositCentavos, `Booth deposit, ${b.startsAt.toISOString().slice(0, 10)}, ref ${id.slice(0, 8)}`); } catch (e) {
      await this.db.booking.updateMany({ where: { id, status: "QUOTED", linkUrl: null }, data: { status: b.status === "QUOTED" ? "REQUESTED" : b.status, boothId: b.boothId, totalCentavos: b.totalCentavos, depositCentavos: b.depositCentavos, message: b.message, quotedAt: b.quotedAt, quoteExpiresAt: b.quoteExpiresAt, remindedQuoteAt: b.remindedQuoteAt, eraseAfter: b.eraseAfter } }); // nothing was sent; let the booth go
      throw e;
    }
    b = await this.db.booking.update({ where: { id }, data: { linkIds: { push: link.id }, linkUrl: link.url } });
    await this.audit.record({ actor, action: "booking.quote", entityType: "booking", entityId: id, ip, metadata: { boothId: q.boothId, total: q.totalCentavos, deposit: q.depositCentavos, until: quoteExpiresAt.toISOString() } });
    const emailed = await this.mail(b, `quote-${link.id}`, "Your photo booth quote", [
      `Your event: ${b.eventName}, ${when(b.startsAt, b.timeZone)}.`, `Price: ${money(q.totalCentavos)}. Deposit to book it: ${money(q.depositCentavos)}.`, ...(q.message ? [q.message] : []),
      `We're holding the booth for you until ${when(quoteExpiresAt, b.timeZone)}. Pay the deposit on your booking page:`,
    ].join("\n\n"));
    return { emailed };
  }

  async decline(id: string, message: string | null, actor: string, ip?: string) {
    const b = await this.closeLink(await this.get(id));
    if (b.status === "CONFIRMED") throw conflict("ALREADY_CONFIRMED", "The deposit is already paid. Change or delete the event instead, and refund the deposit in PayMongo");
    if (b.status === "DECLINED") throw conflict("ALREADY_DECLINED", "It's already declined");
    await this.db.booking.update({ where: { id }, data: { status: "DECLINED", linkUrl: null, eraseAfter: new Date(Date.now() + KEEP_CLOSED_DAYS * DAY) } });
    await this.audit.record({ actor, action: "booking.decline", entityType: "booking", entityId: id, ip });
    const unclosed = !!b.attention && !this.paymongo.enabled;
    return { emailed: await this.mail(b, "decline", "About your booking request", ["Sorry, we can't take this booking.", ...(unclosed ? ["Please don't use the earlier deposit link; reply to this email if you already paid."] : []), ...(message ? [message] : [])].join("\n\n"), false) };
  }

  async handled(id: string, actor: string, ip?: string) {
    await this.db.booking.update({ where: { id }, data: { attention: null } });
    await this.audit.record({ actor, action: "booking.handled", entityType: "booking", entityId: id, ip });
    return { ok: true };
  }

  // ---------- deposits ----------

  /** Stops the current link, then looks once more whether it was paid. */
  private async closeLink(b: Booking) {
    if (b.status !== "QUOTED" || !b.linkIds.length) return b;
    if (!this.paymongo.enabled) return this.db.booking.update({ where: { id: b.id }, data: { attention: "PayMongo is off on this server, so the deposit link couldn't be closed or checked. Look in PayMongo whether it was paid." } });
    await this.paymongo.archiveLink(b.linkIds.at(-1)!);
    await this.settle(b);
    return this.db.booking.findUniqueOrThrow({ where: { id: b.id } });
  }

  private async checkPayments() {
    const now = new Date();
    // shortcut: PayMongo is asked about every open quote each round, use its webhook if there are ever hundreds
    for (const b of await this.db.booking.findMany({ where: { OR: [{ status: "QUOTED" }, { linkIds: { isEmpty: false }, updatedAt: { gt: new Date(now.getTime() - LINK_WATCH_MS) } }] } })) {
      try {
        if (b.status === "QUOTED" && b.quoteExpiresAt! <= now) {
          const after = await this.closeLink(b);
          if (after.status !== "QUOTED") continue;
          await this.db.booking.updateMany({ where: { id: b.id, status: "QUOTED", quoteExpiresAt: { lte: now } }, data: { status: "EXPIRED", linkUrl: null, eraseAfter: new Date(now.getTime() + KEEP_CLOSED_DAYS * DAY) } });
          await this.audit.record({ actor: "system", action: "booking.expire", entityType: "booking", entityId: b.id });
        } else if (this.paymongo.enabled) await this.settle(b);
      } catch (e) { this.log.warn(`checking a deposit failed: ${(e as Error).message}`); } // PayMongo down: next round
    }
  }

  /** Coalesces concurrent page polls for the same booking into one PayMongo check. */
  private settleOnce(b: Booking) {
    let p = this.settling.get(b.id);
    if (!p) {
      p = this.settle(b).finally(() => { this.settling.delete(b.id); });
      this.settling.set(b.id, p);
    }
    return p;
  }

  /** The one place a deposit counts. Paid for the quote as it stands: the event is made. Anything else: a person looks at it. */
  private async settle(b: Booking) {
    const paid = await Promise.all(b.linkIds.map((l) => this.paymongo.linkPaid(l)));
    if (!paid.some((p, i) => p > (b.linkPaid[i] ?? 0))) return; // nothing new
    const done = await this.db.$transaction(async (tx) => {
      if (b.boothId) await this.lock(tx, b.boothId);
      await tx.$queryRaw`SELECT id FROM "Booking" WHERE id = ${b.id}::uuid FOR UPDATE`;
      const now = await tx.booking.findUniqueOrThrow({ where: { id: b.id } });
      const fresh = paid.map((p, i) => p > (now.linkPaid[i] ?? 0)), last = b.linkIds.length - 1;
      if (!fresh.includes(true)) return null; // the page and the sweep at the same moment
      const linkPaid = now.linkIds.map((_, i) => Math.max(paid[i] ?? 0, now.linkPaid[i] ?? 0)); // one refunded since stays counted: it was seen
      const amount = paid.reduce((a, p, i) => a + (fresh[i] ? p : 0), 0);
      const got = { linkPaid, depositPaidAt: now.depositPaidAt ?? new Date() };
      const odd = (c: number) => `${money(c)} was paid, but not for an open quote. Refund it in PayMongo, or sort it out with them.`;
      // for the current quote, in full, and still wanted (one that ran out while they were paying is). Older links don't matter.
      const right = (now.status === "QUOTED" || now.status === "EXPIRED") && now.linkIds.length === b.linkIds.length && fresh[last] && paid[last] === now.depositCentavos;
      if (!right || now.erasedAt) {
        const updated = await tx.booking.update({ where: { id: b.id }, data: { ...got, paidCentavos: linkPaid.reduce((a, c) => a + c, 0), attention: odd(amount) } });
        return { attention: true, eventId: null, amount, booking: updated };
      }
      const taken = await this.clash(tx, now.boothId!, now), other = amount - paid[last];
      const attention = taken ? `The deposit came in after the hold ended and the booth is gone: ${taken}. Book another booth on the event, or refund it in PayMongo.` : other ? odd(other) : now.attention;
      const e = await tx.event.create({ data: {
        name: now.eventName!, organizerName: now.name, contactPhone: now.phone, contactEmail: now.email, venueName: now.venueName, venueAddress: now.venueAddress, startsAt: now.startsAt, endsAt: now.endsAt, timeZone: now.timeZone, status: "SCHEDULED",
        config: { create: {} }, packages: { create: { name: "Standard", standard: true } }, ...(taken ? {} : { booths: { create: { boothId: now.boothId! } } }),
      } });
      const updated = await tx.booking.update({ where: { id: b.id }, data: { ...got, paidCentavos: paid[last], depositPaidAt: new Date(), attention, status: "CONFIRMED", eventId: e.id, linkUrl: null, eraseAfter: new Date(now.endsAt.getTime() + KEEP_BOOKED_DAYS * DAY) } });
      return { attention: !!attention, eventId: e.id, amount, booking: updated };
    });
    if (!done) return;
    const fresh = done.booking;
    await this.audit.record({ actor: "paymongo", action: "booking.deposit", entityType: "booking", entityId: b.id, metadata: { amount: done.amount, eventId: done.eventId } });
    await this.alerts.notify(`booking-paid:${b.id}:${paid.join("-")}`, "BOOKINGS", `${done.attention ? "🟠 A booking deposit needs you" : "✅ Booked, deposit paid"}: ${when(fresh.startsAt, fresh.timeZone)}.\n${this.cfg.APP_ORIGIN}/${done.eventId ? `events/${done.eventId}` : "bookings"}`);
    if (done.eventId && !done.attention) await this.mail(fresh, "confirmed", "You're booked", `We got your deposit of ${money(fresh.depositCentavos!)}. See you at ${fresh.eventName}, ${when(fresh.startsAt, fresh.timeZone)}.\n\nLeft to pay: ${money(fresh.totalCentavos! - fresh.depositCentavos!)}.`);
  }

  // ---------- email ----------

  /** True when it was sent. The link to their page is always in it. */
  private async mail(b: Booking, kind: string, subject: string, body: string, link = true) { return (await this.post(b, kind, subject, body, link)) === "sent"; }
  private async post(b: Booking, kind: string, subject: string, body: string, link = true) {
    if (!b.email) return "refused";
    const s = await this.about();
    return this.email.send({ to: b.email, subject, replyTo: s.email, key: `${b.id}-${kind}`, text: `${body}${link ? `\n\n${this.cfg.APP_ORIGIN}/book/${b.token}` : ""}\n\n${s.businessName ?? ""}` });
  }

  /** Once each: a day before a quote runs out, and three days before the event. */
  private async remind() {
    if (!this.email.enabled) return;
    const now = Date.now();
    for (const b of await this.db.booking.findMany({ where: { status: "QUOTED", remindedQuoteAt: null, linkUrl: { not: null }, quoteExpiresAt: { gt: new Date(now), lt: new Date(now + DAY) }, quotedAt: { lt: new Date(now - DAY) } }, take: 20 })) {
      const r = await this.post(b, `remind-${b.linkIds.at(-1)}`, "Your quote ends soon", `We're holding the booth for ${b.eventName} until ${when(b.quoteExpiresAt!, b.timeZone)}. Pay the deposit of ${money(b.depositCentavos!)} to book it:`);
      if (r !== "later") await this.db.booking.update({ where: { id: b.id }, data: { remindedQuoteAt: new Date() } });
    }
    // the event's own time: it may have moved since
    for (const b of await this.db.booking.findMany({ where: { status: "CONFIRMED", erasedAt: null, remindedEventAt: null, depositPaidAt: { lt: new Date(now - DAY) }, event: { status: { in: ["DRAFT", "SCHEDULED"] }, startsAt: { gt: new Date(now), lt: new Date(now + 3 * DAY) } } }, include: { event: true }, take: 20 })) {
      const r = await this.post(b, "remind-event", "See you soon", `Your photo booth for ${b.event!.name} is coming up: ${when(b.event!.startsAt, b.event!.timeZone)}${b.event!.venueName ? `, ${b.event!.venueName}` : ""}.\n\nIf anything changed, reply to this email.`);
      if (r !== "later") await this.db.booking.update({ where: { id: b.id }, data: { remindedEventAt: new Date() } });
    }
  }

  // ---------- privacy ----------

  async export(id: string, actor: string, ip?: string) {
    const b = await this.get(id);
    await this.audit.record({ actor, action: "booking.export", entityType: "booking", entityId: id, ip });
    const { token: _t, linkIds: _l, ...mine } = b;
    return { booking: mine, event: b.eventId ? await this.db.event.findUnique({ where: { id: b.eventId }, select: { name: true, organizerName: true, contactPhone: true, contactEmail: true, venueName: true, venueAddress: true, startsAt: true, endsAt: true } }) : null };
  }

  async erase(id: string, actor: string, ip?: string) {
    let b = await this.get(id);
    if (b.status === "QUOTED") throw conflict("QUOTE_OPEN", "Decline it first: they can still pay for this quote");
    if (b.attention) throw conflict("NEEDS_ATTENTION", "Sort out their payment first: you may need to reach them");
    b = await this.wipe(b);
    await this.audit.record({ actor, action: "booking.erase", entityType: "booking", entityId: id, ip });
    return { erasedAt: b.erasedAt };
  }

  /** Their details, here and on their event. What stays: dates and money. Database backups lose them as those run out. */
  private async wipe(b: Booking) {
    const [r] = await this.db.$transaction([
      this.db.booking.update({ where: { id: b.id }, data: { name: null, email: null, phone: null, eventName: null, venueName: null, venueAddress: null, notes: null, message: null, linkUrl: null, erasedAt: new Date() } }),
      ...(b.eventId ? [this.db.event.updateMany({ where: { id: b.eventId }, data: { name: "Private event", organizerName: null, contactPhone: null, contactEmail: null, venueName: null, venueAddress: null } }), this.db.auditLog.updateMany({ where: { entityType: "event", entityId: b.eventId, action: "event.update" }, data: { metadata: Prisma.DbNull } })] : []), // old names in the log too
    ]);
    return r;
  }

  private async eraseOld() {
    const now = new Date();
    const old = await this.db.booking.findMany({ where: { erasedAt: null, eraseAfter: { lt: now }, attention: null, status: { not: "QUOTED" }, OR: [{ eventId: null }, { event: { endsAt: { lt: new Date(now.getTime() - KEEP_BOOKED_DAYS * DAY) } } }] }, take: 50 }); // the event may have moved to a later date
    for (const b of old) { await this.wipe(b); await this.audit.record({ actor: "system", action: "booking.erase", entityType: "booking", entityId: b.id }); }
  }
}
