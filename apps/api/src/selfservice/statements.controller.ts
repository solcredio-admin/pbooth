import { Controller, Get, Param, Req, Res } from "@nestjs/common";
import type { FastifyReply } from "fastify";
import { z } from "zod";
import { Allow } from "../auth/roles.js";
import type { Req as Request } from "../common/request.js";
import { StatementsService } from "./statements.service.js";

// a venue's owner sees the statements of their own locations
const partner = (r: Request) => (r.admin!.role === "PARTNER" ? r.admin!.id : undefined);

@Allow("SALES", "PARTNER")
@Controller("statements")
export class StatementsController {
  constructor(private readonly statements: StatementsService) {}
  @Get() list(@Req() r: Request) { return this.statements.list(partner(r)); }

  @Get(":id/pdf")
  async pdf(@Param("id", { schema: z.string().uuid() }) id: string, @Req() r: Request, @Res({ passthrough: true }) res: FastifyReply) {
    const { name, file } = await this.statements.pdf(id, partner(r));
    res.headers({ "content-type": "application/pdf", "content-disposition": `attachment; filename="${name}.pdf"`, "cache-control": "no-store" });
    return file;
  }
}
