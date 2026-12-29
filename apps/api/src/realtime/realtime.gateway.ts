import { Inject, Logger, type OnModuleDestroy, type OnModuleInit } from "@nestjs/common";
import { type OnGatewayConnection, WebSocketGateway, WebSocketServer } from "@nestjs/websockets";
import type { Server, Socket } from "socket.io";
import { AuthService } from "../auth/auth.service.js";
import { SESSION_COOKIE } from "../auth/tokens.js";
import { CONFIG, type Config } from "../config.js";

const ADMINS = "admins";
const RECHECK_MS = 5000;
// Only roles that may view all booths and events receive global live broadcasts;
// CASHIER and KIOSK accounts are scoped to specific events and must not receive all-booth updates.
const GLOBAL_ROLES = new Set(["OWNER", "SUPER_ADMIN", "EVENTS", "BOOTHS", "SALES"]);

const cookieValue = (header: string | undefined, name: string) =>
  header?.split(";").map((c) => c.trim().split("=")).find(([k]) => k === name)?.[1];

// Pushes booth changes to open admin pages. Only signed-in admins may connect, and only from
// our own site: the Origin check stops another website from opening a socket with the cookie.
// addTrailingSlash: false also matches "/socket.io?…": the Next rewrite drops the slash.
@WebSocketGateway({ path: "/socket.io", serveClient: false, addTrailingSlash: false })
export class RealtimeGateway implements OnGatewayConnection, OnModuleInit, OnModuleDestroy {
  @WebSocketServer() server!: Server;
  private readonly log = new Logger("Realtime");
  private timer?: NodeJS.Timeout;

  constructor(private readonly auth: AuthService, @Inject(CONFIG) private readonly cfg: Config) {}

  // Signing out, a new role or password, being disabled or expiring all end the session row, whichever
  // code (or the CLI) did it. So look there every few seconds and close the sockets it had opened.
  onModuleInit() {
    this.timer = setInterval(() => void this.dropSignedOut().catch((e) => this.log.warn(`recheck failed: ${(e as Error).message}`)), RECHECK_MS);
    this.timer.unref();
  }
  onModuleDestroy() { clearInterval(this.timer); }

  private async dropSignedOut() {
    const open = [...(this.server?.sockets.sockets.values() ?? [])].filter((s) => s.data.sessionId);
    if (!open.length) return;
    const live = await this.auth.liveSessions([...new Set(open.map((s) => s.data.sessionId as string))]);
    for (const s of open) if (!live.has(s.data.sessionId)) { s.emit("unauthorized"); s.disconnect(true); }
  }

  async handleConnection(client: Socket) {
    const { origin, cookie } = client.handshake.headers;
    // Browsers always send Origin on cross-site WebSocket/XHR handshakes, but not on same-origin
    // polling GETs. So: refuse a foreign Origin; no Origin means same-site (or not a browser).
    const sameSite = origin === undefined || origin === this.cfg.APP_ORIGIN;
    const admin = sameSite ? await this.auth.resolve(cookieValue(cookie, SESSION_COOKIE)) : null;
    if (!admin) {
      client.emit("unauthorized");
      client.disconnect(true);
      return;
    }
    client.data.sessionId = admin.sessionId;
    if (GLOBAL_ROLES.has(admin.role)) await client.join(ADMINS);
  }

  /** Session counts for an event changed (a guest started or finished). */
  sessionsChanged(payload: unknown) {
    try {
      this.server?.to(ADMINS).emit("sessions", payload);
    } catch (e) {
      this.log.warn(`emit failed: ${(e as Error).message}`);
    }
  }

  /** Something about these booths changed; admins re-read them. */
  boothsChanged(payload: unknown) {
    try {
      this.server?.to(ADMINS).emit("booths", payload);
    } catch (e) {
      this.log.warn(`emit failed: ${(e as Error).message}`);
    }
  }
}
