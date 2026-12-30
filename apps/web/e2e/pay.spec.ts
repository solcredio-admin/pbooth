import { expect, request, test, type Page } from "@playwright/test";

// Scan to pay, with the payment itself played by the test: the server needs no PayMongo key.
const BASE = process.env.E2E_BASE_URL ?? "http://localhost:3399";
const ADMIN = { username: process.env.E2E_USERNAME ?? "admin@test.local", password: process.env.E2E_PASSWORD ?? "correct-horse-battery" };
const h = { origin: new URL(BASE).origin };
let cookies: Awaited<ReturnType<Awaited<ReturnType<typeof request.newContext>>["storageState"]>>;

test.beforeAll(async () => {
  const admin = await request.newContext({ baseURL: BASE });
  expect((await admin.post("/api/v1/auth/login", { data: ADMIN, headers: h })).ok()).toBe(true);
  cookies = await admin.storageState();
});

/** A paired kiosk on its welcome screen, at a self-service booth. The page's clock is the test's. */
async function kiosk(page: Page, extra: object, packages?: object[]) {
  const admin = await request.newContext({ baseURL: BASE, storageState: cookies });
  const booth = await (await admin.post("/api/v1/booths", { data: { name: `Pay kiosk ${Date.now()}` }, headers: h })).json();
  const event = await (await admin.post("/api/v1/events", {
    data: { name: `Pay e2e ${Date.now()}`, kind: "SELF_SERVICE", priceCentavos: 15000, date: new Date().toISOString().slice(0, 10), startTime: "00:00", endTime: "23:59", timeZone: "UTC", config: { shotsPerSession: 1, countdownSeconds: 1 }, ...extra }, headers: h,
  })).json();
  if (packages) expect((await admin.put(`/api/v1/events/${event.id}/packages`, { data: { packages: [{ ...event.packages[0], prints: 0 }, ...packages] }, headers: h })).ok()).toBe(true);
  await admin.post(`/api/v1/events/${event.id}/booths`, { data: { boothId: booth.id }, headers: h });
  await admin.post(`/api/v1/events/${event.id}/activate`, { headers: h });
  const { code } = await (await admin.post(`/api/v1/booths/${booth.id}/kiosk-code`, { headers: h })).json();
  await page.goto(`/kiosk/${booth.code}`);
  await page.getByLabel("Pairing code").fill(code);
  await page.getByRole("button", { name: "Pair" }).click();
  await expect(page.locator(".kiosk.ks-welcome")).toBeVisible({ timeout: 30_000 });
}

test("the QR to pay stays up while the guest is on their phone, and goes away if they leave", async ({ page }) => {
  await page.clock.install();
  await page.route("**/api/v1/kiosk/config*", async (route) => {
    const r = await route.fetch();
    const body = await r.json();
    if (body.event?.selfService) body.event.selfService.qr = true;
    await route.fulfill({ response: r, json: body });
  });
  await page.route("**/api/v1/kiosk/payments/qr", async (route) => route.fulfill({ json: {
    paymentId: "00000000-0000-4000-8000-000000000001", reference: "AAAA-BBBB", qr: "data:image/png;base64,iVBORw0KGgo=",
    expiresAt: new Date((await page.evaluate(() => Date.now())) + 600_000).toISOString(),
  } }));
  await page.route("**/api/v1/kiosk/payments/0000*", (route) => route.fulfill({ json: { status: "PENDING" } }));
  await kiosk(page, {});
  await page.locator(".k-tap").click();
  await page.getByRole("button", { name: "Scan to pay" }).click();
  await expect(page.locator(".k-payqr")).toBeVisible();
  await page.clock.runFor(90_000); // no touch for a minute and a half
  await expect(page.locator(".k-payqr")).toBeVisible();

  // without a QR up, a guest who walks away still frees the booth
  await page.getByRole("button", { name: "Cancel" }).click();
  await page.locator(".k-tap").click();
  await expect(page.locator(".kiosk.ks-pay")).toBeVisible();
  await page.clock.runFor(65_000);
  await expect(page.locator(".kiosk.ks-welcome")).toBeVisible();
});

