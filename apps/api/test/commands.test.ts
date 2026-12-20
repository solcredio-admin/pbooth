import pg from "pg";
import { describe, expect, it } from "vitest";
import { call as rawCall, login, type CallInit } from "./helpers.js";

const url = process.env.TEST_DATABASE_URL;
const IP = "10.0.60.1";
const call = (path: string, init: CallInit = {}) => rawCall(path, { ip: IP, ...init });
let owner: Promise<string> | undefined;
const O = async (path: string, init: CallInit = {}) => call(path, { cookie: await (owner ??= login(IP)), ...init });
const post = (path: string, body?: unknown) => O(path, { method: "POST", body });
const pc = (identifier: string, agentVersion = "0.6.0") => ({ identifier, hostname: identifier, os: "Linux", agentVersion });
const sql = async (q: string, args: unknown[]) => { const db = new pg.Client({ connectionString: url }); await db.connect(); try { return (await db.query(q, args)).rows; } finally { await db.end(); } };

async function kioskOf(b: { id: string; code: string }) {
  const { code } = (await post(`/booths/${b.id}/kiosk-code`)).body;
  const cookie = (await call("/kiosk/pair", { method: "POST", body: { boothCode: b.code, code } })).setCookie!.split(";")[0];
  const beat = async (screen = "welcome") => (await call("/kiosk/heartbeat", { method: "POST", cookie, body: { screen } })).body;
  return { beat, cookie, done: (id: string) => call(`/kiosk/commands/${id}`, { method: "POST", cookie, body: {} }), config: async () => (await call(`/kiosk/config?booth=${b.code}`, { cookie })).body };
}

describe.skipIf(!url)("remote booth control", () => {
  it("pausing is part of the kiosk's config, and the admin sees the screen it's on", async () => {
    const b = (await post("/booths", { name: "Pause booth" })).body;
    const k = await kioskOf(b);
    const before = await k.config();
    expect(before.paused).toBe(false);
    expect((await post(`/booths/${b.id}/pause`, { paused: true })).body.paused).toBe(true);
    expect((await k.beat("paused")).configVersion).not.toBe(before.version); // so the kiosk fetches it
    expect((await k.config()).paused).toBe(true);
    expect((await O(`/booths/${b.id}`)).body.kiosk.telemetry.screen).toBe("paused");
    await post(`/booths/${b.id}/pause`, { paused: false });
    expect((await k.config()).version).toBe(before.version);
    expect(await sql(`SELECT action FROM "AuditLog" WHERE "entityId" = $1 AND action IN ('booth.pause','booth.resume') ORDER BY at`, [b.id])).toEqual([{ action: "booth.pause" }, { action: "booth.resume" }]);
  });

  it("a reload reaches the kiosk until it's answered, once, and never the agent; old orders are dropped", async () => {
    const b = (await post("/booths", { name: "Reload booth" })).body;
    expect((await post(`/booths/${b.id}/commands`, { action: "RELOAD_KIOSK" })).body.error.code).toBe("NOT_ONLINE");
    const k = await kioskOf(b);
    expect((await k.beat()).commands).toEqual([]);
    await post(`/booths/${b.id}/commands`, { action: "RELOAD_KIOSK" });
    expect((await post(`/booths/${b.id}/commands`, { action: "RELOAD_KIOSK" })).body.lastCommand.state).toBe("sent"); // a double click
    const [order, ...more] = (await k.beat()).commands;
    expect([order.action, more]).toEqual(["RELOAD_KIOSK", []]);
    expect((await k.beat()).commands).toEqual([order]); // the answer may have been lost
    expect((await O(`/booths/${b.id}`)).body.lastCommand.state).toBe("received");

    const other = await kioskOf((await post("/booths", { name: "Nosy booth" })).body);
    await other.done(order.id); // someone else's order: no effect
    expect((await k.beat()).commands).toEqual([order]);
    await k.done(order.id);
    expect((await k.beat()).commands).toEqual([]);
    expect((await O(`/booths/${b.id}`)).body.lastCommand).toMatchObject({ action: "RELOAD_KIOSK", state: "done", error: null });

    await post(`/booths/${b.id}/commands`, { action: "RELOAD_KIOSK" });
    await sql(`UPDATE "Command" SET "expiresAt" = now() - interval '1 second' WHERE "boothId" = $1`, [b.id]);
    expect((await k.beat()).commands).toEqual([]);
    expect((await O(`/booths/${b.id}`)).body.lastCommand.state).toBe("expired");
  });

  it("restart and update go to the agent of a booth or station, which must be new enough", async () => {
    const b = (await post("/booths", { name: "Agent booth" })).body;
    const enroll = async (version: string) => (await call("/devices/enroll", { method: "POST", body: { code: (await post(`/booths/${b.id}/enrollment-code`)).body.code, device: pc(`pc-${b.code}`, version) } })).body.token as string;
    const beat = async (token: string, agentVersion: string) => (await call("/devices/heartbeat", { method: "POST", token, body: { agentVersion } })).body;
    let token = await enroll("0.5.1");
    await beat(token, "0.5.1");
    expect((await post(`/booths/${b.id}/commands`, { action: "RESTART_AGENT" })).body.error.code).toBe("AGENT_TOO_OLD");
    token = await enroll("0.6.0");
    await beat(token, "0.6.0");
    await post(`/booths/${b.id}/commands`, { action: "UPDATE_AGENT" });
    const [order] = (await beat(token, "0.6.0")).commands;
    expect(order.action).toBe("UPDATE_AGENT");
    await call(`/devices/commands/${order.id}`, { method: "POST", token, body: { error: "Already on the latest version" } });
    expect((await O(`/booths/${b.id}`)).body.lastCommand).toMatchObject({ state: "failed", error: "Already on the latest version" });

    const s = (await post("/stations", { name: `Remote station ${Date.now()}` })).body;
    const st = (await call("/devices/enroll", { method: "POST", body: { code: (await post(`/stations/${s.id}/enrollment-code`)).body.code, device: pc(`pc-${s.code}`), stations: true } })).body.token as string;
    const poll = async () => (await call("/station/poll", { method: "POST", token: st, body: { ready: true, error: null, printers: [] } })).body;
    await poll();
    expect((await post(`/stations/${s.id}/commands`, { action: "RELOAD_KIOSK" })).status).toBe(400);
    await post(`/stations/${s.id}/commands`, { action: "RESTART_AGENT" });
    const [restart] = (await poll()).commands;
    await call(`/station/commands/${restart.id}`, { method: "POST", token: st, body: {} });
    expect((await poll()).commands).toEqual([]);
    expect((await O(`/stations/${s.id}`)).body.lastCommand).toMatchObject({ action: "RESTART_AGENT", state: "done" });
  });

  it("only who manages booths may, whatever the event", async () => {
    const b = (await post("/booths", { name: "Guarded booth" })).body;
    const username = `sales-${Date.now()}`, password = "a-long-test-password";
    await post("/users", { username, password, role: "EVENTS" });
    const cookie = (await call("/auth/login", { method: "POST", ip: "10.0.60.2", body: { username, password } })).setCookie!.split(";")[0];
    for (const [path, body] of [["pause", { paused: true }], ["commands", { action: "RELOAD_KIOSK" }]] as const) {
      expect((await call(`/booths/${b.id}/${path}`, { method: "POST", cookie, body })).status).toBe(403);
      expect((await call(`/booths/${b.id}/${path}`, { method: "POST", body })).status).toBe(401);
    }
  });
});
