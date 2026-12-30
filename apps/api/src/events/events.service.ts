import { HttpStatus, Injectable } from "@nestjs/common";
import { PrismaService } from "../prisma.service.js";
import { AuditService, changes } from "../audit/audit.service.js";
import { ApiError, notFound } from "../common/errors.js";
import { EventStatus, Prisma } from "../generated/prisma/client.js";
import type { CreateEvent, ListEvents, UpdateEvent } from "./events.schemas.js";
import { allowedTransitions, TRANSITIONS, type Transition } from "./transitions.js";
import { eventWindow, utcToWallTime } from "./tz.js";
import { BoothsService } from "../booths/booths.service.js";
import { inOrder, terms, type PackageInput } from "../selfservice/packages.js";
import { PhotosService } from "../photos/photos.service.js";

const withConfig = { config: true, frames: { select: { id: true, layout: true, shots: true, width: true, height: true } }, packages: inOrder, cashiers: { select: { admin: { select: { id: true, username: true } } } }, kioskAdmins: { select: { admin: { select: { id: true, username: true } } } }, partners: { select: { admin: { select: { id: true, username: true } } } } } as const;

/** Cashiers and kiosk admins see only the events assigned to them; everyone else sees all. */
export type EventScope = { cashierId?: string; kioskId?: string };
const scoped = (s?: EventScope): Prisma.EventWhereInput => (s?.cashierId ? { cashiers: { some: { adminId: s.cashierId } } } : s?.kioskId ? { kioskAdmins: { some: { adminId: s.kioskId } } } : {});
type EventRow = Prisma.EventGetPayload<{ include: typeof withConfig }>;

// What the web app receives: exact instants plus the same times on the venue's clock.
export function toDto(e: EventRow) {
  const start = utcToWallTime(e.startsAt, e.timeZone);
  const end = utcToWallTime(e.endsAt, e.timeZone);
  const { eventId: _e, id: _i, createdAt: _c, updatedAt: _u, ...config } = e.config ?? ({} as NonNullable<EventRow["config"]>);
  return {
    id: e.id, name: e.name, organizerName: e.organizerName, contactPhone: e.contactPhone, contactEmail: e.contactEmail, venueName: e.venueName, venueAddress: e.venueAddress,
    status: e.status, timeZone: e.timeZone, startsAt: e.startsAt, endsAt: e.endsAt,
    kind: e.kind, priceCentavos: e.priceCentavos, extraPrintCentavos: e.extraPrintCentavos, currency: e.currency, freeSessions: e.freeSessions, acceptVouchers: e.acceptVouchers, acceptQr: e.acceptQr, alertFrom: e.alertFrom, alertTo: e.alertTo,
    partnerName: e.partnerName, partnerSharePercent: e.partnerSharePercent,
    cashiers: e.cashiers.map((c) => c.admin),
    kioskAdmins: e.kioskAdmins.map((c) => c.admin),
    partners: e.partners.map((c) => c.admin),
    local: { date: start.date, startTime: start.time, endTime: end.time },
    activatedAt: e.activatedAt, completedAt: e.completedAt, createdAt: e.createdAt, updatedAt: e.updatedAt,
    config: e.config ? config : null,
    frames: e.frames,
    packages: e.packages.map((p) => ({ ...terms(p, e), prints: p.prints ?? e.config?.printCopies ?? 1, digital: p.digital, standard: p.standard, active: p.active })), // as set, also while printing or the gallery is off: the editor saves these back,
    actions: allowedTransitions(e.status),
  };
}

@Injectable()
export class EventsService {
  constructor(private readonly db: PrismaService, private readonly audit: AuditService, private readonly booths: BoothsService, private readonly photos: PhotosService) {}

