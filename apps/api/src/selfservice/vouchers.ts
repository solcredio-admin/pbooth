import { createHash, pbkdf2 } from "node:crypto";
import { promisify } from "node:util";
import { normalizeEnrollmentCode } from "../booths/codes.js";
import type { PrismaService } from "../prisma.service.js";
import { gets, terms } from "./packages.js";

// Codes made for one booth also work there without internet: the kiosk's config carries these hashes.
// They're slow and salted on purpose: a kiosk's config must not be enough to find a working code.
// The kiosk computes the same in apps/web/src/lib/kiosk/voucher.ts.
const ITERATIONS = 100_000;
const derive = promisify(pbkdf2);
export const offlineHash = async (code: string, boothId: string, eventId: string) =>
  (await derive(normalizeEnrollmentCode(code), `${boothId}:${eventId}`, ITERATIONS, 32, "sha256")).toString("hex");

/**
 * The unused codes this booth can take offline, with a short fingerprint so its kiosk notices changes.
 * shortcut: the newest 500 only, raise it if one booth ever has more unused codes than that.
 */
export async function offlineVouchers(db: PrismaService, boothId: string, eventId: string) {
  const list = await db.voucher.findMany({
    where: { boothId, eventId, kind: "ONE_TIME", uses: 0, voidedAt: null, offlineHash: { not: null }, OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] },
    orderBy: [{ createdAt: "desc" }, { id: "asc" }], take: 500, select: { offlineHash: true, expiresAt: true, packageId: true },
  });
  const e = list.length ? await db.event.findUniqueOrThrow({ where: { id: eventId }, select: { priceCentavos: true, config: true, packages: true } }) : null;
  const what = new Map(e?.packages.flatMap((p) => { const g = gets(terms(p, e)); return [[p.id, g] as const, ...(p.standard ? [[null, g] as const] : [])]; }));
  const items = list.map((v) => ({ hash: v.offlineHash!, expiresAt: v.expiresAt, package: what.get(v.packageId) }));
  return { items, tag: items.length ? `.${createHash("sha256").update(JSON.stringify(items)).digest("hex").slice(0, 8)}` : "" };
}
