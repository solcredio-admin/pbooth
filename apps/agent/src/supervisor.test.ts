import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { prepareUpdate, readVersion, supervise, writeVersion } from "./supervisor.js";

// Stand-in agents: each start appends its name to the log, then runs its script.
function copy(dir: string, name: string, script: string, deps: object = { sharp: "1.0.0" }) {
  mkdirSync(join(dir, "dist"), { recursive: true });
  mkdirSync(join(dir, "node_modules"), { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ type: "module", dependencies: deps }));
  writeFileSync(join(dir, "dist", "main.js"), `import { appendFileSync, existsSync, writeFileSync } from "node:fs"; appendFileSync(process.env.TEST_LOG, "${name} "); ${script}`);
  return dir;
}
const state = () => { const d = mkdtempSync(join(tmpdir(), "pbooth-sup-")); process.env.TEST_LOG = join(d, "log"); return d; };
const starts = (d: string) => readFileSync(join(d, "log"), "utf8").trim().split(" ");
const pending = { dir: "versions/2.0.0", previous: null, confirmed: false, commandId: "cmd", error: null };

describe("supervisor", () => {
  it("starts the agent again when it asks, and passes any other exit on", async () => {
    const d = state(), flag = JSON.stringify(join(d, "again"));
    const app = copy(join(d, "app"), "old", `if (existsSync(${flag})) process.exit(2); writeFileSync(${flag}, ""); process.exit(75);`);
    expect(await supervise(d, app, [])).toBe(2);
    expect(starts(d)).toEqual(["old", "old"]);
  });

  it("keeps a new version that checks in", async () => {
    const d = state();
    const app = copy(join(d, "app"), "old", "process.exit(3);");
    copy(join(d, "versions/2.0.0"), "new", `process.send("checked-in"); setTimeout(() => process.exit(4), 200);`);
    writeVersion(d, pending);
    expect(await supervise(d, app, [])).toBe(4);
    expect(readVersion(d)).toMatchObject({ dir: "versions/2.0.0", confirmed: true, error: null });
  });

  it.each([["crashes", "process.exit(1);"], ["hangs", "setInterval(() => {}, 1000);"]])("goes back when the new version %s", async (_, script) => {
    const d = state();
    const app = copy(join(d, "app"), "old", "process.exit(3);");
    copy(join(d, "versions/2.0.0"), "new", script);
    writeVersion(d, pending);
    expect(await supervise(d, app, [], 500)).toBe(3);
    expect(starts(d)).toEqual(["new", "old"]);
    expect(readVersion(d)).toMatchObject({ dir: null, confirmed: true, commandId: "cmd", error: expect.stringContaining("2.0.0 couldn't check in") });
  });
});

describe("updates", () => {
  let server: Server | undefined;
  afterEach(() => { server?.close(); });
  const serve = async (archive: Buffer, info: object) => {
    server = createServer((req, res) => res.end(req.url === "/agent.json" ? JSON.stringify(info) : archive));
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
    return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  };
  const pack = (d: string, deps?: object) => {
    copy(join(d, "src"), "new", "", deps);
    execFileSync("tar", ["-czf", join(d, "a.tgz"), "dist", "package.json"], { cwd: join(d, "src") });
    const archive = readFileSync(join(d, "a.tgz"));
    return { archive, sha256: createHash("sha256").update(archive).digest("hex") };
  };

  it("unpacks a version that matches its hash, sharing the installed libraries", async () => {
    const d = state(), app = copy(join(d, "app"), "old", "");
    const { archive, sha256 } = pack(d);
    const url = await serve(archive, { version: "2.0.0", sha256 });
    await expect(prepareUpdate(url, d, app, "1.0.0", "cmd", () => Promise.reject(new Error("busy")))).rejects.toThrow("busy");
    expect(readVersion(d).dir).toBeNull(); // a guest was in the way: the next start is still the old version
    expect(await prepareUpdate(url, d, app, "1.0.0", "cmd")).toBe("2.0.0");
    expect(readVersion(d)).toEqual(pending);
    expect(existsSync(join(d, "versions/2.0.0/dist/main.js")) && existsSync(join(d, "versions/2.0.0/node_modules"))).toBe(true);
  });

  it("changes nothing on a wrong hash, the same version, or new libraries", async () => {
    const d = state(), app = copy(join(d, "app"), "old", "");
    const { archive, sha256 } = pack(d, { sharp: "2.0.0" });
    const bad = await serve(archive, { version: "2.0.0", sha256: "0".repeat(64) });
    await expect(prepareUpdate(bad, d, app, "1.0.0", "cmd")).rejects.toThrow("hash");
    server!.close();
    const url = await serve(archive, { version: "2.0.0", sha256 });
    await expect(prepareUpdate(url, d, app, "2.0.0", "cmd")).rejects.toThrow("Already");
    await expect(prepareUpdate(url, d, app, "1.0.0", "cmd")).rejects.toThrow("installer");
    expect(readVersion(d).dir).toBeNull();
  });
});
