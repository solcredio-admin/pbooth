import { Controller, Get, Inject, Param } from "@nestjs/common";
import { RouteConfig } from "@nestjs/platform-fastify";
import { z } from "zod";
import { Public } from "../auth/public.decorator.js";
import { notFound } from "../common/errors.js";
import { CONFIG, type Config } from "../config.js";
import { PrismaService } from "../prisma.service.js";
import { boothStates, stateSelect } from "./states.js";

/** "Is the booth working?" for the venue, without an account. The location's random id is the key; no sales, guests or error texts. */
@Public()
@Controller("status")
export class StatusController {
  constructor(private readonly db: PrismaService, @Inject(CONFIG) private readonly cfg: Config) {}

  @Get(":eventId")
  @RouteConfig({ rateLimit: { max: 60, timeWindow: "1 minute" } })
  async status(@Param("eventId", { schema: z.string().uuid() }) id: string) {
    const e = await this.db.event.findFirst({ where: { id, kind: "SELF_SERVICE", status: { not: "ARCHIVED" } }, select: stateSelect });
    if (!e) throw notFound("Location");
    const open = e.status === "ACTIVE";
    return { name: e.name, open, booths: open ? (await boothStates(this.db, e, this.cfg.BOOTH_OFFLINE_AFTER_SECONDS)).map(({ name, state }) => ({ name, state })) : [] };
  }
}