test("a camera that keeps failing stops trying by itself, and the booth frees up", async ({ page }) => {
  await page.addInitScript(() => {
    HTMLCanvasElement.prototype.toBlob = () => { (window as unknown as { shots: number }).shots = ((window as unknown as { shots?: number }).shots ?? 0) + 1; throw new Error("broken camera"); };
  });
  const shots = () => page.evaluate(() => (window as unknown as { shots?: number }).shots ?? 0);
  await kiosk(page, { freeSessions: true });
  await page.clock.install();
  await page.locator(".k-tap").click();
  await page.locator(".k-choice.num").first().click();
  await page.getByRole("button", { name: /4R portrait/ }).click();
  await expect(page.locator(".kiosk.ks-ready")).toBeVisible();
  await expect.poll(async () => { await page.clock.runFor(3000); return page.locator(".k-ready .k-title").textContent({ timeout: 1000 }).catch(() => ""); }, { timeout: 60_000 }).toBe("The camera isn't working.");
  await expect(page.getByRole("button", { name: "Try again" })).toBeVisible();
  expect(await shots()).toBe(3);
  await page.clock.runFor(30_000);
  expect(await shots()).toBe(3);
  await expect(page.locator(".kiosk.ks-ready")).toBeVisible(); // it doesn't start another photo
  await page.clock.runFor(35_000);
  await expect(page.locator(".kiosk.ks-welcome")).toBeVisible();
});

test("one more print: its QR takes the place of the gallery's, and the photos come back after", async ({ page }) => {
  let paid = "PENDING", asked = 0;
  await page.route("**/api/v1/kiosk/config*", async (route) => {
    const r = await route.fetch();
    const body = await r.json();
    if (body.event?.selfService) Object.assign(body.event.selfService, { extraPrintCentavos: 5000, freeSessions: false });
    if (body.printing) body.printing.stations = 1;
    await route.fulfill({ response: r, json: body });
  });
  await page.route("**/api/v1/kiosk/redeem", (route) => route.fulfill({ json: { paymentId: "00000000-0000-4000-8000-000000000001", reference: "AAAA-BBBB" } }));
  await page.route("**/api/v1/sessions", (route) => route.fulfill({ status: 201, json: {} })); // its payment is played too
  await page.route("**/api/v1/photos/upload-authorize", (route) => route.fulfill({ json: { alreadyUploaded: true } }));
  await page.route("**/api/v1/photos/upload-complete", (route) => route.fulfill({ json: {} }));
  await page.route("**/api/v1/kiosk/prints", (route) => route.fulfill({ json: {} }));
  await page.route("**/api/v1/kiosk/payments/extra-print", (route) => { asked++; return route.fulfill({ json: { paymentId: "00000000-0000-4000-8000-000000000002", reference: "CCCC-DDDD", amountCentavos: 5000, qr: "data:image/png;base64,iVBORw0KGgo=" } }); });
  await page.route("**/api/v1/kiosk/payments/0000*", (route) => route.fulfill({ json: { status: paid } }));
  await kiosk(page, { config: { shotsPerSession: 1, countdownSeconds: 1, printEnabled: true } });
  await page.locator(".k-tap").click();
  await page.getByLabel("Voucher code").fill("ABCD2345");
  await page.getByRole("button", { name: "Use voucher" }).click();
  await page.locator(".k-choice").first().click();
  await page.locator(".k-choice").first().click();
  await page.getByRole("button", { name: "Start now" }).click();
  await page.getByRole("button", { name: "Looks great" }).click({ timeout: 30_000 });

  const more = page.getByRole("button", { name: "One more print, ₱50" }), gallery = page.getByAltText("QR code to your photos"), pay = page.getByAltText("QR code to pay for one more print");
  await expect(gallery).toBeVisible();
  await more.click();
  await expect(pay).toBeVisible();
  await expect(gallery).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "One more print, ₱50" })).toBeVisible();
  if (process.env.E2E_SHOTS) await page.screenshot({ path: `${process.env.E2E_SHOTS}/extra-pay.png` });
  await page.getByRole("button", { name: "Back to your photos" }).click();
  await expect(gallery).toBeVisible();
  await more.click();
  await expect(pay).toBeVisible();
  paid = "PAID";
  await expect(page.getByText("Paid. Your extra print is on the way.")).toBeVisible();
  await expect(gallery).toBeVisible();
  await expect(page.getByText("AAAA-BBBB, CCCC-DDDD")).toBeVisible();
  for (const size of [{ width: 1280, height: 800 }, { width: 1024, height: 768 }, { width: 768, height: 1024 }]) { // both buttons and the reference stay on screen
    await page.setViewportSize(size);
    await expect(more).toBeInViewport({ ratio: 1 });
    await expect(page.getByRole("button", { name: "Done" })).toBeInViewport({ ratio: 1 });
    await expect(page.locator(".k-ref")).toBeInViewport({ ratio: 1 });
    if (process.env.E2E_SHOTS) await page.screenshot({ path: `${process.env.E2E_SHOTS}/extra-${size.width}.png` });
  }
  if (process.env.E2E_SHOTS) await page.screenshot({ path: `${process.env.E2E_SHOTS}/extra-paid.png` });
  expect(asked).toBe(2);

  // nothing of it is left for the next guest
  paid = "PENDING";
  await more.click();
  await expect(pay).toBeVisible();
  await page.getByRole("button", { name: "Back to your photos" }).click();
  await page.getByRole("button", { name: "Done" }).click();
  await expect(page.locator(".kiosk.ks-welcome")).toBeVisible();
  await page.locator(".k-tap").click();
  await expect(page.getByLabel("Voucher code")).toBeVisible();
  await expect(page.locator(".k-payqr")).toHaveCount(0);
});

