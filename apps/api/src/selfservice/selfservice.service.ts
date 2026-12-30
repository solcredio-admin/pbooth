import { HttpStatus, Inject, Injectable } from "@nestjs/common";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import { PrismaService } from "../prisma.service.js";
import { AuditService } from "../audit/audit.service.js";
import { ApiError, notFound } from "../common/errors.js";
import { hashToken } from "../auth/tokens.js";
import { newEnrollmentCode, normalizeEnrollmentCode } from "../booths/codes.js";
import type { Prisma } from "../generated/prisma/client.js";
import type { AuthedAdmin } from "../common/request.js";
import type { EventScope } from "../events/events.service.js";
import { isTop } from "../auth/roles.js";
import { startOfDayIn } from "../events/tz.js";
import { STATION_READY_SECONDS } from "../booths/status.js";
import { CONFIG, type Config } from "../config.js";
import { extraPrintPrice, outOfPaper, paperForExtras } from "./paper.js";
import { gets, inOrder, offered, terms, type Terms } from "./packages.js";
import { offlineHash } from "./vouchers.js";
import { PaymongoService } from "./paymongo.service.js";

export const createVouchersSchema = z.object({
  kind: z.enum(["ONE_TIME", "UNLIMITED"]),
  count: z.number().int().min(1).max(200).default(1), // one-time codes per batch
  label: z.string().trim().max(60).transform((v) => v || null).nullish(),
  expiresAt: z.string().datetime().nullish(),
  packageId: z.string().uuid().nullish(), // what it buys; none: Standard
  boothId: z.string().uuid().nullish(), // only this booth takes them, also without internet
});

const voucherSelect = {
  id: true, kind: true, hint: true, label: true, batch: true, uses: true, expiresAt: true, voidedAt: true, createdAt: true,
  createdBy: { select: { username: true } }, booth: { select: { name: true } }, package: { select: { name: true } },
} as const;
// what an event sells
const withPackages = { packages: inOrder, config: { select: { printEnabled: true, printCopies: true, galleryEnabled: true } } } as const;

const LATE_MS = 60_000; // a QR payment may still settle this long after the QR ran out

/**
 * Self-service events: vouchers (made in the event's Vouchers tab, redeemed at its booth) and the
 * money they bring in. Vouchers only ever work on their own event.
 */
@Injectable()
export class SelfServiceService {
  constructor(private readonly db: PrismaService, private readonly audit: AuditService, private readonly paymongo: PaymongoService, @Inject(CONFIG) private readonly cfg: Config) {}

  /** The event, if this user may manage its vouchers (cashiers: only their assigned events). */
  private async event(eventId: string, scope?: EventScope) {
    const e = await this.db.event.findFirst({
      where: { id: eventId, ...(scope?.cashierId ? { cashiers: { some: { adminId: scope.cashierId } } } : {}) },
    });
    if (!e) throw notFound("Event");
    if (e.kind !== "SELF_SERVICE") throw new ApiError(HttpStatus.CONFLICT, "NOT_SELF_SERVICE", "Vouchers are for self-service events");
    return e;
  }

  async listVouchers(eventId: string, scope?: EventScope) {
    await this.event(eventId, scope);
    const items = await this.db.voucher.findMany({ where: { eventId }, select: voucherSelect, orderBy: { createdAt: "desc" }, take: 500 });
    const booths = await this.db.booth.findMany({ where: { events: { some: { eventId } } }, select: { id: true, name: true }, orderBy: { name: "asc" } });
    return { items, booths };
  }

