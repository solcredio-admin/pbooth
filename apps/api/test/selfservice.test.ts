import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { describe, expect, inject, it } from "vitest";
import { call, login, newEvent } from "./helpers.js";

const url = process.env.TEST_DATABASE_URL;
const PW = "a-long-test-password";

describe.skipIf(!url)("self-service events: vouchers, payments, cashiers", () => {
  it("a paid session needs a voucher; one-time codes work once, unlimited ones are free; revenue adds up", async () => {
    const IP = "10.0.30.1";
    const O = async (path: string, init: Parameters<typeof call>[1] = {}) => call(path, { cookie: owner, ip: IP, ...init });
    const owner = await login(IP);
    const stamp = Date.now();

    // a café location at ₱150, shared 20% with the café
    const ev = (await O("/events", { method: "POST", body: { ...newEvent, name: `Café ${stamp}`, kind: "SELF_SERVICE", priceCentavos: 15000, partnerName: "Kape Tayo", partnerSharePercent: 20 } })).body;
    expect(ev).toMatchObject({ kind: "SELF_SERVICE", priceCentavos: 15000, freeSessions: false, partnerSharePercent: 20 });
    const booth = (await O("/booths", { method: "POST", body: { name: `Café booth ${stamp}` } })).body;
    await O(`/events/${ev.id}/booths`, { method: "POST", body: { boothId: booth.id } });
    await O(`/events/${ev.id}/activate`, { method: "POST" });
    const { code } = (await O(`/booths/${booth.id}/kiosk-code`, { method: "POST" })).body;
    const kiosk = (await call("/kiosk/pair", { method: "POST", ip: IP, body: { boothCode: booth.code, code } })).setCookie!.split(";")[0];
    const K = (path: string, init: Parameters<typeof call>[1] = {}) => call(path, { cookie: kiosk, ip: IP, ...init });
    const cfg = (await K(`/kiosk/config?booth=${booth.code}`)).body;
    expect(cfg.event.selfService).toEqual({ priceCentavos: 15000, currency: "PHP", freeSessions: false, vouchers: true, qr: true, offlineVouchers: [], outOfPaper: false, extraPrintCentavos: null, packages: [expect.objectContaining({ name: "Standard", priceCentavos: 15000 })] });

    const start = (paymentId?: string) => K("/sessions", { method: "POST", body: { id: randomUUID(), galleryToken: randomBytes(32).toString("base64url"), ...(paymentId ? { paymentId } : {}) } });
    expect((await start()).body.error.code).toBe("PAYMENT_REQUIRED"); // no voucher, no session

    // the owner makes 2 one-time codes and an unlimited one
    const oneTime = (await O(`/events/${ev.id}/vouchers`, { method: "POST", body: { kind: "ONE_TIME", count: 2, label: "Test batch" } })).body;
    expect(oneTime.codes).toHaveLength(2);
    const unli = (await O(`/events/${ev.id}/vouchers`, { method: "POST", body: { kind: "UNLIMITED" } })).body;
    expect(unli.codes).toHaveLength(1);

    expect((await K("/kiosk/redeem", { method: "POST", body: { code: "ZZZZ-ZZZZ" } })).body.error.code).toBe("INVALID_VOUCHER");
    const paid = (await K("/kiosk/redeem", { method: "POST", body: { code: oneTime.codes[0].toLowerCase() } })).body; // case doesn't matter
    expect(paid.paymentId).toBeTruthy();
    expect((await start(paid.paymentId)).status).toBe(201);
    expect((await start(paid.paymentId)).body.error.code).toBe("PAYMENT_REQUIRED"); // a payment unlocks one session
    expect((await K("/kiosk/redeem", { method: "POST", body: { code: oneTime.codes[0] } })).body.error.code).toBe("INVALID_VOUCHER"); // used

    for (let i = 0; i < 2; i++) { // unlimited: again and again, free
      const p = (await K("/kiosk/redeem", { method: "POST", body: { code: unli.codes[0] } })).body;
      expect(p.complimentary).toBe(true);
      expect((await start(p.paymentId)).status).toBe(201);
    }

    // a voided code stops working
    const list = (await O(`/events/${ev.id}/vouchers`)).body.items as { id: string; hint: string; uses: number }[];
    const second = list.find((v) => oneTime.codes[1].endsWith(v.hint))!;
    expect((await O(`/events/${ev.id}/vouchers/${second.id}/void`, { method: "POST" })).status).toBe(200);
    expect((await K("/kiosk/redeem", { method: "POST", body: { code: oneTime.codes[1] } })).body.error.code).toBe("INVALID_VOUCHER");

    const rev = (await O(`/events/${ev.id}/revenue`)).body;
    expect(rev.all).toMatchObject({ sessions: 3, complimentary: 2, amountCentavos: 15000, partnerShareCentavos: 3000 });
    expect(rev.today.amountCentavos).toBe(15000);
    expect(rev.unusedOneTimeVouchers).toBe(0);

    // free mode: no payment, no prints, vouchers not needed
    await O(`/events/${ev.id}`, { method: "PATCH", body: { freeSessions: true } });
    const freeCfg = (await K(`/kiosk/config?booth=${booth.code}`)).body;
    expect(freeCfg.event.selfService.freeSessions).toBe(true);
    expect(freeCfg.event.guest.printEnabled).toBe(false);
    expect((await start()).status).toBe(201);
    expect((await K("/kiosk/redeem", { method: "POST", body: { code: unli.codes[0] } })).body.error.code).toBe("NO_PAYMENT_NEEDED");
    expect((await O(`/events/${ev.id}/revenue`)).body.all.byMethod.FREE.sessions).toBe(1);
  });

  it("codes made for one booth work only there, and without internet: each counts once, whatever is sent again", async () => {
    const IP = "10.0.36.1";
    const owner = await login(IP);
    const O = (path: string, init: Parameters<typeof call>[1] = {}) => call(path, { cookie: owner, ip: IP, ...init });
    const ev = (await O("/events", { method: "POST", body: { ...newEvent, name: `Offline ${Date.now()}`, kind: "SELF_SERVICE", priceCentavos: 15000 } })).body;
    const pair = async (name: string) => {
      const b = (await O("/booths", { method: "POST", body: { name } })).body;
      await O(`/events/${ev.id}/booths`, { method: "POST", body: { boothId: b.id } });
      const { code } = (await O(`/booths/${b.id}/kiosk-code`, { method: "POST" })).body;
      const cookie = (await call("/kiosk/pair", { method: "POST", ip: IP, body: { boothCode: b.code, code } })).setCookie!.split(";")[0];
      const K = (path: string, init: Parameters<typeof call>[1] = {}) => call(path, { cookie, ip: IP, ...init });
      const config = async () => (await K(`/kiosk/config?booth=${b.code}`)).body;
      const beat = async () => (await K("/kiosk/heartbeat", { method: "POST", body: {} })).body.configVersion;
      const start = (body: object, id = randomUUID()) => K("/sessions", { method: "POST", body: { id, eventId: ev.id, galleryToken: randomBytes(32).toString("base64url"), ...body } });
      return { ...b, K, config, beat, start };
    };
    const [a, b] = [await pair("Offline A"), await pair("Offline B")];
    await O(`/events/${ev.id}/activate`, { method: "POST" });
    const before = (await a.config()).version;
    const made = (await O(`/events/${ev.id}/vouchers`, { method: "POST", body: { kind: "ONE_TIME", count: 4, boothId: a.id } })).body;
    expect((await O(`/events/${ev.id}/vouchers`, { method: "POST", body: { kind: "UNLIMITED", boothId: a.id } })).body.error.code).toBe("ONE_TIME_ONLY");
    expect((await O(`/events/${ev.id}/vouchers`, { method: "POST", body: { kind: "ONE_TIME", boothId: randomUUID() } })).body.error.code).toBe("BOOTH_NOT_BOOKED");

    // the booth notices by itself and gets hashes, never codes; the other booth gets nothing
    const cfg = await a.config();
    expect(cfg.version).not.toBe(before);
    expect(await a.beat()).toBe(cfg.version);
    expect(cfg.event.selfService.offlineVouchers).toHaveLength(4);
    expect(JSON.stringify(cfg)).not.toContain(made.codes[0]);
    expect((await b.config()).event.selfService.offlineVouchers).toEqual([]);
    // the kiosk computes the same hash with the browser's own crypto
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(made.codes[0].replace("-", "")), "PBKDF2", false, ["deriveBits"]);
    const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: new TextEncoder().encode(`${a.id}:${ev.id}`), iterations: 100_000 }, key, 256);
    expect(cfg.event.selfService.offlineVouchers.map((v: { hash: string }) => v.hash)).toContain(Buffer.from(bits).toString("hex"));

    expect((await b.K("/kiosk/redeem", { method: "POST", body: { code: made.codes[0] } })).body.error.code).toBe("INVALID_VOUCHER");
    expect((await b.start({ voucherCode: made.codes[0] })).body.error.code).toBe("PAYMENT_REQUIRED");

    // taken offline an hour ago, arriving now; sent twice, it's still one sale; another session can't reuse it
    const id = randomUUID(), startedAt = new Date(Date.now() - 3600_000).toISOString();
    expect((await a.start({ voucherCode: made.codes[0], startedAt }, id)).status).toBe(201);
    expect((await a.start({ voucherCode: made.codes[0], startedAt }, id)).status).toBe(201);
    expect((await a.start({ voucherCode: made.codes[0] })).body.error.code).toBe("PAYMENT_REQUIRED");
    // redeemed online but the booth never got the answer: the same sale is used
    expect((await a.K("/kiosk/redeem", { method: "POST", body: { code: made.codes[1] } })).status).toBe(200);
    expect((await a.start({ voucherCode: made.codes[1] })).status).toBe(201);
    // voided while the booth was offline: the guest was already served
    const list = (await O(`/events/${ev.id}/vouchers`)).body.items as { id: string; hint: string; booth: { name: string } }[];
    expect(list[0].booth.name).toBe("Offline A");
    await O(`/events/${ev.id}/vouchers/${list.find((v) => made.codes[2].endsWith(v.hint))!.id}/void`, { method: "POST" });
    expect((await a.start({ voucherCode: made.codes[2] })).status).toBe(201);
    expect((await O(`/events/${ev.id}/revenue`)).body.all).toMatchObject({ sessions: 3, amountCentavos: 45000 });
    expect((await a.config()).event.selfService.offlineVouchers).toHaveLength(1);
    // the guest of an offline session quotes the voucher code when asking for help
    expect((await a.K("/kiosk/help", { method: "POST", body: { reason: "NO_PRINT", reference: made.codes[0] } })).body.reference).toMatch(/^.{4}-.{4}$/);
    // redeeming dies halfway (here: no payment can be written): the code isn't used up, so the session can still claim it
    const [cut] = (await O(`/events/${ev.id}/vouchers`, { method: "POST", body: { kind: "ONE_TIME", boothId: a.id } })).body.codes as string[];
    const db = new pg.Client({ connectionString: url });
    await db.connect();
    await db.query(`ALTER TABLE "Payment" ADD CONSTRAINT no_more CHECK (false) NOT VALID`);
    try { expect((await a.K("/kiosk/redeem", { method: "POST", body: { code: cut } })).status).toBe(500); }
    finally { await db.query(`ALTER TABLE "Payment" DROP CONSTRAINT no_more`); await db.end(); }
    expect((await a.start({ voucherCode: cut })).status).toBe(201);
    // a code made for any booth can't be claimed this way
    const any = (await O(`/events/${ev.id}/vouchers`, { method: "POST", body: { kind: "ONE_TIME" } })).body;
    expect((await a.start({ voucherCode: any.codes[0] })).body.error.code).toBe("PAYMENT_REQUIRED");
  });

  it("cashiers see only their assigned events: vouchers and sales, not the event itself, price, share or unlimited codes", async () => {
    const IP = "10.0.31.1";
    const owner = await login(IP);
    const O = (path: string, init: Parameters<typeof call>[1] = {}) => call(path, { cookie: owner, ip: IP, ...init });
    const stamp = Date.now();
    const ev = (await O("/events", { method: "POST", body: { ...newEvent, name: `Mall ${stamp}`, kind: "SELF_SERVICE" } })).body;
    const other = (await O("/events", { method: "POST", body: { ...newEvent, name: `Other ${stamp}`, kind: "SELF_SERVICE" } })).body;
    const cashier = (await O("/users", { method: "POST", body: { username: `cashier-${stamp}`, password: PW, role: "CASHIER" } })).body;
    const cookie = (await call("/auth/login", { method: "POST", ip: "10.0.31.2", body: { username: cashier.username, password: PW } })).setCookie!.split(";")[0];
    const C = (path: string, init: Parameters<typeof call>[1] = {}) => call(path, { cookie, ip: "10.0.31.2", ...init });

    expect((await C(`/events/${ev.id}`)).status).toBe(404); // not assigned yet: invisible
    expect((await C("/events")).body.items).toHaveLength(0);
    expect((await C(`/events/${ev.id}/cashiers`, { method: "PUT", body: { adminIds: [cashier.id] } })).status).toBe(403); // only the owner assigns
    expect((await O(`/events/${ev.id}/cashiers`, { method: "PUT", body: { adminIds: [cashier.id] } })).body.cashiers).toEqual([{ id: cashier.id, username: cashier.username }]);

    expect((await C(`/events/${ev.id}`)).status).toBe(200);
    expect((await C("/events")).body.items.map((e: { id: string }) => e.id)).toEqual([ev.id]);
    expect((await C(`/events/${other.id}`)).status).toBe(404);
    expect((await C(`/events/${other.id}/vouchers`)).status).toBe(404);

    // the event itself is the event admins' (12.3): cashiers don't edit, start or end it
    expect((await C(`/events/${ev.id}`, { method: "PATCH", body: { venueName: "Level 2 atrium" } })).status).toBe(403);
    expect((await C(`/events/${ev.id}`, { method: "PATCH", body: { priceCentavos: 100 } })).status).toBe(403);
    expect((await C(`/events/${ev.id}/activate`, { method: "POST" })).status).toBe(403);
    expect((await O(`/events/${ev.id}/activate`, { method: "POST" })).status).toBe(200);

    expect((await C(`/events/${ev.id}/vouchers`, { method: "POST", body: { kind: "ONE_TIME", count: 3 } })).body.codes).toHaveLength(3);
    expect((await C(`/events/${ev.id}/vouchers`, { method: "POST", body: { kind: "UNLIMITED" } })).status).toBe(403);
    expect((await C(`/events/${ev.id}/revenue`)).status).toBe(200);

    expect((await C("/events", { method: "POST", body: { ...newEvent, name: "nope" } })).status).toBe(403);
    expect((await C("/booths")).status).toBe(403);
    expect((await C(`/events/${ev.id}/photos`)).status).toBe(403);
    expect((await C("/users")).status).toBe(403);

    // managed events have no vouchers
    const managed = (await O("/events", { method: "POST", body: { ...newEvent, name: `Wedding ${stamp}` } })).body;
    expect((await O(`/events/${managed.id}/vouchers`, { method: "POST", body: { kind: "ONE_TIME", count: 1 } })).body.error.code).toBe("NOT_SELF_SERVICE");
  });

  it("scan to pay: a PayMongo QR unlocks a session only once PayMongo itself says it's paid, for the right amount", async () => {
    const IP = "10.0.30.9";
    const owner = await login(IP);
    const O = async (path: string, init: Parameters<typeof call>[1] = {}) => call(path, { cookie: owner, ip: IP, ...init });
    const stamp = Date.now();
    const ev = (await O("/events", { method: "POST", body: { ...newEvent, name: `QR café ${stamp}`, kind: "SELF_SERVICE", priceCentavos: 15000 } })).body;
    const booth = (await O("/booths", { method: "POST", body: { name: `QR booth ${stamp}` } })).body;
    await O(`/events/${ev.id}/booths`, { method: "POST", body: { boothId: booth.id } });
    await O(`/events/${ev.id}/activate`, { method: "POST" });
    const { code } = (await O(`/booths/${booth.id}/kiosk-code`, { method: "POST" })).body;
    const kiosk = (await call("/kiosk/pair", { method: "POST", ip: IP, body: { boothCode: booth.code, code } })).setCookie!.split(";")[0];
    const K = (path: string, init: Parameters<typeof call>[1] = {}) => call(path, { cookie: kiosk, ip: IP, ...init });
    const start = (paymentId: string) => K("/sessions", { method: "POST", body: { id: randomUUID(), galleryToken: randomBytes(32).toString("base64url"), paymentId } });
    const pm = inject("paymongo");
    const pay = (intent: string, amount?: number) => fetch(`${pm}/test/pay/${intent}`, { method: "POST", headers: { authorization: `Basic ${Buffer.from("sk_test_mock:").toString("base64")}` }, body: JSON.stringify(amount ? { amount } : {}) });

    // the booth asks for a QR: an image for exactly the price, pending
    const qr = (await K("/kiosk/payments/qr", { method: "POST" })).body;
    expect(qr).toMatchObject({ amountCentavos: 15000, currency: "PHP" });
    expect(qr.qr).toMatch(/^data:image\/png;base64,/);
    expect((await K(`/kiosk/payments/${qr.paymentId}`)).body.status).toBe("PENDING");
    expect((await start(qr.paymentId)).body.error.code).toBe("PAYMENT_REQUIRED"); // not paid yet

    // a forged webhook (no real payment) changes nothing: pbooth re-checks with PayMongo
    const hook = (intent: string) => call("/payments/paymongo/webhook", { method: "POST", body: { data: { attributes: { type: "payment.paid", data: { id: "pay_x", attributes: { payment_intent_id: intent, amount: 15000 } } } } } });
    // this test's QR is the newest intent the fake has made
    const latest = async () => { for (let i = 1; ; i++) { const r = await fetch(`${pm}/v1/payment_intents/pi_${i}`, { headers: { authorization: `Basic ${Buffer.from("sk_test_mock:").toString("base64")}` } }); if (!r.ok) return `pi_${i - 1}`; } };
    const intent = await latest();
    expect((await hook(intent)).status).toBe(200);
    expect((await K(`/kiosk/payments/${qr.paymentId}`)).body.status).toBe("PENDING");

    // the guest pays; PayMongo's webhook arrives; the payment is confirmed and unlocks one session
    await pay(intent);
    expect((await hook(intent)).body).toEqual({ received: true });
    expect((await K(`/kiosk/payments/${qr.paymentId}`)).body.status).toBe("PAID");
    expect((await start(qr.paymentId)).status).toBe(201);
    expect((await start(qr.paymentId)).body.error.code).toBe("PAYMENT_REQUIRED"); // one payment, one session
    const rev = (await O(`/events/${ev.id}/revenue`)).body;
    expect(rev.qrEnabled).toBe(true);
    expect(rev.all.byMethod.QR).toEqual({ sessions: 1, amountCentavos: 15000 });

    // paid, but not the price: never unlocks a session (found by the booth's polling, no webhook)
    const short = (await K("/kiosk/payments/qr", { method: "POST" })).body;
    await pay(await latest(), 100);
    expect((await K(`/kiosk/payments/${short.paymentId}`)).body.status).toBe("FAILED");
    expect((await start(short.paymentId)).body.error.code).toBe("PAYMENT_REQUIRED");

    // another booth can't read this booth's payment
    expect((await call(`/kiosk/payments/${qr.paymentId}`, { ip: IP })).status).toBe(401);

    // payment options: QR only, then vouchers only; never neither
    expect((await O(`/events/${ev.id}`, { method: "PATCH", body: { acceptVouchers: false, acceptQr: false } })).status).toBe(400);
    await O(`/events/${ev.id}`, { method: "PATCH", body: { acceptVouchers: false, acceptQr: true } });
    expect((await K(`/kiosk/config?booth=${booth.code}`)).body.event.selfService).toMatchObject({ vouchers: false, qr: true });
    const v = (await O(`/events/${ev.id}/vouchers`, { method: "POST", body: { kind: "ONE_TIME", count: 1 } })).body;
    expect((await K("/kiosk/redeem", { method: "POST", body: { code: v.codes[0] } })).body.error.code).toBe("VOUCHERS_OFF");
    await O(`/events/${ev.id}`, { method: "PATCH", body: { acceptVouchers: true, acceptQr: false } });
    expect((await K(`/kiosk/config?booth=${booth.code}`)).body.event.selfService).toMatchObject({ vouchers: true, qr: false });
    expect((await K("/kiosk/payments/qr", { method: "POST" })).body.error.code).toBe("QR_OFF");
    expect((await K("/kiosk/redeem", { method: "POST", body: { code: v.codes[0] } })).status).toBe(200);
  });

  it("packages: the price, prints and digital photos are the package's, and a sale keeps what it was", async () => {
    const IP = "10.0.30.14", owner = await login(IP), stamp = Date.now();
    const O = async (path: string, init: Parameters<typeof call>[1] = {}) => call(path, { cookie: owner, ip: IP, ...init });
    const ev = (await O("/events", { method: "POST", body: { ...newEvent, name: `Packages ${stamp}`, kind: "SELF_SERVICE", priceCentavos: 15000, config: { printEnabled: true, printCopies: 2 } } })).body;
    const booth = (await O("/booths", { method: "POST", body: { name: `Packages booth ${stamp}` } })).body;
    await O(`/events/${ev.id}/booths`, { method: "POST", body: { boothId: booth.id } });
    await O(`/events/${ev.id}/activate`, { method: "POST" });
    const { code } = (await O(`/booths/${booth.id}/kiosk-code`, { method: "POST" })).body;
    const kiosk = (await call("/kiosk/pair", { method: "POST", ip: IP, body: { boothCode: booth.code, code } })).setCookie!.split(";")[0];
    const K = (path: string, init: Parameters<typeof call>[1] = {}) => call(path, { cookie: kiosk, ip: IP, ...init });
    const onSale = async () => (await K(`/kiosk/config?booth=${booth.code}`)).body.event.selfService.packages;
    const put = (packages: object[]) => O(`/events/${ev.id}/packages`, { method: "PUT", body: { packages } });
    const make = async (packageId?: string, boothId?: string) => (await O(`/events/${ev.id}/vouchers`, { method: "POST", body: { kind: "ONE_TIME", count: 1, packageId, boothId } })).body;
    const start = async (body: object) => { const token = randomBytes(32).toString("base64url"); return { status: (await K("/sessions", { method: "POST", body: { id: randomUUID(), galleryToken: token, eventId: ev.id, ...body } })).status, gallery: (await call(`/galleries/${token}`, { ip: IP })).status }; };

    // every event starts with Standard, which follows the event's own settings
    const std = ev.packages[0];
    expect(ev.packages).toMatchObject([{ name: "Standard", standard: true, active: true, priceCentavos: 15000, prints: 2, digital: true, layouts: [] }]);
    expect(await onSale()).toMatchObject([{ id: std.id, priceCentavos: 15000, prints: 2 }]);
    const before = (await make()).codes[0]; // from when there was only one

    const S = { id: std.id, name: "Standard", priceCentavos: 100, prints: 0, digital: true, layouts: [], active: true };
    const big = { name: "Big", priceCentavos: 30000, prints: 4, digital: false, layouts: ["grid"], active: true }, soft = { name: "Digital", priceCentavos: 5000, prints: 0, digital: true, layouts: [], active: true };
    for (const wrong of [[big], [S, { ...soft, digital: false }], [S, soft, soft], [{ ...S, active: false }], [S, { ...soft, id: randomUUID() }], [S, S]]) expect((await put(wrong)).status).toBe(400);
    const list = (await put([soft, S, big])).body.packages;
    expect(list.map((p: { name: string; priceCentavos: number; prints: number }) => [p.name, p.priceCentavos, p.prints])).toEqual([["Digital", 5000, 0], ["Standard", 15000, 2], ["Big", 30000, 4]]); // Standard's price is still the event's
    expect((await onSale()).map((p: { name: string }) => p.name)).toEqual(["Digital", "Standard", "Big"]);
    const [digital, , four] = list;

    // the server sets the price
    expect((await K("/kiosk/payments/qr", { method: "POST", body: { packageId: four.id } })).body).toMatchObject({ amountCentavos: 30000, package: { name: "Big", prints: 4, digital: false, layouts: ["grid"] } });
    expect((await K("/kiosk/payments/qr", { method: "POST", body: { packageId: randomUUID() } })).body.error.code).toBe("PACKAGE_OFF");

    // a voucher is for one package; an old one is Standard. Big has no digital photos, so no gallery.
    expect((await K("/kiosk/redeem", { method: "POST", body: { code: before } })).body.package).toMatchObject({ name: "Standard", prints: 2 });
    const v = await make(four.id);
    expect(v.package).toEqual({ name: "Big", priceCentavos: 30000, prints: 4 });
    const paid = (await K("/kiosk/redeem", { method: "POST", body: { code: v.codes[0] } })).body;
    expect(paid.package).toMatchObject({ name: "Big", prints: 4 });
    expect(await start({ paymentId: paid.paymentId })).toEqual({ status: 201, gallery: 404 });
    // taken without internet: the booth knows what the code buys, and so does the sale that arrives later
    const off = await make(digital.id, booth.id);
    expect((await K(`/kiosk/config?booth=${booth.code}`)).body.event.selfService.offlineVouchers).toMatchObject([{ package: { name: "Digital", prints: 0 } }]);
    expect(await start({ voucherCode: off.codes[0] })).toEqual({ status: 201, gallery: 200 });

    // changing, renaming or turning one off never changes what was sold; its vouchers still work
    const last = await make(four.id);
    expect((await put([digital, { ...S }])).body.error.code).toBe("PACKAGE_USED");
    await put([{ ...S }, { ...digital, priceCentavos: 9900 }, { ...four, name: "Huge", priceCentavos: 50000, active: false }]);
    expect((await onSale()).map((p: { name: string }) => p.name)).toEqual(["Standard", "Digital"]);
    expect((await K("/kiosk/payments/qr", { method: "POST", body: { packageId: four.id } })).body.error.code).toBe("PACKAGE_OFF");
    expect((await O(`/events/${ev.id}/vouchers`, { method: "POST", body: { kind: "ONE_TIME", count: 1, packageId: four.id } })).status).toBe(400);
    expect((await K("/kiosk/redeem", { method: "POST", body: { code: last.codes[0] } })).body.package.prints).toBe(4);
    const sold = Object.fromEntries((await O(`/events/${ev.id}/revenue`)).body.byPackage.map((p: { name: string; amountCentavos: number }) => [p.name, p.amountCentavos]));
    expect(sold).toEqual({ Big: 30000, Huge: 50000, Standard: 15000, Digital: 5000 });
    expect((await O(`/transactions?eventId=${ev.id}`)).body.items.map((x: { package: string }) => x.package).sort()).toEqual(["Big", "Digital", "Huge", "Standard"]);

    // printing off: what promises prints isn't sold
    await O(`/events/${ev.id}`, { method: "PATCH", body: { config: { printEnabled: false } } });
    const kept = (await O(`/events/${ev.id}`)).body.packages;
    expect(kept.map((p: { prints: number }) => p.prints)).toEqual([2, 0, 4]); // the editor saves these back
    await put([{ ...S }, { ...digital }, { ...four, active: true }]);
    expect((await onSale()).map((p: { name: string }) => p.name)).toEqual(["Standard", "Digital"]);
  });

  it("self-service prints have no strips and no date; a PNG logo reaches the kiosk, anything else is refused", async () => {
    const IP = "10.0.30.12";
    const owner = await login(IP);
    const O = async (path: string, init: Parameters<typeof call>[1] = {}) => call(path, { cookie: owner, ip: IP, ...init });
    const stamp = Date.now();
    const logo = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    const ev = (await O("/events", { method: "POST", body: { ...newEvent, name: `Logo ${stamp}`, kind: "SELF_SERVICE", config: { layout: "strip", showDate: true } } })).body;
    const booth = (await O("/booths", { method: "POST", body: { name: `Logo booth ${stamp}` } })).body;
    await O(`/events/${ev.id}/booths`, { method: "POST", body: { boothId: booth.id } });
    await O(`/events/${ev.id}/activate`, { method: "POST" });
    const { code } = (await O(`/booths/${booth.id}/kiosk-code`, { method: "POST" })).body;
    const kiosk = (await call("/kiosk/pair", { method: "POST", ip: IP, body: { boothCode: booth.code, code } })).setCookie!.split(";")[0];
    const template = async () => (await call(`/kiosk/config?booth=${booth.code}`, { cookie: kiosk, ip: IP })).body.event.guest.template;
    expect(await template()).toMatchObject({ layout: "landscape", showDate: false, logo: null });

    for (const bad of ["data:image/svg+xml;base64,PHN2Zz4=", "data:image/png;base64,PHN2Zz4=", "https://example.com/a.png", `${logo.slice(0, -2)}${"A".repeat(200_000)}`])
      expect((await O(`/events/${ev.id}`, { method: "PATCH", body: { config: { logo: bad } } })).status).toBe(400);
    expect((await O(`/events/${ev.id}`, { method: "PATCH", body: { config: { logo, logoPosition: "right", logoSize: 45 } } })).status).toBe(200);
    expect((await template()).logo).toEqual({ src: logo, position: "right", size: 45 });
    expect((await O(`/events?q=Logo ${stamp}`)).body.items[0].config.logo).toBeNull(); // lists stay light
    expect((await O(`/events/${ev.id}`)).body.config.logo).toBe(logo);
    await O(`/events/${ev.id}`, { method: "PATCH", body: { config: { logo: null } } });
    expect((await template()).logo).toBeNull();
  });
});
