import { Body, Controller, Get, HttpCode, Param, Post, Req } from "@nestjs/common";
import { RouteConfig } from "@nestjs/platform-fastify";
import { z } from "zod";
import { Public } from "../auth/public.decorator.js";
import { Allow } from "../auth/roles.js";
import type { Req as Request } from "../common/request.js";
import { BookingsService, declineSchema, quoteSchema, requestSchema, type BookingRequest, type Quote } from "./bookings.service.js";

const token = { schema: z.string().regex(/^[\w-]{43}$/) };
const id = { schema: z.string().uuid() };

/** The public form, and each person's own page (its random token is the key). */
@Public()
@Controller("book")
export class BookController {
  constructor(private readonly bookings: BookingsService) {}

  @Get()
  @RouteConfig({ rateLimit: { max: 60, timeWindow: "1 minute" } })
  about() { return this.bookings.about(); }

  @Post()
  @RouteConfig({ rateLimit: { max: 5, timeWindow: "1 hour" } })
  request(@Body({ schema: requestSchema }) body: BookingRequest, @Req() r: Request) { return this.bookings.request(body, r.ip); }

  @Get(":token")
  @RouteConfig({ rateLimit: { max: 60, timeWindow: "1 minute" } })
  page(@Param("token", token) t: string) { return this.bookings.page(t); }
}

@Allow("EVENTS")
@Controller("bookings")
export class BookingsController {
  constructor(private readonly bookings: BookingsService) {}

  @Get() list() { return this.bookings.list(); }

  @Post(":id/quote") @HttpCode(200)
  quote(@Param("id", id) b: string, @Body({ schema: quoteSchema }) body: Quote, @Req() r: Request) { return this.bookings.quote(b, body, `admin:${r.admin!.id}`, r.ip); }

  @Post(":id/decline") @HttpCode(200)
  decline(@Param("id", id) b: string, @Body({ schema: declineSchema }) body: z.infer<typeof declineSchema>, @Req() r: Request) { return this.bookings.decline(b, body.message ?? null, `admin:${r.admin!.id}`, r.ip); }

  /** Someone sorted out what needed attention. */
  @Post(":id/handled") @HttpCode(200)
  handled(@Param("id", id) b: string, @Req() r: Request) { return this.bookings.handled(b, `admin:${r.admin!.id}`, r.ip); }

  /** Everything kept about this person, for when they ask. Owner and super admin. */
  @Allow()
  @Get(":id/export") export(@Param("id", id) b: string, @Req() r: Request) { return this.bookings.export(b, `admin:${r.admin!.id}`, r.ip); }

  /** Deletes this person's details for good. Owner and super admin. */
  @Allow()
  @Post(":id/erase") @HttpCode(200)
  erase(@Param("id", id) b: string, @Req() r: Request) { return this.bookings.erase(b, `admin:${r.admin!.id}`, r.ip); }
}