  async list(q: ListEvents, scope?: EventScope) {
    const where: Prisma.EventWhereInput = {
      ...scoped(scope),
      ...(q.status ? { status: q.status } : q.hideArchived ? { status: { not: "ARCHIVED" } } : {}),
      ...(q.q ? { OR: ["name", "organizerName", "venueName"].map((f) => ({ [f]: { contains: q.q, mode: "insensitive" } })) } : {}),
    };
    const [items, total] = await this.db.$transaction([
      this.db.event.findMany({ where, include: { ...withConfig, config: { omit: { logo: true } } }, orderBy: { startsAt: q.order }, skip: (q.page - 1) * q.pageSize, take: q.pageSize }),
      this.db.event.count({ where }),
    ]);
    return { items: items.map((e) => toDto({ ...e, config: e.config && { ...e.config, logo: null } })), page: q.page, pageSize: q.pageSize, total };
  }

  async summary(scope?: EventScope) {
    const groups = await this.db.event.groupBy({ by: ["status"], where: scoped(scope), _count: { _all: true } });
    const byStatus = Object.fromEntries(Object.values(EventStatus).map((s) => [s, 0])) as Record<EventStatus, number>;
    for (const g of groups) byStatus[g.status] = g._count._all;
    return { total: Object.values(byStatus).reduce((a, b) => a + b, 0), byStatus };
  }

  async get(id: string, scope?: EventScope) {
    const e = await this.db.event.findFirst({ where: { id, ...scoped(scope) }, include: withConfig });
    if (!e) throw notFound("Event"); // a cashier's unassigned event looks like it doesn't exist
    return toDto(e);
  }

  async create(body: CreateEvent, actor: string, ip?: string) {
    const { date, startTime, endTime, timeZone, config, ...rest } = body;
    const e = await this.db.event.create({
      data: { ...rest, timeZone, ...eventWindow(date, startTime, endTime, timeZone), config: { create: config ?? {} }, packages: { create: { name: "Standard", standard: true } } },
      include: withConfig,
    });
    await this.audit.record({ actor, action: "event.create", entityType: "event", entityId: e.id, ip });
    return toDto(e);
  }

  async update(id: string, body: UpdateEvent, actor: string, ip?: string) {
    const current = await this.db.event.findUnique({ where: { id }, include: { config: true } });
    if (!current) throw notFound("Event");
    if (current.status === EventStatus.ARCHIVED) {
      throw new ApiError(HttpStatus.CONFLICT, "EVENT_ARCHIVED", "Archived events can't be edited");
    }
    if ((body.acceptVouchers ?? current.acceptVouchers) === false && (body.acceptQr ?? current.acceptQr) === false) {
      throw new ApiError(HttpStatus.BAD_REQUEST, "VALIDATION_ERROR", "Allow vouchers, QR payment or both");
    }
    // The type decides when photos are deleted and whether sales are listed: changing it later could wipe both.
    if (body.kind && body.kind !== current.kind && ((await this.db.session.count({ where: { eventId: id } })) || (await this.db.payment.count({ where: { eventId: id } })))) {
      throw new ApiError(HttpStatus.CONFLICT, "EVENT_HAS_SESSIONS", "The event type can't change once guests have used it. Make a new event instead");
    }
    const { date, startTime, endTime, timeZone, config, ...rest } = body;
    const times = date && startTime && endTime && timeZone ? { timeZone, ...eventWindow(date, startTime, endTime, timeZone) } : {};
    const e = await this.db.event.update({
      where: { id },
      data: { ...rest, ...times, ...(config ? { config: { upsert: { create: config, update: config } } } : {}) },
      include: withConfig,
    });
    await this.audit.record({ actor, action: "event.update", entityType: "event", entityId: id, ip, metadata: { changes: changes(current as unknown as Record<string, unknown>, { ...rest, ...times, ...(config ? { config } : {}) }) } as Prisma.InputJsonValue });
    if (e.status === EventStatus.ACTIVE) await this.booths.pushForEvent(id); // live guest settings changed
    return toDto(e);
  }

