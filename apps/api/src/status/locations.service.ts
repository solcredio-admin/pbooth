import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from "@nestjs/common";
import { isOnline, paperLow } from "../booths/status.js";
import { CONFIG, type Config } from "../config.js";
import { utcToWallTime, wallTimeToUtc } from "../events/tz.js";
import { PrismaService } from "../prisma.service.js";
import { boothStates, isOpenNow, stateSelect } from "./states.js";

const LIVE = { kind: "SELF_SERVICE", status: "ACTIVE" } as const;

/** The self-service locations side by side, and the uptime history behind them. */
@Injectable()
export class LocationsService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger("Locations");
  private timer?: NodeJS.Timeout;
  private busy = false;
  private last = 0;
  constructor(private readonly db: PrismaService, @Inject(CONFIG) private readonly cfg: Config) {}

  onModuleInit() {
    this.timer = setInterval(() => void this.tick(), this.cfg.ALERT_SWEEP_SECONDS * 1000);
    this.timer.unref();
  }
  onModuleDestroy() { clearInterval(this.timer); }

  private async tick() {
    if (this.busy) return;
    this.busy = true;
    try {
      const now = Date.now(), seconds = Math.round((now - this.last) / 1000);
      // Just started: every booth looks silent until it checks in, and that's the server's gap, not theirs.
      if (this.last) await this.record(new Date(now), seconds);
      this.last = now;
    } catch (e) {
      this.last = 0; // start over, as after a restart: kiosks couldn't check in either while the database was away
      this.log.warn(`recording uptime failed: ${(e as Error).message}`);
    } finally { this.busy = false; }
  }

  /** Adds the time since the last look to today's count: up while the guest screen is connected, within the location's hours. */
  private async record(now: Date, seconds: number) {
    for (const e of await this.db.event.findMany({ where: LIVE, select: stateSelect })) {
      if (!isOpenNow(e, now)) continue;
      const booths = e.booths.map((b) => b.booth).filter((b) => b.kiosk?.lastSeenAt && !b.paused); // not set up yet, or stopped on purpose: neither up nor down
      if (!booths.length) continue;
      const openSeconds = booths.length * seconds, upSeconds = booths.filter((b) => isOnline(b.kiosk!.lastSeenAt, this.cfg.BOOTH_OFFLINE_AFTER_SECONDS, now)).length * seconds;
      const key = { eventId: e.id, day: utcToWallTime(now, e.timeZone).date };
      await this.db.locationDay.upsert({ where: { eventId_day: key }, create: { ...key, openSeconds, upSeconds }, update: { openSeconds: { increment: openSeconds }, upSeconds: { increment: upSeconds } } });
    }
  }

  /** Sales less refunds on the venue's own clock: today, and the last 7 days. */
  private async sales(e: { id: string; timeZone: string }, now: Date) {
    const today = utcToWallTime(now, e.timeZone).date;
    const weekDay = new Date(Date.parse(`${today}T00:00:00Z`) - 6 * 86_400_000).toISOString().slice(0, 10);
    const weekFrom = wallTimeToUtc(weekDay, "00:00", e.timeZone);
    const sold = async (from: Date) => {
      const where = { eventId: e.id, status: "PAID" as const, paidAt: { gte: from } };
      const [s, sessions] = await Promise.all([this.db.payment.aggregate({ where, _sum: { amountCentavos: true } }), this.db.payment.count({ where: { ...where, printSessionId: null } })]); // extra prints are money, not sessions
      return { sessions, netCentavos: s._sum.amountCentavos ?? 0 };
    };
    const [day, week] = await Promise.all([sold(wallTimeToUtc(today, "00:00", e.timeZone)), sold(weekFrom)]);
    return { weekDay, weekFrom, today: day, week };
  }

  async mine(partnerId: string) {
    const events = await this.db.event.findMany({ where: { ...LIVE, partners: { some: { adminId: partnerId } } }, orderBy: { name: "asc" }, select: { ...stateSelect, currency: true, partnerSharePercent: true } });
    return { items: await Promise.all(events.map(async (e) => {
      const [booths, { today, week }] = await Promise.all([boothStates(this.db, e, this.cfg.BOOTH_OFFLINE_AFTER_SECONDS), this.sales(e, new Date())]);
      const sharePercent = e.partnerSharePercent ?? 0;
      const withShare = (s: typeof today) => ({ ...s, shareCentavos: Math.round((s.netCentavos * sharePercent) / 100) });
      return { id: e.id, name: e.name, currency: e.currency, sharePercent, booths, today: withShare(today), week: withShare(week) };
    })) };
  }

  async list() {
    const now = new Date();
    const events = await this.db.event.findMany({ where: LIVE, orderBy: { name: "asc" }, select: { ...stateSelect, currency: true } });
    return { items: await Promise.all(events.map(async (e) => {
      const { weekDay, weekFrom: week, today: day, week: days7 } = await this.sales(e, now);
      const [booths, prints, sessions, openRefunds, up, stations] = await Promise.all([
        boothStates(this.db, e, this.cfg.BOOTH_OFFLINE_AFTER_SECONDS),
        this.db.printJob.count({ where: { eventId: e.id, status: { in: ["FAILED", "EXPIRED"] }, createdAt: { gte: week } } }),
        this.db.refundRequest.count({ where: { eventId: e.id, reason: "SESSION_FAILED", createdAt: { gte: week } } }),
        this.db.refundRequest.count({ where: { eventId: e.id, status: { in: ["OPEN", "PROCESSING"] } } }),
        this.db.locationDay.aggregate({ where: { eventId: e.id, day: { gte: weekDay } }, _sum: { openSeconds: true, upSeconds: true } }),
        this.db.station.findMany({ where: { enabled: true, booths: { some: { booth: { events: { some: { eventId: e.id } } } } } }, orderBy: { name: "asc" }, select: { id: true, name: true, sheetsLeft: true, sheetsPerPack: true } }),
      ]);
      return {
        id: e.id, name: e.name, currency: e.currency, booths, today: day, week: days7, failures: { prints, sessions }, openRefunds,
        // rounded down: 100 means it never dropped out
        uptimePercent: up._sum.openSeconds ? Math.floor((1000 * up._sum.upSeconds!) / up._sum.openSeconds) / 10 : null,
        paper: stations.map((s) => ({ id: s.id, name: s.name, sheetsLeft: s.sheetsLeft, low: paperLow(s) })),
      };
    })) };
  }
}
