-- AlterTable
ALTER TABLE "PrintJob" ALTER COLUMN "eventId" DROP NOT NULL,
ALTER COLUMN "photoId" DROP NOT NULL;

-- AlterTable
ALTER TABLE "Station" ADD COLUMN     "sheetsLeft" INTEGER,
ADD COLUMN     "sheetsPerPack" INTEGER;

