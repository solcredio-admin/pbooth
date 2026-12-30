import { outOfPaper } from "../selfservice/paper.js";
import { withinHours } from "../alerts/hours.js";
import { isOnline } from "../booths/status.js";
import { utcToWallTime } from "../events/tz.js";
import type { PrismaService } from "../prisma.service.js";

/** What boothStates needs to know about a location. */
export const stateSelect = {
  id: true, name: true, status: true, timeZone: true, alertFrom: true, alertTo: true,
  booths: { select: { booth: { select: { id: true, name: true, paused: true, kiosk: { select: { lastSeenAt: true, lastError: true } }, device: { select: { lastHeartbeatAt: true, lastError: true } } } } } },
} as const;
interface Location {
  id: string; timeZone: string; alertFrom: string | null; alertTo: string | null;
  booths: { booth: { id: string; name: string; paused: boolean; kiosk: { lastSeenAt: Date | null; lastError: string | null } | null; device: { lastHeartbeatAt: Date | null; lastError: string | null } | null } }[];
}

export const isOpenNow = (e: Pick<Location, "timeZone" | "alertFrom" | "alertTo">, now = new Date()) => withinHours(utcToWallTime(now, e.timeZone).time, e.alertFrom, e.alertTo);

/** Each booth of a location as its guests find it. */
export async function boothStates(db: PrismaService, e: Location, offlineAfterSeconds: number) {
  const inHours = isOpenNow(e);
  const printing = new Set((await db.alert.findMany({ where: { clearedAt: null, key: { in: e.booths.map((b) => `print:${b.booth.id}`) } }, select: { key: true } })).map((a) => a.key));
  const noPaper = new Set((await Promise.all(e.booths.map(async ({ booth: b }) => ((await outOfPaper(db, b.id, e.id)) ? [b.id] : [])))).flat());
  const on = (at?: Date | null) => isOnline(at ?? null, offlineAfterSeconds);
  const state = (b: Location["booths"][number]["booth"]) => {
    if (!on(b.kiosk?.lastSeenAt)) return !inHours ? "CLOSED" : on(b.device?.lastHeartbeatAt) ? "PROBLEM" : "OFFLINE"; // guests need the screen
    if (b.device?.lastError || b.kiosk?.lastError || printing.has(`print:${b.id}`) || noPaper.has(b.id)) return "PROBLEM";
    return b.paused ? "PAUSED" : "WORKING";
  };
  return e.booths.map(({ booth: b }) => ({ id: b.id, name: b.name, state: state(b) })).sort((a, b) => a.name.localeCompare(b.name));
}
