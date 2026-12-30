import { z } from "zod";
import type { Prisma } from "../generated/prisma/client.js";

// What a guest can buy at a self-service event. Every event has its Standard package, whose price and prints are the
// event's own settings (kept in one place); the others carry their own.
export const packageSchema = z.object({
  id: z.string().uuid().optional(), // none: a new one
  name: z.string().trim().min(1, "Name is required").max(40),
  priceCentavos: z.number().int().min(100, "At least ₱1").max(10_000_000), // the Standard one's price and prints are ignored here
  prints: z.number().int().min(0).max(5),
  digital: z.boolean(),
  layouts: z.array(z.enum(["landscape", "grid"])).max(2), // empty: any
  active: z.boolean(),
});
/** The whole list, in the order guests see it. */
export const packagesSchema = z.object({ packages: z.array(packageSchema).min(1).max(20).refine((l) => l.filter((p) => p.active).length <= 4, "At most 4 packages on sale at once") }); // 4 fit on the kiosk's screen
export type PackageInput = z.infer<typeof packageSchema>;

type Row = Prisma.PackageGetPayload<object>;
interface Seller { priceCentavos: number; config: { printEnabled: boolean; printCopies: number; galleryEnabled: boolean } | null }

/** A package as it's sold right now. */
export const terms = (p: Row, e: Seller) => ({
  id: p.id, name: p.name, priceCentavos: p.priceCentavos ?? e.priceCentavos,
  prints: e.config?.printEnabled ? p.prints ?? e.config.printCopies : 0, digital: p.digital && e.config?.galleryEnabled !== false, layouts: p.layouts,
});
export type Terms = ReturnType<typeof terms>;

/** What this event sells: a package that promises prints isn't sold while the event doesn't print. */
export const offered = (e: Seller & { packages: Row[] }) => e.packages.filter((p) => p.active && (e.config?.printEnabled || !p.prints)).map((p) => terms(p, e));

/** What the guest gets, for the booth. */
export const gets = ({ name, prints, digital, layouts }: Terms) => ({ name, prints, digital, layouts });
export const inOrder = { orderBy: [{ position: "asc" as const }, { createdAt: "asc" as const }] };
