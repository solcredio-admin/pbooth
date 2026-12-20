-- Pausing a booth from the admin, and orders to its kiosk or agent
ALTER TABLE "Booth" ADD COLUMN "paused" BOOLEAN NOT NULL DEFAULT false;

CREATE TYPE "CommandAction" AS ENUM ('RELOAD_KIOSK', 'RESTART_AGENT', 'UPDATE_AGENT');

CREATE TABLE "Command" (
    "id" UUID NOT NULL,
    "boothId" UUID,
    "stationId" UUID,
    "action" "CommandAction" NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "deliveredAt" TIMESTAMPTZ(3),
    "doneAt" TIMESTAMPTZ(3),
    "error" TEXT,
    CONSTRAINT "Command_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "Command_boothId_createdAt_idx" ON "Command"("boothId", "createdAt");
CREATE INDEX "Command_stationId_createdAt_idx" ON "Command"("stationId", "createdAt");
ALTER TABLE "Command" ADD CONSTRAINT "Command_boothId_fkey" FOREIGN KEY ("boothId") REFERENCES "Booth"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Command" ADD CONSTRAINT "Command_stationId_fkey" FOREIGN KEY ("stationId") REFERENCES "Station"("id") ON DELETE CASCADE ON UPDATE CASCADE;
