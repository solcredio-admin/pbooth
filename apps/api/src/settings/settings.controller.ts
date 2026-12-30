import { Body, Controller, Get, HttpStatus, Put, Req } from "@nestjs/common";
import { z } from "zod";
import { AuditService, changes } from "../audit/audit.service.js";
import { ApiError } from "../common/errors.js";
import type { Req as Request } from "../common/request.js";
import type { Prisma } from "../generated/prisma/client.js";
import { PrismaService } from "../prisma.service.js";

const settingsSchema = z.object({
  supportEmail: z.string().trim().max(254).transform((v) => v || null).pipe(z.string().email("Not a valid email").nullable()).optional(),
  bookingsOpen: z.boolean().optional(),
  businessName: z.string().trim().max(120).transform((v) => v || null).nullish(),
});

// Owner and super admin (no @Allow).
@Controller("settings")
export class SettingsController {
  constructor(private readonly db: PrismaService, private readonly audit: AuditService) {}

  @Get()
  async get() {
    const s = await this.db.setting.findUnique({ where: { id: 1 } });
    return { supportEmail: s?.supportEmail ?? null, bookingsOpen: s?.bookingsOpen ?? false, businessName: s?.businessName ?? null };
  }

  @Put()
  async set(@Body({ schema: settingsSchema }) b: z.infer<typeof settingsSchema>, @Req() r: Request) {
    const before = await this.get(), after = { ...before, ...b };
    // the privacy notice on the form must say who keeps the details and how to reach them
    if (after.bookingsOpen && !(after.businessName && after.supportEmail)) throw new ApiError(HttpStatus.BAD_REQUEST, "VALIDATION_ERROR", "Bookings need your business name and a support email first");
    await this.db.setting.upsert({ where: { id: 1 }, create: b, update: b });
    await this.audit.record({ actor: `admin:${r.admin!.id}`, action: "settings.update", ip: r.ip, metadata: { changes: changes(before, b) } as Prisma.InputJsonValue });
    return this.get();
  }
}
