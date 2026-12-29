import { mkdirSync } from "node:fs";
import { readdir, rm, stat } from "node:fs/promises";
import { homedir, platform } from "node:os";
import { join } from "node:path";

// Where the agent keeps its database, photos and print files.
//   Linux:   /var/lib/pbooth-agent when run as a service, else ~/.local/share/pbooth-agent
//   Windows: %ProgramData%\pbooth-agent
//   Override with PBOOTH_AGENT_DIR.
export function stateDir() {
  const dir = process.env.PBOOTH_AGENT_DIR
    ?? (platform() === "win32" ? join(process.env.ProgramData ?? "C:\\ProgramData", "pbooth-agent")
      : process.getuid?.() === 0 ? "/var/lib/pbooth-agent"
      : join(process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"), "pbooth-agent"));
  for (const sub of ["", "photos", "prints"]) mkdirSync(join(dir, sub), { recursive: true, mode: 0o700 }); // owner only: holds the device token
  return dir;
}

const KEEP_MS = 7 * 86_400_000; // long enough to rescue a photo by hand or print a failed one again

/** Guests' photos and print files don't stay on this computer for good (disk space, and their privacy). */
export async function removeOld(dirs: string[], now = Date.now()) {
  for (const d of dirs) for (const name of await readdir(d)) {
    const file = join(d, name), s = await stat(file);
    if (s.isFile() && now - s.mtimeMs > KEEP_MS) await rm(file, { force: true });
  }
}
