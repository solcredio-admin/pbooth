import { HttpStatus, Injectable } from "@nestjs/common";
import { z } from "zod";
import { AuditService } from "../audit/audit.service.js";
import { BoothsService } from "../booths/booths.service.js";
import { remoteAgent, stationOnline } from "../booths/status.js";
import { ApiError, notFound } from "../common/errors.js";
import type { CommandAction } from "../generated/prisma/client.js";
import { PrismaService } from "../prisma.service.js";

const TTL_MS = 2 * 60_000; // a booth back from an outage doesn't obey old orders
const KEEP_MS = 7 * 86_400_000; // the audit log keeps who sent what; these rows only show what became of it
const AGENT: CommandAction[] = ["RESTART_AGENT", "UPDATE_AGENT"];

export const boothCommandSchema = z.object({ action: z.enum(["RELOAD_KIOSK", "RESTART_AGENT", "UPDATE_AGENT"]) });
export const stationCommandSchema = z.object({ action: z.enum(["RESTART_AGENT", "UPDATE_AGENT"]) });
export const commandDoneSchema = z.object({ error: z.string().max(300).nullable().default(null) });
export type CommandDone = z.infer<typeof commandDoneSchema>;

type Target = { boothId: string } | { stationId: string };

/** Orders to booths and stations. They're picked up at the next check-in, which is where each one asks for work anyway. */
@Injectable()
export class CommandsService {
  constructor(private readonly db: PrismaService, private readonly audit: AuditService, private readonly booths: BoothsService) {}

  async toBooth(id: string, action: CommandAction, actor: string, ip?: string) {
    const b = await this.booths.get(id);
    if (action === "RELOAD_KIOSK" ? !b.kiosk?.online : !b.device?.online) throw offline(action === "RELOAD_KIOSK" ? "kiosk" : "agent");
    if (action !== "RELOAD_KIOSK" && !b.device!.remote) throw tooOld();
    await this.send({ boothId: id }, action);
    await this.audit.record({ actor, action: `booth.command.${action.toLowerCase()}`, entityType: "booth", entityId: id, ip });
    this.booths.push([id]);
    return this.booths.get(id);
  }

  async toStation(id: string, action: CommandAction, actor: string, ip?: string) {
    const s = await this.db.station.findUnique({ where: { id } });
    if (!s) throw notFound("Station");
    if (!s.tokenHash || !stationOnline(s)) throw offline("station");
    if (!remoteAgent(s.agentVersion)) throw tooOld();
    await this.send({ stationId: id }, action);
    await this.audit.record({ actor, action: `station.command.${action.toLowerCase()}`, entityType: "station", entityId: id, ip });
    return { sent: true };
  }

  private async send(to: Target, action: CommandAction) {
    const now = Date.now();
    await this.db.command.deleteMany({ where: { createdAt: { lt: new Date(now - KEEP_MS) } } });
    // a second click while the first is on its way is the same order
    if (await this.db.command.count({ where: { ...to, action, doneAt: null, expiresAt: { gt: new Date(now) } } })) return;
    await this.db.command.create({ data: { ...to, action, expiresAt: new Date(now + TTL_MS) } });
  }

  /** What this kiosk or agent should do. Repeated until it says it's done, in case an answer got lost. */
  async pending(to: Target, who: "kiosk" | "agent") {
    const where = { ...to, action: who === "kiosk" ? ("RELOAD_KIOSK" as const) : { in: AGENT }, doneAt: null, expiresAt: { gt: new Date() } };
    const items = await this.db.command.findMany({ where, orderBy: { createdAt: "asc" }, select: { id: true, action: true } });
    if (items.length) await this.db.command.updateMany({ where: { id: { in: items.map((c) => c.id) }, deliveredAt: null }, data: { deliveredAt: new Date() } });
    return items;
  }

  /** Late is fine: a kiosk finishes with its guest first. */
  async done(to: Target, id: string, body: CommandDone) {
    const { count } = await this.db.command.updateMany({ where: { id, ...to, doneAt: null, deliveredAt: { not: null } }, data: { doneAt: new Date(), error: body.error } });
    if (count && "boothId" in to) this.booths.push([to.boothId]);
    return { ok: true };
  }
}

const offline = (what: string) => new ApiError(HttpStatus.CONFLICT, "NOT_ONLINE", `The ${what} isn't online right now`);
const tooOld = () => new ApiError(HttpStatus.CONFLICT, "AGENT_TOO_OLD", "This agent is too old for that. Run the installer once on that computer");
