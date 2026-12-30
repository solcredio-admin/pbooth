// The booth status the admin sees, derived from facts instead of stored, so it can't go stale:
//   REVOKED       access withdrawn
//   UNREGISTERED  no device enrolled
//   READY         enrolled, has never checked in
//   OFFLINE       no heartbeat within the offline window
//   ERROR         online, but the device reports an error
//   ACTIVE        online and assigned to a live event
//   ONLINE        online, nothing live
export type BoothStatus = "UNREGISTERED" | "READY" | "ONLINE" | "OFFLINE" | "ACTIVE" | "ERROR" | "REVOKED";

export interface StatusFacts {
  state: "UNREGISTERED" | "READY" | "REVOKED";
  hasDevice: boolean;
  lastHeartbeatAt: Date | null;
  lastError: string | null;
  hasLiveEvent: boolean;
}

export function isOnline(lastHeartbeatAt: Date | null, offlineAfterSeconds: number, now = new Date()) {
  return !!lastHeartbeatAt && now.getTime() - lastHeartbeatAt.getTime() <= offlineAfterSeconds * 1000;
}

export function boothStatus(f: StatusFacts, offlineAfterSeconds: number, now = new Date()): BoothStatus {
  if (f.state === "REVOKED") return "REVOKED";
  if (!f.hasDevice) return "UNREGISTERED";
  if (!f.lastHeartbeatAt) return "READY";
  if (!isOnline(f.lastHeartbeatAt, offlineAfterSeconds, now)) return "OFFLINE";
  if (f.lastError) return "ERROR";
  return f.hasLiveEvent ? "ACTIVE" : "ONLINE";
}

/** Agents from 0.6.0 on can be restarted and updated from the admin. */
export const remoteAgent = (version: string | null | undefined) => { const m = /^(\d+)\.(\d+)\./.exec(version ?? ""); return !!m && (Number(m[1]) > 0 || Number(m[2]) >= 6); };

/** The last order sent to a booth or station, and what became of it. */
export const commandDto = (c: { action: string; createdAt: Date; expiresAt: Date; deliveredAt: Date | null; doneAt: Date | null; error: string | null } | undefined, now = Date.now()) =>
  c ? { action: c.action, createdAt: c.createdAt, error: c.error, state: c.error ? "failed" : c.doneAt ? "done" : c.deliveredAt ? "received" : c.expiresAt.getTime() > now ? "sent" : "expired" } : null;

/** Time to bring paper: a tenth of a pack, and never fewer than 5 sheets. */
export const paperLow = (s: { sheetsLeft: number | null; sheetsPerPack: number | null }) => s.sheetsLeft !== null && s.sheetsLeft <= Math.max(5, Math.round((s.sheetsPerPack ?? 100) / 10));

/** A station that hasn't asked for work for this long is not picked for prints. */
export const STATION_READY_SECONDS = 10;
export const stationOnline = (s: { lastPollAt: Date | null }, now = Date.now()) => !!s.lastPollAt && now - s.lastPollAt.getTime() <= STATION_READY_SECONDS * 1000;