  /**
   * Makes codes and returns them in plain text exactly once (only hashes are stored). One-time
   * codes are sold at the cashier; unlimited codes are the owner's free sessions.
   */
  async createVouchers(eventId: string, body: z.infer<typeof createVouchersSchema>, by: AuthedAdmin, scope?: EventScope, ip?: string) {
    const e = await this.event(eventId, scope);
    const pkg = await this.db.package.findFirst({ where: { eventId, ...(body.packageId ? { id: body.packageId, active: true } : { standard: true }) } });
    if (!pkg) throw new ApiError(HttpStatus.BAD_REQUEST, "UNKNOWN_PACKAGE", "That package isn't sold at this event");
    const sold = terms(pkg, { ...e, config: await this.db.eventConfig.findUnique({ where: { eventId } }) });
    if (body.kind === "UNLIMITED" && !isTop(by.role)) {
      throw new ApiError(HttpStatus.FORBIDDEN, "FORBIDDEN", "Only the owner makes unlimited (free session) codes");
    }
    if (body.boothId && body.kind !== "ONE_TIME") throw new ApiError(HttpStatus.BAD_REQUEST, "ONE_TIME_ONLY", "Only one-time codes can be made for one booth");
    if (body.boothId && !(await this.db.eventBooth.findFirst({ where: { eventId, boothId: body.boothId } }))) throw new ApiError(HttpStatus.BAD_REQUEST, "BOOTH_NOT_BOOKED", "That booth isn't booked on this event");
    const count = body.kind === "UNLIMITED" ? 1 : body.count;
    const batch = body.kind === "ONE_TIME" ? randomUUID().slice(0, 8) : null;
    const codes = new Set<string>();
    while (codes.size < count) codes.add(newEnrollmentCode());
    const rows = await Promise.all([...codes].map(async (code) => ({
      eventId, kind: body.kind, codeHash: hashToken(normalizeEnrollmentCode(code)), hint: code.slice(-4),
      label: body.label ?? (body.kind === "UNLIMITED" ? "Owner" : null), batch, createdById: by.id,
      expiresAt: body.expiresAt ? new Date(body.expiresAt) : null,
      packageId: pkg.id, boothId: body.boothId ?? null, offlineHash: body.boothId ? await offlineHash(code, body.boothId, eventId) : null,
    })));
    await this.db.voucher.createMany({ data: rows });
    await this.audit.record({ actor: `admin:${by.id}`, action: "voucher.create", entityType: "event", entityId: eventId, ip, metadata: { kind: body.kind, count, batch, package: pkg.name, ...(body.boothId ? { boothId: body.boothId } : {}) } });
    return { kind: body.kind, batch, label: rows[0].label, expiresAt: body.expiresAt ?? null, package: { name: sold.name, priceCentavos: sold.priceCentavos, prints: sold.prints }, codes: [...codes] };
  }

  async voidVoucher(eventId: string, voucherId: string, by: AuthedAdmin, scope?: EventScope, ip?: string) {
    await this.event(eventId, scope);
    const { count } = await this.db.voucher.updateMany({ where: { id: voucherId, eventId, voidedAt: null }, data: { voidedAt: new Date() } });
    if (!count) throw notFound("Voucher");
    await this.audit.record({ actor: `admin:${by.id}`, action: "voucher.void", entityType: "voucher", entityId: voucherId, ip });
    return { voided: true };
  }

