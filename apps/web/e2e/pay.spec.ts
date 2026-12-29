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
async function kiosk(page: Page, extra: object) {
  const admin = await request.newContext({ baseURL: BASE, storageState: cookies });
  const booth = await (await admin.post("/api/v1/booths", { data: { name: `Pay kiosk ${Date.now()}` }, headers: h })).json();
  const event = await (await admin.post("/api/v1/events", {
    data: { name: `Pay e2e ${Date.now()}`, kind: "SELF_SERVICE", priceCentavos: 15000, date: new Date().toISOString().slice(0, 10), startTime: "00:00", endTime: "23:59", timeZone: "UTC", config: { shotsPerSession: 1, countdownSeconds: 1 }, ...extra }, headers: h,
  })).json();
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
