import { createHash, randomUUID } from "node:crypto";
import sharp from "sharp";
import { afterAll, describe, expect, it } from "vitest";
import { call, login, newEvent } from "./helpers.js";
import { PhotosService } from "../src/photos/photos.service.js";
import { PrismaService } from "../src/prisma.service.js";
import type { Config } from "../src/config.js";

// The parts no request reaches: the hourly clean-up, and what happens when processing goes wrong.
// The real service on the real database; only the bucket is a stand-in.
const url = process.env.TEST_DATABASE_URL;
const IP = "10.0.90.1";
const DAY = 86_400_000;

describe.skipIf(!url)("photo retention and processing", { timeout: 30_000 }, () => {
  const cfg = { DATABASE_URL: url } as Config;
  const db = new PrismaService(cfg);
  afterAll(() => db.$disconnect());
  const service = (storage: object = {}) => {
    const deleted: string[] = [];
    const s = { enabled: true, delete: async (keys: string[]) => { deleted.push(...keys); }, put: async () => undefined, ...storage };
    return { deleted, photos: new PhotosService(db, s as never, { record: async () => undefined } as never, cfg) };
  };
  let admin: Promise<string> | undefined;
  const event = async (kind: "MANAGED" | "SELF_SERVICE", endedDaysAgo: number) => {
    const cookie = await (admin ??= login(IP));
    const { body } = await call("/events", { method: "POST", ip: IP, cookie, body: { ...newEvent, name: `Keep ${randomUUID()}`, kind, config: { galleryRetentionDays: 30 } } });
    await db.event.update({ where: { id: body.id }, data: { endsAt: new Date(Date.now() - endedDaysAgo * DAY) } });
    await db.gallery.create({ data: { eventId: body.id, scope: "EVENT", token: randomUUID() } });
    return body.id as string;
  };
  const photo = async (eventId: string, daysOld: number, status: "PROCESSED" | "PROCESSING" = "PROCESSED", sha256 = "0") => {
    const id = randomUUID(), sessionId = randomUUID();
    await db.session.create({ data: { id: sessionId, eventId, startedAt: new Date() } });
    await db.photo.create({ data: { id, sessionId, eventId, boothId: randomUUID(), kind: "DESIGN", status, contentType: "image/jpeg", sizeBytes: 1, sha256, key: `${id}.jpg`, createdAt: new Date(Date.now() - daysOld * DAY), uploadedAt: new Date(), attempts: status === "PROCESSING" ? 1 : 0 } });
    return id;
  };
  const row = (id: string) => db.photo.findUniqueOrThrow({ where: { id } });
  const process = (p: PhotosService, id: string) => (p as unknown as { process(id: string): Promise<void> }).process(id);

  it("a dated event loses its photos and gallery once its days after the end are over, not before", async () => {
    const over = await event("MANAGED", 31), recent = await event("MANAGED", 29);
    const gone = await photo(over, 1), kept = await photo(recent, 60);
    const { photos, deleted } = service();
    await photos.applyRetention();
    expect((await row(gone)).status).toBe("DELETED");
    expect(deleted).toContain(`${gone}.jpg`);
    expect((await row(kept)).status).toBe("PROCESSED");
    expect(deleted).not.toContain(`${kept}.jpg`);
    expect((await db.gallery.findFirstOrThrow({ where: { eventId: over } })).enabled).toBe(false);
    expect((await db.gallery.findFirstOrThrow({ where: { eventId: recent } })).enabled).toBe(true);
  });

  it("a self-service event goes by each photo's own age, whatever its end date, and its gallery stays open", async () => {
    const cafe = await event("SELF_SERVICE", 300);
    const old = await photo(cafe, 31), fresh = await photo(cafe, 29);
    await service().photos.applyRetention();
    expect((await row(old)).status).toBe("DELETED");
    expect((await row(fresh)).status).toBe("PROCESSED");
    expect((await db.gallery.findFirstOrThrow({ where: { eventId: cafe } })).enabled).toBe(true);
  });

  it("storage down: the photo waits longer after each try, and fails only after the sixth", async () => {
    const id = await photo(await event("MANAGED", 0), 0, "PROCESSING");
    const { photos } = service({ get: async () => { throw new Error("storage is down"); } });
    await process(photos, id);
    let p = await row(id);
    expect(p.status).toBe("UPLOADED");
    expect(p.uploadedAt!.getTime() - Date.now()).toBeGreaterThan(50_000); // not again at once
    for (const [attempts, status] of [[5, "UPLOADED"], [6, "FAILED"]] as const) {
      await db.photo.update({ where: { id }, data: { status: "PROCESSING", attempts } });
      await process(photos, id);
      p = await row(id);
      expect(p.status).toBe(status);
    }
  });

  it("a photo deleted while it's being processed stays deleted, with the files just made", async () => {
    const file = await sharp({ create: { width: 60, height: 40, channels: 3, background: "#123456" } }).jpeg().toBuffer();
    const id = await photo(await event("MANAGED", 0), 0, "PROCESSING", createHash("sha256").update(file).digest("hex"));
    const { photos, deleted } = service({ get: async () => file, put: async () => { await db.photo.update({ where: { id }, data: { status: "DELETED" } }); } });
    await process(photos, id);
    expect(await row(id)).toMatchObject({ status: "DELETED", thumbKey: null, previewKey: null });
    expect(deleted.sort()).toEqual([`${id}-preview.jpg`, `${id}-thumb.jpg`]);
  });

  it("a photo that finishes processing while it's being deleted leaves no files behind", async () => {
    const id = await photo(await event("MANAGED", 0), 0, "PROCESSING");
    const files = new Set([`${id}.jpg`]);
    const { photos } = service({ delete: async (keys: string[]) => {
      keys.forEach((k) => files.delete(k));
      if (keys.includes(`${id}.jpg`)) { // processing ends just after the original is gone
        files.add(`${id}-thumb.jpg`).add(`${id}-preview.jpg`);
        await db.photo.update({ where: { id }, data: { status: "PROCESSED", thumbKey: `${id}-thumb.jpg`, previewKey: `${id}-preview.jpg` } });
      }
    } });
    await photos.deletePhotos({ id }, "admin:test", "test");
    expect((await row(id)).status).toBe("DELETED");
    expect([...files]).toEqual([]);
  });
});
