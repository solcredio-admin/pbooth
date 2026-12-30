import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from "@nestjs/common";
import { notFound } from "../common/errors.js";
import { utcToWallTime, wallTimeToUtc } from "../events/tz.js";
import { PrismaService } from "../prisma.service.js";
import { pdf } from "./pdf.js";

const nextMonth = (m: string) => { const [y, mo] = m.split("-").map(Number); return new Date(Date.UTC(y, mo, 1)).toISOString().slice(0, 7); };
const monthOf = (at: Date, tz: string) => utcToWallTime(at, tz).date.slice(0, 7);

const ofPartner = (adminId?: string) => (adminId ? { event: { partners: { some: { adminId } } } } : {});

/** Monthly statements for the venues: written once when a month is over, then never changed. */
@Injectable()
export class StatementsService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger("Statements");
  private timer?: NodeJS.Timeout;
  private closing?: Promise<void>;
  constructor(private readonly db: PrismaService) {}

  onModuleInit() {
    this.timer = setInterval(() => void this.close().catch((e: Error) => this.log.warn(`closing months failed: ${e.message}`)), 3600_000);
    this.timer.unref();
  }
  onModuleDestroy() { clearInterval(this.timer); }

  /** One at a time: two overlapping runs could each count the same late sale. */
  private close() { return (this.closing ??= this.closeMonths().finally(() => { this.closing = undefined; })); }

  /**
   * Each statement is everything up to the end of its month, less what earlier statements already said. So a sale
   * or refund that turns up after its month closed, or a refund that bounced back, lands in the next one by itself.
   * shortcut: a late refund is shared at the percent of the month it lands in, keep the percent per payment if shares change often.
   */
  private async closeMonths() {
    for (const e of await this.db.event.findMany({ where: { kind: "SELF_SERVICE", payments: { some: { paidAt: { not: null } } } }, select: { id: true, name: true, timeZone: true, currency: true, partnerName: true, partnerSharePercent: true } })) {
      const now = monthOf(new Date(), e.timeZone);
      const where = { eventId: e.id };
      const last = (await this.db.statement.findFirst({ where, orderBy: { month: "desc" }, select: { month: true } }))?.month;
      const first = (await this.db.payment.findFirstOrThrow({ where: { ...where, paidAt: { not: null } }, orderBy: { paidAt: "asc" }, select: { paidAt: true } })).paidAt!;
      for (let month = last ? nextMonth(last) : monthOf(first, e.timeZone); month < now; month = nextMonth(month)) {
        const end = wallTimeToUtc(`${nextMonth(month)}-01`, "00:00", e.timeZone);
        const total = { _count: { _all: true }, _sum: { amountCentavos: true } } as const;
        const extra = { printSessionId: { not: null } };
        const soldTo = { ...where, status: { in: ["PAID" as const, "REFUNDED" as const] }, paidAt: { lt: end } };
        const backBy = { ...where, status: "REFUNDED" as const, paidAt: { lt: end }, refundRequests: { some: { status: { in: ["REFUNDED" as const, "PROCESSING" as const] }, resolvedAt: { lt: end } } } };
        const [sold, back, said, extraSold, extraBack] = await Promise.all([
          this.db.payment.aggregate({ where: soldTo, ...total }),
          this.db.payment.aggregate({ where: backBy, ...total }),
          this.db.statement.aggregate({ where: { ...where, month: { lt: month } }, _sum: { sessions: true, refunded: true, extraPrints: true, grossCentavos: true, refundsCentavos: true } }),
          this.db.payment.count({ where: { ...soldTo, ...extra } }), this.db.payment.count({ where: { ...backBy, ...extra } }),
        ]);
        const sessions = sold._count._all - extraSold - (said._sum.sessions ?? 0), refunded = back._count._all - extraBack - (said._sum.refunded ?? 0);
        const extraPrints = extraSold - extraBack - (said._sum.extraPrints ?? 0);
        const grossCentavos = (sold._sum.amountCentavos ?? 0) - (said._sum.grossCentavos ?? 0), refundsCentavos = (back._sum.amountCentavos ?? 0) - (said._sum.refundsCentavos ?? 0);
        if (!sessions && !refunded && !grossCentavos && !refundsCentavos) continue; // nothing happened
        const sharePercent = e.partnerSharePercent ?? 0;
        await this.db.statement.createMany({
          data: { ...where, month, location: e.name, partnerName: e.partnerName, sharePercent, currency: e.currency, sessions, refunded, extraPrints, grossCentavos, refundsCentavos, shareCentavos: Math.round(((grossCentavos - refundsCentavos) * sharePercent) / 100) },
          skipDuplicates: true, // someone else closed it a moment ago
        });
      }
    }
  }

  async list(partnerId?: string) {
    await this.close(); // a month that ended minutes ago is already here
    // shortcut: the newest 500, add pages when there are more
    return { items: await this.db.statement.findMany({ where: ofPartner(partnerId), orderBy: [{ month: "desc" }, { location: "asc" }], take: 500 }) };
  }

  async pdf(id: string, partnerId?: string) {
    const s = await this.db.statement.findFirst({ where: { id, ...ofPartner(partnerId) }, include: { event: { select: { timeZone: true } } } });
    if (!s) throw notFound("Statement");
    const money = (c: number) => `${s.currency} ${(c / 100).toLocaleString("en-US", { minimumFractionDigits: 2 })}`;
    const month = new Intl.DateTimeFormat("en-US", { month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(`${s.month}-01T00:00:00Z`));
    return {
      name: `statement-${s.month}-${s.location.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "location"}`,
      file: pdf({
        title: `Statement for ${month}`, subtitle: [s.location, ...(s.partnerName ? [`For ${s.partnerName}`] : [])],
        rows: [
          ["Sessions, less refunded", String(s.sessions - s.refunded)], ["Sessions refunded", String(s.refunded)], ...(s.extraPrints ? [["Extra prints, less refunded", String(s.extraPrints)] as [string, string]] : []), ["Gross sales", money(s.grossCentavos)], ["Refunds", money(s.refundsCentavos)],
          ["Net sales", money(s.grossCentavos - s.refundsCentavos)], ...(s.sharePercent ? [[`Venue share (${s.sharePercent}% of net)`, money(s.shareCentavos)] as [string, string]] : []),
        ],
        notes: [
          "This statement is final. A refund or sale recorded after the month closed is in the next one.",
          ...(s.refundsCentavos < 0 || s.refunded < 0 ? ["A negative refund amount adjusts for a refund that bounced back after an earlier statement closed."] : []),
          `Closed ${utcToWallTime(s.createdAt, s.event.timeZone).date}. Reference ${s.id.slice(0, 8)}.`,
        ],
      }),
    };
  }
}
