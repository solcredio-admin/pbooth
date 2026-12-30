import { createHash, randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import sharp from "sharp";
import { describe, expect, inject, it } from "vitest";
import { call as rawCall, login, newEvent, type CallInit } from "./helpers.js";

const url = process.env.TEST_DATABASE_URL;
const s3 = inject("s3");
const IP = "10.0.50.1";
const anyIp = () => `10.2.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`; // many computers
const call = (path: string, init: CallInit = {}) => rawCall(path, { ip: anyIp(), ...init });
let owner: Promise<string> | undefined;
const O = async (path: string, init: CallInit = {}) => call(path, { cookie: await (owner ??= login(IP)), ...init });
const post = (path: string, body?: unknown) => O(path, { method: "POST", body });
const computer = (identifier: string) => ({ identifier, hostname: identifier, os: "Linux", agentVersion: "0.5.0" });

async function booth(kind: "MANAGED" | "SELF_SERVICE" = "MANAGED") {
  const b = (await post("/booths", { name: `Booth ${randomUUID().slice(0, 8)}` })).body;
  const ev = (await post("/events", { ...newEvent, name: `Ev ${b.code}`, kind, config: { printEnabled: true, printCopies: 2, layout: "landscape" }, ...(kind === "SELF_SERVICE" ? { priceCentavos: 15000 } : {}) })).body;
  await post(`/events/${ev.id}/booths`, { boothId: b.id });
  await post(`/events/${ev.id}/activate`);
  const { code } = (await post(`/booths/${b.id}/kiosk-code`)).body;
  const kiosk = (await call("/kiosk/pair", { method: "POST", body: { boothCode: b.code, code } })).setCookie!.split(";")[0];
  const K = (path: string, init: CallInit = {}) => call(path, { cookie: kiosk, ...init });
  /** A finished session whose design is uploaded. */
  const session = async (extra: object = {}) => {
    const id = randomUUID(), photoId = randomUUID();
    expect((await K("/sessions", { method: "POST", body: { id, galleryToken: randomBytes(32).toString("base64url"), ...extra } })).status).toBe(201);
    const file = await sharp({ create: { width: 180, height: 120, channels: 3, background: "#345" } }).jpeg().toBuffer();
    const sha256 = createHash("sha256").update(file).digest("hex");
    const a = (await K("/photos/upload-authorize", { method: "POST", body: { photoId, sessionId: id, kind: "DESIGN", index: 0, sha256, size: file.length, contentType: "image/jpeg" } })).body;
    expect((await fetch(a.url, { method: "PUT", body: file, headers: a.headers })).status).toBe(200);
    const done = () => K("/photos/upload-complete", { method: "POST", body: { photoId } });
    const print = () => K("/kiosk/prints", { method: "POST", body: { sessionId: id, photoId } });
    return { id, photoId, sha256, done, print, status: async () => (await K(`/kiosk/prints/${id}`)).body };
  };
  const printed = async () => { const s = await session(); await s.done(); expect((await s.print()).body.status).toBe("WAITING"); return s; };
  return { ...b, ev, K, session, printed, rotate: (...ids: string[]) => O(`/booths/${b.id}/stations`, { method: "PUT", body: { stationIds: ids, mode: "ROTATE" } }), link: (...ids: string[]) => O(`/booths/${b.id}/stations`, { method: "PUT", body: { stationIds: ids } }), config: async () => (await K(`/kiosk/config?booth=${b.code}`)).body };
}

async function station(name = "Station") {
  const s = (await post("/stations", { name: `${name} ${randomUUID().slice(0, 8)}` })).body;
  const enroll = async (id = `pc-${s.code}`, stations = true) => {
    const { code } = (await post(`/stations/${s.id}/enrollment-code`)).body;
    return call("/devices/enroll", { method: "POST", ip: `10.1.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}`, body: { code, device: computer(id), stations } });
  };
  let token = (await enroll()).body.token as string;
  const poll = async (ready = true) => (await call("/station/poll", { method: "POST", token, body: { ready, error: ready ? null : "Paper out", printers: [{ name: "DNP", isDefault: true }] } })).body as { station: { paperSize: string }; jobs: { id: string; attempt: number; url: string; sha256: string; copies: number }[] };
  const report = (id: string, status: string, attempt = 1, safe = false) => call(`/station/jobs/${id}`, { method: "POST", token, body: { attempt, status, safe } });
  /** Takes the next one, prints it, returns its id. */
  const next = async () => { const [j] = (await poll()).jobs; if (!j) return null; expect((await report(j.id, "PRINTING", j.attempt)).status).toBe(200); expect((await report(j.id, "DONE", j.attempt)).status).toBe(200); return j.id; };
  return { ...s, enroll, poll, next, report, use: (t: string) => { token = t; }, ids: async (ready = true) => (await poll(ready)).jobs.map((j) => j.id) };
}

describe.skipIf(!url)("stations: setup", () => {
  it("a station code makes a station's computer, only with an agent that can run one; signing out cuts it off at once", async () => {
    const s = await station();
    expect((await s.enroll("old", false)).body.error.code).toBe("AGENT_TOO_OLD");
    expect((await s.poll()).station.paperSize).toBe("4x6");
    expect((await O(`/stations/${s.id}`)).body).toMatchObject({ online: true, ready: true, computer: { hostname: `pc-${s.code}` }, printers: [{ name: "DNP", isDefault: true }] });
    await s.poll(false);
    expect((await O(`/stations/${s.id}`)).body).toMatchObject({ online: true, ready: false, lastError: "Paper out" });
    expect((await O(`/stations/${s.id}`, { method: "PATCH", body: { paperSize: "5x7", printerName: "DNP" } })).body).toMatchObject({ paperSize: "5x7", printerName: "DNP" });
    await post(`/stations/${s.id}/sign-out`);
    expect((await call("/station/poll", { method: "POST", token: "pbd_" + "x".repeat(43), body: { ready: true } })).status).toBe(401);
    expect((await s.poll() as unknown as { error: { code: string } }).error.code).toBe("STATION_UNAUTHORIZED");
    expect((await post(`/stations/${s.id}/delete`, { confirmName: "nope" })).status).toBe(400);
    expect((await post(`/stations/${s.id}/delete`, { confirmName: s.name })).status).toBe(200);
  });

  it("one computer can be a booth's agent and its station: the kiosk then prints directly, with the station's settings", async () => {
    const b = await booth(), s = await station();
    const { code } = (await post(`/booths/${b.id}/enrollment-code`)).body;
    const agent = (await call("/devices/enroll", { method: "POST", body: { code, device: computer("same-pc") } })).body;
    await b.link(s.id);
    expect((await b.config()).printing).toEqual({ direct: false, stations: 1, here: null });
    expect((await b.config()).printer.enabled).toBe(false);
    s.use((await s.enroll("same-pc")).body.token);
    await O(`/stations/${s.id}`, { method: "PATCH", body: { paperSize: "5x7" } });
    const c = await b.config();
    expect(c.printing).toEqual({ direct: true, stations: 1, here: s.name });
    expect(c.printer).toMatchObject({ enabled: true, paperSize: "5x7" }); // older agents keep printing with this
    expect((await call("/devices/config", { token: agent.token })).body.printer.enabled).toBe(true);
    // with a backup, or shared with another booth, prints go through the line (direct stays the no-internet fallback)
    const other = await station();
    await b.link(s.id, other.id);
    expect((await b.config()).printing).toEqual({ direct: false, stations: 2, here: s.name });
    await O(`/stations/${other.id}`, { method: "PATCH", body: { enabled: false } });
    expect((await b.config()).printing).toMatchObject({ direct: true, stations: 1 });
    const c2 = await booth();
    await c2.link(s.id);
    expect((await b.config()).printing).toMatchObject({ direct: false, here: s.name });
    expect((await O(`/booths/${b.id}/stations`, { method: "PUT", body: { stationIds: [s.id, s.id] } })).status).toBe(400);
  });
});

describe.skipIf(!url || !s3)("stations: printing", () => {
  it("a print needs its uploaded photo and a linked station; asking twice is one print", async () => {
    const b = await booth(), s = await station();
    const one = await b.session();
    expect((await one.print()).body.error.code).toBe("PHOTO_UNKNOWN"); // still uploading: the kiosk retries
    await one.done();
    expect((await one.print()).body.error.code).toBe("NO_STATIONS");
    await b.link(s.id);
    await Promise.all([one.print(), one.print(), one.print()]);
    expect(await one.status()).toEqual({ id: one.id, status: "WAITING", station: null, ahead: 0 });
    const [j] = (await s.poll()).jobs;
    expect(j).toMatchObject({ id: one.id, attempt: 1, copies: 2, sha256: one.sha256 });
    expect(createHash("sha256").update(Buffer.from(await (await fetch(j.url)).arrayBuffer())).digest("hex")).toBe(one.sha256);
    expect(await one.status()).toMatchObject({ status: "CLAIMED", station: s.name });
    expect(await s.ids()).toEqual([one.id]); // a lost answer: it simply asks again
    expect((await s.report(one.id, "DONE")).status).toBe(200);
    expect((await one.print()).body.status).toBe("DONE"); // a late retry from the kiosk prints nothing more
    expect(await s.ids()).toEqual([]);
    expect((await (await booth()).K(`/kiosk/prints/${one.id}`)).status).toBe(404);
  }, 30_000);

  it("fixed list: a backup steps in when the main printer can't print, not when it's busy", async () => {
    const a = await station("Main"), z = await station("Backup");
    const b = await booth();
    await b.link(a.id, z.id);
    await a.ids(); await z.ids();
    const one = await b.printed(), two = await b.printed();
    expect(await z.ids()).toEqual([]);       // Main can print: it's Main's
    expect(await a.ids()).toEqual([one.id]);
    await a.report(one.id, "PRINTING");
    expect(await z.ids()).toEqual([]);       // Main is only busy: two waits for it
    expect(await two.status()).toMatchObject({ status: "WAITING", ahead: 1 });
    await a.report(one.id, "DONE");
    expect(await a.next()).toBe(two.id);
    const three = await b.printed();
    await a.ids(false);                      // Main is out of paper
    expect(await z.ids()).toEqual([three.id]);
    expect(await a.ids()).toEqual([]);       // Main is back, but Backup has it
    expect((await a.report(three.id, "DONE")).body.error.code).toBe("NOT_YOURS");
    expect(await z.next()).toBe(three.id);
  }, 30_000);

  it("the main printer took it but couldn't print: handed back, the backup catches it; once it may be printing, nobody does", async () => {
    const a = await station("Main"), z = await station("Backup");
    const b = await booth();
    await b.link(a.id, z.id);
    await z.ids();
    const one = await b.printed();
    expect(await a.ids()).toEqual([one.id]);
    await a.report(one.id, "PRINTING");
    await a.report(one.id, "FAILED", 1, true); // the agent is sure nothing came out
    expect(await a.ids()).toEqual([]);
    expect((await z.poll()).jobs).toMatchObject([{ id: one.id, attempt: 2 }]);
    expect((await a.report(one.id, "PRINTING")).status).toBe(409); // Main's old try is over
    expect(await z.next()).toBe(one.id);

    const two = await b.printed();
    expect(await a.ids()).toEqual([two.id]); // …and vanishes before asking to print
    const at = Date.now();
    let got: string[] = [];
    while (!got.length && Date.now() - at < 14_000) { got = await z.ids(); await new Promise((r) => setTimeout(r, 300)); }
    expect(got).toEqual([two.id]);
    await z.report(two.id, "DONE", 2);

    const three = await b.printed();
    expect(await a.ids()).toEqual([three.id]);
    await a.report(three.id, "PRINTING");    // …and vanishes while printing
    for (const end = Date.now() + 13_000; Date.now() < end; await new Promise((r) => setTimeout(r, 1000))) expect(await z.ids()).toEqual([]);
    expect(await three.status()).toMatchObject({ status: "PRINTING", station: a.name });
    const four = await b.printed();
    expect(await z.next()).toBe(four.id);    // what's behind it doesn't wait for it
    expect(await a.ids()).toEqual([three.id]); // back: it picks up where it was
    await a.report(three.id, "DONE");
  }, 60_000);

  it("rotate: a booth's stations take turns, and one that's off is skipped", async () => {
    const st = [await station("R1"), await station("R2"), await station("R3")];
    const b = await booth();
    await b.rotate(...st.map((s) => s.id));
    expect((await O(`/booths/${b.id}`)).body.printMode).toBe("ROTATE");
    for (const s of st) await s.poll();
    const turn = async () => { const p = await b.printed(); for (const s of [...st, ...st]) { const id = await s.next(); if (id) { expect(id).toBe(p.id); return s.name; } } throw new Error("nobody took it"); };
    const six = [await turn(), await turn(), await turn(), await turn(), await turn(), await turn()];
    expect(new Set(six.slice(0, 3)).size).toBe(3);
    expect(six.slice(3)).toEqual(six.slice(0, 3));
    await st.find((s) => s.name === six[0])!.poll(false);
    const p = await b.printed();
    const takers = [];
    for (const s of st.filter((x) => x.name !== six[0])) takers.push(await s.next());
    expect(takers.filter(Boolean)).toEqual([p.id]);
  }, 60_000);

  it("many booths, one printer: one line, oldest first, every print exactly once, however often it asks", async () => {
    const a = await station("Shared");
    const booths = [await booth(), await booth(), await booth(), await booth()];
    for (const b of booths) await b.link(a.id);
    const sent: string[] = [];
    for (let i = 0; i < 3; i++) for (const b of booths) sent.push((await b.printed()).id);
    const done: string[] = [];
    for (let n = 0; done.length < sent.length && n < 60; n++) {
      // answers lost, asked again, several at once: it never holds two
      const polls = await Promise.all([a.poll(), a.poll(), a.poll()]);
      const held = new Set(polls.flatMap((p) => p.jobs.map((j) => j.id)));
      expect(held.size).toBe(1);
      const [j] = (await a.poll()).jobs;
      const asks = await Promise.all([a.report(j.id, "PRINTING", j.attempt), a.report(j.id, "PRINTING", j.attempt)]);
      expect(asks.map((x) => x.status).sort()).toEqual([200, 409]); // one yes
      await a.report(j.id, "DONE", j.attempt);
      done.push(j.id);
    }
    expect(done).toEqual(sent);
  }, 60_000);

  it("a print that can't go through doesn't hold up the line: it waits its turn again, then staff see it", async () => {
    const a = await station("Shared");
    const b = await booth(), c = await booth();
    await b.link(a.id); await c.link(a.id);
    const bad = await b.printed(), good = await c.printed();
    expect(await a.ids()).toEqual([bad.id]);
    await a.report(bad.id, "FAILED", 1, true);
    expect(await a.next()).toBe(good.id); // the next booth's print goes through meanwhile
    expect(await bad.status()).toMatchObject({ status: "WAITING" });
    // a deleted photo is dropped from the line at once
    const gone = await c.printed();
    expect((await O(`/photos/${gone.photoId}`, { method: "DELETE" })).status).toBeLessThan(300);
    await a.ids();
    expect((await gone.status()).status).toBe("FAILED");
    const last = await c.printed();
    expect(await a.next()).toBe(last.id);
  }, 30_000);

  it("staff retry a failed print or send it elsewhere; moving one that may be printing needs a second yes", async () => {
    const a = await station("A"), z = await station("Z");
    const b = await booth();
    await b.link(a.id);
    const one = await b.printed();
    expect(await a.ids()).toEqual([one.id]);
    expect((await post(`/stations/jobs/${one.id}/retry`)).body.error.code).toBe("NOT_RETRYABLE");
    await a.report(one.id, "PRINTING"); await a.report(one.id, "FAILED");
    expect((await post(`/stations/jobs/${one.id}/retry`)).status).toBe(200);
    expect((await a.poll()).jobs).toMatchObject([{ id: one.id, attempt: 2 }]);
    expect((await a.report(one.id, "DONE", 1)).status).toBe(409); // news about the first try is ignored
    await a.report(one.id, "PRINTING", 2);
    expect((await post(`/stations/jobs/${one.id}/move`, { stationId: z.id })).body.error.code).toBe("MAY_PRINT_TWICE");
    expect((await post(`/stations/jobs/${one.id}/move`, { stationId: z.id, confirm: true })).status).toBe(200);
    expect(await a.ids()).toEqual([]); // sent to Z: A may not take it back, even though it's free
    expect((await z.poll()).jobs).toMatchObject([{ id: one.id, attempt: 3 }]);
    await z.report(one.id, "DONE", 3);
    expect((await post(`/stations/jobs/${one.id}/move`, { stationId: a.id })).body.error.code).toBe("ALREADY_PRINTED");
    expect((await O(`/stations/jobs?status=done&stationId=${z.id}`)).body.items).toMatchObject([{ id: one.id, status: "DONE" }]);
  }, 30_000);

  it("a replaced computer never prints what the old one had taken", async () => {
    const s = await station(), b = await booth();
    await b.link(s.id);
    const one = await b.printed();
    expect(await s.ids()).toEqual([one.id]);
    s.use((await s.enroll("new-pc")).body.token);
    expect(await s.ids()).toEqual([]);
    expect((await one.status()).status).toBe("FAILED");
  }, 30_000);

  it("a print nobody takes expires; a paid one is flagged for a refund, once, and Telegram hears about a failed print", async () => {
    const s = await station(), b = await booth("SELF_SERVICE");
    await b.link(s.id);
    const pay = async () => { const { codes } = (await post(`/events/${b.ev.id}/vouchers`, { kind: "ONE_TIME", count: 1 })).body; return (await b.K("/kiosk/redeem", { method: "POST", body: { code: codes[0] } })).body.paymentId as string; };
    const bad = await b.session({ paymentId: await pay() });
    await bad.done(); await bad.print();
    expect(await s.ids()).toEqual([bad.id]);
    await s.report(bad.id, "FAILED");
    await s.ids(false);
    const one = await b.session({ paymentId: await pay() });
    await one.done(); await one.print();
    for (let i = 0; i < 80 && (await one.status()).status !== "EXPIRED"; i++) await new Promise((r) => setTimeout(r, 250));
    expect((await one.status()).status).toBe("EXPIRED");
    await new Promise((r) => setTimeout(r, 1500));
    expect((await O(`/refunds?eventId=${b.ev.id}&status=open`)).body.items).toMatchObject([{ reason: "NO_PRINT" }]);
    expect(await s.ids()).toEqual([]); // too late: never printed by surprise
    const recent = (await O("/alerts")).body.recent as { key: string; text: string }[];
    expect(recent.find((a) => a.key === `print:${b.id}`)?.text).toContain(`a print failed at ${s.name}`);
    // staff can still send it to a station
    expect((await post(`/stations/jobs/${one.id}/move`, { stationId: s.id })).status).toBe(200);
    expect(await s.ids()).toEqual([one.id]);
  }, 40_000);

  it("paper: one off per sheet printed, once; a test print counts too; alerts when low and empty; not counted until told", async () => {
    const s = await station("Paper"), b = await booth();
    await b.link(s.id);
    const get = async () => (await O(`/stations/${s.id}`)).body;
    const refill = (sheets: number | null) => post(`/stations/${s.id}/refill`, { sheets });
    await b.printed(); await s.next();
    expect(await get()).toMatchObject({ sheetsLeft: null, paperLow: false });
    expect((await refill(-1)).status).toBe(400);
    expect((await refill(13)).body).toMatchObject({ sheetsLeft: 13, paperLow: false });
    const one = await b.printed(); // 2 copies
    expect(await s.next()).toBe(one.id);
    expect((await s.report(one.id, "DONE")).status).toBe(409); // said twice, counted once
    expect(await get()).toMatchObject({ sheetsLeft: 11, paperLow: false });
    const { id } = (await post(`/stations/${s.id}/test-print`)).body;
    const [j] = (await s.poll()).jobs;
    expect(j).toMatchObject({ id, copies: 1 });
    expect(createHash("sha256").update(Buffer.from(await (await fetch(j.url)).arrayBuffer())).digest("hex")).toBe(j.sha256);
    expect(await s.next()).toBe(id);
    expect(await get()).toMatchObject({ sheetsLeft: 10, paperLow: true });
    expect((await O(`/stations/jobs?status=done&stationId=${s.id}`)).body.items[0]).toMatchObject({ id, event: null });
    const alerts = async () => ((await O("/alerts")).body.recent as { text: string }[]).map((a) => a.text.split("\n")[0]).filter((t) => t.includes(s.name));
    await expect.poll(alerts, { timeout: 10_000 }).toContain(`📄 ${s.name} is low on paper: 10 sheets left.`);
    await refill(1);
    await b.printed(); await s.next(); // 2 copies from 1: never below zero
    expect(await get()).toMatchObject({ sheetsLeft: 0 });
    await expect.poll(alerts, { timeout: 10_000 }).toContainEqual(expect.stringContaining("is out of paper by its count"));
    expect((await refill(null)).body.sheetsLeft).toBeNull();
  }, 40_000);

  it("no paper, no sale: a paid booth stops selling while prints in line use up what's left, a backup keeps it open", async () => {
    const s = await station("Only"), z = await station("Backup"), b = await booth("SELF_SERVICE");
    await b.link(s.id);
    await O(`/events/${b.ev.id}`, { method: "PATCH", body: { alertFrom: "00:00", alertTo: "23:59" } }); // whatever the hour
    const refill = (id: string, sheets: number | null) => post(`/stations/${id}/refill`, { sheets });
    const out = async () => (await b.config()).event.selfService.outOfPaper;
    const { codes } = (await post(`/events/${b.ev.id}/vouchers`, { kind: "ONE_TIME", count: 3 })).body;
    const redeem = (code: string) => b.K("/kiosk/redeem", { method: "POST", body: { code } });
    const version = async () => (await b.K("/kiosk/heartbeat", { method: "POST", body: {} })).body.configVersion;
    expect(await out()).toBe(false); // not counted
    await refill(s.id, 3);
    const before = await version();
    expect(before).toBe((await b.config()).version);
    const { paymentId } = (await redeem(codes[0])).body;
    const one = await b.session({ paymentId });
    await one.done(); await one.print(); // 2 of the 3 are spoken for
    expect(await out()).toBe(true);
    expect(await version()).not.toBe(before);
    expect((await redeem(codes[1])).body.error.code).toBe("OUT_OF_PAPER");
    expect((await b.K("/kiosk/payments/qr", { method: "POST" })).body.error.code).toBe("OUT_OF_PAPER");
    expect((await call(`/status/${b.ev.id}`)).body.booths[0].state).toBe("PROBLEM");
    expect(await s.next()).toBe(one.id); // what was paid still prints
    await b.link(s.id, z.id);
    expect(await out()).toBe(false);
    await refill(s.id, 1);
    await z.poll();
    const two = await b.session({ paymentId: (await redeem(codes[2])).body.paymentId });
    await two.done(); await two.print();
    expect(await s.ids()).toEqual([]); // first choice, but one sheet for two copies: the backup prints it
    expect(await z.next()).toBe(two.id);
    await refill(z.id, 1);
    expect(await out()).toBe(true); // a sheet at each isn't two at one
    await version();
    await expect.poll(async () => ((await O("/alerts")).body.recent as { text: string }[]).some((a) => a.text.includes(b.name) && a.text.includes("has stopped selling")), { timeout: 10_000 }).toBe(true);
    await refill(s.id, 100);
    expect((await redeem(codes[1])).status).toBe(200); // the refused voucher wasn't used up
  }, 30_000);

  it("a counted printer on the booth's own computer prints through the line; what it printed offline is counted once", async () => {
    const b = await booth(), s = await station();
    const { code } = (await post(`/booths/${b.id}/enrollment-code`)).body;
    const pc = `pc-${randomUUID()}`;
    await call("/devices/enroll", { method: "POST", body: { code, device: computer(pc) } });
    s.use((await s.enroll(pc)).body.token);
    await b.link(s.id); await s.poll();
    expect((await b.config()).printing.direct).toBe(true);
    await post(`/stations/${s.id}/refill`, { sheets: 10 });
    expect((await b.config()).printing).toEqual({ direct: false, stations: 1, here: s.name });
    const one = await b.session();
    const told = (id: string, K = b.K) => K("/kiosk/prints/direct", { method: "POST", body: { sessionId: id } });
    expect((await told(randomUUID())).body.error.code).toBe("SESSION_UNKNOWN");
    expect((await told(one.id, (await booth()).K)).status).toBe(403);
    await Promise.all([told(one.id), told(one.id)]);
    expect((await O(`/stations/${s.id}`)).body.sheetsLeft).toBe(8);
    expect(await s.ids()).toEqual([]); // never printed again
  }, 30_000);

  it("an extra print: paid by QR, printed once by itself, money but no session; refunded when it can't print", async () => {
    const pm = inject("paymongo"), auth = { authorization: `Basic ${Buffer.from("sk_test_mock:").toString("base64")}` };
    const s = await station("Extra"), b = await booth("SELF_SERVICE");
    await b.link(s.id); await s.poll();
    const offered = async () => (await b.config()).event.selfService.extraPrintCentavos;
    const ask = (sessionId: string) => b.K("/kiosk/payments/extra-print", { method: "POST", body: { sessionId } });
    const intentOf = async (paymentId: string) => { const db = new pg.Client({ connectionString: url }); await db.connect(); try { return (await db.query(`SELECT "providerRef" r FROM "Payment" WHERE id = $1`, [paymentId])).rows[0].r as string; } finally { await db.end(); } };
    const pay = async (paymentId: string) => { await fetch(`${pm}/test/pay/${await intentOf(paymentId)}`, { method: "POST", headers: auth, body: "{}" }); return (await b.K(`/kiosk/payments/${paymentId}`)).body.status; };
    const { codes } = (await post(`/events/${b.ev.id}/vouchers`, { kind: "ONE_TIME", count: 1 })).body;
    const one = await b.session({ paymentId: (await b.K("/kiosk/redeem", { method: "POST", body: { code: codes[0] } })).body.paymentId });
    expect(await offered()).toBeNull();
    expect((await ask(one.id)).body.error.code).toBe("EXTRA_PRINTS_OFF");
    expect((await O(`/events/${b.ev.id}`, { method: "PATCH", body: { extraPrintCentavos: 0 } })).status).toBe(400);
    await O(`/events/${b.ev.id}`, { method: "PATCH", body: { extraPrintCentavos: 5000 } });
    expect(await offered()).toBe(5000);
    expect((await ask(one.id)).body.error.code).toBe("PHOTO_UNKNOWN"); // still uploading
    await one.done(); await one.print();
    expect(await s.next()).toBe(one.id);

    const x = (await ask(one.id)).body;
    expect(x).toMatchObject({ amountCentavos: 5000 });
    expect(await s.ids()).toEqual([]); // not paid yet
    expect(await Promise.all([pay(x.paymentId), pay(x.paymentId), pay(x.paymentId)])).toEqual(["PAID", "PAID", "PAID"]);
    const [j] = (await s.poll()).jobs;
    expect(j).toMatchObject({ id: x.paymentId, copies: 1, sha256: one.sha256 });
    expect(await s.next()).toBe(x.paymentId);
    expect(await s.ids()).toEqual([]);
    // ₱50 never starts a ₱150 session
    expect((await b.K("/sessions", { method: "POST", body: { id: randomUUID(), galleryToken: randomBytes(32).toString("base64url"), paymentId: x.paymentId } })).body.error.code).toBe("PAYMENT_REQUIRED");
    const y = (await ask(one.id)).body; // and another
    expect(await pay(y.paymentId)).toBe("PAID");
    expect(await s.next()).toBe(y.paymentId);

    expect((await O(`/events/${b.ev.id}/revenue`)).body.all).toMatchObject({ sessions: 1, extraPrints: 2, amountCentavos: 25000, byMethod: { QR: { sessions: 0, amountCentavos: 10000 } } });
    expect((await O(`/transactions?eventId=${b.ev.id}`)).body).toMatchObject({ total: 3, totals: { sessions: 1, netCentavos: 25000 } });
    expect((await O("/locations")).body.items.find((l: { id: string }) => l.id === b.ev.id).today).toEqual({ sessions: 1, netCentavos: 25000 });

    // paid, but found out long after the QR ran out: no print, a refund; so is one no station takes
    const late = (await ask(one.id)).body, stuck = (await ask(one.id)).body;
    const db = new pg.Client({ connectionString: url });
    await db.connect();
    await db.query(`UPDATE "Payment" SET "expiresAt" = now() - interval '5 minutes' WHERE id = $1`, [late.paymentId]);
    await db.end();
    expect(await pay(late.paymentId)).toBe("PAID");
    expect(await s.ids()).toEqual([]);
    expect(await pay(stuck.paymentId)).toBe("PAID"); // and the station's computer goes away
    const refunds = async () => ((await O(`/refunds?eventId=${b.ev.id}`)).body.items as { paymentId: string; reason: string }[]).map((r) => `${r.reason} ${r.paymentId}`).sort();
    await expect.poll(refunds, { timeout: 40_000, interval: 1000 }).toEqual([`NO_PRINT ${late.paymentId}`, `NO_PRINT ${stuck.paymentId}`].sort());

    expect((await ask(one.id)).body.error.code).toBe("NO_STATION_READY");
    await s.poll();
    // a package's prints decide the copies, whatever the kiosk or the event says
    const { packages } = (await O(`/events/${b.ev.id}`)).body;
    const [, four, none] = (await O(`/events/${b.ev.id}/packages`, { method: "PUT", body: { packages: [{ ...packages[0] }, { name: "Four", priceCentavos: 20000, prints: 4, digital: true, layouts: [], active: true }, { name: "Digital", priceCentavos: 5000, prints: 0, digital: true, layouts: [], active: true }] } })).body.packages;
    const buy = async (packageId: string) => (await b.K("/kiosk/redeem", { method: "POST", body: { code: (await post(`/events/${b.ev.id}/vouchers`, { kind: "ONE_TIME", count: 1, packageId })).body.codes[0] } })).body;
    const big = await b.session({ paymentId: (await buy(four.id)).paymentId });
    await big.done(); await big.print();
    expect((await s.poll()).jobs[0]).toMatchObject({ id: big.id, copies: 4 });
    await s.next();
    const soft = await b.session({ paymentId: (await buy(none.id)).paymentId });
    await soft.done();
    await soft.print();
    expect(await s.ids()).toEqual([]);
    // 3 sheets left: the ones that fit are still sold
    await post(`/stations/${s.id}/refill`, { sheets: 3 });
    const ss = (await b.config()).event.selfService;
    expect(ss.outOfPaper).toBe(false);
    expect(ss.packages.map((p: { name: string; outOfPaper: boolean }) => [p.name, p.outOfPaper])).toEqual([["Standard", false], ["Four", true], ["Digital", false]]);
    expect((await b.K("/kiosk/payments/qr", { method: "POST", body: { packageId: four.id } })).body.error.code).toBe("OUT_OF_PAPER");

    await s.poll();
    await post(`/stations/${s.id}/refill`, { sheets: 9 }); // low: the last sheets are for sessions
    expect(await offered()).toBeNull();
    expect((await ask(one.id)).body.error.code).toBe("OUT_OF_PAPER");
  }, 80_000);

  it("reprints from the gallery at an online station: a new print each time, a double click is one", async () => {
    const a = await station("Desk"), off = await station("Off");
    const b = await booth();
    await b.link(off.id);
    const one = await b.session();
    await one.done();
    for (let i = 0; i < 60 && (await O(`/photos/${one.photoId}`)).body.status !== "PROCESSED"; i++) await new Promise((r) => setTimeout(r, 250));
    await a.poll();
    const online = (await O(`/events/${b.ev.id}/stations`)).body.items as { id: string }[];
    expect(online.some((s) => s.id === a.id)).toBe(true);
    expect(online.some((s) => s.id === off.id)).toBe(false);
    const path = `/events/${b.ev.id}/sessions/${one.id}/reprint`, id = randomUUID();
    expect((await post(path, { id, stationId: off.id })).body.error.code).toBe("STATION_OFF");
    await Promise.all([post(path, { id, stationId: a.id }), post(path, { id, stationId: a.id })]);
    expect((await a.poll()).jobs).toMatchObject([{ id, copies: 1 }]);
    await a.report(id, "PRINTING"); await a.report(id, "DONE");
    expect((await post(path, { id: randomUUID(), stationId: a.id })).status).toBe(200);
    expect(await a.next()).not.toBe(id);
    expect((await post(`/events/${b.ev.id}/sessions/${randomUUID()}/reprint`, { id: randomUUID(), stationId: a.id })).status).toBe(404);

    // the client's link: everything as one ZIP
    const { token } = (await post(`/events/${b.ev.id}/gallery`)).body;
    const zip = await fetch(`${(await import("./helpers.js")).base}/galleries/${token}/zip`, { headers: { "x-forwarded-for": anyIp() } });
    expect(zip.headers.get("content-type")).toBe("application/zip");
    const bytes = Buffer.from(await zip.arrayBuffer());
    expect(bytes.subarray(0, 2).toString()).toBe("PK");
    expect(bytes.includes(Buffer.from(one.photoId.slice(0, 8)))).toBe(true);
    expect((await call(`/galleries/${"x".repeat(43)}/zip`)).status).toBe(404);
  }, 40_000);

  it("timers go up to 60 seconds", async () => {
    const b = await booth();
    const cfg = { countdownSeconds: 60, captureIntervalSeconds: 60, previewSeconds: 60 };
    expect((await O(`/events/${b.ev.id}`, { method: "PATCH", body: { config: cfg } })).body.config).toMatchObject(cfg);
    expect((await O(`/events/${b.ev.id}`, { method: "PATCH", body: { config: { previewSeconds: 61 } } })).status).toBe(400);
  });
});
