import { Controller, Get, HttpCode, Post, Req } from "@nestjs/common";
import { OwnerOnly } from "../auth/roles.js";
import { BackupsService } from "./backups.service.js";
import type { Req as Request } from "../common/request.js";

// Full database dumps include password hashes and device localSecrets: owner only.
@OwnerOnly()
@Controller("backups")
export class BackupsController {
  constructor(private readonly backups: BackupsService) {}

  @Get()
  list() { return this.backups.list(); }

  @Post() @HttpCode(200)
  create(@Req() r: Request) { return this.backups.run(`admin:${r.admin!.id}`); }

  @Post("drill") @HttpCode(200)
  drill(@Req() r: Request) { return this.backups.drill(`admin:${r.admin!.id}`); }
}
