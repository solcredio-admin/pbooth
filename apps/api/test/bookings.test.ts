import pg from "pg";
import { describe, expect, inject, it } from "vitest";
import { call, login, newEvent } from "./helpers.js";

const url = process.env.TEST_DATABASE_URL;
let n = 0;
const ask = (over: object = {}) => call("/book", { method: "POST", ip: `10.9.1.${++n}`, body: { name: "Ana Reyes", email: "ana@example.test", phone: "+63 917 000 0000", eventName: "Ana's birthday", venueName: "Casa Loma", venueAddress: "12 Mango St", notes: "Garden", date: "2027-06-05", startTime: "18:00", endTime: "23:00", consent: true, ...over } });
const until = async (ok: () => Promise<boolean>) => { for (let i = 0; i < 40; i++) { if (await ok()) return; await new Promise((r) => setTimeout(r, 250)); } throw new Error("timed out"); };

describe.skipIf(!url)("bookings", () => {
  it("request, quote, deposit, event; clashes refused; details exported and erased", async () => {
    const IP = "10.9.0.1", cookie = await login(IP), pm = inject("paymongo"), headers = { authorization: `Basic ${Buffer.from("sk_test_mock:").toString("base64")}` };
    const O = (path: string, method = "GET", body?: unknown) => call(path, { cookie, ip: IP, method, body });
    const db = new pg.Client({ connectionString: url }); await db.connect();
    const emails = async () => (await (await fetch(`${pm}/test/emails`)).json()) as { to: string; subject: string; text: string }[];
    const links = async () => (await (await fetch(`${pm}/test/links`, { headers })).json()) as { id: string; amount: number; status: string }[];
    const pay = (id: string, amount?: number) => fetch(`${pm}/test/paylink/${id}`, { method: "POST", headers, body: JSON.stringify({ amount }) });
    const page = async (t: string) => (await call(`/book/${t}`, { ip: "10.9.0.2" })).body;
    const row = async (t: string) => { const list = (await O("/bookings")).body.items; return list.find((b: { link: string | null }) => b.link?.endsWith(t)); };
    try {
      // off until it's turned on, and that needs a name and an address for the privacy notice
      expect((await ask()).body.error.code).toBe("BOOKINGS_CLOSED");
      await O("/settings", "PUT", { supportEmail: "" });
      expect((await O("/settings", "PUT", { bookingsOpen: true })).status).toBe(400);
      expect((await O("/settings", "PUT", { bookingsOpen: true, businessName: "Booth Co", supportEmail: "help@example.test" })).body).toEqual({ bookingsOpen: true, businessName: "Booth Co", supportEmail: "help@example.test" });

      for (const wrong of [{ consent: false }, { email: "x" }, { date: "2020-01-01" }, { name: "" }]) expect((await ask(wrong)).status).toBe(400);
      const bot = await ask({ website: "spam" });
      expect(bot.status).toBe(201);
      expect((await call(`/book/${bot.body.token}`, { ip: IP })).status).toBe(404); // nothing kept

      const a = (await ask()).body.token, b = (await ask({ eventName: "Other", startTime: "22:00", endTime: "02:00" })).body.token;
      expect(await page(a)).toMatchObject({ status: "REQUESTED", eventName: "Ana's birthday", quote: null, payUrl: null, startsAt: "2027-06-05T10:00:00.000Z" });
      expect(JSON.stringify(await page(a))).not.toContain("ana@example.test");
      const booth = (await O("/booths", "POST", { name: `Bookings ${Date.now()}` })).body, id = (await row(a)).id, idB = (await row(b)).id;
      const q = (over: object = {}) => ({ boothId: booth.id, totalCentavos: 1_000_000, depositCentavos: 300_000, validDays: 7, message: "See you", ...over });

      expect((await O(`/bookings/${id}/quote`, "POST", q({ depositCentavos: 2_000_000 }))).status).toBe(400);
      expect((await O(`/bookings/${id}/quote`, "POST", q())).body).toEqual({ emailed: true });
      const first = (await links()).at(-1)!;
      expect(first).toMatchObject({ amount: 300_000, status: "active" });
      expect(await page(a)).toMatchObject({ status: "QUOTED", payUrl: `https://pm.example/${first.id}`, quote: { totalCentavos: 1_000_000, depositCentavos: 300_000, message: "See you" } });
      expect((await emails()).find((m) => m.subject === "Your photo booth quote")!.text).toContain(`/book/${a}`);

      // held: no other quote, and no other event, gets that booth then
      expect((await O(`/bookings/${idB}/quote`, "POST", q())).body.error.code).toBe("BOOTH_TAKEN");
      const other = (await O("/events", "POST", { ...newEvent, date: "2027-06-05" })).body;
      expect((await O(`/events/${other.id}/booths`, "POST", { boothId: booth.id })).body.error.code).toBe("BOOTH_HELD");
      // two at once: one of them
      const booth2 = (await O("/booths", "POST", { name: `Bookings 2 ${Date.now()}` })).body, c = (await ask()).body.token, d = (await ask()).body.token;
      const race = await Promise.all([c, d].map(async (t) => (await O(`/bookings/${(await row(t)).id}/quote`, "POST", q({ boothId: booth2.id }))).status));
      expect(race.sort()).toEqual([200, 409]);

      // a new quote closes the old link
      await O(`/bookings/${id}/quote`, "POST", q({ depositCentavos: 400_000 }));
      const second = (await links()).at(-1)!;
      expect((await links()).find((l) => l.id === first.id)!.status).toBe("archived");

      // paid: the event exists once, with the booth
      await pay(second.id);
      await Promise.all([page(a), page(a), page(a)]);
      expect(await page(a)).toMatchObject({ status: "CONFIRMED", payUrl: null });
      const done = await row(a);
      expect(done).toMatchObject({ status: "CONFIRMED", paidCentavos: 400_000, attention: null });
      const ev = (await O(`/events/${done.eventId}`)).body;
      expect(ev).toMatchObject({ name: "Ana's birthday", status: "SCHEDULED", kind: "MANAGED", contactEmail: "ana@example.test" });
      expect(ev.packages).toHaveLength(1);
      expect((await db.query(`SELECT 1 FROM "Event" WHERE name = 'Ana''s birthday'`)).rowCount).toBe(1);
      expect((await db.query(`SELECT 1 FROM "EventBooth" WHERE "eventId" = $1 AND "boothId" = $2`, [ev.id, booth.id])).rowCount).toBe(1);
      expect((await O(`/bookings/${id}/decline`, "POST", {})).body.error.code).toBe("ALREADY_CONFIRMED");
      expect((await emails()).some((m) => m.subject === "You're booked")).toBe(true);
      expect((await O(`/bookings/${idB}/quote`, "POST", q())).body.error.code).toBe("BOOTH_TAKEN"); // now it's the event

      // ran out: closed by the sweep, the booth is free; paid all the same after someone else took it: flagged
      const taken = [c, d][(await row(c)).status === "QUOTED" ? 0 : 1], late = (await links()).filter((l) => l.amount === 300_000 && l.status === "active").at(-1)!;
      await db.query(`UPDATE "Booking" SET "quoteExpiresAt" = now() - interval '1 minute' WHERE token = $1`, [taken]);
      expect(await page(taken)).toMatchObject({ status: "EXPIRED", payUrl: null });
      await until(async () => (await row(taken)).status === "EXPIRED");
      expect((await links()).find((l) => l.id === late.id)!.status).toBe("archived");
      expect((await O(`/events/${other.id}/booths`, "POST", { boothId: booth2.id })).status).toBeLessThan(300);
      await pay(late.id);
      await until(async () => (await row(taken)).status === "CONFIRMED");
      const flagged = await row(taken);
      expect(flagged.attention).toContain("the booth is gone");
      expect((await db.query(`SELECT 1 FROM "EventBooth" WHERE "eventId" = $1`, [flagged.eventId])).rowCount).toBe(0);
      expect((await O(`/bookings/${flagged.id}/erase`, "POST")).body.error.code).toBe("NEEDS_ATTENTION");
      await O(`/bookings/${flagged.id}/handled`, "POST");

      // an old link's late payment is flagged, and doesn't stop the new quote's deposit, also once it was refunded
      const e = (await ask({ date: "2027-09-01" })).body.token, idE = (await row(e)).id;
      await O(`/bookings/${idE}/quote`, "POST", q({ depositCentavos: 100_000 }));
      const old = (await links()).at(-1)!;
      expect((await O(`/bookings/${idE}/quote`, "POST", q({ boothId: "00000000-0000-4000-8000-000000000000" }))).status).toBe(404);
      expect((await page(e)).payUrl).toContain(old.id); // a refused quote leaves the one they have
      await O(`/bookings/${idE}/quote`, "POST", q({ depositCentavos: 150_000 }));
      const current = (await links()).at(-1)!;
      await pay(old.id);
      await until(async () => !!(await row(e)).attention);
      expect((await row(e)).status).toBe("QUOTED");
      await pay(old.id, 0);
      await pay(current.id);
      expect(await page(e)).toMatchObject({ status: "CONFIRMED" });
      const booked = await row(e);
      expect(booked).toMatchObject({ paidCentavos: 150_000 });
      expect(booked.attention).toContain("1,000.00 was paid");
      // its event deleted: the log keeps nothing of theirs
      await O(`/events/${booked.eventId}`, "PATCH", { name: "Ana's other day" });
      expect((await O(`/events/${booked.eventId}/delete`, "POST", { confirmName: "Ana's other day" })).status).toBeLessThan(300);
      expect(JSON.stringify((await db.query(`SELECT * FROM "AuditLog" WHERE "entityId" = $1`, [booked.eventId])).rows)).not.toContain("Ana");

      // declined, and reminders go once
      expect((await O(`/bookings/${idB}/decline`, "POST", { message: "Sorry" })).body).toEqual({ emailed: true });
      expect((await page(b)).status).toBe("DECLINED");
      await db.query(`UPDATE "Event" SET "startsAt" = now() + interval '2 days', "endsAt" = now() + interval '3 days' WHERE id = $1`, [ev.id]);
      await db.query(`UPDATE "Booking" SET "depositPaidAt" = now() - interval '9 days' WHERE id = $1`, [id]);
      await until(async () => !!(await row(a)).remindedEventAt);
      expect((await emails()).filter((m) => m.subject === "See you soon")).toHaveLength(1);

      // a copy for them, then erased everywhere
      await O(`/events/${ev.id}`, "PATCH", { name: "Ana's big birthday", contactPhone: "0917 111 1111" });
      expect((await O(`/bookings/${id}/export`)).body).toMatchObject({ booking: { email: "ana@example.test", notes: "Garden" }, event: { contactPhone: "0917 111 1111" } });
      expect((await O(`/bookings/${id}/erase`, "POST")).status).toBe(200);
      expect((await call(`/book/${a}`, { ip: IP })).status).toBe(404);
      const left = JSON.stringify([(await db.query(`SELECT * FROM "Booking" WHERE id = $1`, [id])).rows, (await db.query(`SELECT * FROM "Event" WHERE id = $1`, [ev.id])).rows, (await db.query(`SELECT * FROM "AuditLog" WHERE "entityId" IN ($1, $2)`, [id, ev.id])).rows]);
      for (const x of ["Ana", "ana@", "0917", "+63", "Mango", "Casa", "Garden"]) expect(left).not.toContain(x);
      // and by itself when its time is up
      await db.query(`UPDATE "Booking" SET "eraseAfter" = now() - interval '1 minute' WHERE id = $1`, [idB]);
      await until(async () => (await db.query(`SELECT 1 FROM "Booking" WHERE id = $1 AND "erasedAt" IS NOT NULL AND email IS NULL`, [idB])).rowCount === 1);
    } finally { await O("/settings", "PUT", { bookingsOpen: false, supportEmail: "" }); await db.end(); }
  }, 60_000);
});