  async transition(id: string, t: Transition, actor: string, ip?: string) {
    const { from, to } = TRANSITIONS[t];
    if (t === "activate") {
      // A booth can only serve one live event at a time.
      const assigned = await this.db.eventBooth.findMany({ where: { eventId: id }, select: { boothId: true } });
      await this.booths.assertFree(assigned.map((a) => a.boothId), id);
    }
    const stamp = t === "activate" ? { activatedAt: new Date(), completedAt: null } : t === "complete" ? { completedAt: new Date() } : {};
    // Conditional update: only succeeds if the status is still one we may move from,
    // so two clicks (or two tabs) can't both apply.
    const { count } = await this.db.event.updateMany({ where: { id, status: { in: [...from] } }, data: { status: to, ...stamp } });
    if (count === 0) {
      const e = await this.db.event.findUnique({ where: { id }, select: { status: true } });
      if (!e) throw notFound("Event");
      throw new ApiError(HttpStatus.CONFLICT, "INVALID_TRANSITION", `Can't ${t} an event that is ${e.status.toLowerCase()}`);
    }
    await this.audit.record({ actor, action: `event.${t}`, entityType: "event", entityId: id, ip });
    await this.booths.pushForEvent(id); // their status and config just changed
    return this.get(id);
  }

  /**
   * Deletes a draft or scheduled event and everything under it: photo files in storage first (if
   * any), then the event row (config, sessions, photos, galleries and booth bookings cascade).
   * The caller must type the event's exact name.
   */
  async remove(id: string, confirmName: string, actor: string, ip?: string) {
    const e = await this.db.event.findUnique({ where: { id }, select: { name: true, status: true, booths: { select: { boothId: true } } } });
    if (!e) throw notFound("Event");
    if (confirmName.trim() !== e.name.trim()) throw new ApiError(HttpStatus.BAD_REQUEST, "CONFIRM_MISMATCH", "Type the event's name exactly to delete it");
    // Only events that never ran (a wrong draft, a cancelled booking). Events that happened stay on
    // record; retention still removes their photos.
    if (e.status !== EventStatus.DRAFT && e.status !== EventStatus.SCHEDULED) {
      throw new ApiError(HttpStatus.CONFLICT, "EVENT_HAPPENED", "Only draft or scheduled events can be deleted. Events that have run are kept for your records");
    }
    // Files first: if storage fails, nothing is deleted and the admin can retry.
    const { deleted } = await this.photos.deletePhotos({ eventId: id }, actor, "event deleted");
    const client = await this.db.booking.count({ where: { eventId: id } }); // a client's own details: once the event is gone, erasing them couldn't find these any more
    await this.db.$transaction([
      this.db.event.delete({ where: { id } }),
      ...(client ? [this.db.auditLog.updateMany({ where: { entityType: "event", entityId: id, action: "event.update" }, data: { metadata: Prisma.DbNull } })] : []),
    ]);
    await this.audit.record({ actor, action: "event.delete", entityType: "event", entityId: id, ip, metadata: { ...(client ? {} : { name: e.name }), photos: deleted } });
    this.booths.push(e.booths.map((b) => b.boothId)); // their next/live event changed
    return { deleted: true };
  }

  /** Which cashier accounts manage this event (replaces the list). Only CASHIER users count. */
  async setCashiers(id: string, adminIds: string[], actor: string, ip?: string) {
    await this.get(id);
    const valid = await this.db.admin.findMany({ where: { id: { in: adminIds }, role: "CASHIER" }, select: { id: true } });
    await this.db.$transaction([
      this.db.eventCashier.deleteMany({ where: { eventId: id } }),
      this.db.eventCashier.createMany({ data: valid.map((a) => ({ eventId: id, adminId: a.id })) }),
    ]);
    await this.audit.record({ actor, action: "event.cashiers", entityType: "event", entityId: id, ip, metadata: { adminIds: valid.map((a) => a.id) } });
    return this.get(id);
  }

