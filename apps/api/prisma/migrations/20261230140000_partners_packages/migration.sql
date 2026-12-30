-- AlterEnum
ALTER TYPE "AdminRole" ADD VALUE 'PARTNER';

-- AlterTable
ALTER TABLE "Payment" ADD COLUMN     "digital" BOOLEAN,
ADD COLUMN     "packageId" UUID,
ADD COLUMN     "packageName" TEXT,
ADD COLUMN     "prints" INTEGER;

-- AlterTable
ALTER TABLE "Voucher" ADD COLUMN     "packageId" UUID;

-- CreateTable
CREATE TABLE "EventPartner" (
    "eventId" UUID NOT NULL,
    "adminId" UUID NOT NULL,

    CONSTRAINT "EventPartner_pkey" PRIMARY KEY ("eventId","adminId")
);

-- CreateTable
CREATE TABLE "Package" (
    "id" UUID NOT NULL,
    "eventId" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "standard" BOOLEAN NOT NULL DEFAULT false,
    "priceCentavos" INTEGER,
    "prints" INTEGER,
    "digital" BOOLEAN NOT NULL DEFAULT true,
    "layouts" TEXT[],
    "position" INTEGER NOT NULL DEFAULT 0,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Package_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "EventPartner_adminId_idx" ON "EventPartner"("adminId");

-- CreateIndex
CREATE INDEX "Package_eventId_position_idx" ON "Package"("eventId", "position");

-- AddForeignKey
ALTER TABLE "EventPartner" ADD CONSTRAINT "EventPartner_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "Event"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EventPartner" ADD CONSTRAINT "EventPartner_adminId_fkey" FOREIGN KEY ("adminId") REFERENCES "Admin"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Package" ADD CONSTRAINT "Package_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "Event"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Voucher" ADD CONSTRAINT "Voucher_packageId_fkey" FOREIGN KEY ("packageId") REFERENCES "Package"("id") ON DELETE SET NULL ON UPDATE CASCADE;


-- One Standard package per event, at the event's own price: nothing changes until a second one is added.
CREATE UNIQUE INDEX "Package_one_standard" ON "Package"("eventId") WHERE "standard";
INSERT INTO "Package" (id, "eventId", name, standard, layouts) SELECT gen_random_uuid(), id, 'Standard', true, '{}' FROM "Event";
