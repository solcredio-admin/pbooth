import { paperLow } from "../booths/status.js";
import type { PrismaService } from "../prisma.service.js";
import { inOrder, offered } from "./packages.js";

/**
 * A paid session here includes a print that can't come: every station this booth uses counts its paper, and what's
 * left is spoken for by prints already in line. A station that doesn't count is trusted to have paper.
 * shortcut: two booths can sell a shared last sheet at the same moment (that print waits, then it's flagged for a refund);
 * reserve a sheet per payment if that happens often.
 * copies: for a package with that many prints. Without it: for everything the event sells, so nothing can be sold.
 */
export async function outOfPaper(db: PrismaService, boothId: string, eventId: string, copies?: number) {
  const e = await db.event.findUnique({ where: { id: eventId }, select: { kind: true, freeSessions: true, priceCentavos: true, packages: inOrder, config: { select: { printEnabled: true, printCopies: true, galleryEnabled: true } } } });
  if (e?.kind !== "SELF_SERVICE" || e.freeSessions || !e.config?.printEnabled) return false;
  const prints = offered(e).map((p) => p.prints);
  const c = copies ?? (prints.length ? Math.min(...prints, 5) : 0); // one guest's copies come out of one printer: a station's odd sheets are no use
  if (!c) return false; // digital only
  const stations = await db.station.findMany({ where: { enabled: true, booths: { some: { boothId } } }, select: { id: true, sheetsLeft: true } });
  const left = stations.map((s) => s.sheetsLeft).filter((n) => n !== null);
  if (!stations.length || left.length < stations.length) return false;
  const ids = stations.map((s) => s.id);
  const line = await db.printJob.aggregate({
    where: { OR: [
      { status: { in: ["CLAIMED", "PRINTING"] }, stationId: { in: ids } }, { status: "WAITING", targetStationId: { in: ids } },
      { status: "WAITING", targetStationId: null, booth: { stations: { some: { stationId: { in: ids } } } } },
    ] }, _sum: { copies: true },
  });
  return left.reduce((a, n) => a + n - (n % c), 0) - (line._sum.copies ?? 0) < c;
}

/** What one more print costs at this event, or null when it isn't offered at all. */
export const extraPrintPrice = (e: { kind: string; freeSessions: boolean; acceptQr: boolean; extraPrintCentavos: number | null; config: { printEnabled: boolean } | null }, qr: boolean) =>
  e.kind === "SELF_SERVICE" && !e.freeSessions && e.acceptQr && qr && e.config?.printEnabled ? e.extraPrintCentavos : null;

/** Extra prints leave the last sheets for guests who paid for a session: only while a station isn't low. */
export async function paperForExtras(db: PrismaService, boothId: string, eventId: string) {
  const stations = await db.station.findMany({ where: { enabled: true, booths: { some: { boothId } } }, select: { sheetsLeft: true, sheetsPerPack: true } });
  return stations.some((s) => !paperLow(s)) && !(await outOfPaper(db, boothId, eventId, 1));
}
