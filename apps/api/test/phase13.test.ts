import { randomUUID } from "node:crypto";
import pg from "pg";
import { describe, expect, it } from "vitest";
import { base, call, login, newEvent } from "./helpers.js";

const url = process.env.TEST_DATABASE_URL;

async function cafe(ip: string, extra: object = {}) {
  const cookie = await login(ip);
  const O = (path: string, init: Parameters<typeof call>[1] = {}) => call(path, { cookie, ip, ...init });
  const ev = (await O("/events", { method: "POST", body: { ...newEvent, name: `Café ${randomUUID().slice(0, 8)}`, kind: "SELF_SERVICE", partnerSharePercent: 20, ...extra } })).body;
  return { O, ev, cookie };
}

describe.skipIf(!url)("phase 13: support email, status page, statements", () => {
  it("the support email is checked, saved, cleared and audited", async () => {
    const { O } = await cafe("10.0.60.1");
    expect((await O("/settings", { method: "PUT", body: { supportEmail: "nope" } })).status).toBe(400);
    expect((await O("/settings", { method: "PUT", body: { supportEmail: " help@example.com " } })).body).toMatchObject({ supportEmail: "help@example.com" });
    expect((await O("/settings")).body).toMatchObject({ supportEmail: "help@example.com" });
    expect((await O("/audit?kind=system")).body.items[0]).toMatchObject({ action: "settings.update", metadata: { changes: { supportEmail: [null, "help@example.com"] } } });
    expect((await O("/settings", { method: "PUT", body: { supportEmail: "" } })).body).toMatchObject({ supportEmail: null });
  });

  it("anyone with the link sees whether the booth works, and nothing else", async () => {
    const ip = "10.0.60.2", { O, ev } = await cafe(ip);
    const status = async (id = ev.id) => call(`/status/${id}`, { ip });
    expect((await status()).body).toEqual({ name: ev.name, open: false, booths: [] });
    const booth = (await O("/booths", { method: "POST", body: { name: "By the door" } })).body;
    await O(`/events/${ev.id}/booths`, { method: "POST", body: { boothId: booth.id } });
    await O(`/events/${ev.id}/activate`, { method: "POST" });
    const state = async () => (await status()).body.booths;
    expect(await state()).toEqual([{ name: "By the door", state: "OFFLINE" }]);
    const { code } = (await O(`/booths/${booth.id}/kiosk-code`, { method: "POST" })).body;
    const kiosk = (await call("/kiosk/pair", { method: "POST", ip, body: { boothCode: booth.code, code } })).setCookie!.split(";")[0];
    const beat = (body: object) => call("/kiosk/heartbeat", { method: "POST", ip, cookie: kiosk, body });
    await beat({});
    expect(await state()).toEqual([{ name: "By the door", state: "WORKING" }]);
    await beat({ lastError: "Camera lost: secret detail" });
    expect(await state()).toEqual([{ name: "By the door", state: "PROBLEM" }]);
    const managed = (await O("/events", { method: "POST", body: newEvent })).body;
    expect((await status(managed.id)).status).toBe(404); // a client's private event is never shown
    expect((await status(randomUUID())).status).toBe(404);
  });

  it("a closed month never changes: later refunds, late sales and bounced refunds land in the next one", async () => {
    const { O, ev, cookie } = await cafe("10.0.60.3");
    const db = new pg.Client({ connectionString: url });
    await db.connect();
    try {
      const pay = async (paidAt: string, status = "PAID", amount = 15000) => {
        const id = randomUUID();
        await db.query(`INSERT INTO "Payment" (id, "eventId", reference, method, status, "amountCentavos", "paidAt") VALUES ($1,$2,$3,'VOUCHER',$4,$5,$6)`, [id, ev.id, id, status, amount, paidAt]);
        return id;
      };
      const refund = (id: string, at: string) => db.query(`INSERT INTO "RefundRequest" (id, "eventId", "paymentId", reason, status, "resolvedAt") VALUES ($1,$2,$3,'OTHER','REFUNDED',$4)`, [randomUUID(), ev.id, id, at]);
      const list = async () => ((await O("/statements")).body.items as Record<string, unknown>[]).filter((s) => s.eventId === ev.id).map((s) => [s.month, s.sessions, s.refunded, s.grossCentavos, s.refundsCentavos, s.shareCentavos]);

      await pay("2020-01-31T15:59:00Z"); // 23:59 in Manila: January
      const a = await pay("2020-01-31T16:01:00Z", "REFUNDED"); // February there, refunded in March
      await refund(a, "2020-03-05T00:00:00Z");
      await pay("2020-02-10T00:00:00Z", "EXPIRED");
      const first = [["2020-03", 0, 1, 0, 15000, -3000], ["2020-02", 1, 0, 15000, 0, 3000], ["2020-01", 1, 0, 15000, 0, 3000]];
      expect(await Promise.all([list(), list(), list()])).toEqual([first, first, first]); // opened by several people at once

      // after they closed: a sale that was offline, a new share, and March's refund bounces
      await pay("2020-01-15T00:00:00Z");
      await O(`/events/${ev.id}`, { method: "PATCH", body: { partnerSharePercent: 50 } });
      await db.query(`UPDATE "Payment" SET status = 'PAID' WHERE id = $1`, [a]);
      const [open, ...closed] = await list();
      expect(closed).toEqual(first);
      expect(open).toEqual(["2020-04", 1, -1, 15000, -15000, 15000]);
      expect(await list()).toHaveLength(4); // nothing new: no empty months

      const id = (await O("/statements")).body.items.find((s: { eventId: string }) => s.eventId === ev.id).id;
      const file = await fetch(`${base}/statements/${id}/pdf`, { headers: { cookie, "x-forwarded-for": "10.0.60.3" } });
      expect(file.headers.get("content-type")).toBe("application/pdf");
      expect(file.headers.get("content-disposition")).toMatch(/filename="statement-2020-04-cafe-[0-9a-f]+\.pdf"/);
      const text = Buffer.from(await file.arrayBuffer()).toString("latin1");
      expect(text).toContain("(Statement for April 2020) Tj");
      expect(text).toContain("(PHP 150.00) Tj");
      expect(text).toContain("(2) Tj"); // sessions as in the sales CSV: refunded ones don't count
    } finally { await db.end(); }
  });

  it("locations side by side: today and the week, failures, refunds, paper, and uptime that counts only open hours", async () => {
    const ip = "10.0.60.4", { O, ev } = await cafe(ip);
    const mine = async () => ((await O("/locations")).body.items as { id: string }[]).find((l) => l.id === ev.id) as Record<string, unknown> | undefined;
    expect(await mine()).toBeUndefined(); // not live yet
    const booth = (await O("/booths", { method: "POST", body: { name: "Corner" } })).body;
    const s = (await O("/stations", { method: "POST", body: { name: `Desk ${ev.id.slice(0, 8)}` } })).body;
    await O(`/booths/${booth.id}/stations`, { method: "PUT", body: { stationIds: [s.id] } });
    await O(`/stations/${s.id}/refill`, { method: "POST", body: { sheets: 7 } });
    await O(`/events/${ev.id}/booths`, { method: "POST", body: { boothId: booth.id } });
    await O(`/events/${ev.id}/activate`, { method: "POST" });
    const db = new pg.Client({ connectionString: url });
    await db.connect();
    try {
      const day = (ago: number) => new Intl.DateTimeFormat("en-CA", { timeZone: ev.timeZone }).format(Date.now() - ago * 86_400_000);
      const pay = async (at: Date, status = "PAID") => { const id = randomUUID(); await db.query(`INSERT INTO "Payment" (id, "eventId", reference, method, status, "amountCentavos", "paidAt") VALUES ($1,$2,$5,'VOUCHER',$3,15000,$4)`, [id, ev.id, status, at, id]); return id; };
      await pay(new Date());
      const back = await pay(new Date(), "REFUNDED");
      await pay(new Date(Date.now() - 3 * 86_400_000));
      await pay(new Date(Date.now() - 8 * 86_400_000));
      await db.query(`INSERT INTO "RefundRequest" (id, "eventId", "paymentId", reason, status) VALUES ($1,$2,$3,'SESSION_FAILED','REFUNDED'), ($4,$2,NULL,'OTHER','OPEN')`, [randomUUID(), ev.id, back, randomUUID()]);
      for (const status of ["FAILED", "EXPIRED", "DONE"]) await db.query(`INSERT INTO "PrintJob" (id, "eventId", copies, status, "expiresAt") VALUES ($1,$2,1,$3,now())`, [randomUUID(), ev.id, status]);
      expect(await mine()).toMatchObject({
        name: ev.name, booths: [{ name: "Corner", state: "OFFLINE" }], today: { sessions: 1, netCentavos: 15000 }, week: { sessions: 2, netCentavos: 30000 },
        failures: { prints: 2, sessions: 1 }, openRefunds: 1, uptimePercent: null, paper: [{ id: s.id, sheetsLeft: 7, low: true }], // never set up: not "down"
      });
      await db.query(`INSERT INTO "LocationDay" ("eventId", day, "openSeconds", "upSeconds") VALUES ($1,$2,100000,99999), ($1,$3,500000,0)`, [ev.id, day(2), day(7)]);
      expect(await mine()).toMatchObject({ uptimePercent: 99.9 }); // the week only, and never rounded up to 100

      const { code } = (await O(`/booths/${booth.id}/kiosk-code`, { method: "POST" })).body;
      const cookie = (await call("/kiosk/pair", { method: "POST", ip, body: { boothCode: booth.code, code } })).setCookie!.split(";")[0];
      await call("/kiosk/heartbeat", { method: "POST", ip, cookie, body: {} });
      const today = async () => (await db.query(`SELECT "openSeconds" o, "upSeconds" u FROM "LocationDay" WHERE "eventId" = $1 AND day = $2`, [ev.id, day(0)])).rows[0] ?? { o: 0, u: 0 };
      await expect.poll(async () => (await today()).u, { timeout: 10_000 }).toBeGreaterThan(0);
      await db.query(`UPDATE "Kiosk" SET "lastSeenAt" = now() - interval '2 days' WHERE "boothId" = $1`, [booth.id]);
      await expect.poll(async () => { const d = await today(); return d.o - d.u; }, { timeout: 10_000 }).toBeGreaterThan(0);
      expect((await O(`/booths/${booth.id}/pause`, { method: "POST", body: { paused: true } })).status).toBe(200); // stopped on purpose
      await new Promise((r) => setTimeout(r, 1200));
      const before = await today();
      await new Promise((r) => setTimeout(r, 2500));
      expect(await today()).toEqual(before);
    } finally { await db.end(); }
  }, 40_000);
});
