import { Controller, Get, Req } from "@nestjs/common";
import { Allow } from "../auth/roles.js";
import type { Req as Request } from "../common/request.js";
import { LocationsService } from "./locations.service.js";

@Allow("SALES")
@Controller("locations")
export class LocationsController {
  constructor(private readonly locations: LocationsService) {}
  @Get() list() { return this.locations.list(); }

  /** A venue's owner: their own locations, only what they sold and whether the booth works. */
  @Allow("PARTNER")
  @Get("mine") mine(@Req() r: Request) { return this.locations.mine(r.admin!.id); }
}