test("packages: the guest picks one, pays its price, and gets only its layout and no QR when it has none", async ({ page }) => {
  await page.route("**/api/v1/kiosk/config*", async (route) => {
    const r = await route.fetch();
    const body = await r.json();
    if (body.event?.selfService) body.event.selfService.qr = true;
    if (body.printing) body.printing.stations = 1;
    await route.fulfill({ response: r, json: body });
  });
  let asked = "";
  await page.route("**/api/v1/kiosk/payments/qr", (route) => {
    asked = route.request().postDataJSON().packageId;
    return route.fulfill({ json: { paymentId: "00000000-0000-4000-8000-000000000001", reference: "AAAA-BBBB", amountCentavos: 25000, qr: "data:image/png;base64,iVBORw0KGgo=", expiresAt: new Date(Date.now() + 600_000).toISOString(), package: { name: "Prints only", prints: 4, digital: false, layouts: ["grid"] } } });
  });
  await page.route("**/api/v1/kiosk/payments/0000*", (route) => route.fulfill({ json: { status: "PAID" } }));
  await page.route("**/api/v1/sessions", (route) => route.fulfill({ status: 201, json: {} }));
  await page.route("**/api/v1/photos/upload-authorize", (route) => route.fulfill({ json: { alreadyUploaded: true } }));
  await page.route("**/api/v1/photos/upload-complete", (route) => route.fulfill({ json: {} }));
  await page.route("**/api/v1/kiosk/prints", (route) => route.fulfill({ json: {} }));
  const more = { layouts: [], digital: true, active: true };
  await kiosk(page, { config: { shotsPerSession: 1, countdownSeconds: 1, printEnabled: true } }, [
    { ...more, name: "Prints only", priceCentavos: 25000, prints: 4, digital: false, layouts: ["grid"] }, { ...more, name: "Digital", priceCentavos: 8000, prints: 0 }, { ...more, name: "Family and friends", priceCentavos: 35000, prints: 5 }, { ...more, name: "Hidden", priceCentavos: 9900, prints: 1, active: false },
  ]);
  await page.locator(".k-tap").click();
  const cards = page.locator(".k-packages .k-choice");
  await expect(cards).toHaveCount(4);
  await expect(cards.nth(1)).toContainText("₱250");
  await expect(cards.nth(1)).toContainText("4 prints");
  await expect(cards.nth(2)).toContainText("digital photos");
  for (const size of [{ width: 1280, height: 800 }, { width: 1024, height: 768 }, { width: 768, height: 1024 }]) { // everything to pay with stays on screen
    await page.setViewportSize(size);
    if (process.env.E2E_SHOTS) await page.screenshot({ path: `${process.env.E2E_SHOTS}/packages-${size.width}.png` });
    for (const c of [cards.first(), cards.last(), page.getByRole("button", { name: "Use voucher" })]) await expect(c).toBeInViewport({ ratio: 1 });
  }
  await cards.nth(1).click();
  await expect.poll(() => asked).toMatch(/^[0-9a-f-]{36}$/);
  await page.locator(".k-choice.num").first().click(); // photos; the only layout isn't asked
  await page.getByRole("button", { name: "Start now" }).click();
  await page.getByRole("button", { name: "Looks great" }).click({ timeout: 30_000 });
  await expect(page.getByRole("button", { name: "Done" })).toBeVisible();
  await expect(page.getByAltText("QR code to your photos")).toHaveCount(0);
});