  /** What this event sells, as a whole list in order. A package someone already bought, or holds a voucher for, can only be turned off. */
  async setPackages(id: string, list: PackageInput[], actor: string, ip?: string) {
    const e = await this.db.event.findUnique({ where: { id }, include: { packages: inOrder, config: { select: { printEnabled: true, printCopies: true, galleryEnabled: true } } } });
    if (!e) throw notFound("Event");
    if (e.kind !== "SELF_SERVICE") throw new ApiError(HttpStatus.CONFLICT, "NOT_SELF_SERVICE", "Packages are for self-service events");
    if (e.status === EventStatus.ARCHIVED) throw new ApiError(HttpStatus.CONFLICT, "EVENT_ARCHIVED", "Archived events can't be edited");
    const bad = (message: string) => new ApiError(HttpStatus.BAD_REQUEST, "VALIDATION_ERROR", message);
    const now = new Map(e.packages.map((p) => [p.id, p])), standard = e.packages.find((p) => p.standard)!, keep = new Set(list.flatMap((p) => p.id ?? []));
    if (keep.size !== list.filter((p) => p.id).length || [...keep].some((x) => !now.has(x))) throw bad("That list isn't this event's; reload the page");
    if (!keep.has(standard.id)) throw bad("The Standard package can be turned off, not removed");
    if (new Set(list.map((p) => p.name.toLowerCase())).size !== list.length) throw bad("Give each package its own name");
    if (list.some((p) => p.id !== standard.id && !p.prints && !p.digital)) throw bad("A package needs prints, digital photos or both");
    if (!list.some((p) => p.active)) throw bad("Keep at least one package on");
    const gone = e.packages.filter((p) => !keep.has(p.id));
    const used = gone.length ? await this.db.voucher.count({ where: { packageId: { in: gone.map((p) => p.id) } } }) + await this.db.payment.count({ where: { packageId: { in: gone.map((p) => p.id) } } }) : 0;
    if (used) throw new ApiError(HttpStatus.CONFLICT, "PACKAGE_USED", "A package with sales or vouchers can't be removed. Turn it off instead");
    await this.db.$transaction([
      this.db.package.deleteMany({ where: { id: { in: gone.map((p) => p.id) } } }),
      ...list.map(({ id: pid, ...p }, position) => {
        const data = { ...p, position, ...(pid === standard.id ? { priceCentavos: null, prints: null } : {}) };
        return pid ? this.db.package.update({ where: { id: pid }, data }) : this.db.package.create({ data: { ...data, eventId: id } });
      }),
    ]);
    const after = await this.get(id);
    const brief = (p: { name: string; priceCentavos: number; prints: number; digital: boolean; active: boolean }) => `${p.name}: ${p.priceCentavos / 100}, ${p.prints} prints${p.digital ? ", digital" : ""}${p.active ? "" : " (off)"}`;
    await this.audit.record({ actor, action: "event.packages", entityType: "event", entityId: id, ip, metadata: { from: e.packages.map((p) => brief({ ...terms(p, e), active: p.active })), to: after.packages.map(brief) } });
    if (e.status === EventStatus.ACTIVE) await this.booths.pushForEvent(id);
    return after;
  }

  /** Which venue owners see this location's numbers (replaces the list). Only PARTNER users count. */
  async setPartners(id: string, adminIds: string[], actor: string, ip?: string) {
    await this.get(id);
    const valid = await this.db.admin.findMany({ where: { id: { in: adminIds }, role: "PARTNER" }, select: { id: true } });
    await this.db.$transaction([
      this.db.eventPartner.deleteMany({ where: { eventId: id } }),
      this.db.eventPartner.createMany({ data: valid.map((a) => ({ eventId: id, adminId: a.id })) }),
    ]);
    await this.audit.record({ actor, action: "event.partners", entityType: "event", entityId: id, ip, metadata: { adminIds: valid.map((a) => a.id) } });
    return this.get(id);
  }

  /** Which kiosk admins may open this event's kiosks (replaces the list). Only KIOSK users count. */
  async setKioskAdmins(id: string, adminIds: string[], actor: string, ip?: string) {
    await this.get(id);
    const valid = await this.db.admin.findMany({ where: { id: { in: adminIds }, role: "KIOSK" }, select: { id: true } });
    await this.db.$transaction([
      this.db.eventKiosk.deleteMany({ where: { eventId: id } }),
      this.db.eventKiosk.createMany({ data: valid.map((a) => ({ eventId: id, adminId: a.id })) }),
    ]);
    await this.audit.record({ actor, action: "event.kioskAdmins", entityType: "event", entityId: id, ip, metadata: { adminIds: valid.map((a) => a.id) } });
    return this.get(id);
  }
}
