import { expect, request, test, type Browser } from "@playwright/test";

// Phase 12 at the booth: paused and reloaded from the admin, a boomerang in the guest's gallery, and a voucher
// taken with no internet that still counts once the booth is back.
const BASE = process.env.E2E_BASE_URL ?? "http://localhost:3399";
const ADMIN = { username: process.env.E2E_USERNAME ?? "admin@test.local", password: process.env.E2E_PASSWORD ?? "correct-horse-battery" };
const h = { origin: new URL(BASE).origin };

async function setup(browser: Browser, name: string, event: object) {
  const admin = await request.newContext({ baseURL: BASE });
  expect((await admin.post("/api/v1/auth/login", { data: ADMIN, headers: h })).ok()).toBe(true);
  const post = async (path: string, data?: object) => (await admin.post(`/api/v1${path}`, { data, headers: h })).json();
  const booth = await post("/booths", { name: `${name} ${Date.now()}` });
  const ev = await post("/events", { name: `${name} event ${Date.now()}`, date: new Date().toISOString().slice(0, 10), startTime: "00:00", endTime: "23:59", timeZone: "UTC", ...event });
  await post(`/events/${ev.id}/booths`, { boothId: booth.id });
  await post(`/events/${ev.id}/activate`);
  const { code } = await post(`/booths/${booth.id}/kiosk-code`);
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(`/kiosk/${booth.code}`);
  await page.getByLabel("Pairing code").fill(code);
  await page.getByRole("button", { name: "Pair" }).click();
  await expect(page.locator(".kiosk.ks-welcome")).toBeVisible({ timeout: 30_000 });
  return { admin, post, get: async (path: string) => (await admin.get(`/api/v1${path}`)).json(), booth, ev, context, page };
}

test("pausing and reloading from the admin wait for the guest", async ({ browser }) => {
  const { admin, post, get, booth, page } = await setup(browser, "Remote", { config: { shotsPerSession: 1, countdownSeconds: 1 } });
  await page.locator(".k-tap").click();
  await expect(page.locator(".kiosk.ks-ready")).toBeVisible();
  await post(`/booths/${booth.id}/pause`, { paused: true });
  await page.getByRole("button", { name: "Start now" }).click();
  await expect(page.locator(".kiosk.ks-review")).toBeVisible({ timeout: 30_000 }); // the guest carries on
  await page.getByRole("button", { name: "Looks great" }).click();
  await page.getByRole("button", { name: "Done" }).click();
  await expect(page.locator(".kiosk.ks-paused")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole("heading", { name: "Be right back." })).toBeVisible();
  await post(`/booths/${booth.id}/pause`, { paused: false });
  await expect(page.locator(".kiosk.ks-welcome")).toBeVisible({ timeout: 30_000 });

  await page.evaluate(() => { (window as unknown as { before: boolean }).before = true; });
  // a guest starts while the reload is being answered: they finish first
  let answered = false;
  await page.route("**/kiosk/commands/**", async (route) => {
    if (!answered) { await page.locator(".k-tap").click(); await expect(page.locator(".kiosk.ks-ready")).toBeVisible(); }
    answered = true;
    await route.continue();
  });
  await post(`/booths/${booth.id}/commands`, { action: "RELOAD_KIOSK" });
  await expect.poll(() => answered, { timeout: 40_000 }).toBe(true);
  await page.getByRole("button", { name: "Start now" }).click();
  await expect(page.locator(".kiosk.ks-review")).toBeVisible({ timeout: 30_000 });
  expect(await page.evaluate(() => "before" in window)).toBe(true);
  await page.getByRole("button", { name: "Looks great" }).click();
  await page.getByRole("button", { name: "Done" }).click();
  await expect.poll(() => page.evaluate(() => "before" in window).catch(() => true), { timeout: 40_000 }).toBe(false);
  await expect(page.locator(".kiosk.ks-welcome")).toBeVisible({ timeout: 30_000 });
  expect((await get(`/booths/${booth.id}`)).lastCommand).toMatchObject({ action: "RELOAD_KIOSK", state: "done" });
  await admin.dispose();
});

