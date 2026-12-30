-- AlterTable
ALTER TABLE "Event" ADD COLUMN     "extraPrintCentavos" INTEGER;

-- AlterTable
ALTER TABLE "Payment" ADD COLUMN     "printSessionId" UUID;

-- AlterTable
ALTER TABLE "Statement" ADD COLUMN     "extraPrints" INTEGER NOT NULL DEFAULT 0;

