import { Body, Controller, Get, HttpCode, Param, Post, Req, UseGuards } from "@nestjs/common";
import { RouteConfig } from "@nestjs/platform-fastify";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { Public } from "../auth/public.decorator.js";
import { commandDoneSchema, CommandsService, type CommandDone } from "../commands/commands.service.js";
import { DevicesService } from "./devices.service.js";
import { DeviceGuard, type DeviceReq } from "./device.guard.js";
import { ackSchema, enrollSchema, heartbeatSchema, type Enroll, type Heartbeat } from "./devices.schemas.js";

// Called by booth computers (the hardware agent, or the simulator), never by the admin browser.
@Public()
@Controller("devices")
export class DevicesController {
  constructor(private readonly devices: DevicesService, private readonly commands: CommandsService) {}

  @Post("enroll") @HttpCode(200)
  @RouteConfig({ rateLimit: { max: 10, timeWindow: "15 minutes" } })
  enroll(@Body({ schema: enrollSchema }) body: Enroll, @Req() r: FastifyRequest) {
    return this.devices.enroll(body, r.ip);
  }

  @UseGuards(DeviceGuard)
  @Post("heartbeat") @HttpCode(200)
  async heartbeat(@Body({ schema: heartbeatSchema }) body: Heartbeat, @Req() r: DeviceReq) {
    return { ...(await this.devices.heartbeat(r.device!.id, r.device!.boothId, body, r.ip)), commands: await this.commands.pending({ boothId: r.device!.boothId }, "agent") };
  }

  @UseGuards(DeviceGuard)
  @Post("commands/:id") @HttpCode(200)
  commandDone(@Param("id", { schema: z.string().uuid() }) id: string, @Body({ schema: commandDoneSchema }) body: CommandDone, @Req() r: DeviceReq) {
    return this.commands.done({ boothId: r.device!.boothId }, id, body);
  }

  @UseGuards(DeviceGuard)
  @Get("config")
  config(@Req() r: DeviceReq) {
    return this.devices.config(r.device!.boothId);
  }

  @UseGuards(DeviceGuard)
  @Post("config/ack") @HttpCode(200)
  ack(@Body({ schema: ackSchema }) body: z.infer<typeof ackSchema>, @Req() r: DeviceReq) {
    return this.devices.ack(r.device!.id, r.device!.boothId, body.version);
  }
}