test("the guest's gallery gets a boomerang", async ({ browser }) => {
  const { admin, get, ev, page, context } = await setup(browser, "Loop", { config: { shotsPerSession: 1, countdownSeconds: 3, boomerang: true } });
  await page.locator(".k-tap").click();
  await page.getByRole("button", { name: "Start now" }).click();
  await expect(page.locator(".kiosk.ks-review")).toBeVisible({ timeout: 30_000 });
  await page.getByRole("button", { name: "Looks great" }).click();
  type Sess = { galleryToken: string; photos: { kind: string; status: string }[] };
  await expect.poll(async () => ((await get(`/events/${ev.id}/photos`)).sessions as Sess[])[0]?.photos.map((p) => `${p.kind} ${p.status}`), { timeout: 60_000 }).toEqual(["DESIGN PROCESSED", "BOOMERANG PROCESSED"]);
  const { galleryToken } = ((await get(`/events/${ev.id}/photos`)).sessions as Sess[])[0];
  const gallery = await context.newPage();
  await gallery.goto(`/g/${galleryToken}`);
  const img = gallery.getByRole("button", { name: "View boomerang" }).locator("img");
  await expect(img).toBeVisible();
  expect(await img.getAttribute("src")).toContain(".gif");
  await expect.poll(() => img.evaluate((i: HTMLImageElement) => Math.max(i.naturalWidth, i.naturalHeight))).toBe(480);
  await admin.dispose();
});

test("a code made for this booth works without internet, once", async ({ browser }) => {
  const { admin, post, get, booth, ev, context, page } = await setup(browser, "Offline voucher", { kind: "SELF_SERVICE", priceCentavos: 15000, config: { shotsPerSession: 1, countdownSeconds: 1 } });
  const { codes } = await post(`/events/${ev.id}/vouchers`, { kind: "ONE_TIME", count: 2, boothId: booth.id });
  const { codes: elsewhere } = await post(`/events/${ev.id}/vouchers`, { kind: "ONE_TIME", count: 1 });
  await page.waitForResponse(async (r) => r.url().includes("/kiosk/config") && (await r.json()).event.selfService.offlineVouchers.length === 2, { timeout: 40_000 });
  await context.setOffline(true);

  const use = async (code: string) => {
    await page.locator(".k-tap").click();
    await page.locator(".k-voucher input").fill(code);
    await page.getByRole("button", { name: "Use voucher" }).click();
  };
  await use(elsewhere[0]);
  await expect(page.locator(".k-pay .k-error")).toContainText("can't be checked");
  await page.getByRole("button", { name: "Cancel" }).click();

  await use(codes[0].toLowerCase());
  await expect(page.locator(".kiosk.ks-choose")).toBeVisible();
  await expect(page.locator(".k-ref")).toContainText(codes[0]); // what to quote for help
  await page.locator(".k-choice.num").filter({ hasText: "1" }).click();
  await page.getByRole("button", { name: /4R landscape/ }).click();
  await page.getByRole("button", { name: "Start now" }).click();
  await expect(page.locator(".kiosk.ks-review")).toBeVisible({ timeout: 30_000 });
  await page.getByRole("button", { name: "Looks great" }).click();
  await page.getByRole("button", { name: "Done" }).click();

  await use(codes[0]);
  await expect(page.locator(".k-pay .k-error")).toContainText("already been used");
  await page.getByRole("button", { name: "Cancel" }).click();
  expect((await get(`/events/${ev.id}/revenue`)).all.sessions).toBe(0);

  await context.setOffline(false);
  await expect.poll(async () => (await get(`/events/${ev.id}/revenue`)).all, { timeout: 60_000 }).toMatchObject({ sessions: 1, amountCentavos: 15000 });
  await expect.poll(async () => (await get(`/events/${ev.id}/photos`)).sessions.length, { timeout: 60_000 }).toBe(1);
  await admin.dispose();
});