  /** Paid, voucher and free sessions, revenue, and the venue's share. */
  async revenue(eventId: string, scope?: EventScope) {
    const e = await this.event(eventId, scope);
    // midnight today on the venue's clock, as an exact instant (works for zones ahead of or behind UTC)
    const startOfDay = startOfDayIn(e.timeZone);
    const sum = async (since?: Date) => {
      const rows = await this.db.payment.groupBy({
        by: ["method"], where: { eventId, status: "PAID", ...(since ? { paidAt: { gte: since } } : {}) },
        _count: { _all: true }, _sum: { amountCentavos: true },
      });
      const extras = await this.db.payment.count({ where: { eventId, status: "PAID", printSessionId: { not: null }, ...(since ? { paidAt: { gte: since } } : {}) } }); // money, but not sessions; always by QR
      const byMethod = Object.fromEntries(rows.map((r) => [r.method, { sessions: r._count._all - (r.method === "QR" ? extras : 0), amountCentavos: r._sum.amountCentavos ?? 0 }]));
      const amountCentavos = rows.reduce((a, r) => a + (r._sum.amountCentavos ?? 0), 0);
      const sessions = rows.reduce((a, r) => a + r._count._all, 0) - extras;
      const complimentary = await this.db.payment.count({ where: { eventId, status: "PAID", amountCentavos: 0, ...(since ? { paidAt: { gte: since } } : {}) } });
      return { sessions, complimentary, extraPrints: extras, amountCentavos, byMethod };
    };
    const [all, today, packages, vouchersLeft] = await Promise.all([
      sum(), sum(startOfDay),
      this.db.payment.groupBy({ by: ["packageName"], where: { eventId, status: "PAID", printSessionId: null, method: { not: "FREE" } }, _count: { _all: true }, _sum: { amountCentavos: true } }),
      this.db.voucher.count({ where: { eventId, kind: "ONE_TIME", uses: 0, voidedAt: null, OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] } }),
    ]);
    const share = (c: number) => (e.partnerSharePercent ? Math.round((c * e.partnerSharePercent) / 100) : 0);
    return {
      currency: e.currency, priceCentavos: e.priceCentavos, qrEnabled: this.paymongo.enabled,
      all: { ...all, partnerShareCentavos: share(all.amountCentavos) },
      today: { ...today, partnerShareCentavos: share(today.amountCentavos) },
      partner: e.partnerName || e.partnerSharePercent ? { name: e.partnerName, percent: e.partnerSharePercent ?? 0 } : null,
      byPackage: packages.map((p) => ({ name: p.packageName, sessions: p._count._all, amountCentavos: p._sum.amountCentavos ?? 0 })).sort((a, b) => b.amountCentavos - a.amountCentavos), // name null: from before packages
      unusedOneTimeVouchers: vouchersLeft,
    };
  }

  /**
   * At the booth: a guest's voucher unlocks one session on this booth's live self-service event.
   * Returns a payment id the kiosk sends when the session starts. One-time codes can be used once
   * (checked atomically); unlimited codes are free and recorded with amount 0.
   */
  async redeem(boothId: string, code: string, ip?: string) {
    const live = await this.db.eventBooth.findFirst({ where: { boothId, event: { status: "ACTIVE" } }, include: { event: { include: withPackages } } });
    if (!live) throw new ApiError(HttpStatus.CONFLICT, "NO_LIVE_EVENT", "This booth isn't serving a live event");
    const e = live.event;
    if (e.kind !== "SELF_SERVICE" || e.freeSessions) throw new ApiError(HttpStatus.CONFLICT, "NO_PAYMENT_NEEDED", "This booth doesn't need a voucher");
    if (!e.acceptVouchers) throw new ApiError(HttpStatus.CONFLICT, "VOUCHERS_OFF", "This booth doesn't take vouchers");
    const v = await this.db.voucher.findUnique({ where: { codeHash: hashToken(normalizeEnrollmentCode(code)) } });
    const bad = () => new ApiError(HttpStatus.BAD_REQUEST, "INVALID_VOUCHER", "That code isn't valid here, or it's already been used");
    if (!v || v.eventId !== e.id || (v.boothId && v.boothId !== boothId) || v.voidedAt || (v.expiresAt && v.expiresAt <= new Date())) {
      await this.audit.record({ actor: `booth:${boothId}`, action: "voucher.redeem.failed", entityType: "event", entityId: e.id, ip });
      throw bad();
    }
    // what it was sold for, also when that isn't sold any more
    const bought = this.boughtWith(e, v.packageId);
    if (await outOfPaper(this.db, boothId, e.id, bought.prints)) throw new ApiError(HttpStatus.CONFLICT, "OUT_OF_PAPER", "This booth is out of paper");
    // together: a code that's used always has its payment, which a booth that missed this answer looks for (claimOffline)
    const p = await this.db.$transaction(async (tx) => {
      if (v.kind === "ONE_TIME") {
        const { count } = await tx.voucher.updateMany({ where: { id: v.id, uses: 0, voidedAt: null }, data: { uses: 1 } });
        if (!count) throw bad(); // someone used it a moment ago
      } else {
        await tx.voucher.update({ where: { id: v.id }, data: { uses: { increment: 1 } } });
      }
      return tx.payment.create({
        data: {
          eventId: e.id, boothId, reference: newEnrollmentCode(), method: "VOUCHER", status: "PAID", voucherId: v.id, currency: e.currency, paidAt: new Date(), ...this.sale(bought),
          amountCentavos: v.kind === "ONE_TIME" && !v.complimentary ? bought.priceCentavos : 0, // sold at the counter; unlimited and replacement codes are complimentary
        },
      });
    });
    await this.audit.record({ actor: `booth:${boothId}`, action: "voucher.redeem", entityType: "voucher", entityId: v.id, ip, metadata: { paymentId: p.id } });
    return { paymentId: p.id, reference: p.reference, complimentary: p.amountCentavos === 0, package: gets(bought) };
  }

  /** The package a voucher is for (none: Standard, as every voucher was before packages). */
  private boughtWith(e: Prisma.EventGetPayload<{ include: typeof withPackages }>, packageId: string | null) {
    return terms(e.packages.find((p) => (packageId ? p.id === packageId : p.standard))!, e);
  }

  /** Kept with the payment: changing or removing the package later doesn't change this sale. */
  private sale(t: Terms) { return { packageId: t.id, packageName: t.name, prints: t.prints, digital: t.digital }; }

  /**
   * When a session starts on a self-service event: paid events need a paid, unused payment for
   * this event; free-session events record a FREE entry so reports count them.
   */
  async claimForSession(eventId: string, boothId: string, sessionId: string, at: Date, paymentId?: string, voucherCode?: string, ip?: string): Promise<{ digital: boolean }> {
    const e = await this.db.event.findUniqueOrThrow({ where: { id: eventId }, include: withPackages });
    if (e.kind !== "SELF_SERVICE") return { digital: true };
    if (e.freeSessions) {
      // skipDuplicates: the server may have died after this and before the session was saved; the kiosk sends it again
      await this.db.payment.createMany({ data: { eventId, boothId, sessionId, reference: newEnrollmentCode(), method: "FREE", status: "PAID", amountCentavos: 0, currency: e.currency, paidAt: new Date() }, skipDuplicates: true });
      return { digital: true };
    }
    const required = () => new ApiError(HttpStatus.PAYMENT_REQUIRED, "PAYMENT_REQUIRED", "This session hasn't been paid for");
    if (!paymentId && voucherCode) paymentId = await this.claimOffline(e, boothId, sessionId, voucherCode, at, ip);
    if (!paymentId) throw required();
    const { count } = await this.db.payment.updateMany({ where: { id: paymentId, eventId, status: "PAID", printSessionId: null, OR: [{ sessionId: null }, { sessionId }] }, data: { sessionId } }); // or: a retry
    if (!count) throw required();
    return { digital: (await this.db.payment.findUniqueOrThrow({ where: { id: paymentId }, select: { digital: true } })).digital !== false };
  }

  /**
   * A code the booth took without internet, arriving with its session. The guest has been served, so one that
   * was voided or ran out meanwhile still counts; one that was already used doesn't.
   */
  private async claimOffline(e: Prisma.EventGetPayload<{ include: typeof withPackages }>, boothId: string, sessionId: string, code: string, at: Date, ip?: string) {
    const v = await this.db.voucher.findUnique({ where: { codeHash: hashToken(normalizeEnrollmentCode(code)) } });
    if (!v || v.eventId !== e.id || v.boothId !== boothId || v.kind !== "ONE_TIME" || !v.offlineHash) {
      await this.audit.record({ actor: `booth:${boothId}`, action: "voucher.redeem.failed", entityType: "event", entityId: e.id, ip, metadata: { offline: true } });
      return;
    }
    const bought = this.boughtWith(e, v.packageId);
    const p = await this.db.$transaction(async (tx) => {
      const { count } = await tx.voucher.updateMany({ where: { id: v.id, uses: 0 }, data: { uses: 1 } });
      if (!count) return null;
      return tx.payment.create({ data: { eventId: e.id, boothId, sessionId, reference: newEnrollmentCode(), method: "VOUCHER", status: "PAID", voucherId: v.id, currency: e.currency, paidAt: at, ...this.sale(bought), amountCentavos: v.complimentary ? 0 : bought.priceCentavos } });
    });
    if (p) {
      await this.audit.record({ actor: `booth:${boothId}`, action: "voucher.redeem", entityType: "voucher", entityId: v.id, ip, metadata: { paymentId: p.id, offline: true } });
      return p.id;
    }
    // used here already: the booth redeemed it but never got the answer, or this is the same session again
    const existing = (await this.db.payment.findFirst({ where: { voucherId: v.id, boothId, status: "PAID", OR: [{ sessionId: null }, { sessionId }] }, select: { id: true } }))?.id;
    if (!existing) await this.audit.record({ actor: `booth:${boothId}`, action: "voucher.redeem.failed", entityType: "event", entityId: e.id, ip, metadata: { offline: true } });
    return existing;
  }

  // ---------- QR payments (PayMongo) ----------

  /** At the booth: a QR for one package of its live self-service event, for exactly its price. */
  async startQr(boothId: string, packageId?: string, ip?: string) {
    const live = await this.db.eventBooth.findFirst({ where: { boothId, event: { status: "ACTIVE" } }, include: { event: { include: withPackages } } });
    if (!live) throw new ApiError(HttpStatus.CONFLICT, "NO_LIVE_EVENT", "This booth isn't serving a live event");
    const e = live.event;
    if (e.kind !== "SELF_SERVICE" || e.freeSessions) throw new ApiError(HttpStatus.CONFLICT, "NO_PAYMENT_NEEDED", "This booth doesn't need a payment");
    if (!e.acceptQr) throw new ApiError(HttpStatus.CONFLICT, "QR_OFF", "This booth doesn't take QR payment");
    if (!this.paymongo.enabled) throw new ApiError(HttpStatus.SERVICE_UNAVAILABLE, "QR_NOT_CONFIGURED", "QR payment isn't set up on the server");
    const sells = offered(e);
    const bought = packageId ? sells.find((p) => p.id === packageId) : sells[0]; // none: a kiosk page from before packages
    if (!bought) throw new ApiError(HttpStatus.CONFLICT, "PACKAGE_OFF", "That isn't sold here any more");
    if (await outOfPaper(this.db, boothId, e.id, bought.prints)) throw new ApiError(HttpStatus.CONFLICT, "OUT_OF_PAPER", "This booth is out of paper");
    return { ...(await this.newQr(boothId, e, bought.priceCentavos, { bought }, ip)), package: gets(bought) };
  }

  /** On the done screen: a QR for one more print of the session that just ended. It prints by itself once it's paid (confirm). */
  async startExtraPrint(boothId: string, sessionId: string, ip?: string) {
    const live = await this.db.eventBooth.findFirst({ where: { boothId, event: { status: "ACTIVE" } }, include: { event: { include: { config: true } } } });
    const price = live && extraPrintPrice(live.event, this.paymongo.enabled);
    if (!live || !price) throw new ApiError(HttpStatus.CONFLICT, "EXTRA_PRINTS_OFF", "This booth doesn't sell extra prints");
    // everything a print needs is there before anyone pays for it
    if (!(await this.design(this.db, { boothId, eventId: live.eventId, sessionId }))) throw new ApiError(HttpStatus.CONFLICT, "PHOTO_UNKNOWN", "The photo hasn't arrived yet; retry shortly");
    if (!(await paperForExtras(this.db, boothId, live.eventId))) throw new ApiError(HttpStatus.CONFLICT, "OUT_OF_PAPER", "This booth is low on paper");
    const ready = await this.db.station.count({ where: { enabled: true, ready: true, lastPollAt: { gt: new Date(Date.now() - STATION_READY_SECONDS * 1000) }, booths: { some: { boothId } } } });
    if (!ready) throw new ApiError(HttpStatus.CONFLICT, "NO_STATION_READY", "No printer is ready right now");
    return this.newQr(boothId, live.event, price, { printSessionId: sessionId }, ip);
  }

  private design(db: Prisma.TransactionClient, at: { boothId: string; eventId: string; sessionId: string }) {
    return db.photo.findFirst({ where: { ...at, kind: "DESIGN", status: { in: ["UPLOADED", "PROCESSING", "PROCESSED"] } }, orderBy: { createdAt: "desc" }, select: { id: true } });
  }

  private async newQr(boothId: string, e: { id: string; name: string; currency: string }, amountCentavos: number, { bought, printSessionId }: { bought?: Terms; printSessionId?: string }, ip?: string) {
    const qr = await this.paymongo.createQr(amountCentavos, `pbooth · ${e.name}${printSessionId ? " · extra print" : ` · ${bought!.name}`}`.slice(0, 200));
    const p = await this.db.payment.create({
      data: { eventId: e.id, boothId, printSessionId, ...(bought ? this.sale(bought) : {}), reference: newEnrollmentCode(), method: "QR", status: "PENDING", amountCentavos, currency: e.currency, provider: "paymongo", providerRef: qr.intentId, expiresAt: qr.expiresAt },
    });
    await this.audit.record({ actor: `booth:${boothId}`, action: "payment.qr.create", entityType: "payment", entityId: p.id, ip, metadata: { amount: amountCentavos, ...(printSessionId ? { extraPrintOf: printSessionId } : {}) } });
    return { paymentId: p.id, reference: p.reference, qr: qr.qr, expiresAt: qr.expiresAt, amountCentavos, currency: e.currency };
  }

  /** At the booth: is this booth's QR payment paid yet? (checks with PayMongo while pending) */
  async qrStatus(boothId: string, paymentId: string) {
    const p = await this.db.payment.findFirst({ where: { id: paymentId, boothId, method: "QR" } });
    if (!p) throw notFound("Payment");
    const status = await this.confirm(p);
    // the booth stops waiting at once; the payment itself stays open a little longer (confirm)
    return { status: status === "PENDING" && p.expiresAt && p.expiresAt < new Date() ? "EXPIRED" : status };
  }

  /** PayMongo's webhook: only a hint to re-check that intent with PayMongo; the body is never trusted. */
  async webhook(body: unknown) {
    const d = (body as { data?: { attributes?: { type?: string; data?: { id?: string; attributes?: { payment_intent_id?: string } } } } })?.data?.attributes;
    const intentId = d?.data?.attributes?.payment_intent_id ?? (d?.data?.id?.startsWith("pi_") ? d.data.id : undefined);
    if (!intentId) return { received: true };
    const p = await this.db.payment.findUnique({ where: { providerRef: intentId } });
    if (p) await this.confirm(p).catch(() => undefined); // PayMongo retries webhooks; the booth's polling also confirms
    return { received: true };
  }

  /** QR payments nobody is polling any more (the guest left): settle them, so late payers are noticed. */
  async settleStale() {
    const now = Date.now();
    const stale = await this.db.payment.findMany({
      where: { method: "QR", status: "PENDING", expiresAt: { lt: new Date(now - LATE_MS), gt: new Date(now - 86_400_000) } }, take: 20, orderBy: { createdAt: "asc" },
    });
    for (const p of stale) await this.confirm(p).catch(() => undefined); // PayMongo down: next time
  }

  /**
   * The one place a QR payment becomes PAID: PayMongo says succeeded, for exactly our amount.
   * A payment can settle just after its QR ran out, so it stays PENDING for LATE_MS more, and even an
   * EXPIRED one is checked again when PayMongo reports it. No session starts, so it's flagged for a refund.
   * An extra print goes into the line together with its payment, so it's printed once, whatever happens to the booth.
   * Found out too late (the guest is long gone), it isn't printed but flagged for a refund.
   */
  private async confirm(p: { id: string; eventId: string; boothId: string | null; printSessionId: string | null; status: string; providerRef: string | null; amountCentavos: number; currency: string; expiresAt: Date | null }) {
    if ((p.status !== "PENDING" && p.status !== "EXPIRED") || !p.providerRef) return p.status;
    const open = { id: p.id, status: { in: ["PENDING" as const, "EXPIRED" as const] } };
    const st = await this.paymongo.status(p.providerRef);
    if (st.status === "succeeded" && st.amount === p.amountCentavos && st.currency === p.currency) {
      await this.db.$transaction(async (tx) => {
        const { count } = await tx.payment.updateMany({ where: open, data: { status: "PAID", paidAt: new Date() } });
        if (!count || !p.printSessionId || !p.boothId || (p.expiresAt && p.expiresAt.getTime() < Date.now() - LATE_MS)) return;
        const photo = await this.design(tx, { boothId: p.boothId, eventId: p.eventId, sessionId: p.printSessionId });
        if (photo) await tx.printJob.create({ data: { id: p.id, boothId: p.boothId, eventId: p.eventId, photoId: photo.id, copies: 1, expiresAt: new Date(Date.now() + this.cfg.PRINT_WAIT_MINUTES * 60_000) } });
      });
      await this.audit.record({ actor: "paymongo", action: "payment.paid", entityType: "payment", entityId: p.id, metadata: { amount: st.amount } });
      return "PAID";
    }
    if (st.status === "succeeded") {
      // paid, but not the amount we asked for: never unlock a session; flag it for the owner
      await this.db.payment.updateMany({ where: open, data: { status: "FAILED" } });
      await this.audit.record({ actor: "paymongo", action: "payment.amount_mismatch", entityType: "payment", entityId: p.id, metadata: { expected: p.amountCentavos, got: st.amount, currency: st.currency } });
      return "FAILED";
    }
    if (p.status === "EXPIRED") return "EXPIRED";
    if (p.expiresAt && p.expiresAt.getTime() < Date.now() - LATE_MS) {
      await this.db.payment.updateMany({ where: { id: p.id, status: "PENDING" }, data: { status: "EXPIRED" } });
      return "EXPIRED";
    }
    return "PENDING";
  }
}
