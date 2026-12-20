import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { mkdir, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { run } from "./exec.js";

// `pbooth-agent run` is two processes: this small supervisor, from the installed copy, and the agent itself.
// Updates go next to the state (the installed copy is often read-only to the agent) and never touch the
// installed copy, so there's always a version to go back to.

/** The agent's exit code for "start me again" (a restart, or the version that version.json now names). */
export const RESTART = 75;
const CHECK_IN_MS = 3 * 60_000; // a new version that hasn't reached the server by then is rolled back

export interface Version {
  dir: string | null; // "versions/0.7.0"; null = the installed copy
  previous: string | null;
  confirmed: boolean; // it has checked in with the server
  commandId: string | null; // the order to answer once that's settled
  error: string | null;
}
const INSTALLED: Version = { dir: null, previous: null, confirmed: true, commandId: null, error: null };
const file = (state: string) => join(state, "version.json");

export function readVersion(state: string): Version {
  try { return { ...INSTALLED, ...JSON.parse(readFileSync(file(state), "utf8")) }; } catch { return INSTALLED; }
}
export function writeVersion(state: string, v: Version) {
  writeFileSync(`${file(state)}.new`, JSON.stringify(v), { mode: 0o600 });
  renameSync(`${file(state)}.new`, file(state)); // never half a file, whatever happens
}
/** The installer ran: the installed copy is the one to use again. */
export const useInstalled = (state: string) => writeVersion(state, INSTALLED);

const log = (m: string) => console.log(`${new Date().toISOString()} ${m}`);

/** Runs the agent, starts it again when it asks, and goes back a version when a new one can't check in. */
export async function supervise(state: string, installed: string, args: string[], checkInMs = CHECK_IN_MS): Promise<number> {
  let stopping = false;
  let kill: (s: NodeJS.Signals) => void = () => undefined;
  for (const s of ["SIGTERM", "SIGINT"] as const) process.on(s, () => { stopping = true; kill(s); });

  for (;;) {
    const v = readVersion(state);
    const root = v.dir && existsSync(join(state, v.dir, "dist", "main.js")) ? join(state, v.dir) : installed;
    let ok = v.confirmed;
    const code = await new Promise<number>((resolve) => {
      // ipc: the agent stops if this process dies, instead of holding the port against the next one
      const child = spawn(process.execPath, [...process.execArgv, join(root, "dist", "main.js"), "run", ...args], { stdio: ["inherit", "inherit", "inherit", "ipc"], env: { ...process.env, PBOOTH_AGENT_CHILD: "1" }, windowsHide: true });
      kill = (s) => child.kill(s);
      const late = ok ? undefined : setTimeout(() => child.kill("SIGKILL"), checkInMs);
      child.on("message", (m) => {
        if (m !== "checked-in" || ok) return;
        ok = true;
        clearTimeout(late);
        writeVersion(state, { ...readVersion(state), confirmed: true });
      });
      child.on("error", () => { clearTimeout(late); resolve(1); });
      child.on("exit", (c) => { clearTimeout(late); resolve(c ?? 1); });
    });
    if (stopping) return 0;
    if (!ok) {
      log(`${v.dir} couldn't check in; going back to ${v.previous ?? "the installed version"}`);
      writeVersion(state, { dir: v.previous, previous: null, confirmed: true, commandId: v.commandId, error: `${v.dir?.replace("versions/", "Version ")} couldn't check in, so the version before it is back` });
      continue;
    }
    if (code !== RESTART) return code;
  }
}

/**
 * Fetches the server's current agent, checks it against the published hash, and once `quiet` allows makes it the next one to start.
 * shortcut: it shares the installed copy's node_modules, so an update that changes them needs the installer once.
 */
export async function prepareUpdate(server: string, state: string, root: string, running: string, commandId: string, quiet: () => Promise<void> = async () => undefined) {
  const get = async (path: string) => {
    const r = await fetch(`${server}${path}`, { signal: AbortSignal.timeout(60_000), redirect: "error" });
    if (!r.ok) throw new Error(`The server has no ${path} (HTTP ${r.status})`);
    return r;
  };
  const info = (await (await get("/agent.json")).json()) as { version?: unknown; sha256?: unknown };
  const version = String(info.version), sha256 = String(info.sha256);
  if (!/^\d+\.\d+\.\d+$/.test(version) || !/^[0-9a-f]{64}$/.test(sha256)) throw new Error("The server's agent.json isn't right");
  if (version === running) throw new Error(`Already on the latest version (${version})`);
  const archive = Buffer.from(await (await get("/agent.tgz")).arrayBuffer());
  if (createHash("sha256").update(archive).digest("hex") !== sha256) throw new Error("The download doesn't match the server's hash; nothing was changed");

  const now = readVersion(state);
  const dir = `versions/${version}`, target = join(state, "versions", version);
  if (dir === now.dir) throw new Error(`Version ${version} is already in use`);
  for (const old of await readdir(join(state, "versions")).catch(() => [])) if (`versions/${old}` !== now.dir) await rm(join(state, "versions", old), { recursive: true, force: true });
  await mkdir(target, { recursive: true, mode: 0o700 });
  await writeFile(join(target, "agent.tgz"), archive);
  const tar = await run("tar", ["-xzf", "agent.tgz"], { cwd: target }); // relative: some tars read "C:" as a host name
  if (tar.code !== 0) throw new Error(`Couldn't unpack the update: ${tar.stderr.trim().slice(0, 150)}`);
  await rm(join(target, "agent.tgz"));
  const deps = async (d: string) => JSON.stringify(JSON.parse(await readFile(join(d, "package.json"), "utf8")).dependencies);
  if ((await deps(target)) !== (await deps(root))) throw new Error("This update needs the installer: run it once on that computer");
  await symlink(await realpath(join(root, "node_modules")), join(target, "node_modules"), "junction");
  await quiet(); // before it's named: refused here, nothing has changed
  writeVersion(state, { dir, previous: now.dir, confirmed: false, commandId, error: null });
  return version;
}
